"use client";

import { useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import { formatINR, formatDate } from "@/lib/format";
import { markStockEntryPaymentDone, markStockEntryStockDone } from "@/lib/stockEntries";
import Card from "@/components/ui/Card";
import Badge from "@/components/ui/Badge";
import Select from "@/components/ui/Select";
import Skeleton from "@/components/ui/Skeleton";
import { Table, THead, Th, Tr, Td } from "@/components/ui/Table";

const SKELETON_ROWS = 4;

// One row's own busy/payment-mode state, kept local rather than lifted to
// the list - every row acts independently (marking one entry paid must
// never disable the button on another row while its own request is in
// flight), same reasoning as VoucherForm's per-submit isolation.
function EntryRow({ entry }) {
  const { user } = useAuth();
  const [paymentMode, setPaymentMode] = useState("cash");
  const [busy, setBusy] = useState(false);
  // Two separate error slots (not one) since Mark Paid and Mark
  // Received/Delivered are independent actions on the same row - each
  // renders inline under its own button, never as a shared full-row
  // message (a <td colSpan> inside a <tr> that already has one cell per
  // column would overflow the table's own column count).
  const [paymentError, setPaymentError] = useState("");
  const [stockError, setStockError] = useState("");

  const isIn = entry.direction === "in";
  const hasItems = (entry.items || []).length > 0;
  const stockVerb = isIn ? "Received" : "Delivered";
  const createdBy = { uid: user?.uid || null, email: user?.email || null };

  const handleMarkPaid = async () => {
    setBusy(true);
    setPaymentError("");
    try {
      await markStockEntryPaymentDone({ entryId: entry.id, paymentMode: isIn ? paymentMode : undefined, createdBy });
    } catch (err) {
      console.error("Failed to mark paid: ", err);
      setPaymentError(err.message || "Failed - try again.");
    } finally {
      setBusy(false);
    }
  };

  const handleMarkStockDone = async () => {
    setBusy(true);
    setStockError("");
    try {
      await markStockEntryStockDone({ entryId: entry.id, createdBy });
    } catch (err) {
      console.error("Failed to mark stock done: ", err);
      setStockError(err.message || "Failed - try again.");
    } finally {
      setBusy(false);
    }
  };

  const itemsSummary = hasItems
    ? entry.items.map((it) => `${it.productName} (${it.weightKg}kg)`).join(", ")
    : "—";

  return (
    <Tr>
      <Td className="whitespace-nowrap">{formatDate(entry.createdAt)}</Td>
      <Td>
        <p className="font-medium text-ink-900 dark:text-ink-50">
          {entry.partyName}
          {entry.invoiceNumber && <span className="text-warmgray-400 font-normal"> · {entry.invoiceNumber}</span>}
        </p>
        <p className="text-xs text-warmgray-400 max-w-xs truncate">{itemsSummary}</p>
      </Td>
      <Td>
        <Badge variant={isIn ? "warning" : "success"} size="sm">
          {isIn ? "Payable" : "Receivable"}
        </Badge>
      </Td>
      <Td align="right" className="font-bold text-ink-900 dark:text-ink-50">
        ₹{formatINR(entry.amount)}
      </Td>
      <Td>
        <div className="flex items-center gap-2">
          <Badge variant={entry.paymentStatus === "done" ? "success" : "warning"} size="sm">
            {entry.paymentStatus === "done" ? "Paid" : "Pending"}
          </Badge>
          {entry.paymentStatus === "pending" && (
            <div className="flex items-center gap-1.5">
              {isIn && (
                <Select size="sm" className="w-24" value={paymentMode} onChange={(e) => setPaymentMode(e.target.value)} disabled={busy}>
                  <option value="cash">Cash</option>
                  <option value="gpay">UPI/GPay</option>
                </Select>
              )}
              <button
                onClick={handleMarkPaid}
                disabled={busy}
                className="text-xs font-bold text-clay-600 dark:text-clay-400 hover:underline disabled:opacity-50 whitespace-nowrap"
              >
                Mark Paid
              </button>
            </div>
          )}
        </div>
        {entry.paymentStatus === "done" && entry.paidAmount != null && entry.paidAmount < entry.amount && (
          <p className="text-[11px] text-warmgray-400 mt-1">
            ₹{formatINR(entry.paidAmount)} paid here, rest already settled in Khata
          </p>
        )}
        {paymentError && <p className="text-xs font-semibold text-rust-600 dark:text-rust-400 mt-1">{paymentError}</p>}
      </Td>
      <Td>
        {!hasItems ? (
          <span className="text-xs text-warmgray-400">N/A</span>
        ) : (
          <div className="flex items-center gap-2">
            <Badge variant={entry.stockStatus === "done" ? "success" : "warning"} size="sm">
              {entry.stockStatus === "done" ? stockVerb : "Pending"}
            </Badge>
            {entry.stockStatus === "pending" && (
              <button
                onClick={handleMarkStockDone}
                disabled={busy}
                className="text-xs font-bold text-clay-600 dark:text-clay-400 hover:underline disabled:opacity-50 whitespace-nowrap"
              >
                Mark {stockVerb}
              </button>
            )}
          </div>
        )}
        {stockError && <p className="text-xs font-semibold text-rust-600 dark:text-rust-400 mt-1">{stockError}</p>}
      </Td>
    </Tr>
  );
}

export default function StockEntriesList({ entries, loading, title = "Stock Entries", emptyMessage = "No stock entries yet." }) {
  return (
    <Card padding="p-0" className="overflow-hidden">
      <div className="px-6 py-4 border-b border-warmgray-100 dark:border-warmgray-700">
        <h2 className="text-sm font-bold text-ink-900 dark:text-ink-50 tracking-wide uppercase">{title}</h2>
      </div>
      <Table variant="comfortable">
        <THead>
          <Th>Date</Th>
          <Th>Party / Items</Th>
          <Th>Type</Th>
          <Th align="right">Amount</Th>
          <Th>Payment</Th>
          <Th>Stock</Th>
        </THead>
        <tbody>
          {loading ? (
            Array.from({ length: SKELETON_ROWS }).map((_, i) => (
              <Tr key={i}>
                <Td colSpan="6">
                  <Skeleton className="h-4 w-full" />
                </Td>
              </Tr>
            ))
          ) : entries.length === 0 ? (
            <tr>
              <td colSpan="6" className="text-left px-6 py-10 text-warmgray-500 dark:text-warmgray-400">
                {emptyMessage}
              </td>
            </tr>
          ) : (
            entries.map((entry) => <EntryRow key={entry.id} entry={entry} />)
          )}
        </tbody>
      </Table>
    </Card>
  );
}
