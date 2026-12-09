import { collection, doc, getDoc, increment, runTransaction, serverTimestamp, updateDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { roundKg, roundRs } from "@/lib/format";
import {
  recordCustomerOpeningBalanceWithVoucher,
  recordCustomerPaymentWithVoucher,
  recordSupplierOpeningBalanceWithVoucher,
  recordSupplierPaymentWithVoucher,
} from "@/lib/khataVouchers";

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

// Receivables/Payables "Stock Entry" - deliberately separate from both POS
// checkout (src/app/page.js) and the itemized Receive Stock/Return to
// Supplier flows (src/lib/purchases.js). Those assume the stock movement
// and the payment both happen at the moment you fill the form in. This is
// for the case that doesn't fit either: a deal with a supplier ("in") or
// another vendor ("out") where the money owed and the physical stock
// movement can each still be pending, independently - an order placed but
// not yet delivered, or stock handed over before payment clears. Only the
// Khata balance + its matching journal voucher are posted here (via the
// exact same lib/khataVouchers.js functions the Opening Balance/Record
// Payment buttons already use) - this never touches the Inventory/COGS
// ledger accounts the itemized purchase/return flows do, since valuing
// Inventory correctly is a separate concern from "do I owe this, has the
// stock moved."

function validateItems(items, direction) {
  for (const item of items) {
    if (!item.productId) throw new Error("Every line needs a product.");
    if (!(item.weightKg > 0)) throw new Error(`Weight for ${item.productName} must be positive.`);
    if (direction === "in" && !(item.costPerKg >= 0)) throw new Error(`Cost/kg for ${item.productName} must be zero or more.`);
    if (direction === "out" && !(item.sellPerKg > 0)) throw new Error(`Selling price/kg for ${item.productName} must be positive.`);
  }
}

function computeAmount(items, direction) {
  return roundRs(items.reduce((sum, item) => sum + item.weightKg * (direction === "in" ? item.costPerKg : item.sellPerKg), 0));
}

// Applies the actual stock_kg movement for one entry's items, inside an
// already-open transaction - shared by createStockEntry (when stock status
// starts "done") and markStockEntryStockDone (when it's flipped later).
// Sequential transaction.get() calls, not Promise.all, matching every other
// multi-read transaction in this codebase (accounting.js's
// readAccountDocsById, purchases.js's per-item product reads).
async function applyStockMovement(transaction, { items, direction }) {
  const reads = [];
  for (const item of items) {
    const ref = doc(db, "products", item.productId);
    const snap = await transaction.get(ref);
    if (!snap.exists()) throw new Error(`Product ${item.productName} not found.`);
    if (direction === "out") {
      const currentStock = snap.data().stock_kg || 0;
      if (item.weightKg > currentStock) {
        throw new Error(`Cannot deliver ${item.weightKg}kg of ${item.productName} - only ${currentStock}kg in stock.`);
      }
    }
    reads.push({ ref, snap, item });
  }
  for (const { ref, snap, item } of reads) {
    if (direction === "in") {
      transaction.update(ref, {
        stock_kg: increment(item.weightKg),
        cost_price_per_kg: item.costPerKg,
        last_updated: serverTimestamp(),
      });
    } else {
      const currentStock = snap.data().stock_kg || 0;
      transaction.update(ref, { stock_kg: roundKg(currentStock - item.weightKg), last_updated: serverTimestamp() });
    }
  }
}

// The riskiest step (resolving the Chart of Accounts' system ledgers,
// posting a balanced voucher) runs FIRST, before the entry doc or any stock
// write exists - if it fails (e.g. a required system ledger is missing),
// nothing else happens. The entry+stock write that follows is a plain
// Firestore transaction with no external setup dependency, so it's very
// unlikely to be the one that fails.
export async function createStockEntry({
  direction, // "in" | "out"
  partyId,
  partyName,
  items, // [{ productId, productName, weightKg, costPerKg, sellPerKg }] - [] for a stock-free entry
  manualAmount,
  invoiceNumber,
  note,
  paymentStatus, // "pending" | "done"
  stockStatus, // "pending" | "done" - meaningless (forced "done") when items is empty
  createdBy,
  date = todayStr(),
}) {
  const hasItems = Array.isArray(items) && items.length > 0;
  if (hasItems) validateItems(items, direction);
  const amount = hasItems ? computeAmount(items, direction) : roundRs(manualAmount);
  if (!(amount > 0)) throw new Error("Amount must be greater than 0.");
  const resolvedStockStatus = hasItems ? stockStatus : "done";

  if (paymentStatus === "pending") {
    const noteText = note || "Stock entry";
    if (direction === "in") {
      await recordSupplierOpeningBalanceWithVoucher({ supplierId: partyId, amount, note: noteText, createdBy, date });
    } else {
      await recordCustomerOpeningBalanceWithVoucher({ customerId: partyId, amount, note: noteText, createdBy, date });
    }
  }

  const entryRef = doc(collection(db, "stockEntries"));
  const cleanItems = hasItems
    ? items.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        weightKg: roundKg(item.weightKg),
        costPerKg: roundRs(item.costPerKg || 0),
        sellPerKg: item.sellPerKg != null ? roundRs(item.sellPerKg) : null,
      }))
    : [];

  await runTransaction(db, async (transaction) => {
    if (resolvedStockStatus === "done" && hasItems) {
      await applyStockMovement(transaction, { items: cleanItems, direction });
    }
    transaction.set(entryRef, {
      direction,
      partyId,
      partyName,
      items: cleanItems,
      amount,
      invoiceNumber: invoiceNumber || "",
      note: note || "",
      paymentStatus,
      stockStatus: resolvedStockStatus,
      date,
      createdBy,
      createdAt: serverTimestamp(),
      paymentUpdatedAt: paymentStatus === "done" ? serverTimestamp() : null,
      stockUpdatedAt: resolvedStockStatus === "done" ? serverTimestamp() : null,
    });
  });

  return { entryId: entryRef.id, amount };
}

// "cash" default (no mode prompt for customer receipts, matching
// recordCustomerPaymentWithVoucher's own always-cash assumption) - callers
// may pass "gpay" for a supplier payment.
export async function markStockEntryPaymentDone({ entryId, paymentMode = "cash", createdBy }) {
  const entryRef = doc(db, "stockEntries", entryId);
  const snap = await getDoc(entryRef);
  if (!snap.exists()) throw new Error("Entry not found.");
  const entry = snap.data();
  if (entry.paymentStatus === "done") throw new Error("Already marked paid.");

  if (entry.direction === "in") {
    await recordSupplierPaymentWithVoucher({
      supplierId: entry.partyId,
      amount: entry.amount,
      paymentMode,
      note: "Payment for stock entry",
      createdBy,
    });
  } else {
    await recordCustomerPaymentWithVoucher({
      customerId: entry.partyId,
      amount: entry.amount,
      note: "Payment received for stock entry",
      createdBy,
    });
  }
  await updateDoc(entryRef, { paymentStatus: "done", paymentUpdatedAt: serverTimestamp() });
}

export async function markStockEntryStockDone({ entryId }) {
  const entryRef = doc(db, "stockEntries", entryId);
  await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(entryRef);
    if (!snap.exists()) throw new Error("Entry not found.");
    const entry = snap.data();
    if (entry.stockStatus === "done") throw new Error("Already marked done.");
    if (!entry.items || entry.items.length === 0) throw new Error("No stock to update on this entry.");

    await applyStockMovement(transaction, { items: entry.items, direction: entry.direction });
    transaction.update(entryRef, { stockStatus: "done", stockUpdatedAt: serverTimestamp() });
  });
}
