"use client";

import { useEffect, useMemo, useState } from "react";
import { addDoc, collection, onSnapshot, serverTimestamp } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/components/AuthProvider";
import { formatINR, roundRs } from "@/lib/format";
import { createStockEntry } from "@/lib/stockEntries";
import ToggleGroup from "@/components/ui/ToggleGroup";
import Select from "@/components/ui/Select";
import Input from "@/components/ui/Input";
import Button from "@/components/ui/Button";
import { Plus, Trash2 } from "@/components/ui/icons";

const DIRECTION_OPTIONS = [
  { value: "in", label: "Stock In (we owe them)" },
  { value: "out", label: "Stock Out (they owe us)" },
];
const PAYMENT_OPTIONS = [
  { value: "pending", label: "Payment Pending" },
  { value: "done", label: "Payment Done" },
];

function emptyItem() {
  return {
    key: Math.random().toString(36).slice(2),
    productId: "",
    weightKg: "",
    costPerKg: "",
    sellPerKg: "",
    // "+ New Product" sub-form state, kept on the item itself rather than
    // lifted out - each row creates independently, same reasoning as every
    // other per-row field here.
    creatingProduct: false,
    newProductName: "",
    newProductBusy: false,
    newProductError: "",
  };
}

function emptyForm() {
  return { partyName: "", phoneNumber: "", invoiceNumber: "", note: "", manualAmount: "", items: [] };
}

