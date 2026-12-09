import { doc, runTransaction, serverTimestamp } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { roundKg, roundRs, todayStr } from "@/lib/format";
import { readVoucherPostContext, writeVoucherPost } from "@/lib/accounting";
import { getSystemAccounts } from "@/lib/systemAccounts";
import { buildCogsLinePair } from "@/lib/khataVouchers";

// Hand corrections to physical stock (Price Setup's "Set to" stock and
// deleting a product that still has stock) posted to the books in the same
// transaction, so the Inventory ledger keeps matching what's on the shelf.
// Valued at the product's current cost price, against Cost of Goods Sold -
// shrinkage/write-offs are a cost of sales, and a count that comes out
// higher reverses that (the same COGS<->Inventory pair sales and returns
// use, see buildCogsLinePair). A product with no cost price can't be
// valued, so its stock moves without a voucher, as before; the result's
// `valued` flag says which happened.

function adjustmentLines({ currentStock, newStock, costPrice, systemAccounts }) {
  if (costPrice == null || !Number.isFinite(costPrice)) return [];
  const deltaKg = roundKg(newStock - currentStock);
  if (deltaKg === 0) return [];
  // Stock down: dr COGS / cr Inventory. Stock up: dr Inventory / cr COGS.
  return buildCogsLinePair({ amount: roundRs(Math.abs(deltaKg) * costPrice), reversal: deltaKg > 0, systemAccounts });
}

// Writes `fields` (the rest of the product edit) plus the absolute new
// stock, and the matching journal voucher, atomically. expectedStockKg is
// the stock the user was looking at when they typed the new count: if a
// sale or receipt moved it since, the count is stale and saving it would
// both overwrite that movement and book the gap as a phantom adjustment,
// so it's refused instead.
export async function setProductStockWithVoucher({ productId, newStockKg, expectedStockKg, fields = {}, createdBy }) {
  const systemAccounts = await getSystemAccounts();
  const productRef = doc(db, "products", productId);
  const newStock = roundKg(newStockKg);
  let valued = false;

  await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(productRef);
    if (!snap.exists()) throw new Error("Product not found.");
    const product = snap.data();
    if (expectedStockKg != null && roundKg(product.stock_kg || 0) !== roundKg(expectedStockKg)) {
      throw new Error(
        `Stock changed since you opened this (now ${roundKg(product.stock_kg || 0)}kg) - reopen and recount.`
      );
    }
    // Value at the cost price being saved with this edit, if any.
    const costPrice = "cost_price_per_kg" in fields ? fields.cost_price_per_kg : product.cost_price_per_kg;
    const lines = adjustmentLines({ currentStock: product.stock_kg || 0, newStock, costPrice, systemAccounts });
    const date = todayStr();
    const context = lines.length ? await readVoucherPostContext(transaction, { lines, voucherType: "journal", date }) : null;

    transaction.update(productRef, { ...fields, stock_kg: newStock, last_updated: serverTimestamp() });
    if (context) {
      valued = true;
      writeVoucherPost(transaction, {
        lines,
        voucherType: "journal",
        date,
        narration: `Stock adjustment - ${product.name}: ${roundKg(product.stock_kg || 0)}kg to ${newStock}kg`,
        createdBy,
        context,
      });
    }
  });

  return { valued };
}

// Deletes the product and writes off whatever stock it still had.
export async function deleteProductWithVoucher({ productId, createdBy }) {
  const systemAccounts = await getSystemAccounts();
  const productRef = doc(db, "products", productId);
  let valued = false;

  await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(productRef);
    if (!snap.exists()) return; // already gone
    const product = snap.data();
    const lines = adjustmentLines({ currentStock: product.stock_kg || 0, newStock: 0, costPrice: product.cost_price_per_kg, systemAccounts });
    const date = todayStr();
    const context = lines.length ? await readVoucherPostContext(transaction, { lines, voucherType: "journal", date }) : null;

    transaction.delete(productRef);
    if (context) {
      valued = true;
      writeVoucherPost(transaction, {
        lines,
        voucherType: "journal",
        date,
        narration: `Stock written off - ${product.name} deleted with ${roundKg(product.stock_kg || 0)}kg on hand`,
        createdBy,
        context,
      });
    }
  });

  return { valued };
}
