import { collection, doc, increment, runTransaction, serverTimestamp } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { roundKg, roundRs, todayStr, normalizePhoneNumber, isValidPhoneNumber } from "@/lib/format";
import { readVoucherPostContext, writeVoucherPost } from "@/lib/accounting";
import { getSystemAccounts } from "@/lib/systemAccounts";
import { buildCogsLinePair } from "@/lib/khataVouchers";

// Receivables/Payables "Stock Entry" - deliberately separate from both POS
// checkout (src/app/page.js) and the itemized Receive Stock/Return to
// Supplier flows (src/lib/purchases.js). Those assume the stock movement
// and the payment both happen at the moment you fill the form in. This is
// for the case that doesn't fit either: a deal with a supplier ("in") or
// another vendor ("out") where the money owed and the physical stock
// movement can each still be pending, independently - an order placed but
// not yet delivered, or stock handed over before payment clears.
//
// Every write this module makes for one logical action - creating an entry,
// marking it paid, marking its stock done - happens inside ONE
// runTransaction, including the Khata balance update and the double-entry
// voucher. Earlier revisions called khataVouchers.js's already-transactional
// helpers (each opening its OWN transaction) from inside createStockEntry,
// which meant a stock-out's over-delivery check (thrown from a second,
// later transaction) could never roll back the balance/voucher the first
// transaction had already committed, and let a concurrent double "Mark
// Paid" click post twice. Doing it all in one transaction per action closes
// both gaps: either everything for that action commits, or none of it does.
//
// Voucher design (replaces an earlier version that misused
// recordSupplierOpeningBalanceWithVoucher/recordCustomerOpeningBalanceWithVoucher,
// which book against Opening Balance Equity - meant for genuine pre-app
// opening balances, not day-to-day trade, and never shows up in the P&L):
// - Stock In books Dr Inventory / Cr Cash (if paid now) + Cr Supplier
//   Payables (if credit remains) - the same shape as the itemized Receive
//   Stock flow's receiveStockWithVoucher, just without requiring the goods
//   to physically exist yet.
// - Stock Out books Dr Cash (if paid now) + Dr Customer Receivables (if
//   credit remains) / Cr Sales Revenue - the same shape as POS checkout's
//   buildSalesVoucherLines. Its COGS pair (Dr COGS / Cr Inventory) is
//   recognized when the stock actually leaves - immediately if stockStatus
//   is already "done" at creation, or deferred to markStockEntryStockDone
//   if it's flipped later - since COGS should track physical movement, not
//   the invoice date.
// This intentionally still never touches the Inventory account on the
// *Stock In* side based on physical receipt timing (Dr Inventory posts at
// deal-creation time regardless of stockStatus) - mirroring how the
// existing amount-only "Record Purchase" Khata action already capitalizes
// to Inventory with zero stock linkage at all. Reconciling GL Inventory
// value against "goods not yet physically received" is a known, accepted
// simplification, not an oversight.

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

// Missing/zero cost contributes ₹0 - same convention computeProfit()
// (src/lib/format.js) and khataVouchers.js's buildSalesVoucherLines already
// use for items whose cost isn't known.
function computeCogsAmount(items) {
  return roundRs(items.reduce((sum, item) => sum + (item.costPerKg > 0 ? item.costPerKg * item.weightKg : 0), 0));
}

// Read-phase half of a stock movement: validates (stock-out can't exceed
// what's physically on the shelf) and reads every product doc up front, so
// every read this function needs is done before readStockMovementTargets'
// caller does any write - required by Firestore's "every read before any
// write in one transaction" rule, same reason accounting.js's
// readVoucherPostContext/writeVoucherPost are split the same way.
async function readStockMovementTargets(transaction, { items, direction }) {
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
  return reads;
}

// Write-phase half - call only once every read (this transaction's AND the
// caller's own) is done.
function writeStockMovement(transaction, { reads, direction }) {
  for (const { ref, snap, item } of reads) {
    if (direction === "in") {
      const updates = { stock_kg: increment(item.weightKg), last_updated: serverTimestamp() };
      // A blank/zero cost on this row must never overwrite a real catalog
      // cost price with ₹0 - skip the overwrite entirely rather than
      // writing a cost of 0, matching the "treat 0 as not provided"
      // convention computeMargin() already uses for display.
      if (item.costPerKg > 0) updates.cost_price_per_kg = item.costPerKg;
      transaction.update(ref, updates);
    } else {
      const currentStock = snap.data().stock_kg || 0;
      transaction.update(ref, { stock_kg: roundKg(currentStock - item.weightKg), last_updated: serverTimestamp() });
    }
  }
}

