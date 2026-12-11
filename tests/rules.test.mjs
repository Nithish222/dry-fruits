// Firestore security rules tests - run with `npm run test:rules` (needs
// Java 21+ on PATH for the emulator). Uses a demo- project id, so it can
// only ever talk to the local emulator, never the live dryfruits-app.
//
// Each test replays the exact write shapes the app's transactions make
// (src/app/page.js checkout, transactions/page.js returns,
// lib/stockEntries.js, EditProductModal/stockAdjustments, accounting.js
// cancelVoucher) under three identities: staff (has users/{uid}), a
// signed-in stranger (no users doc), and a deactivated user - plus the
// role split (RBAC-Plan.md): owner can do everything, a cashier only the
// checkout path.
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import {
  collection, deleteDoc, doc, getDoc, getDocs, runTransaction, serverTimestamp, setDoc, updateDoc,
} from "firebase/firestore";

const PROJECT_ID = "demo-dryfruits";
let env;

const STAFF = "owner-uid"; // the owner runs every flow
const OWNER = STAFF;
const CASHIER = "cashier-uid";
const STRANGER = "stranger-uid";
const INACTIVE = "inactive-uid";
const NO_ROLE = "norole-uid";

const ACCOUNTS = {
  cash: { name: "Cash", category: "asset", normalBalance: "dr" },
  debtors: { name: "Sundry Debtors (Customers)", category: "asset", normalBalance: "dr" },
  sales: { name: "Sales Account", category: "income", normalBalance: "cr" },
  cogs: { name: "Cost of Goods Sold", category: "expense", normalBalance: "dr" },
  inventory: { name: "Inventory", category: "asset", normalBalance: "dr" },
};

function voucherDoc(overrides = {}) {
  return {
    voucherType: "sales",
    voucherNumber: "SALE/2026-27/0001",
    financialYear: "2026-27",
    date: "2026-12-10",
    narration: "test",
    lines: [
      { accountId: "cash", type: "dr", amount: 100, category: "asset" },
      { accountId: "sales", type: "cr", amount: 100, category: "income" },
    ],
    totalAmount: 100,
    status: "active",
    cancelledAt: null,
    cancelledBy: null,
    reversalVoucherId: null,
    reversesVoucherId: null,
    source: "system",
    createdBy: { uid: STAFF, email: "staff@example.com" },
    createdAt: serverTimestamp(),
    ...overrides,
  };
}

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync(new URL("../firestore.rules", import.meta.url), "utf8") },
  });
});

after(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "users", OWNER), { name: "Owner", role: "owner", active: true });
    await setDoc(doc(db, "users", CASHIER), { name: "Cashier", role: "cashier", active: true });
    await setDoc(doc(db, "users", INACTIVE), { name: "Gone", role: "cashier", active: false });
    await setDoc(doc(db, "users", NO_ROLE), { name: "Pre-RBAC", active: true });
    await setDoc(doc(db, "products", "cashew"), {
      name: "Cashew", category: "Nuts", stock_kg: 50, salesCount: 3,
      cost_price_per_kg: 700, retail_price_per_kg: 900, wholesale_price_per_kg: 820,
    });
    for (const [id, a] of Object.entries(ACCOUNTS)) {
      await setDoc(doc(db, "accounts", id), {
        ...a, isGroup: false, parentGroupId: null, openingBalance: 0, openingBalanceDate: "2026-04-01",
        currentBalance: 0, isSystemAccount: true, isActive: true, createdBy: null,
      });
    }
    await setDoc(doc(db, "counters", "sales_2026-27"), { seq: 5 });
    await setDoc(doc(db, "customers", "9876543210"), { name: "Ravi", phoneNumber: "9876543210", balance: 200 });
    await setDoc(doc(db, "transactions", "sale-1"), {
      items: [{ id: "cashew", name: "Cashew", weight_kg: 1, billedPrice: 900, subtotal: 900, costPriceAtSale: 700 }],
      grandTotal: 900, payment: { mode: "credit", amountReceived: 0, creditAmount: 900 },
      customer: { id: "9876543210", name: "Ravi", phoneNumber: "9876543210" },
    });
    await setDoc(doc(db, "vouchers", "manual-v"), voucherDoc({ voucherType: "journal", source: "manual" }));
    await setDoc(doc(db, "vouchers", "system-v"), voucherDoc({ source: "system" }));
    const legacy = voucherDoc();
    delete legacy.source;
    await setDoc(doc(db, "vouchers", "legacy-v"), legacy);
  });
});