// The single front door for a Payables/Receivables "Stock Entry" - see
// lib/stockEntries.js for why this is deliberately separate from both POS
// checkout and the itemized Receive Stock/Return to Supplier flows. Party
// resolution (match an existing customer/supplier by name, or create one)
// mirrors SupplierLookupModal's "+ New Supplier" / checkout's customer
// upsert exactly, just inlined here instead of behind a search-first modal.
// `fixedDirection` ("in" | "out") locks the form to one side - used by the
// Payables tab (buying wholesale, "in") and the Receivables tab (selling
// wholesale, "out"), which hides the direction toggle. `onSaved` runs
// after a successful save.
export default function StockEntryForm({ customers, suppliers, fixedDirection, onSaved }) {
  const { user } = useAuth();
  const [chosenDirection, setDirection] = useState("in");
  const direction = fixedDirection || chosenDirection;
  const [form, setForm] = useState(emptyForm());
  const [paymentStatus, setPaymentStatus] = useState("pending");
  const [stockStatus, setStockStatus] = useState("pending");
  const [paymentMode, setPaymentMode] = useState("cash");

  const [products, setProducts] = useState([]);
  const [loadingProducts, setLoadingProducts] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [successMessage, setSuccessMessage] = useState("");

  useEffect(() => {
    const unsubscribe = onSnapshot(
      collection(db, "products"),
      (snapshot) => {
        setProducts(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.name.localeCompare(b.name)));
        setLoadingProducts(false);
      },
      (err) => {
        console.error("Failed to load products: ", err);
        setLoadingProducts(false);
      }
    );
    return () => unsubscribe();
  }, []);

  const isIn = direction === "in";
  const partyList = isIn ? suppliers : customers;
  const partyNoun = isIn ? "Supplier" : "Customer";
  const stockVerb = isIn ? "Received" : "Delivered";

  const update = (patch) => setForm((prev) => ({ ...prev, ...patch }));

  const trimmedName = form.partyName.trim();
  // Matched (not just filtered) against the full party list, so two
  // different parties sharing a name are both visible here - auto-picking
  // "whichever comes first" would silently post this entry to the wrong
  // one's balance, so an ambiguous match blocks submit instead (see
  // canSubmit) rather than guessing.
  const matchingParties = useMemo(
    () => partyList.filter((p) => (p.name || "").toLowerCase() === trimmedName.toLowerCase()),
    [partyList, trimmedName]
  );
  const matchedParty = matchingParties[0] || null;
  const isAmbiguousMatch = matchingParties.length > 1;
  // Only a brand-new customer needs this up front - customers are keyed by
  // phone number everywhere else (checkout, CustomerLookupModal), so one
  // can't be created without it. A brand-new supplier uses an
  // auto-generated id and already treats phone as optional
  // (SupplierLookupModal's "+ New Supplier"), so nothing extra is needed.
  const needsPhoneForNewCustomer = !isIn && !matchedParty && trimmedName.length > 0;

  const updateItem = (key, patch) => setForm((prev) => ({ ...prev, items: prev.items.map((it) => (it.key === key ? { ...it, ...patch } : it)) }));
  const addItem = () => setForm((prev) => ({ ...prev, items: [...prev.items, emptyItem()] }));
  const removeItem = (key) => setForm((prev) => ({ ...prev, items: prev.items.filter((it) => it.key !== key) }));

  const handleProductChange = (key, productId) => {
    const product = products.find((p) => p.id === productId);
    updateItem(key, {
      productId,
      costPerKg: product?.cost_price_per_kg != null ? String(product.cost_price_per_kg) : "",
      sellPerKg: !isIn && product?.retail_price_per_kg != null ? String(product.retail_price_per_kg) : "",
    });
  };

  // Creates a catalog product on the fly for an item that isn't in the
  // backend yet - the same "+ New" escape hatch SupplierLookupModal already
  // gives you for suppliers, just scoped to one item row. Prefills from
  // whatever cost/sell price was already typed on this row (if any) rather
  // than forcing a second entry of the same number, but both stay fully
  // editable afterward - the catalog price is just a starting point, not a
  // constraint on what this particular deal costs.
  const handleCreateProduct = async (key) => {
    const item = form.items.find((it) => it.key === key);
    const name = (item.newProductName || "").trim();
    if (!name) {
      updateItem(key, { newProductError: "Enter a product name." });
      return;
    }
    updateItem(key, { newProductBusy: true, newProductError: "" });
    try {
      const costPrice = item.costPerKg !== "" ? Number(item.costPerKg) : 0;
      const sellPrice = !isIn && item.sellPerKg !== "" ? Number(item.sellPerKg) : 0;
      const docRef = await addDoc(collection(db, "products"), {
        name,
        category: "",
        retail_price_per_kg: sellPrice,
        wholesale_price_per_kg: sellPrice,
        cost_price_per_kg: costPrice,
        stock_kg: 0,
        salesCount: 0,
        last_updated: serverTimestamp(),
      });
      // products is live via onSnapshot above, so no local append needed -
      // the listener picks up the new doc within one round trip.
      updateItem(key, { productId: docRef.id, creatingProduct: false, newProductName: "", newProductBusy: false, newProductError: "" });
    } catch (err) {
      console.error("Failed to create product: ", err);
      updateItem(key, { newProductBusy: false, newProductError: err.message || "Failed to save - try again." });
    }
  };

  const hasItems = form.items.length > 0;
  const chosenProductIds = new Set(form.items.map((it) => it.productId).filter(Boolean));
  const hasDuplicateProduct = form.items.some(
    (it, i) => it.productId && form.items.findIndex((other) => other.productId === it.productId) !== i
  );

  const lineAmount = (item) => roundRs((Number(item.weightKg) || 0) * (isIn ? Number(item.costPerKg) || 0 : Number(item.sellPerKg) || 0));
  const lineMargin = (item) => {
    const cost = Number(item.costPerKg);
    const sell = Number(item.sellPerKg);
    if (!isIn && item.costPerKg !== "" && item.sellPerKg !== "" && Number.isFinite(cost) && Number.isFinite(sell)) {
      return roundRs((sell - cost) * (Number(item.weightKg) || 0));
    }
    return null;
  };

  const itemsAmount = roundRs(form.items.reduce((sum, item) => sum + lineAmount(item), 0));
  const totalMargin = !isIn
    ? roundRs(form.items.reduce((sum, item) => sum + (lineMargin(item) || 0), 0))
    : null;
  const amount = hasItems ? itemsAmount : roundRs(Number(form.manualAmount) || 0);

  const itemsValid = form.items.every(
    (it) => it.productId && Number(it.weightKg) > 0 && (isIn ? Number(it.costPerKg) >= 0 : Number(it.sellPerKg) > 0)
  );

  // Delivering now can't take more than is on the shelf - createStockEntry
  // enforces this inside its transaction too, but catching it here means
  // the user sees it while typing instead of only after pressing Save.
  const isOverDelivery = (item) => {
    if (isIn || stockStatus !== "done" || !item.productId) return false;
    const product = products.find((p) => p.id === item.productId);
    return Number(item.weightKg) > (product?.stock_kg || 0);
  };
  const hasOverDelivery = hasItems && form.items.some(isOverDelivery);

  const canSubmit =
    trimmedName.length > 0 &&
    !isAmbiguousMatch &&
    amount > 0 &&
    !(needsPhoneForNewCustomer && !form.phoneNumber.trim()) &&
    (!hasItems || (itemsValid && !hasDuplicateProduct && !hasOverDelivery)) &&
    !submitting;

  const resetForm = () => {
    setForm(emptyForm());
    setPaymentStatus("pending");
    setStockStatus("pending");
    setPaymentMode("cash");
    setError("");
  };

  // Party matching/creation now happens inside createStockEntry's own
  // transaction (src/lib/stockEntries.js) - this form only tells it which
  // party was matched (if any), so a failed entry write can never leave
  // behind an orphan customer/supplier doc with nothing pointing to it.
  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError("");
    setSuccessMessage("");
    try {
      const createdBy = { uid: user?.uid || null, email: user?.email || null };
      await createStockEntry({
        direction,
        partyName: trimmedName,
        existingPartyId: matchedParty?.id,
        newCustomerPhone: !isIn ? form.phoneNumber.trim() : undefined,
        items: form.items.map((it) => ({
          productId: it.productId,
          productName: products.find((p) => p.id === it.productId)?.name || "",
          weightKg: Number(it.weightKg),
          costPerKg: Number(it.costPerKg) || 0,
          sellPerKg: it.sellPerKg !== "" ? Number(it.sellPerKg) : null,
        })),
        manualAmount: amount,
        invoiceNumber: form.invoiceNumber.trim(),
        note: form.note.trim(),
        paymentStatus,
        paymentMode: isIn ? paymentMode : "cash",
        stockStatus,
        createdBy,
      });
      setSuccessMessage(
        `Saved ₹${formatINR(amount)} ${isIn ? "payable to" : "receivable from"} ${trimmedName}${
          hasItems ? ` - stock marked ${stockStatus === "done" ? stockVerb.toLowerCase() : "pending"}` : ""
        }.`
      );
      resetForm();
      onSaved?.();
    } catch (err) {
      console.error("Failed to save stock entry: ", err);
      setError(err.message || "Failed to save - try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-5">
      {!fixedDirection && (
        <ToggleGroup
          options={DIRECTION_OPTIONS}
          value={direction}
          onChange={(value) => {
            setDirection(value);
            resetForm();
            setSuccessMessage("");
          }}
        />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <Input
            label={`${partyNoun} Name`}
            size="md"
            className="w-full"
            placeholder={isIn ? "Who are we buying from?" : "Who are we supplying?"}
            value={form.partyName}
            onChange={(e) => update({ partyName: e.target.value })}
            list="stock-entry-party-suggestions"
            autoFocus
          />
          <datalist id="stock-entry-party-suggestions">
            {partyList.map((p) => (
              <option key={p.id || p.phoneNumber} value={p.name} />
            ))}
          </datalist>
          {isAmbiguousMatch ? (
            <p className="text-xs font-semibold text-rust-600 dark:text-rust-400 mt-1.5">
              {matchingParties.length} {partyNoun.toLowerCase()}s are named &quot;{matchingParties[0].name}&quot; - rename one in Khata first
              {isIn ? "" : ` (phones: ${matchingParties.map((p) => p.phoneNumber).join(", ")})`} so this entry can&apos;t go to the wrong one.
            </p>
          ) : matchedParty && (
            <p className="text-xs text-warmgray-400 mt-1.5">
              Existing {partyNoun.toLowerCase()} - current balance ₹{formatINR(matchedParty.balance || 0)}.
            </p>
          )}
        </div>
        {needsPhoneForNewCustomer && (
          <Input
            label="Phone Number"
            size="md"
            className="w-full"
            placeholder="New customer - needed to create their record"
            value={form.phoneNumber}
            onChange={(e) => update({ phoneNumber: e.target.value })}
          />
        )}
        <Input
          label="Invoice Number (optional)"
          size="md"
          className="w-full"
          placeholder="e.g. INV-9942"
          value={form.invoiceNumber}
          onChange={(e) => update({ invoiceNumber: e.target.value })}
        />
      </div>

      <div>
        <div className="flex items-center justify-between mb-2">
          <label className="block text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400">
            Items (optional - leave empty for an amount with no stock)
          </label>
          <button
            type="button"
            onClick={addItem}
            className="inline-flex items-center gap-1 text-xs font-bold text-clay-600 dark:text-clay-400 hover:underline"
          >
            <Plus className="w-3.5 h-3.5" /> Add Item
          </button>
        </div>

        {hasItems && (
          <div className="space-y-3">
            {form.items.map((item) => {
              const product = products.find((p) => p.id === item.productId);
              const margin = lineMargin(item);
              return (
                <div key={item.key} className="p-3 rounded-xl border border-warmgray-200 dark:border-warmgray-700 space-y-3">
                  <div className="flex items-center gap-2">
                    <Select
                      size="sm"
                      className="flex-1 min-w-0"
                      value={item.productId}
                      onChange={(e) => handleProductChange(item.key, e.target.value)}
                      disabled={loadingProducts}
                    >
                      <option value="">{loadingProducts ? "Loading products..." : "Select product"}</option>
                      {products
                        .filter((p) => p.id === item.productId || !chosenProductIds.has(p.id))
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                    </Select>
                    <button
                      type="button"
                      onClick={() => updateItem(item.key, { creatingProduct: !item.creatingProduct, newProductError: "" })}
                      className="flex-shrink-0 text-xs font-bold px-3 py-2 rounded-lg text-clay-700 dark:text-clay-400 bg-clay-50 dark:bg-clay-950/40 border border-clay-200 dark:border-clay-800 hover:bg-clay-100 dark:hover:bg-clay-900 transition-colors whitespace-nowrap"
                    >
                      + New
                    </button>
                    <button
                      type="button"
                      onClick={() => removeItem(item.key)}
                      aria-label="Remove item"
                      className="flex-shrink-0 p-2 rounded-lg text-warmgray-400 hover:text-rust-600 dark:hover:text-rust-400 hover:bg-rust-50 dark:hover:bg-rust-950/40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {item.creatingProduct && (
                    <div className="p-3 rounded-lg border border-warmgray-200 dark:border-warmgray-700 bg-warmgray-50 dark:bg-warmgray-800/50 space-y-2">
                      <Input
                        size="sm"
                        className="w-full"
                        placeholder="New product name"
                        value={item.newProductName}
                        onChange={(e) => updateItem(item.key, { newProductName: e.target.value })}
                        autoFocus
                      />
                      <p className="text-[11px] text-warmgray-400">
                        Not in your catalog yet? This creates it, using the Cost/Sell price already entered below as its starting catalog price.
                      </p>
                      {item.newProductError && <p className="text-xs font-semibold text-rust-600 dark:text-rust-400">{item.newProductError}</p>}
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => updateItem(item.key, { creatingProduct: false, newProductName: "", newProductError: "" })}
                          disabled={item.newProductBusy}
                          className="flex-1 py-2 rounded-lg text-xs font-bold text-warmgray-600 dark:text-warmgray-400 border border-warmgray-200 dark:border-warmgray-700 hover:bg-warmgray-100 dark:hover:bg-warmgray-700 disabled:opacity-50"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCreateProduct(item.key)}
                          disabled={item.newProductBusy}
                          className="flex-1 py-2 rounded-lg text-xs font-bold text-white bg-clay-400 hover:bg-clay-600 disabled:opacity-50"
                        >
                          {item.newProductBusy ? "Saving..." : "Create & Use"}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className={`grid grid-cols-2 ${!isIn ? "sm:grid-cols-3" : "sm:grid-cols-2"} gap-2`}>
                    <Input
                      label="Weight (kg)"
                      type="number"
                      min="0"
                      step="0.001"
                      size="sm"
                      className="w-full"
                      value={item.weightKg}
                      onChange={(e) => updateItem(item.key, { weightKg: e.target.value })}
                    />
                    <Input
                      label="Cost/kg"
                      type="number"
                      min="0"
                      step="0.01"
                      size="sm"
                      className="w-full"
                      prefix="₹"
                      value={item.costPerKg}
                      onChange={(e) => updateItem(item.key, { costPerKg: e.target.value })}
                    />
                    {!isIn && (
                      <Input
                        label="Sell/kg"
                        type="number"
                        min="0"
                        step="0.01"
                        size="sm"
                        className="w-full"
                        prefix="₹"
                        value={item.sellPerKg}
                        onChange={(e) => updateItem(item.key, { sellPerKg: e.target.value })}
                      />
                    )}
                  </div>
                  <div className="flex items-center justify-between text-xs">
                    <span className={isOverDelivery(item) ? "font-semibold text-rust-600 dark:text-rust-400" : "text-warmgray-400"}>
                      {product ? `${isOverDelivery(item) ? "Only " : "Current stock: "}${product.stock_kg ?? 0}kg${isOverDelivery(item) ? " in stock" : ""}` : ""}
                    </span>
                    <div className="flex items-center gap-3">
                      {!isIn && margin !== null && (
                        <span className={margin >= 0 ? "text-sage-600 dark:text-sage-400 font-semibold" : "text-rust-600 dark:text-rust-400 font-semibold"}>
                          Margin ₹{formatINR(margin)}
                        </span>
                      )}
                      <span className="font-bold text-ink-900 dark:text-ink-50">₹{formatINR(lineAmount(item))}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {hasDuplicateProduct && (
          <p className="text-xs font-semibold text-rust-600 dark:text-rust-400 mt-2">Each product can only appear once - combine the weight into a single item.</p>
        )}
      </div>

      {!hasItems ? (
        <Input
          label="Amount"
          type="number"
          min="0"
          step="0.01"
          size="md"
          className="w-full font-bold"
          prefix="₹"
          placeholder="0.00"
          value={form.manualAmount}
          onChange={(e) => update({ manualAmount: e.target.value })}
        />
      ) : (
        <div className="flex items-center justify-between px-4 py-3 rounded-xl border border-warmgray-200 dark:border-warmgray-700 bg-warmgray-50 dark:bg-warmgray-800/50">
          <span className="text-xs font-semibold text-warmgray-600 dark:text-warmgray-300">
            {isIn ? "Amount Owed" : "Amount Receivable"} <span className="font-bold text-ink-900 dark:text-ink-50">₹{formatINR(amount)}</span>
          </span>
          {!isIn && totalMargin !== null && form.items.some((it) => it.costPerKg !== "" && it.sellPerKg !== "") && (
            <span className={`text-xs font-bold ${totalMargin >= 0 ? "text-sage-600 dark:text-sage-400" : "text-rust-600 dark:text-rust-400"}`}>
              Total Margin ₹{formatINR(totalMargin)}
            </span>
          )}
        </div>
      )}

      <Input
        label="Note (optional)"
        size="md"
        className="w-full"
        placeholder="What's this for?"
        value={form.note}
        onChange={(e) => update({ note: e.target.value })}
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400 mb-2">Payment</label>
          <ToggleGroup options={PAYMENT_OPTIONS} value={paymentStatus} onChange={setPaymentStatus} />
          {isIn && paymentStatus === "done" && (
            <Select size="sm" className="w-40 mt-2" value={paymentMode} onChange={(e) => setPaymentMode(e.target.value)}>
              <option value="cash">Paid in Cash</option>
              <option value="gpay">Paid via UPI/GPay</option>
            </Select>
          )}
        </div>
        {hasItems && (
          <div>
            <label className="block text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400 mb-2">Stock</label>
            <ToggleGroup
              options={[
                { value: "pending", label: `Yet to be ${stockVerb}` },
                { value: "done", label: stockVerb },
              ]}
              value={stockStatus}
              onChange={setStockStatus}
            />
          </div>
        )}
      </div>

      {error && <p className="text-xs font-semibold text-rust-600 dark:text-rust-400">{error}</p>}
      {successMessage && <p className="text-xs font-semibold text-sage-600 dark:text-sage-400">{successMessage}</p>}

      <Button variant="primary" size="md" onClick={handleSubmit} disabled={!canSubmit} className="w-full sm:w-auto">
        {submitting ? "Saving..." : `Save ${isIn ? "Payable" : "Receivable"}`}
      </Button>
    </div>
  );
}
