"use client";
import { useEffect, useState } from "react";
import { collection, onSnapshot, orderBy, query } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { formatINR } from "@/lib/format";
import CustomerLookupModal from "@/components/CustomerLookupModal";
import SupplierLookupModal from "@/components/SupplierLookupModal";
import StockEntryForm from "@/components/StockEntryForm";
import StockEntriesList from "@/components/StockEntriesList";
import PayablesOverviewCharts from "@/components/PayablesOverviewCharts";
import PageHeader from "@/components/ui/PageHeader";
import Card from "@/components/ui/Card";
import Skeleton from "@/components/ui/Skeleton";
import ToggleGroup from "@/components/ui/ToggleGroup";
import { Table, THead, Th, Tr, Td } from "@/components/ui/Table";
import { Wallet } from "@/components/ui/icons";

const SKELETON_ROWS = 6;
const TAB_OPTIONS = [
  { value: "overview", label: "Overview" },
  { value: "payables", label: "Bought" },
  { value: "receivables", label: "Sold" },
];

// One cell of the divided-grid summary strip - same shape already used by
// the Owner Dashboard's top stat row (grid-cols-N gap-px bg-warmgray-200
// wrapper, bg-warmgray-50 px-5 py-5 cells), colocated here rather than
// shared since it's a small enough shape to duplicate across the two pages
// (dashboard/page.js's stat cells aren't extracted either).
function StatTile({ label, value, loading, valueClassName = "text-ink-900 dark:text-ink-50", skeletonWidth = "w-24" }) {
  return (
    <div className="bg-warmgray-50 dark:bg-warmgray-800/50 px-5 py-5">
      <p className="text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400">{label}</p>
      {loading ? (
        <Skeleton className={`h-8 ${skeletonWidth} mt-1.5`} />
      ) : (
        <p className={`text-2xl font-black mt-1.5 ${valueClassName}`}>{value}</p>
      )}
    </div>
  );
}

// The Card+Table list block, shared by the standalone Receivables/Payables
// tabs and (twice, side by side) by the Unified tab - one implementation
// instead of the same table duplicated per tab.
// Each row carries a thin share-of-total bar under the name, so the few
// parties holding most of the balance stand out without reading every figure.
function LedgerList({ title, columnLabel, rows, loading, emptyMessage, onRowClick, getSubtext }) {
  const total = rows.reduce((sum, row) => sum + (row.balance || 0), 0);
  return (
    <Card padding="p-0" className="overflow-hidden flex-shrink-0">
      <div className="px-6 py-4 border-b border-warmgray-100 dark:border-warmgray-700 flex items-center gap-2">
        <Wallet className="w-4 h-4 text-warmgray-400" />
        <h2 className="text-sm font-bold text-ink-900 dark:text-ink-50 tracking-wide uppercase">{title}</h2>
      </div>
      <Table variant="comfortable">
        <THead>
          <Th>{columnLabel}</Th>
          <Th align="right">Balance Owed</Th>
        </THead>
        <tbody>
          {loading ? (
            Array.from({ length: SKELETON_ROWS }).map((_, i) => (
              <Tr key={i}>
                <Td><Skeleton className="h-4 w-32" /></Td>
                <Td align="right"><Skeleton className="h-4 w-16 ml-auto" /></Td>
              </Tr>
            ))
          ) : rows.length === 0 ? (
            <tr>
              <td colSpan="2" className="text-left px-6 py-10 text-warmgray-500 dark:text-warmgray-400">
                {emptyMessage}
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <Tr key={row.id} onClick={() => onRowClick(row)} className="cursor-pointer">
                <Td>
                  <p className="font-medium text-ink-900 dark:text-ink-50">{row.name}</p>
                  {getSubtext(row) && <p className="text-xs text-warmgray-400">{getSubtext(row)}</p>}
                  {total > 0 && (
                    <div className="mt-1.5 flex items-center gap-2" aria-label={`${(((row.balance || 0) / total) * 100).toFixed(0)}% of total`}>
                      <div className="h-1 flex-1 max-w-40 rounded-full bg-warmgray-100 dark:bg-warmgray-800 overflow-hidden">
                        <div className="h-full rounded-full bg-clay-400 dark:bg-clay-500" style={{ width: `${((row.balance || 0) / total) * 100}%` }} />
                      </div>
                      <span className="text-[10px] font-semibold text-warmgray-400 tabular-nums">{(((row.balance || 0) / total) * 100).toFixed(0)}%</span>
                    </div>
                  )}
                </Td>
                <Td align="right" className="font-bold text-rust-600 dark:text-rust-400">
                  ₹{formatINR(row.balance)}
                </Td>
              </Tr>
            ))
          )}
        </tbody>
      </Table>
    </Card>
  );
}