const dbAs = (uid) => (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).firestore();

// The full credit-sale transaction commitTransactionToFirestore runs.
async function creditSale(db, saleId = "sale-new", uid = STAFF) {
  return runTransaction(db, async (tx) => {
    const saleRef = doc(db, "transactions", saleId);
    if ((await tx.get(saleRef)).exists()) return "skipped";
    const productRef = doc(db, "products", "cashew");
    const product = await tx.get(productRef);
    const customerRef = doc(db, "customers", "9876543210");
    const customer = await tx.get(customerRef);
    const counterRef = doc(db, "counters", "sales_2026-27");
    const counter = await tx.get(counterRef);
    const accountRefs = ["debtors", "sales", "cogs", "inventory"].map((id) => doc(db, "accounts", id));
    const accounts = [];
    for (const ref of accountRefs) accounts.push(await tx.get(ref));

    tx.update(customerRef, { balance: customer.data().balance + 900, lastSaleId: saleId });
    tx.set(doc(collection(db, "customers", "9876543210", "entries")), {
      type: "debit", amount: 900, note: "Credit sale", sourceTxnId: saleId, createdAt: serverTimestamp(),
    });
    tx.set(saleRef, {
      items: [{ id: "cashew", name: "Cashew", weight_kg: 1, billedPrice: 900, subtotal: 900, costPriceAtSale: 700 }],
      grandTotal: 900, createdAt: new Date(), payment: { mode: "credit", amountReceived: 0, creditAmount: 900 },
      customer: { id: "9876543210", name: "Ravi", phoneNumber: "9876543210" },
      createdBy: { uid, email: null },
    });
    tx.update(productRef, { stock_kg: product.data().stock_kg - 1, salesCount: product.data().salesCount + 1, lastSaleId: saleId });
    tx.set(counterRef, { seq: counter.data().seq + 1, updatedAt: serverTimestamp() }, { merge: true });
    accounts.forEach((snap, i) => {
      tx.set(accountRefs[i], { currentBalance: (snap.data().currentBalance || 0) + 1 }, { merge: true });
      tx.set(doc(collection(accountRefs[i], "entries")), {
        type: "debit", amount: 1, note: "x", voucherId: "v", voucherType: "sales", voucherNumber: "n", createdAt: serverTimestamp(),
      });
    });
    tx.set(doc(collection(db, "vouchers")), voucherDoc({
      createdBy: { uid, email: null },
      lines: [
        { accountId: "debtors", type: "dr", amount: 900, category: "asset" },
        { accountId: "sales", type: "cr", amount: 900, category: "income" },
        { accountId: "cogs", type: "dr", amount: 700, category: "expense" },
        { accountId: "inventory", type: "cr", amount: 700, category: "asset" },
      ],
    }));
    return "written";
  });
}

// cancelVoucher's write shape against an existing voucher.
async function cancel(db, voucherId) {
  return runTransaction(db, async (tx) => {
    const ref = doc(db, "vouchers", voucherId);
    await tx.get(ref);
    const counterRef = doc(db, "counters", "sales_2026-27");
    const counter = await tx.get(counterRef);
    const reversalRef = doc(collection(db, "vouchers"));
    tx.set(counterRef, { seq: counter.data().seq + 1, updatedAt: serverTimestamp() }, { merge: true });
    tx.set(reversalRef, voucherDoc({ source: "reversal", reversesVoucherId: voucherId }));
    tx.update(ref, { status: "cancelled", cancelledAt: serverTimestamp(), cancelledBy: { uid: STAFF }, reversalVoucherId: reversalRef.id });
  });
}

