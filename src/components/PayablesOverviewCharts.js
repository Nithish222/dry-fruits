"use client";
import { useMemo, useState } from "react";
import { formatINR, todayStr } from "@/lib/format";
import { getNiceTicks, CATEGORICAL_PALETTE } from "@/lib/chartScale";
import { useTheme } from "@/components/ThemeProvider";
import Card from "@/components/ui/Card";
import Skeleton from "@/components/ui/Skeleton";
import { Clock, BarChart3, Scale, Truck } from "@/components/ui/icons";

// Overview visuals for Payables & Receivables - all derived from data the
// page already subscribes to (supplier/customer balances and stockEntries),
// no extra Firestore fields or reads.
//
// One fixed color per side everywhere on this page, so a reader learns it
// once: Receivables / wholesale sales = slot 1 (blue), Payables / wholesale
// purchases = slot 2 (orange). That pair passes the dataviz validator's CVD
// and contrast checks on both the light and dark card surfaces. Colors are
// never the only cue - every chart has a legend and the tooltips name the
// series in text.

const MONTHS_SHOWN = 6;
const AGEING_BUCKETS = [
  { label: "0–30 days", min: 0, max: 30 },
  { label: "31–60 days", min: 31, max: 60 },
  { label: "61–90 days", min: 61, max: 90 },
  { label: "90+ days", min: 91, max: Infinity },
];

function useSeriesColors() {
  const { darkMode } = useTheme();
  const pick = (slot) => (darkMode ? slot.dark : slot.light);
  return { receivable: pick(CATEGORICAL_PALETTE[0]), payable: pick(CATEGORICAL_PALETTE[1]) };
}

function formatCompactINR(value) {
  if (value >= 1e7) return `₹${(value / 1e7).toFixed(value >= 1e8 ? 0 : 1)}Cr`;
  if (value >= 1e5) return `₹${(value / 1e5).toFixed(value >= 1e6 ? 0 : 1)}L`;
  if (value >= 1e3) return `₹${(value / 1e3).toFixed(value >= 1e4 ? 0 : 1)}k`;
  return `₹${Math.round(value)}`;
}

// Whole days between two "YYYY-MM-DD" shop dates (UTC-parsed on both sides,
// so no DST/timezone drift creeps into the difference).
function daysBetween(fromStr, toStr) {
  return Math.round((Date.parse(`${toStr}T00:00:00Z`) - Date.parse(`${fromStr}T00:00:00Z`)) / 86400000);
}

function ChartCard({ icon: Icon, title, subtitle, children, className = "" }) {
  return (
    <Card padding="p-5" className={`min-w-0 flex flex-col ${className}`}>
      <div className="mb-4">
        <div className="flex items-center gap-2">
          <Icon className="w-4 h-4 text-warmgray-400 flex-shrink-0" />
          <h2 className="text-xs font-bold text-ink-900 dark:text-ink-50 tracking-wide uppercase">{title}</h2>
        </div>
        {subtitle && <p className="text-[11px] text-warmgray-500 dark:text-warmgray-400 mt-1">{subtitle}</p>}
      </div>
      {children}
    </Card>
  );
}

function Legend({ colors, receivableLabel, payableLabel }) {
  return (
    <div className="flex items-center gap-4 text-[11px] font-semibold text-warmgray-600 dark:text-warmgray-300">
      <span className="flex items-center gap-1.5">
        <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: colors.receivable }} />
        {receivableLabel}
      </span>
      <span className="flex items-center gap-1.5">
        <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: colors.payable }} />
        {payableLabel}
      </span>
    </div>
  );
}