// Bought & Sold (formerly Payables & Receivables, and before that Tally;
// /payables-receivables and /tally both redirect here).
// Payables = the shop buying on account (suppliers it owes);
// Receivables = the shop selling on account (customers who owe it).
// Each side has its own "+ Add" form (party, invoice, products, payment and
// stock status - the Stock Entry form locked to that direction), its
// running balances, and its entries; Overview shows both and the net.
export default function PayablesReceivablesPage() {
  const [activeTab, setActiveTab] = useState("overview");
  const [showAddForm, setShowAddForm] = useState(false);

  const [customers, setCustomers] = useState([]);
  const [loadingCustomers, setLoadingCustomers] = useState(true);
  const [lookupCustomer, setLookupCustomer] = useState(null);
  const [showCustomerLookup, setShowCustomerLookup] = useState(false);

  const [suppliers, setSuppliers] = useState([]);
  const [loadingSuppliers, setLoadingSuppliers] = useState(true);
  const [lookupSupplier, setLookupSupplier] = useState(null);
  const [showSupplierLookup, setShowSupplierLookup] = useState(false);

  const [stockEntries, setStockEntries] = useState([]);
  const [loadingStockEntries, setLoadingStockEntries] = useState(true);

  // Real-time listeners instead of one-shot fetches, matching every other
  // page - Firestore serves the cached snapshot instantly on (re)subscribe.
  useEffect(() => {
    const unsubscribe = onSnapshot(
      collection(db, "customers"),
      (snapshot) => {
        setCustomers(snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
        setLoadingCustomers(false);
      },
      (error) => {
        console.error("Error fetching customers: ", error);
        setLoadingCustomers(false);
      }
    );
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    const unsubscribe = onSnapshot(
      collection(db, "suppliers"),
      (snapshot) => {
        setSuppliers(snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
        setLoadingSuppliers(false);
      },
      (error) => {
        console.error("Error fetching suppliers: ", error);
        setLoadingSuppliers(false);
      }
    );
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    const unsubscribe = onSnapshot(
      query(collection(db, "stockEntries"), orderBy("createdAt", "desc")),
      (snapshot) => {
        setStockEntries(snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
        setLoadingStockEntries(false);
      },
      (error) => {
        console.error("Error fetching stock entries: ", error);
        setLoadingStockEntries(false);
      }
    );
    return () => unsubscribe();
  }, []);

  // Single source of truth for both the summary tiles and the list rows -
  // Overview reuses these same arrays/sums rather than recomputing them, so
  // there's no way for the strip and the lists below it to disagree.
  const receivables = customers
    .filter((customer) => (customer.balance || 0) > 0)
    .sort((a, b) => (b.balance || 0) - (a.balance || 0));
  const totalReceivable = receivables.reduce((sum, customer) => sum + (customer.balance || 0), 0);

  const payables = suppliers
    .filter((supplier) => (supplier.balance || 0) > 0)
    .sort((a, b) => (b.balance || 0) - (a.balance || 0));
  const totalPayable = payables.reduce((sum, supplier) => sum + (supplier.balance || 0), 0);

  // Positive = the shop is net owed money overall; negative = the shop net
  // owes more than it's owed. Purely derived, no new Firestore field.
  const netPosition = totalReceivable - totalPayable;

  const openCustomerLookup = (customer) => {
    setLookupCustomer({
      id: customer.phoneNumber,
      name: customer.name,
      phoneNumber: customer.phoneNumber,
      balance: customer.balance,
    });
    setShowCustomerLookup(true);
  };

  // Suppliers are created from "+ Add Payable" (typing a new name there
  // creates one), so this only ever opens an existing supplier's ledger.
  const openSupplierLookup = (supplier) => {
    setLookupSupplier({ id: supplier.id, name: supplier.name, phone: supplier.phone, notes: supplier.notes, balance: supplier.balance });
    setShowSupplierLookup(true);
  };

  const isOverview = activeTab === "overview";
  const isPayables = activeTab === "payables";
  const isReceivables = activeTab === "receivables";
  const switchTab = (tab) => {
    setActiveTab(tab);
    setShowAddForm(false);
  };

  // Payables = the shop buying on credit (stock in, we owe the supplier);
  // Receivables = the shop selling on credit (stock out, the customer owes us).
  const side = isPayables
    ? {
        direction: "in",
        addLabel: "+ New Purchase",
        formTitle: "New purchase - buying from a supplier",
        totalLabel: "You Owe Suppliers",
        total: totalPayable,
        countLabel: "Suppliers Owed",
        rows: payables,
        loading: loadingSuppliers,
        listTitle: "Supplier Balances",
        columnLabel: "Supplier",
        emptyMessage: "No outstanding dues - all suppliers are settled up.",
        onRowClick: openSupplierLookup,
        getSubtext: (supplier) => supplier.phone,
        entriesTitle: "Purchases",
        entriesEmpty: "No purchases recorded yet.",
      }
    : {
        direction: "out",
        addLabel: "+ New Sale",
        formTitle: "New sale - selling to a customer",
        totalLabel: "Customers Owe You",
        total: totalReceivable,
        countLabel: "Customers Owing",
        rows: receivables,
        loading: loadingCustomers,
        listTitle: "Customer Balances",
        columnLabel: "Customer",
        emptyMessage: "No outstanding balances - everyone's settled up.",
        onRowClick: openCustomerLookup,
        getSubtext: (customer) => customer.phoneNumber,
        entriesTitle: "Sales",
        entriesEmpty: "No sales recorded yet.",
      };

  const subtitle = isOverview
    ? "What you owe and what you're owed, at a glance"
    : isPayables
    ? "Stock bought from suppliers, and what you still owe them"
    : "Stock sold to customers, and what they still owe you";

  return (
    <main className="p-6 md:p-8 h-full flex flex-col w-full bg-cream-50 dark:bg-cream-950 min-h-screen transition-colors duration-300">
      <PageHeader
        title="Bought & Sold"
        subtitle={subtitle}
        className="flex-shrink-0"
        actions={
          // The add button sits LEFT of the tabs so the tabs stay pinned to
          // the right edge - showing/hiding the button (Overview has none)
          // or its label changing to "Close" never shifts them.
          <div className="flex items-center justify-end gap-3 flex-wrap">
            {!isOverview && (
              <button
                onClick={() => setShowAddForm((open) => !open)}
                className="text-xs font-bold px-3 py-2 rounded-lg text-white bg-clay-500 hover:bg-clay-600 transition-colors whitespace-nowrap"
              >
                {showAddForm ? "Close" : side.addLabel}
              </button>
            )}
            <ToggleGroup options={TAB_OPTIONS} value={activeTab} onChange={switchTab} />
          </div>
        }
      />

      {isOverview ? (
        <>
          <div className="mb-6 flex-shrink-0 grid grid-cols-1 sm:grid-cols-3 gap-px rounded-xl bg-warmgray-200 dark:bg-warmgray-700 overflow-hidden">
            <StatTile label="Customers Owe You" value={`₹${formatINR(totalReceivable)}`} loading={loadingCustomers} valueClassName="text-rust-600 dark:text-rust-400" />
            <StatTile label="You Owe Suppliers" value={`₹${formatINR(totalPayable)}`} loading={loadingSuppliers} valueClassName="text-rust-600 dark:text-rust-400" />
            <StatTile
              label="Net Position"
              value={`${netPosition < 0 ? "−" : ""}₹${formatINR(Math.abs(netPosition))}`}
              loading={loadingCustomers || loadingSuppliers}
              valueClassName={netPosition >= 0 ? "text-sage-600 dark:text-sage-400" : "text-rust-600 dark:text-rust-400"}
            />
          </div>

          <PayablesOverviewCharts
            stockEntries={stockEntries}
            loadingStockEntries={loadingStockEntries}
            totalReceivable={totalReceivable}
            totalPayable={totalPayable}
            loadingBalances={loadingCustomers || loadingSuppliers}
          />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <LedgerList
              title="Suppliers You Owe"
              columnLabel="Supplier"
              rows={payables}
              loading={loadingSuppliers}
              emptyMessage="No outstanding dues - all suppliers are settled up."
              onRowClick={openSupplierLookup}
              getSubtext={(supplier) => supplier.phone}
            />
            <LedgerList
              title="Customers Who Owe You"
              columnLabel="Customer"
              rows={receivables}
              loading={loadingCustomers}
              emptyMessage="No outstanding balances - everyone's settled up."
              onRowClick={openCustomerLookup}
              getSubtext={(customer) => customer.phoneNumber}
            />
          </div>
        </>
      ) : (
        <div className="space-y-6">
          <div className="flex-shrink-0 grid grid-cols-2 gap-px rounded-xl bg-warmgray-200 dark:bg-warmgray-700 overflow-hidden max-w-md">
            <StatTile label={side.totalLabel} value={`₹${formatINR(side.total)}`} loading={side.loading} valueClassName="text-rust-600 dark:text-rust-400" />
            <StatTile label={side.countLabel} value={side.rows.length} loading={side.loading} skeletonWidth="w-12" />
          </div>

          {showAddForm && (
            <Card padding="p-6">
              <h2 className="text-sm font-bold text-ink-900 dark:text-ink-50 tracking-wide uppercase mb-4">{side.formTitle}</h2>
              {/* key: a fresh form per side, so switching tabs never carries half-typed values across */}
              <StockEntryForm key={side.direction} customers={customers} suppliers={suppliers} fixedDirection={side.direction} />
            </Card>
          )}

          <LedgerList
            title={side.listTitle}
            columnLabel={side.columnLabel}
            rows={side.rows}
            loading={side.loading}
            emptyMessage={side.emptyMessage}
            onRowClick={side.onRowClick}
            getSubtext={side.getSubtext}
          />

          <StockEntriesList
            title={side.entriesTitle}
            emptyMessage={side.entriesEmpty}
            entries={stockEntries.filter((entry) => entry.direction === side.direction)}
            loading={loadingStockEntries}
          />
        </div>
      )}

      <CustomerLookupModal
        key={`customer-${lookupCustomer?.id || "none"}`}
        isOpen={showCustomerLookup}
        initialCustomer={lookupCustomer}
        onClose={() => setShowCustomerLookup(false)}
      />

      <SupplierLookupModal
        key={`supplier-${lookupSupplier?.id || "none"}`}
        isOpen={showSupplierLookup}
        initialSupplier={lookupSupplier}
        onClose={() => setShowSupplierLookup(false)}
      />
    </main>
  );
}