describe("access allowlist", () => {
  test("signed-out users can't read products (cost prices)", async () => {
    await assertFails(getDoc(doc(dbAs(null), "products", "cashew")));
  });

  for (const [label, uid] of [
    ["a signed-in user with no users doc", STRANGER],
    ["a deactivated user", INACTIVE],
    ["a user whose users doc has no role", NO_ROLE],
  ]) {
    test(`${label} is denied reads and writes`, async () => {
      const db = dbAs(uid);
      await assertFails(getDoc(doc(db, "products", "cashew")));
      await assertFails(getDocs(collection(db, "transactions")));
      await assertFails(getDoc(doc(db, "customers", "9876543210")));
      await assertFails(updateDoc(doc(db, "products", "cashew"), { retail_price_per_kg: 1 }));
      await assertFails(creditSale(db));
    });
  }

  test("users docs: own doc readable, nothing else, never writable", async () => {
    const db = dbAs(STAFF);
    await assertSucceeds(getDoc(doc(db, "users", STAFF)));
    // Owners can read and list everyone (Staff page); cashiers only themselves.
    await assertSucceeds(getDoc(doc(db, "users", INACTIVE)));
    await assertSucceeds(getDocs(collection(db, "users")));
    await assertSucceeds(getDoc(doc(dbAs(CASHIER), "users", CASHIER)));
    await assertFails(getDoc(doc(dbAs(CASHIER), "users", OWNER)));
    await assertFails(getDocs(collection(dbAs(CASHIER), "users")));
    await assertFails(setDoc(doc(dbAs(CASHIER), "users", CASHIER), { role: "owner", active: true }));
    await assertFails(setDoc(doc(db, "users", STAFF), { name: "Staff", active: true, role: "owner" }));
    // A stranger can't grant themselves access.
    await assertFails(setDoc(doc(dbAs(STRANGER), "users", STRANGER), { active: true }));
    // ...but can read their own (missing) doc, which is how the app shows "No access".
    await assertSucceeds(getDoc(doc(dbAs(STRANGER), "users", STRANGER)));
    // A deactivated user can still read their own doc - the app's live
    // listener on it is what signs an open session out on deactivation.
    await assertSucceeds(getDoc(doc(dbAs(INACTIVE), "users", INACTIVE)));
  });
});

describe("owner flows", () => {
  test("full credit-sale checkout transaction", async () => {
    await assertSucceeds(creditSale(dbAs(STAFF)));
  });

  test("re-committing the same sale id is a no-op (idempotent offline sync)", async () => {
    const db = dbAs(STAFF);
    await creditSale(db, "sale-dup");
    const second = await assertSucceeds(creditSale(db, "sale-dup"));
    if (second !== "skipped") throw new Error(`expected skipped, got ${second}`);
  });

  test("return transaction", async () => {
    const db = dbAs(STAFF);
    await assertSucceeds(runTransaction(db, async (tx) => {
      const original = await tx.get(doc(db, "transactions", "sale-1"));
      const summaryRef = doc(db, "returnSummaries", "sale-1");
      await tx.get(summaryRef);
      const productRef = doc(db, "products", "cashew");
      const product = await tx.get(productRef);
      const customerRef = doc(db, "customers", "9876543210");
      const customer = await tx.get(customerRef);
      const returnRef = doc(collection(db, "returns"));
      tx.set(returnRef, {
        originalTransactionId: original.id, items: [], refundAmount: 900, creditReduction: 900, cashOrGpayRefund: 0,
        originalPaymentMode: "credit", customer: { id: "9876543210", name: "Ravi", phoneNumber: "9876543210" },
        reason: "", createdAt: serverTimestamp(), processedBy: { uid: STAFF },
      });
      tx.set(summaryRef, { returnedByItem: { cashew: 1 }, creditReversed: 900 }, { merge: true });
      tx.update(productRef, { stock_kg: product.data().stock_kg + 1 });
      tx.set(customerRef, { balance: customer.data().balance - 900 }, { merge: true });
      tx.set(doc(collection(db, "customers", "9876543210", "entries")), { type: "credit", amount: 900, createdAt: serverTimestamp() });
      tx.set(doc(collection(db, "vouchers")), voucherDoc({ voucherType: "journal" }));
    }));
  });

  test("stock entry create", async () => {
    await assertSucceeds(setDoc(doc(collection(dbAs(STAFF), "stockEntries")), {
      direction: "out", partyName: "Ravi", amount: 500, paymentStatus: "pending", stockStatus: "pending", createdAt: serverTimestamp(),
    }));
  });

  test("price edit, stock count correction, product delete", async () => {
    const db = dbAs(STAFF);
    await assertSucceeds(updateDoc(doc(db, "products", "cashew"), { retail_price_per_kg: 950, last_updated: serverTimestamp() }));
    await assertSucceeds(runTransaction(db, async (tx) => {
      const ref = doc(db, "products", "cashew");
      await tx.get(ref);
      tx.update(ref, { stock_kg: 48, last_updated: serverTimestamp() });
      tx.set(doc(collection(db, "vouchers")), voucherDoc({ voucherType: "journal" }));
    }));
    await assertSucceeds(deleteDoc(doc(db, "products", "cashew")));
  });

  test("manual voucher can be cancelled", async () => {
    await assertSucceeds(cancel(dbAs(STAFF), "manual-v"));
  });

  test("system and untagged vouchers can't be cancelled", async () => {
    await assertFails(cancel(dbAs(STAFF), "system-v"));
    await assertFails(cancel(dbAs(STAFF), "legacy-v"));
  });
});

