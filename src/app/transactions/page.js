"use client";
import { useEffect, useMemo, useState } from "react";
import { collection, doc, onSnapshot, query, orderBy, where, runTransaction, serverTimestamp, Timestamp } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/components/AuthProvider";
import { formatINR, roundKg, roundRs, computeProfit, formatDateTime, todayStr } from "@/lib/format";
import { getDayStart } from "@/lib/dateRanges";
import { readVoucherPostContext, writeVoucherPost } from "@/lib/accounting";
import { buildReturnVoucherLines } from "@/lib/khataVouchers";
import { getSystemAccounts } from "@/lib/systemAccounts";
import CustomerLookupModal from "@/components/CustomerLookupModal";
import ReturnModal from "@/components/ReturnModal";
import PageHeader from "@/components/ui/PageHeader";
import Card from "@/components/ui/Card";
import Input from "@/components/ui/Input";
import Badge from "@/components/ui/Badge";
import Button from "@/components/ui/Button";
import Skeleton from "@/components/ui/Skeleton";
import { Table, THead, Th, Tr, Td } from "@/components/ui/Table";
import { RotateCcw } from "@/components/ui/icons";

const SKELETON_ROWS = 6;

// Runs the stock-restoring, atomic Firestore write for a return. Mirrors
// commitTransactionToFirestore's stock-check pattern (src/app/page.js): item
// weights/prices are read fresh from the original transaction and product
// docs inside the transaction rather than trusted from the client. A
// returnSummaries doc - separate from the original transaction, which is
// never edited - tracks cumulative returned quantity per item so two
// concurrent returns (e.g. two tabs) can't refund more than was sold; a
// Firestore transaction can only re-read documents by reference, not run a
// query, so per-item running totals can't be derived from the `returns`
// collection atomically without it.
async function commitReturnToFirestore({ originalTransactionId, itemsToReturn, reason, processedBy }) {
  const returnRef = doc(collection(db, "returns"));
  const originalTransactionRef = doc(db, "transactions", originalTransactionId);
  const summaryRef = doc(db, "returnSummaries", originalTransactionId);
  const systemAccounts = await getSystemAccounts();
  // Assigned inside the transaction (same pattern as postVoucher/
  // cancelVoucher capturing voucherNumber outside their own transactions)
  // so the caller - and ultimately the cashier, via ReturnModal - knows
  // exactly how much of the refund reduced Udhaar vs. needs to physically
  // leave the till.
  let creditReduction = 0;
  let cashOrGpayRefund = 0;

  await runTransaction(db, async (transaction) => {
    const originalDoc = await transaction.get(originalTransactionRef);
    if (!originalDoc.exists()) {
      throw new Error("Original transaction not found.");
    }
    const summaryDoc = await transaction.get(summaryRef);
    const alreadyReturned = summaryDoc.exists() ? summaryDoc.data().returnedByItem || {} : {};
    const creditAlreadyReversed = summaryDoc.exists() ? summaryDoc.data().creditReversed || 0 : 0;
    const originalItems = originalDoc.data().items || [];
    const originalPayment = originalDoc.data().payment || {};
    const originalCustomer = originalDoc.data().customer || {};

    const productUpdates = [];
    const returnItems = [];
    const newReturnedByItem = { ...alreadyReturned };
    let refundAmount = 0;

    for (const request of itemsToReturn) {
      const originalItem = originalItems.find((item) => item.id === request.id);
      if (!originalItem) {
        throw new Error(`Item ${request.id} was not part of the original sale.`);
      }
      if (request.weight_kg <= 0) {
        throw new Error(`Return weight for ${originalItem.name} must be positive.`);
      }
      const remaining = roundKg(originalItem.weight_kg - (alreadyReturned[request.id] || 0));
      if (request.weight_kg > remaining) {
        throw new Error(`Cannot return ${request.weight_kg}kg of ${originalItem.name}. Only ${remaining}kg remaining.`);
      }

      // Product may have been deleted since the sale - still record the
      // refund, just skip restoring stock for that item.
      const productRef = doc(db, "products", request.id);
      const productDoc = await transaction.get(productRef);
      if (productDoc.exists()) {
        productUpdates.push({ ref: productRef, newStock: roundKg(productDoc.data().stock_kg + request.weight_kg) });
      }

      const subtotal = Math.round(originalItem.billedPrice * request.weight_kg * 100) / 100;
      refundAmount += subtotal;
      newReturnedByItem[request.id] = roundKg((alreadyReturned[request.id] || 0) + request.weight_kg);

      returnItems.push({
        id: originalItem.id,
        name: originalItem.name,
        weight_kg: request.weight_kg,
        billedPrice: originalItem.billedPrice,
        subtotal,
        costPriceAtSale: originalItem.costPriceAtSale ?? null,
      });
    }

    if (returnItems.length === 0) {
      throw new Error("Select at least one item to return.");
    }

    // Reverses the sale's COGS recognition - puts the cost value back into
    // Inventory and takes it back out of COGS, since the goods are
    // physically back on the shelf. Missing cost price contributes ₹0, same
    // convention as the sale side (commitTransactionToFirestore) and
    // computeProfit().
    let cogsReversalAmount = 0;
    for (const item of returnItems) {
      if (item.costPriceAtSale != null && Number.isFinite(item.costPriceAtSale)) {
        cogsReversalAmount = roundRs(cogsReversalAmount + item.costPriceAtSale * item.weight_kg);
      }
    }

    // Credit-first refund split (Phase 6): a return against a transaction
    // that had a credit component reduces the customer's Udhaar before any
    // cash/GPay leaves the till, bounded by however much of THAT sale's
    // credit hasn't already been reversed by an earlier partial return
    // (creditReversed, tracked cumulatively on returnSummaries alongside
    // the existing returnedByItem map). Still read-phase only below - no
    // writes yet.
    const roundedRefund = roundRs(refundAmount);
    const originalCreditAmount = roundRs(originalPayment.creditAmount || 0);
    const creditRemaining = roundRs(Math.max(originalCreditAmount - creditAlreadyReversed, 0));
    creditReduction = roundRs(Math.min(roundedRefund, creditRemaining));
    cashOrGpayRefund = roundRs(roundedRefund - creditReduction);
    const newCreditReversed = roundRs(creditAlreadyReversed + creditReduction);

    let customerRef = null;
    let customerDoc = null;
    if (creditReduction > 0) {
      customerRef = doc(db, "customers", originalCustomer.id || originalCustomer.phoneNumber);
      customerDoc = await transaction.get(customerRef);
      if (!customerDoc.exists()) {
        throw new Error("Customer record not found - cannot reverse credit.");
      }
    }

    const voucherLines = buildReturnVoucherLines({
      refundAmount: roundedRefund,
      creditReduction,
      cashOrGpayRefund,
      originalPaymentMode: originalPayment.mode,
      cogsReversalAmount,
      systemAccounts,
    });
    const voucherDate = todayStr();
    const voucherContext = await readVoucherPostContext(transaction, { lines: voucherLines, voucherType: "journal", date: voucherDate });

    // ---- writes from here - every read above (existing + new) is done ----
    transaction.set(returnRef, {
      originalTransactionId,
      items: returnItems,
      refundAmount: roundedRefund,
      // How the refund was split (credit-first), plus who it was for -
      // stored so the Tally export can post it as a Credit Note without
      // re-deriving the split from every earlier return.
      creditReduction,
      cashOrGpayRefund,
      originalPaymentMode: originalPayment.mode || null,
      customer: {
        id: originalCustomer.id || originalCustomer.phoneNumber || null,
        name: originalCustomer.name || null,
        phoneNumber: originalCustomer.phoneNumber || null,
      },
      reason,
      createdAt: serverTimestamp(),
      processedBy,
    });
    transaction.set(summaryRef, { returnedByItem: newReturnedByItem, creditReversed: newCreditReversed }, { merge: true });

    for (const update of productUpdates) {
      transaction.update(update.ref, { stock_kg: update.newStock });
    }

    if (creditReduction > 0) {
      const currentBalance = customerDoc.data().balance || 0;
      transaction.set(customerRef, { balance: roundRs(currentBalance - creditReduction) }, { merge: true });
      const creditEntryRef = doc(collection(db, "customers", customerRef.id, "entries"));
      transaction.set(creditEntryRef, {
        type: "credit",
        amount: creditReduction,
        note: `Return refund against ${originalTransactionId}`,
        sourceReturnId: returnRef.id,
        createdAt: serverTimestamp(),
      });
    }

    writeVoucherPost(transaction, {
      lines: voucherLines,
      voucherType: "journal",
      date: voucherDate,
      narration: `Return against ${originalTransactionId}`,
      createdBy: processedBy,
      context: voucherContext,
    });
  });

  return { returnRef, creditReduction, cashOrGpayRefund };
}