// Grouped two-series bar chart (receivable-side vs payable-side per bucket)
// sharing one Y-axis - the same tick/gridline treatment as the dashboard's
// TrendChart. Hovering a bucket shows both values in one tooltip.
function GroupedBarChart({ buckets, colors, receivableLabel, payableLabel, emptyMessage, height = 180 }) {
  const [hoverIndex, setHoverIndex] = useState(null);
  const maxValue = Math.max(0, ...buckets.flatMap((b) => [b.receivable, b.payable]));
  const hasData = maxValue > 0;
  const { ticks, niceMax } = getNiceTicks(maxValue);
  const reversedTicks = [...ticks].reverse();
  const barHeight = (value) => `${value > 0 ? Math.max((value / niceMax) * 100, 2) : 0}%`;

  return (
    <div className="flex flex-col gap-3 flex-1">
      <Legend colors={colors} receivableLabel={receivableLabel} payableLabel={payableLabel} />
      {!hasData && <p className="text-xs font-semibold text-warmgray-400">{emptyMessage}</p>}
      <div className="flex gap-2" style={{ height }}>
        <div className="flex flex-col justify-between flex-shrink-0 w-12 text-right">
          {reversedTicks.map((tick, i) => (
            <span key={i} className="text-[9px] font-semibold text-warmgray-400 tabular-nums leading-none">
              {formatCompactINR(tick)}
            </span>
          ))}
        </div>
        <div className="relative flex-1 min-w-0">
          <div className="absolute inset-0 flex flex-col justify-between pointer-events-none">
            {reversedTicks.map((_, i) => (
              <div key={i} className="border-t border-warmgray-100 dark:border-warmgray-800" />
            ))}
          </div>
          <div className="relative h-full flex items-end justify-around gap-2">
            {buckets.map((bucket, i) => (
              <div
                key={bucket.key}
                tabIndex={0}
                onMouseEnter={() => setHoverIndex(i)}
                onMouseLeave={() => setHoverIndex(null)}
                onFocus={() => setHoverIndex(i)}
                onBlur={() => setHoverIndex(null)}
                aria-label={`${bucket.tooltipLabel}: ${receivableLabel} ₹${formatINR(bucket.receivable)}, ${payableLabel} ₹${formatINR(bucket.payable)}`}
                className="relative flex-1 h-full flex items-end justify-center gap-0.5 outline-none rounded-md focus-visible:ring-2 focus-visible:ring-clay-400 cursor-default"
              >
                <div className="w-full max-w-5 rounded-t-[4px] transition-opacity" style={{ height: barHeight(bucket.receivable), backgroundColor: colors.receivable, opacity: hoverIndex === null || hoverIndex === i ? 1 : 0.4 }} />
                <div className="w-full max-w-5 rounded-t-[4px] transition-opacity" style={{ height: barHeight(bucket.payable), backgroundColor: colors.payable, opacity: hoverIndex === null || hoverIndex === i ? 1 : 0.4 }} />
                {hoverIndex === i && (
                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 z-10 bg-ink-900 dark:bg-warmgray-700 text-white text-[11px] font-semibold rounded-md px-2.5 py-1.5 whitespace-nowrap pointer-events-none shadow-sm">
                    <p className="mb-0.5">{bucket.tooltipLabel}</p>
                    <p className="flex items-center gap-1.5 font-medium">
                      <span className="w-2 h-2 rounded-sm" style={{ backgroundColor: colors.receivable }} />
                      {receivableLabel} · ₹{formatINR(bucket.receivable)}
                    </p>
                    <p className="flex items-center gap-1.5 font-medium">
                      <span className="w-2 h-2 rounded-sm" style={{ backgroundColor: colors.payable }} />
                      {payableLabel} · ₹{formatINR(bucket.payable)}
                    </p>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="flex justify-around gap-2 pl-14">
        {buckets.map((bucket) => (
          <span key={bucket.key} className="flex-1 text-center text-[10px] font-semibold text-warmgray-400 whitespace-nowrap">
            {bucket.label}
          </span>
        ))}
      </div>
    </div>
  );
}

// Owed-to-the-shop vs owed-by-the-shop as one 100% split bar, with the net
// called out in text - answers "are we net up or down on credit" at a glance.
function PositionBar({ totalReceivable, totalPayable, colors, loading }) {
  const total = totalReceivable + totalPayable;
  const receivablePct = total > 0 ? (totalReceivable / total) * 100 : 50;
  const net = totalReceivable - totalPayable;

  return (
    <ChartCard icon={Scale} title="Credit Position" subtitle="What buyers owe the shop vs what the shop owes suppliers">
      {loading ? (
        <Skeleton className="h-10 w-full" />
      ) : total === 0 ? (
        <p className="text-xs font-semibold text-warmgray-400 py-2">Nothing outstanding on either side.</p>
      ) : (
        <div className="space-y-3">
          <div className="flex h-4 w-full gap-0.5 rounded-[4px] overflow-hidden" role="img" aria-label={`Receivable ₹${formatINR(totalReceivable)}, payable ₹${formatINR(totalPayable)}`}>
            {totalReceivable > 0 && <div style={{ width: `${receivablePct}%`, backgroundColor: colors.receivable }} />}
            {totalPayable > 0 && <div style={{ width: `${100 - receivablePct}%`, backgroundColor: colors.payable }} />}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-xs">
            <div>
              <p className="flex items-center gap-1.5 font-semibold text-warmgray-600 dark:text-warmgray-300">
                <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: colors.receivable }} />
                Receivable · {receivablePct.toFixed(0)}%
              </p>
              <p className="font-bold text-ink-900 dark:text-ink-50 tabular-nums mt-0.5">₹{formatINR(totalReceivable)}</p>
            </div>
            <div className="col-span-2 sm:col-span-1 order-last sm:order-none sm:text-center">
              <p className="font-semibold text-warmgray-600 dark:text-warmgray-300">{net >= 0 ? "Net owed to shop" : "Net shop owes"}</p>
              <p className={`font-bold tabular-nums mt-0.5 ${net >= 0 ? "text-sage-600 dark:text-sage-400" : "text-rust-600 dark:text-rust-400"}`}>
                ₹{formatINR(Math.abs(net))}
              </p>
            </div>
            <div className="text-right">
              <p className="flex items-center justify-end gap-1.5 font-semibold text-warmgray-600 dark:text-warmgray-300">
                <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: colors.payable }} />
                Payable · {(100 - receivablePct).toFixed(0)}%
              </p>
              <p className="font-bold text-ink-900 dark:text-ink-50 tabular-nums mt-0.5">₹{formatINR(totalPayable)}</p>
            </div>
          </div>
        </div>
      )}
    </ChartCard>
  );
}

// Open work on wholesale entries: money not yet settled and goods not yet
// moved, per side. Counts + amounts, no chart needed - these are headlines.
function PendingTiles({ pending, loading }) {
  const tiles = [
    { label: "To pay suppliers", sub: "unpaid purchases", ...pending.payIn, icon: Clock },
    { label: "To collect from buyers", sub: "unpaid sales", ...pending.payOut, icon: Clock },
    { label: "Stock to receive", sub: "ordered, not arrived", ...pending.stockIn, icon: Truck },
    { label: "Stock to deliver", sub: "sold, not handed over", ...pending.stockOut, icon: Truck },
  ];
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-px rounded-xl bg-warmgray-200 dark:bg-warmgray-700 overflow-hidden">
      {tiles.map((tile) => (
        <div key={tile.label} className="bg-warmgray-50 dark:bg-warmgray-800/50 px-5 py-4">
          <p className="text-xs font-bold uppercase tracking-wide text-warmgray-500 dark:text-warmgray-400 flex items-center gap-1.5">
            <tile.icon className="w-3.5 h-3.5" />
            {tile.label}
          </p>
          {loading ? (
            <Skeleton className="h-7 w-24 mt-1.5" />
          ) : (
            <>
              <p className="text-lg sm:text-xl font-black mt-1 text-ink-900 dark:text-ink-50 tabular-nums">₹{formatINR(tile.amount)}</p>
              <p className="text-[11px] text-warmgray-500 dark:text-warmgray-400">
                {tile.count} {tile.count === 1 ? "entry" : "entries"} · {tile.sub}
              </p>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

// Buckets every stock entry into the month chart, the unpaid-ageing chart,
// and the pending tiles in a single pass. Kept outside the component as a
// plain function of (entries, today).
function summarizeEntries(stockEntries, today) {
  const [year, month] = today.split("-").map(Number);

  // Last N calendar months (shop time), oldest first, current month last.
  const monthBuckets = Array.from({ length: MONTHS_SHOWN }, (_, i) => {
    const d = new Date(Date.UTC(year, month - 1 - (MONTHS_SHOWN - 1 - i), 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    return {
      key,
      label: d.toLocaleString("en-IN", { month: "short", timeZone: "UTC" }),
      tooltipLabel: d.toLocaleString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }),
      receivable: 0,
      payable: 0,
    };
  });
  const monthByKey = new Map(monthBuckets.map((b) => [b.key, b]));

  const ageingBuckets = AGEING_BUCKETS.map((b) => ({ ...b, key: b.label, tooltipLabel: `Unpaid for ${b.label}`, receivable: 0, payable: 0 }));
  const pendingTotals = {
    payIn: { amount: 0, count: 0 },
    payOut: { amount: 0, count: 0 },
    stockIn: { amount: 0, count: 0 },
    stockOut: { amount: 0, count: 0 },
  };

  for (const entry of stockEntries) {
    const amount = entry.amount || 0;
    const isIn = entry.direction === "in";
    const sideKey = isIn ? "payable" : "receivable";

    const monthBucket = entry.date && monthByKey.get(entry.date.slice(0, 7));
    if (monthBucket) monthBucket[sideKey] += amount;

    if (entry.paymentStatus === "pending") {
      const target = isIn ? pendingTotals.payIn : pendingTotals.payOut;
      target.amount += amount;
      target.count += 1;
      if (entry.date) {
        const age = Math.max(0, daysBetween(entry.date, today));
        const bucket = ageingBuckets.find((b) => age >= b.min && age <= b.max);
        if (bucket) bucket[sideKey] += amount;
      }
    }
    if (entry.stockStatus === "pending") {
      const target = isIn ? pendingTotals.stockIn : pendingTotals.stockOut;
      target.amount += amount;
      target.count += 1;
    }
  }

  return { monthly: monthBuckets, ageing: ageingBuckets, pending: pendingTotals };
}

export default function PayablesOverviewCharts({ stockEntries, loadingStockEntries, totalReceivable, totalPayable, loadingBalances }) {
  const colors = useSeriesColors();

  const { monthly, ageing, pending } = useMemo(() => summarizeEntries(stockEntries, todayStr()), [stockEntries]);

  return (
    <div className="space-y-6 mb-6">
      <PendingTiles pending={pending} loading={loadingStockEntries} />

      <PositionBar totalReceivable={totalReceivable} totalPayable={totalPayable} colors={colors} loading={loadingBalances} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <ChartCard icon={BarChart3} title="Wholesale Flow" subtitle={`Purchases vs sales entered, last ${MONTHS_SHOWN} months`}>
          {loadingStockEntries ? (
            <Skeleton className="h-48 w-full" />
          ) : (
            <GroupedBarChart
              buckets={monthly}
              colors={colors}
              receivableLabel="Sales"
              payableLabel="Purchases"
              emptyMessage="No wholesale entries in the last 6 months."
            />
          )}
        </ChartCard>

        <ChartCard icon={Clock} title="Unpaid Entry Ageing" subtitle="How long unpaid wholesale entries have been open">
          {loadingStockEntries ? (
            <Skeleton className="h-48 w-full" />
          ) : (
            <GroupedBarChart
              buckets={ageing}
              colors={colors}
              receivableLabel="To collect"
              payableLabel="To pay"
              emptyMessage="No unpaid wholesale entries - nothing is ageing."
            />
          )}
        </ChartCard>
      </div>
    </div>
  );
}