describe("existing invariants still hold", () => {
  test("vouchers can't be deleted or edited outside the cancel shape", async () => {
    const db = dbAs(STAFF);
    await assertFails(deleteDoc(doc(db, "vouchers", "manual-v")));
    await assertFails(updateDoc(doc(db, "vouchers", "manual-v"), { totalAmount: 1 }));
  });

  test("counters only move forward", async () => {
    await assertFails(setDoc(doc(dbAs(STAFF), "counters", "sales_2026-27"), { seq: 1 }));
  });

  test("account structure is immutable after creation", async () => {
    await assertFails(updateDoc(doc(dbAs(STAFF), "accounts", "cash"), { category: "income" }));
  });

  test("Cloud-Function-only collections reject client writes", async () => {
    const db = dbAs(STAFF);
    await assertFails(setDoc(doc(db, "monthly_ledger_balances", "x"), { amount: 1 }));
    await assertFails(setDoc(doc(db, "audit_logs", "x"), { a: 1 }));
  });
});

describe("cashier", () => {
  test("can ring up a full credit sale in their own name", async () => {
    await assertSucceeds(creditSale(dbAs(CASHIER), "sale-cashier", CASHIER));
  });

  test("can read what the Register and Sales History need", async () => {
    const db = dbAs(CASHIER);
    await assertSucceeds(getDoc(doc(db, "products", "cashew")));
    await assertSucceeds(getDocs(collection(db, "customers")));
    await assertSucceeds(getDocs(collection(db, "transactions")));
    await assertSucceeds(getDocs(collection(db, "returns")));
    await assertSucceeds(getDocs(collection(db, "accounts")));
  });

  test("can't post a sales voucher in someone else's name", async () => {
    await assertFails(creditSale(dbAs(CASHIER), "sale-spoof", OWNER));
  });

  test("can't change prices or cost, add stock, or reset salesCount", async () => {
    const db = dbAs(CASHIER);
    const ref = doc(db, "products", "cashew");
    await assertFails(updateDoc(ref, { retail_price_per_kg: 1 }));
    await assertFails(updateDoc(ref, { cost_price_per_kg: 1 }));
    await assertFails(updateDoc(ref, { stock_kg: 60, salesCount: 4 }));
    await assertFails(updateDoc(ref, { stock_kg: 49, salesCount: 100 }));
    await assertFails(updateDoc(ref, { salesCount: 0 }));
    await assertFails(setDoc(doc(collection(db, "products")), { name: "New", stock_kg: 0 }));
    await assertFails(deleteDoc(ref));
  });

  test("can't process a return", async () => {
    const db = dbAs(CASHIER);
    await assertFails(setDoc(doc(collection(db, "returns")), { originalTransactionId: "sale-1", refundAmount: 900 }));
    await assertFails(setDoc(doc(db, "returnSummaries", "sale-1"), { returnedByItem: { cashew: 1 } }));
  });

  test("can't record khata payments or lower a balance", async () => {
    const db = dbAs(CASHIER);
    await assertFails(updateDoc(doc(db, "customers", "9876543210"), { balance: 0 }));
    await assertFails(updateDoc(doc(db, "customers", "9876543210"), { name: "Someone else" }));
    await assertFails(setDoc(doc(collection(db, "customers", "9876543210", "entries")), { type: "credit", amount: 200 }));
  });

  test("can only post sales vouchers, and can't cancel any", async () => {
    const db = dbAs(CASHIER);
    for (const voucherType of ["receipt", "payment", "journal", "purchase"]) {
      await assertFails(setDoc(doc(collection(db, "vouchers")), voucherDoc({ voucherType, createdBy: { uid: CASHIER } })));
    }
    await assertFails(setDoc(doc(collection(db, "vouchers")), voucherDoc({ source: "manual", createdBy: { uid: CASHIER } })));
    await assertFails(cancel(db, "manual-v"));
    await assertFails(setDoc(doc(db, "counters", "journal_2026-27"), { seq: 1 }));
    await assertFails(setDoc(doc(collection(doc(db, "accounts", "cash"), "entries")), { voucherType: "journal", amount: 1 }));
  });

  test("can't touch suppliers, purchases, stock entries, or owner-only reports", async () => {
    const db = dbAs(CASHIER);
    await assertFails(setDoc(doc(collection(db, "suppliers")), { name: "X" }));
    await assertFails(getDocs(collection(db, "suppliers")));
    await assertFails(setDoc(doc(collection(db, "purchases")), { total: 1 }));
    await assertFails(setDoc(doc(collection(db, "stockEntries")), { amount: 1 }));
    await assertFails(getDocs(collection(db, "vouchers")));
    await assertFails(getDocs(collection(db, "monthly_ledger_balances")));
    await assertFails(getDocs(collection(db, "audit_logs")));
  });

  test("can't edit account structure or rename/deactivate accounts", async () => {
    const db = dbAs(CASHIER);
    await assertFails(updateDoc(doc(db, "accounts", "cash"), { name: "Petty cash" }));
    await assertFails(updateDoc(doc(db, "accounts", "cash"), { isActive: false }));
    await assertFails(setDoc(doc(collection(db, "accounts")), { name: "New", isGroup: false }));
  });

  test("can't alter or delete a past sale", async () => {
    const db = dbAs(CASHIER);
    await assertFails(updateDoc(doc(db, "transactions", "sale-1"), { grandTotal: 1 }));
    await assertFails(deleteDoc(doc(db, "transactions", "sale-1")));
  });
});