// A sale is "fully" returned once every item's returned weight reaches its
// sold weight; "partially" once anything has come back but not everything.
function getReturnStatus(tx, returnInfo) {
  if (!returnInfo) return null;
  const items = tx.items || [];
  const totalSold = items.reduce((sum, item) => sum + (item.weight_kg || 0), 0);
  const totalReturned = items.reduce(
    (sum, item) => sum + Math.min(returnInfo.itemsReturned[item.id] || 0, item.weight_kg || 0),
    0
  );
  if (totalReturned <= 0) return null;
  return totalReturned >= totalSold - 0.0005 ? "full" : "partial";
}

// Sales History only subscribes to a recent window, not the whole
// collection - a live listener on every sale ever made grows in reads and
// load time with every sale. "Show older" widens it a step at a time;
// null = everything.
const HISTORY_WINDOWS_DAYS = [30, 90, 365, null];

export default function TransactionsPage() {
  const { user, isOwner } = useAuth();
  // Cashiers see sales and revenue, but not cost/profit, and can't refund
  // (returns are owner-only in firestore.rules too).
  const showProfit = isOwner;
  const canReturn = isOwner;
  const [transactions, setTransactions] = useState([]);
  const [returns, setReturns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [lookupCustomer, setLookupCustomer] = useState(null);
  const [showCustomerLookup, setShowCustomerLookup] = useState(false);
  const [returnTransaction, setReturnTransaction] = useState(null);
  const [isOnline, setIsOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [windowIndex, setWindowIndex] = useState(0);
  const windowDays = HISTORY_WINDOWS_DAYS[windowIndex];

  // Real-time listener instead of a one-shot fetch: Firestore serves the
  // cached snapshot instantly on (re)subscribe, so switching tabs and back
  // doesn't cause a visible reload, and it only pushes updates when sales
  // history actually changes in the DB.
  useEffect(() => {
    const since = windowDays == null ? null : Timestamp.fromDate(getDayStart(windowDays - 1));
    const q = since
      ? query(collection(db, "transactions"), where("createdAt", ">=", since), orderBy("createdAt", "desc"))
      : query(collection(db, "transactions"), orderBy("createdAt", "desc"));
    const unsubscribe = onSnapshot(
      q,
      (querySnapshot) => {
        const transactionsList = querySnapshot.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
        }));
        setTransactions(transactionsList);
        setLoading(false);
      },
      (error) => {
        console.error("Error fetching transactions: ", error);
        setLoading(false);
      }
    );
    return () => unsubscribe();
  }, [windowDays]);

  // Same window - a return is always processed after its sale, so every
  // return against a sale in the window is in it too.
  useEffect(() => {
    const since = windowDays == null ? null : Timestamp.fromDate(getDayStart(windowDays - 1));
    const unsubscribe = onSnapshot(
      since ? query(collection(db, "returns"), where("createdAt", ">=", since)) : collection(db, "returns"),
      (querySnapshot) => {
        setReturns(querySnapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
      },
      (error) => {
        console.error("Error fetching returns: ", error);
      }
    );
    return () => unsubscribe();
  }, [windowDays]);

  useEffect(() => {
    function handleOnline() {
      setIsOnline(true);
    }
    function handleOffline() {
      setIsOnline(false);
    }
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  const returnsByTransaction = useMemo(() => {
    const map = {};
    for (const ret of returns) {
      const key = ret.originalTransactionId;
      if (!map[key]) map[key] = { refundAmount: 0, itemsReturned: {} };
      map[key].refundAmount += ret.refundAmount || 0;
      for (const item of ret.items || []) {
        map[key].itemsReturned[item.id] = roundKg((map[key].itemsReturned[item.id] || 0) + (item.weight_kg || 0));
      }
    }
    return map;
  }, [returns]);

  const filteredTransactions = transactions.filter((tx) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    const name = tx.customer?.name?.toLowerCase() || "";
    const phone = tx.customer?.phoneNumber?.toLowerCase() || "";
    return name.includes(q) || phone.includes(q);
  });

  // "Today" is the cashier's local day, matching how dates are already
  // displayed in the table below (toLocaleString, no timezone conversion).
  const todayStats = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startSeconds = startOfToday.getTime() / 1000;
    const todays = transactions.filter((tx) => (tx.createdAt?.seconds || 0) >= startSeconds);
    const todaysReturns = returns.filter((ret) => (ret.createdAt?.seconds || 0) >= startSeconds);

    // Items without a costPriceAtSale snapshot (sold before this feature
    // existed, or the product never had a cost price set) are treated as
    // ₹0 cost rather than dropped, so the profit figure still includes
    // their revenue - missingCostCount surfaces that the total is an
    // overestimate rather than silently presenting it as exact.
    const sales = computeProfit(todays);

    // Returns are netted out by the day they were *processed*, not the day
    // of the original sale - the refund actually leaves the till today.
    const returnedRevenue = todaysReturns.reduce((sum, ret) => sum + (ret.refundAmount || 0), 0);
    const returned = computeProfit(todaysReturns);

    return {
      count: todays.length,
      revenue: todays.reduce((sum, tx) => sum + (tx.grandTotal || 0), 0) - returnedRevenue,
      profit: sales.profit - returned.profit,
      missingCostCount: sales.missingCostCount,
    };
  }, [transactions, returns]);

  const openCustomerLookup = (customer) => {
    if (!customer?.phoneNumber) return;
    setLookupCustomer({
      id: customer.id || customer.phoneNumber,
      name: customer.name,
      phoneNumber: customer.phoneNumber,
    });
    setShowCustomerLookup(true);
  };

  const handleProcessReturn = async ({ originalTransactionId, itemsToReturn, reason }) => {
    return commitReturnToFirestore({
      originalTransactionId,
      itemsToReturn,
      reason,
      processedBy: { uid: user?.uid || null, email: user?.email || null },
    });
  };

  return (
    <main className="p-6 md:p-8 h-full flex flex-col w-full bg-cream-50 dark:bg-cream-950 min-h-screen transition-colors duration-300">
      <PageHeader
        title="Sales History"
        subtitle="Review all completed transactions"
        className="flex-shrink-0"
        actions={
          !isOnline && (
            <Badge variant="neutral" dot>
              Offline - returns unavailable
            </Badge>
          )
        }
      />

      <div className={`mb-4 flex-shrink-0 grid grid-cols-1 ${showProfit ? "sm:grid-cols-3" : "sm:grid-cols-2"} gap-px rounded-xl bg-warmgray-200 dark:bg-warmgray-700 overflow-hidden`}>
        <div className="bg-warmgray-50 dark:bg-warmgray-800/50 px-5 py-5">
          <p className="text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400">Today&apos;s Revenue</p>
          {loading ? (
            <Skeleton className="h-8 w-24 mt-1.5" />
          ) : (
            <p className="text-2xl font-black text-clay-600 dark:text-clay-400 mt-1.5">₹{formatINR(todayStats.revenue)}</p>
          )}
        </div>
        <div className="bg-warmgray-50 dark:bg-warmgray-800/50 px-5 py-5">
          <p className="text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400">Today&apos;s Transactions</p>
          {loading ? (
            <Skeleton className="h-8 w-12 mt-1.5" />
          ) : (
            <p className="text-2xl font-black text-ink-900 dark:text-ink-50 mt-1.5">{todayStats.count}</p>
          )}
        </div>
        {showProfit && (
        <div className="bg-warmgray-50 dark:bg-warmgray-800/50 px-5 py-5">
          <p className="text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400">Today&apos;s Profit</p>
          {loading ? (
            <Skeleton className="h-8 w-24 mt-1.5" />
          ) : (
            <p className="text-2xl font-black text-sage-600 dark:text-sage-400 mt-1.5">₹{formatINR(todayStats.profit)}</p>
          )}
          {!loading && todayStats.missingCostCount > 0 && (
            <p className="text-[10px] font-semibold text-rust-600 dark:text-rust-400 mt-1">
              {todayStats.missingCostCount} item{todayStats.missingCostCount === 1 ? "" : "s"} missing cost price - profit may be overstated
            </p>
          )}
        </div>
        )}
      </div>

      <div className="mb-4 flex-shrink-0">
        <Input
          type="text"
          size="lg"
          className="w-full max-w-md font-medium"
          placeholder="Search by customer name or phone number..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
      </div>

      <Card padding="p-0" className="overflow-hidden flex-shrink-0">
        <div className="hidden md:block">
          <Table variant="comfortable">
            <THead>
              <Th>Date</Th>
              <Th>Customer</Th>
              <Th>Total Items</Th>
              <Th>Price Mode</Th>
              <Th align="right">Total Amount</Th>
              {showProfit && <Th align="right">Profit/Loss</Th>}
              <Th>Status</Th>
              {canReturn && <Th align="right">Actions</Th>}
            </THead>
            <tbody>
              {loading ? (
                Array.from({ length: SKELETON_ROWS }).map((_, i) => (
                  <Tr key={i}>
                    <Td><Skeleton className="h-4 w-28" /></Td>
                    <Td><Skeleton className="h-4 w-32" /></Td>
                    <Td><Skeleton className="h-4 w-10" /></Td>
                    <Td><Skeleton className="h-5 w-16 rounded-full" /></Td>
                    <Td align="right"><Skeleton className="h-4 w-16 ml-auto" /></Td>
                    {showProfit && <Td align="right"><Skeleton className="h-4 w-16 ml-auto" /></Td>}
                    <Td><Skeleton className="h-5 w-20 rounded-full" /></Td>
                    {canReturn && <Td align="right"><Skeleton className="h-8 w-20 ml-auto rounded-lg" /></Td>}
                  </Tr>
                ))
              ) : filteredTransactions.length === 0 ? (
                <tr>
                  <td colSpan={6 + (showProfit ? 1 : 0) + (canReturn ? 1 : 0)} className="text-left px-6 py-10 text-warmgray-500 dark:text-warmgray-400">
                    {searchQuery ? "No matching transactions found." : "No transactions found."}
                  </td>
                </tr>
              ) : (
                filteredTransactions.map((tx) => {
                  const returnInfo = returnsByTransaction[tx.id];
                  const returnStatus = getReturnStatus(tx, returnInfo);
                  // Always from each item's costPriceAtSale snapshot (frozen onto
                  // the transaction when it was checked out) - never the
                  // product's current cost_price_per_kg, which may have since
                  // changed and would misrepresent what this specific sale
                  // actually earned.
                  const { profit: txProfit, missingCostCount: txMissingCost } = computeProfit([tx]);
                  const isLoss = txProfit < 0;
                  return (
                    <Tr key={tx.id}>
                      <Td className="font-medium text-ink-900 dark:text-ink-50">
                        {formatDateTime(tx.createdAt)}
                      </Td>
                      <Td>
                        {tx.customer?.phoneNumber ? (
                          <button
                            onClick={() => openCustomerLookup(tx.customer)}
                            className="text-left hover:underline"
                          >
                            <p className="font-medium text-ink-900 dark:text-ink-50">{tx.customer?.name || "N/A"}</p>
                            <p className="text-xs text-warmgray-400">{tx.customer?.phoneNumber}</p>
                          </button>
                        ) : (
                          <p className="font-medium text-ink-900 dark:text-ink-50">N/A</p>
                        )}
                      </Td>
                      <Td>{tx.items.length}</Td>
                      <Td>
                        <Badge variant={tx.priceType === "retail" ? "success" : "info"} size="sm">
                          {tx.priceType}
                        </Badge>
                      </Td>
                      <Td align="right" className="font-bold text-ink-900 dark:text-ink-50">
                        ₹{formatINR(tx.grandTotal)}
                      </Td>
                      {showProfit && (
                      <Td
                        align="right"
                        className={`font-bold ${isLoss ? "text-rust-600 dark:text-rust-400" : "text-sage-600 dark:text-sage-400"}`}
                        title={txMissingCost > 0 ? `${txMissingCost} item${txMissingCost === 1 ? "" : "s"} missing a cost price at sale time - this figure may be overstated` : undefined}
                      >
                        {isLoss ? "−" : "+"}₹{formatINR(Math.abs(txProfit))}
                        {txMissingCost > 0 && "*"}
                      </Td>
                      )}
                      <Td>
                        {returnStatus === "full" && (
                          <Badge variant="danger" size="sm">Fully Returned</Badge>
                        )}
                        {returnStatus === "partial" && (
                          <Badge variant="warning" size="sm">Partially Returned</Badge>
                        )}
                      </Td>
                      {canReturn && (
                      <Td align="right">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setReturnTransaction(tx)}
                          disabled={returnStatus === "full"}
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Return
                        </Button>
                      </Td>
                      )}
                    </Tr>
                  );
                })
              )}
            </tbody>
          </Table>
        </div>

        <div className="md:hidden">
          {loading ? (
            <div className="divide-y divide-warmgray-100 dark:divide-warmgray-700">
              {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
                <div key={i} className="px-6 py-4 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-4 w-16" />
                  </div>
                  <Skeleton className="h-8 w-24 rounded-lg" />
                </div>
              ))}
            </div>
          ) : filteredTransactions.length === 0 ? (
            <div className="px-6 py-10 text-warmgray-500 dark:text-warmgray-400">
              {searchQuery ? "No matching transactions found." : "No transactions found."}
            </div>
          ) : (
            <div className="divide-y divide-warmgray-100 dark:divide-warmgray-700">
              {filteredTransactions.map((tx) => {
                const returnInfo = returnsByTransaction[tx.id];
                const returnStatus = getReturnStatus(tx, returnInfo);
                const { profit: txProfit, missingCostCount: txMissingCost } = computeProfit([tx]);
                const isLoss = txProfit < 0;
                return (
                  <div key={tx.id} className="px-6 py-4">
                    <div className="flex items-start justify-between gap-3">
                      {tx.customer?.phoneNumber ? (
                        <button onClick={() => openCustomerLookup(tx.customer)} className="text-left min-w-0">
                          <p className="font-medium text-ink-900 dark:text-ink-50 truncate hover:underline">{tx.customer?.name || "N/A"}</p>
                          <p className="text-xs text-warmgray-400">{tx.customer?.phoneNumber}</p>
                        </button>
                      ) : (
                        <p className="font-medium text-ink-900 dark:text-ink-50">N/A</p>
                      )}
                      <div className="text-right flex-shrink-0">
                        <p className="font-bold text-ink-900 dark:text-ink-50">₹{formatINR(tx.grandTotal)}</p>
                        {showProfit && (
                        <p
                          className={`text-xs font-semibold ${isLoss ? "text-rust-600 dark:text-rust-400" : "text-sage-600 dark:text-sage-400"}`}
                          title={txMissingCost > 0 ? `${txMissingCost} item${txMissingCost === 1 ? "" : "s"} missing a cost price at sale time - this figure may be overstated` : undefined}
                        >
                          {isLoss ? "−" : "+"}₹{formatINR(Math.abs(txProfit))}
                          {txMissingCost > 0 && "*"}
                        </p>
                        )}
                      </div>
                    </div>

                    <p className="text-xs text-warmgray-400 mt-1">{formatDateTime(tx.createdAt)}</p>

                    <div className="flex items-center gap-2 mt-2.5 flex-wrap">
                      <Badge variant={tx.priceType === "retail" ? "success" : "info"} size="sm">
                        {tx.priceType}
                      </Badge>
                      <Badge variant="neutral" size="sm">{tx.items.length} item{tx.items.length === 1 ? "" : "s"}</Badge>
                      {returnStatus === "full" && <Badge variant="danger" size="sm">Fully Returned</Badge>}
                      {returnStatus === "partial" && <Badge variant="warning" size="sm">Partially Returned</Badge>}
                    </div>

                    {canReturn && (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="mt-3 w-full"
                      onClick={() => setReturnTransaction(tx)}
                      disabled={returnStatus === "full"}
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Return
                    </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      <div className="flex items-center justify-between gap-3 mt-4 text-sm text-warmgray-500 dark:text-warmgray-400">
        <span>{windowDays == null ? "Showing all sales." : `Showing sales from the last ${windowDays} days.`}</span>
        {windowIndex < HISTORY_WINDOWS_DAYS.length - 1 && (
          <Button variant="secondary" size="sm" onClick={() => setWindowIndex((i) => i + 1)} disabled={loading}>
            {HISTORY_WINDOWS_DAYS[windowIndex + 1] == null ? "Show all" : `Show last ${HISTORY_WINDOWS_DAYS[windowIndex + 1]} days`}
          </Button>
        )}
      </div>

      <CustomerLookupModal
        key={lookupCustomer?.id || "lookup-none"}
        isOpen={showCustomerLookup}
        initialCustomer={lookupCustomer}
        onClose={() => setShowCustomerLookup(false)}
      />

      <ReturnModal
        key={returnTransaction?.id || "return-none"}
        isOpen={!!returnTransaction}
        transaction={returnTransaction}
        returnedByItem={returnTransaction ? returnsByTransaction[returnTransaction.id]?.itemsReturned || {} : {}}
        isOnline={isOnline}
        onClose={() => setReturnTransaction(null)}
        onProcessReturn={handleProcessReturn}
      />
    </main>
  );
}