function buildStockEntryVoucherLines({ direction, paidNow, paymentMode, creditAmount, amount, cogsAmount, systemAccounts }) {
  const { cash, gpayClearing, salesRevenue, customerReceivables, supplierPayables, inventoryAsset } = systemAccounts;
  const lines = [];
  if (direction === "in") {
    // Same cash/UPI choice markStockEntryPaymentDone offers for a supplier
    // payment made later - customer receipts stay cash-only on both paths.
    const paidFrom = paymentMode === "gpay" ? gpayClearing : cash;
    lines.push({ accountId: inventoryAsset.id, type: "dr", amount, category: inventoryAsset.category });
    if (paidNow > 0) lines.push({ accountId: paidFrom.id, type: "cr", amount: paidNow, category: paidFrom.category });
    if (creditAmount > 0) lines.push({ accountId: supplierPayables.id, type: "cr", amount: creditAmount, category: supplierPayables.category });
  } else {
    if (paidNow > 0) lines.push({ accountId: cash.id, type: "dr", amount: paidNow, category: cash.category });
    if (creditAmount > 0) lines.push({ accountId: customerReceivables.id, type: "dr", amount: creditAmount, category: customerReceivables.category });
    lines.push({ accountId: salesRevenue.id, type: "cr", amount, category: salesRevenue.category });
    if (cogsAmount > 0) lines.push(...buildCogsLinePair({ amount: cogsAmount, reversal: false, systemAccounts }));
  }
  return lines;
}

// Resolves the party doc (read-only - no writes) within an open
// transaction. For a brand-new party, generates its ref (no read needed -
// it doesn't exist yet) rather than creating it here, since every write in
// this module happens only after every read across the whole transaction
// is done. A new customer's phone number is checked against whatever
// already lives at that doc id so a typo'd/reused number can never silently
// post this entry against a different real customer's balance.
async function resolvePartyForTransaction(transaction, { direction, existingPartyId, partyName, newCustomerPhone }) {
  if (direction === "in") {
    if (existingPartyId) {
      const ref = doc(db, "suppliers", existingPartyId);
      const snap = await transaction.get(ref);
      if (!snap.exists()) throw new Error("Supplier not found.");
      return { ref, isNew: false, currentBalance: snap.data().balance || 0 };
    }
    return { ref: doc(collection(db, "suppliers")), isNew: true, currentBalance: 0 };
  }

  if (existingPartyId) {
    const ref = doc(db, "customers", existingPartyId);
    const snap = await transaction.get(ref);
    if (!snap.exists()) throw new Error("Customer not found.");
    return { ref, isNew: false, currentBalance: snap.data().balance || 0 };
  }

  // Same canonical 10-digit doc id checkout uses (see normalizePhoneNumber).
  const trimmedPhone = normalizePhoneNumber(newCustomerPhone);
  if (!trimmedPhone) throw new Error("Phone number is required for a new customer.");
  if (!isValidPhoneNumber(trimmedPhone)) throw new Error("Phone number must be 10 digits.");
  const ref = doc(db, "customers", trimmedPhone);
  const snap = await transaction.get(ref);
  if (snap.exists()) {
    const existingName = (snap.data().name || "").trim().toLowerCase();
    if (existingName !== partyName.trim().toLowerCase()) {
      throw new Error(`This phone number already belongs to "${snap.data().name}" - double check the number, or search for them by name instead.`);
    }
    return { ref, isNew: false, currentBalance: snap.data().balance || 0 };
  }
  return { ref, isNew: true, currentBalance: 0 };
}