// A bare sale doc as the cashier would write it, for the "tied to a sale" tests.
function saleDoc(uid, creditAmount = 0) {
  return {
    items: [], grandTotal: 100, createdAt: new Date(),
    payment: { mode: creditAmount > 0 ? "credit" : "cash", amountReceived: 0, creditAmount },
    customer: { id: "9876543210", name: "Ravi", phoneNumber: "9876543210" },
    createdBy: { uid, email: null },
  };
}

describe("cashier writes must belong to a sale they're recording", () => {
  test("can create a new customer as part of their sale", async () => {
    const db = dbAs(CASHIER);
    await assertSucceeds(runTransaction(db, async (tx) => {
      tx.set(doc(db, "transactions", "sale-newcust"), saleDoc(CASHIER, 300));
      tx.set(doc(db, "customers", "9000000000"), { name: "New", phoneNumber: "9000000000", balance: 300, lastSaleId: "sale-newcust" });
      tx.set(doc(collection(db, "customers", "9000000000", "entries")), { type: "debit", amount: 300, sourceTxnId: "sale-newcust" });
    }));
  });

  test("can't record a sale in someone else's name", async () => {
    await assertFails(setDoc(doc(dbAs(CASHIER), "transactions", "sale-x"), saleDoc(OWNER)));
  });

  test("can't take stock down without a sale", async () => {
    const db = dbAs(CASHIER);
    await assertFails(updateDoc(doc(db, "products", "cashew"), { stock_kg: 40, salesCount: 4 }));
    // ...or by pointing at a sale that already exists
    await assertFails(updateDoc(doc(db, "products", "cashew"), { stock_kg: 40, salesCount: 4, lastSaleId: "sale-1" }));
  });

  test("can't raise a balance without a sale, or by more than its credit", async () => {
    const db = dbAs(CASHIER);
    const ref = doc(db, "customers", "9876543210");
    await assertFails(updateDoc(ref, { balance: 5000 }));
    await assertFails(updateDoc(ref, { balance: 5000, lastSaleId: "sale-1" }));
    await assertFails(runTransaction(db, async (tx) => {
      tx.set(doc(db, "transactions", "sale-small"), saleDoc(CASHIER, 100));
      tx.update(ref, { balance: 200 + 5000, lastSaleId: "sale-small" });
    }));
    await assertSucceeds(runTransaction(db, async (tx) => {
      tx.set(doc(db, "transactions", "sale-ok"), saleDoc(CASHIER, 100));
      tx.update(ref, { balance: 300, lastSaleId: "sale-ok" });
    }));
  });

  test("can't create a customer with a balance and no sale", async () => {
    await assertFails(setDoc(doc(dbAs(CASHIER), "customers", "9111111111"), { name: "X", phoneNumber: "9111111111", balance: 9999 }));
  });

  test("can't add a debit entry without a sale, or above its credit", async () => {
    const db = dbAs(CASHIER);
    await assertFails(setDoc(doc(collection(db, "customers", "9876543210", "entries")), { type: "debit", amount: 50 }));
    await assertFails(setDoc(doc(collection(db, "customers", "9876543210", "entries")), { type: "debit", amount: 50, sourceTxnId: "sale-1" }));
    await assertFails(runTransaction(db, async (tx) => {
      tx.set(doc(db, "transactions", "sale-e"), saleDoc(CASHIER, 10));
      tx.set(doc(collection(db, "customers", "9876543210", "entries")), { type: "debit", amount: 500, sourceTxnId: "sale-e" });
    }));
  });
});