export async function createStockEntry({
  direction, // "in" | "out"
  partyName,
  existingPartyId, // supplier doc id, or customer phone number - from an already-matched party; null/undefined for a brand-new one
  newCustomerPhone, // only used when direction is "out" and existingPartyId is null
  items, // [{ productId, productName, weightKg, costPerKg, sellPerKg }] - [] for a stock-free entry
  manualAmount,
  invoiceNumber,
  note,
  paymentStatus, // "pending" | "done"
  paymentMode = "cash", // "cash" | "gpay" - only used for a stock-in paid at creation
  stockStatus, // "pending" | "done" - meaningless (forced "done") when items is empty
  createdBy,
  date = todayStr(),
}) {
  const trimmedName = (partyName || "").trim();
  if (!trimmedName) throw new Error("Party name is required.");
  const hasItems = Array.isArray(items) && items.length > 0;
  if (hasItems) validateItems(items, direction);
  const amount = hasItems ? computeAmount(items, direction) : roundRs(manualAmount);
  if (!(amount > 0)) throw new Error("Amount must be greater than 0.");
  const resolvedStockStatus = hasItems ? stockStatus : "done";
  const stockAlreadyDone = resolvedStockStatus === "done";

  const cleanItems = hasItems
    ? items.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        weightKg: roundKg(item.weightKg),
        costPerKg: roundRs(item.costPerKg || 0),
        sellPerKg: item.sellPerKg != null ? roundRs(item.sellPerKg) : null,
      }))
    : [];

  const paidNow = paymentStatus === "done" ? amount : 0;
  const creditAmount = roundRs(amount - paidNow);

  // Plain reference-data read, outside the transaction - same pattern
  // VoucherForm.js/khataVouchers.js/purchases.js already use.
  const systemAccounts = await getSystemAccounts();
  const entryRef = doc(collection(db, "stockEntries"));
  let resolvedPartyId;

  await runTransaction(db, async (transaction) => {
    // ---- reads ----
    const party = await resolvePartyForTransaction(transaction, {
      direction,
      existingPartyId,
      partyName: trimmedName,
      newCustomerPhone,
    });
    resolvedPartyId = party.ref.id;
    const stockReads = stockAlreadyDone && hasItems ? await readStockMovementTargets(transaction, { items: cleanItems, direction }) : [];
    const cogsAmount = stockAlreadyDone ? computeCogsAmount(cleanItems) : 0;
    const voucherType = direction === "in" ? "purchase" : "sales";
    const voucherLines = buildStockEntryVoucherLines({ direction, paidNow, paymentMode, creditAmount, amount, cogsAmount, systemAccounts });
    const voucherContext = await readVoucherPostContext(transaction, { lines: voucherLines, voucherType, date });

    // ---- writes - every read above is done ----
    const khataCollectionName = direction === "in" ? "suppliers" : "customers";
    if (party.isNew) {
      const base = { name: trimmedName, balance: creditAmount, createdAt: serverTimestamp() };
      transaction.set(
        party.ref,
        direction === "in" ? { ...base, phone: "", notes: "" } : { ...base, phoneNumber: party.ref.id }
      );
    } else if (creditAmount > 0) {
      transaction.set(party.ref, { balance: roundRs(party.currentBalance + creditAmount) }, { merge: true });
    }

    if (creditAmount > 0) {
      const khataEntryRef = doc(collection(db, khataCollectionName, party.ref.id, "entries"));
      transaction.set(khataEntryRef, {
        type: "debit",
        amount: creditAmount,
        note: note || (direction === "in" ? "Stock entry - purchase" : "Stock entry - sale"),
        sourceStockEntryId: entryRef.id,
        createdAt: serverTimestamp(),
      });
    }

    if (stockAlreadyDone && hasItems) {
      writeStockMovement(transaction, { reads: stockReads, direction });
    }

    writeVoucherPost(transaction, {
      lines: voucherLines,
      voucherType,
      date,
      narration: `${direction === "in" ? "Stock in from" : "Stock out to"} ${trimmedName}${invoiceNumber ? ` (Inv# ${invoiceNumber})` : ""}`,
      createdBy,
      context: voucherContext,
    });

    transaction.set(entryRef, {
      direction,
      partyId: party.ref.id,
      partyName: trimmedName,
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

  return { entryId: entryRef.id, amount, partyId: resolvedPartyId };
}

// Fully atomic: the entry's paymentStatus is read, validated, and flipped
// inside the SAME transaction that updates the Khata balance and posts the
// payment voucher - so two concurrent "Mark Paid" clicks can't both post
// (the loser's transaction retries on Firestore's own conflict detection,
// re-reads paymentStatus already "done", and throws cleanly instead of
// paying twice).
export async function markStockEntryPaymentDone({ entryId, paymentMode = "cash", createdBy }) {
  const entryRef = doc(db, "stockEntries", entryId);
  const date = todayStr();
  const systemAccounts = await getSystemAccounts();
  let settledAmount = 0;

  await runTransaction(db, async (transaction) => {
    const entrySnap = await transaction.get(entryRef);
    if (!entrySnap.exists()) throw new Error("Entry not found.");
    const entry = entrySnap.data();
    if (entry.paymentStatus === "done") throw new Error("Already marked paid.");

    const khataCollectionName = entry.direction === "in" ? "suppliers" : "customers";
    const khataRef = doc(db, khataCollectionName, entry.partyId);
    const khataSnap = await transaction.get(khataRef);
    if (!khataSnap.exists()) throw new Error("Account not found.");
    const currentBalance = khataSnap.data().balance || 0;
    // The party's balance is one running total across every entry and every
    // regular Khata action. If part of this entry was already settled
    // through Khata's "Record Payment", the balance can be below the entry
    // amount - refusing outright would leave the entry stuck "pending"
    // forever. Instead settle only what's still owed (never push the
    // balance negative), and if nothing is owed, just flip the status.
    const amount = roundRs(Math.min(roundRs(entry.amount), Math.max(currentBalance, 0)));
    settledAmount = amount;

    if (!(amount > 0)) {
      transaction.update(entryRef, { paymentStatus: "done", paidAmount: 0, paymentUpdatedAt: serverTimestamp() });
      return;
    }

    const { cash, gpayClearing, supplierPayables, customerReceivables } = systemAccounts;
    const assetAccount = entry.direction === "in" && paymentMode === "gpay" ? gpayClearing : cash;
    const voucherType = entry.direction === "in" ? "payment" : "receipt";
    const lines =
      entry.direction === "in"
        ? [
            { accountId: supplierPayables.id, type: "dr", amount, category: supplierPayables.category },
            { accountId: assetAccount.id, type: "cr", amount, category: assetAccount.category },
          ]
        : [
            { accountId: cash.id, type: "dr", amount, category: cash.category },
            { accountId: customerReceivables.id, type: "cr", amount, category: customerReceivables.category },
          ];
    const voucherContext = await readVoucherPostContext(transaction, { lines, voucherType, date });

    // ---- writes - every read above is done ----
    const newBalance = roundRs(currentBalance - amount);
    const khataEntryRef = doc(collection(db, khataCollectionName, entry.partyId, "entries"));
    transaction.set(khataRef, { balance: newBalance }, { merge: true });
    transaction.set(khataEntryRef, {
      type: "credit",
      amount,
      note: entry.direction === "in" ? "Payment for stock entry" : "Payment received for stock entry",
      sourceStockEntryId: entryId,
      createdAt: serverTimestamp(),
    });
    writeVoucherPost(transaction, {
      lines,
      voucherType,
      date,
      narration: `${entry.direction === "in" ? "Payment to" : "Payment from"} ${entry.partyName}`,
      createdBy,
      context: voucherContext,
    });
    transaction.update(entryRef, { paymentStatus: "done", paidAmount: amount, paymentUpdatedAt: serverTimestamp() });
  });
  return { paidAmount: settledAmount };
}

// Moves the physical stock and, for a stock-out whose cost is known,
// recognizes the deferred COGS pair (Dr COGS / Cr Inventory) at the moment
// the stock actually leaves - not at the entry's original creation time.
// Stock-in posts no additional voucher here: Inventory was already
// recognized at creation (see the module-level comment on why), so this is
// purely a stock_kg movement for that side.
export async function markStockEntryStockDone({ entryId, createdBy }) {
  const entryRef = doc(db, "stockEntries", entryId);
  const date = todayStr();
  const systemAccounts = await getSystemAccounts();

  await runTransaction(db, async (transaction) => {
    const entrySnap = await transaction.get(entryRef);
    if (!entrySnap.exists()) throw new Error("Entry not found.");
    const entry = entrySnap.data();
    if (entry.stockStatus === "done") throw new Error("Already marked done.");
    if (!entry.items || entry.items.length === 0) throw new Error("No stock to update on this entry.");

    const stockReads = await readStockMovementTargets(transaction, { items: entry.items, direction: entry.direction });

    let cogsLines = [];
    let voucherContext = null;
    if (entry.direction === "out") {
      const cogsAmount = computeCogsAmount(entry.items);
      if (cogsAmount > 0) {
        cogsLines = buildCogsLinePair({ amount: cogsAmount, reversal: false, systemAccounts });
        voucherContext = await readVoucherPostContext(transaction, { lines: cogsLines, voucherType: "journal", date });
      }
    }

    // ---- writes - every read above is done ----
    writeStockMovement(transaction, { reads: stockReads, direction: entry.direction });
    if (voucherContext) {
      writeVoucherPost(transaction, {
        lines: cogsLines,
        voucherType: "journal",
        date,
        narration: `COGS recognition - stock delivered to ${entry.partyName}`,
        createdBy,
        context: voucherContext,
      });
    }
    transaction.update(entryRef, { stockStatus: "done", stockUpdatedAt: serverTimestamp() });
  });
}