describe("limits and edge cases", () => {
  // Every product write in a sale re-checks the users doc and the new sale
  // doc. Rules cap document lookups per request, so make sure a big cart
  // isn't rejected - the cached repeat lookups must not add up.
  test("a cashier can sell 10 products in one sale", async () => {
    const productIds = Array.from({ length: 10 }, (_, i) => `bulk-${i}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      for (const id of productIds) {
        await setDoc(doc(ctx.firestore(), "products", id), { name: id, stock_kg: 20, salesCount: 0, cost_price_per_kg: 100 });
      }
    });
    const db = dbAs(CASHIER);
    await assertSucceeds(runTransaction(db, async (tx) => {
      const saleRef = doc(db, "transactions", "sale-big");
      await tx.get(saleRef);
      const refs = productIds.map((id) => doc(db, "products", id));
      const snaps = [];
      for (const ref of refs) snaps.push(await tx.get(ref));
      const customerRef = doc(db, "customers", "9876543210");
      const customer = await tx.get(customerRef);
      const counterRef = doc(db, "counters", "sales_2026-27");
      const counter = await tx.get(counterRef);
      const accountRefs = ["debtors", "sales", "cogs", "inventory"].map((id) => doc(db, "accounts", id));
      const accounts = [];
      for (const ref of accountRefs) accounts.push(await tx.get(ref));

      tx.set(saleRef, { ...saleDoc(CASHIER, 1000), items: productIds.map((id) => ({ id, weight_kg: 1, billedPrice: 100 })) });
      refs.forEach((ref, i) => tx.update(ref, { stock_kg: snaps[i].data().stock_kg - 1, salesCount: 1, lastSaleId: "sale-big" }));
      tx.update(customerRef, { balance: customer.data().balance + 1000, lastSaleId: "sale-big" });
      tx.set(doc(collection(db, "customers", "9876543210", "entries")), { type: "debit", amount: 1000, sourceTxnId: "sale-big" });
      tx.set(counterRef, { seq: counter.data().seq + 1 }, { merge: true });
      accounts.forEach((snap, i) => {
        tx.set(accountRefs[i], { currentBalance: (snap.data().currentBalance || 0) + 1 }, { merge: true });
        tx.set(doc(collection(accountRefs[i], "entries")), { type: "debit", amount: 1, voucherType: "sales" });
      });
      tx.set(doc(collection(db, "vouchers")), voucherDoc({ createdBy: { uid: CASHIER } }));
    }));
  });

  test("a cashier can't add a negative khata entry or take stock below zero", async () => {
    const db = dbAs(CASHIER);
    await assertFails(runTransaction(db, async (tx) => {
      tx.set(doc(db, "transactions", "sale-neg"), saleDoc(CASHIER, 100));
      tx.set(doc(collection(db, "customers", "9876543210", "entries")), { type: "debit", amount: -500, sourceTxnId: "sale-neg" });
    }));
    await assertFails(runTransaction(db, async (tx) => {
      tx.set(doc(db, "transactions", "sale-oversell"), saleDoc(CASHIER));
      tx.update(doc(db, "products", "cashew"), { stock_kg: -5, salesCount: 4, lastSaleId: "sale-oversell" });
    }));
  });
});

describe("settings (sidebar setup)", () => {
  const navDoc = (db) => doc(db, "settings", "navigation");
  const config = { order: ["/transactions", "/"], disabled: ["/dashboard"] };

  test("owner can save; every staff member can read", async () => {
    await assertSucceeds(setDoc(navDoc(dbAs(OWNER)), config));
    await assertSucceeds(getDoc(navDoc(dbAs(OWNER))));
    await assertSucceeds(getDoc(navDoc(dbAs(CASHIER))));
  });

  test("cashiers can't change it, outsiders can't read it", async () => {
    await assertFails(setDoc(navDoc(dbAs(CASHIER)), config));
    await assertFails(getDoc(navDoc(dbAs(STRANGER))));
    await assertFails(getDoc(navDoc(dbAs(INACTIVE))));
    await assertFails(getDoc(navDoc(dbAs(null))));
  });
});
