"use client";
import { useState } from "react";
import { doc, serverTimestamp, setDoc } from "firebase/firestore";
import clsx from "clsx";
import { db } from "@/lib/firebase";
import { useAuth } from "@/components/AuthProvider";
import { useNavigation } from "@/components/NavigationProvider";
import { NAV_SETTINGS_DOC, resolveNavItems, toNavConfig } from "@/lib/navigation";
import { canAccessPath } from "@/lib/roles";
import PageHeader from "@/components/ui/PageHeader";
import Card from "@/components/ui/Card";
import Button from "@/components/ui/Button";
import Badge from "@/components/ui/Badge";
import Skeleton from "@/components/ui/Skeleton";
import { ArrowUp, ArrowDown, GripVertical, Lock } from "@/components/ui/icons";

const sameConfig = (a, b) => JSON.stringify(toNavConfig(a)) === JSON.stringify(toNavConfig(b));

function Switch({ checked, disabled, onChange, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={clsx(
        "relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-clay-400 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-warmgray-900",
        checked ? "bg-clay-400" : "bg-warmgray-300 dark:bg-warmgray-700",
        disabled && "opacity-50 cursor-not-allowed"
      )}
    >
      <span
        className={clsx(
          "inline-block h-5 w-5 rounded-full bg-white shadow transition-transform",
          checked ? "translate-x-[22px]" : "translate-x-0.5"
        )}
      />
    </button>
  );
}

// Owner-only (route guard in AppShell; firestore.rules lets only the owner
// write settings/*). Edits are a local draft until Save, so the live
// sidebar - on every till - only changes once.
export default function SidebarSetupPage() {
  const { user } = useAuth();
  const { items: saved, loaded } = useNavigation();
  const [draft, setDraft] = useState(null);
  // The saved setting the draft started from, to spot a save made
  // elsewhere (another till) while this draft is open.
  const [draftBase, setDraftBase] = useState(null);
  const [dragIndex, setDragIndex] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const items = draft || saved;
  const dirty = draft !== null && !sameConfig(draft, saved);
  const isDefault = sameConfig(items, resolveNavItems(null));
  // Our own save lands in the local copy before setDoc resolves, so a
  // saved copy that matches the draft is ours, not someone else's.
  const changedElsewhere = draft !== null && draftBase !== null && !sameConfig(draftBase, saved) && !sameConfig(draft, saved);

  // Every edit goes through here, so the first one records what it was
  // based on.
  const edit = (next) => {
    if (draft === null) setDraftBase(saved);
    setDraft(next);
  };
  const discard = () => {
    setDraft(null);
    setDraftBase(null);
  };
  const cashierHasNoPages = !items.some((item) => item.enabled && canAccessPath("cashier", item.path));

  const move = (from, to) => {
    if (to < 0 || to >= items.length || from === to) return;
    const next = [...items];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    edit(next);
  };

  const toggle = (path, enabled) => edit(items.map((item) => (item.path === path ? { ...item, enabled } : item)));

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      await setDoc(doc(db, ...NAV_SETTINGS_DOC), {
        ...toNavConfig(items),
        updatedAt: serverTimestamp(),
        updatedBy: { uid: user.uid, email: user.email || null },
      });
      discard();
    } catch (err) {
      console.error("Failed to save sidebar settings: ", err);
      setError("Couldn't save. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="p-6 md:p-8 h-full flex flex-col w-full bg-cream-50 dark:bg-cream-950 min-h-screen transition-colors duration-300">
      <PageHeader
        title="Sidebar Setup"
        subtitle="Choose which pages appear in the sidebar, and in what order"
        className="flex-shrink-0"
        actions={
          <>
            <Button variant="ghost" size="md" disabled={saving || isDefault} onClick={() => edit(resolveNavItems(null))}>
              Reset to default
            </Button>
            <Button variant="secondary" size="md" disabled={saving || !dirty} onClick={discard}>
              Discard
            </Button>
            <Button variant="primary" size="md" disabled={saving || !dirty} onClick={save}>
              {saving ? "Saving..." : "Save"}
            </Button>
          </>
        }
      />

      <p className="mb-4 text-sm text-warmgray-500 dark:text-warmgray-400 max-w-2xl">
        Changes apply to everyone once saved. A page that&apos;s switched off disappears from the sidebar and can&apos;t be opened, even from a bookmark. Use the arrows to move a page, or drag a row on a computer.
      </p>

      {cashierHasNoPages && (
        <p className="mb-4 text-sm font-semibold text-rust-600 dark:text-rust-400 max-w-2xl">
          Register and Transactions are both off, so cashiers won&apos;t be able to open any page.
        </p>
      )}
      {changedElsewhere && (
        <p className="mb-4 text-sm font-semibold text-rust-600 dark:text-rust-400 max-w-2xl">
          The sidebar was changed somewhere else while you were editing. Saving will replace that change with yours. Discard to start from the latest version.
        </p>
      )}
      {error && <p className="mb-4 text-sm font-semibold text-rust-600 dark:text-rust-400">{error}</p>}

      <Card padding="p-0" className="overflow-hidden max-w-2xl">
        <ul>
          {!loaded
            ? Array.from({ length: 6 }).map((_, i) => (
                <li key={i} className="px-4 py-4 border-b last:border-b-0 border-warmgray-100 dark:border-warmgray-800">
                  <Skeleton className="h-5 w-full" />
                </li>
              ))
            : items.map((item, index) => {
                const Icon = item.icon;
                return (
                  <li
                    key={item.path}
                    draggable={!saving}
                    onDragStart={(e) => {
                      setDragIndex(index);
                      e.dataTransfer.effectAllowed = "move";
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (dragIndex !== null && dragIndex !== index) {
                        move(dragIndex, index);
                        setDragIndex(index);
                      }
                    }}
                    onDragEnd={() => setDragIndex(null)}
                    className={clsx(
                      "flex items-center gap-3 px-4 py-3 border-b last:border-b-0 border-warmgray-100 dark:border-warmgray-800 transition-colors",
                      dragIndex === index ? "bg-clay-50 dark:bg-clay-950/40" : "bg-white dark:bg-warmgray-900"
                    )}
                  >
                    <GripVertical className="w-4 h-4 text-warmgray-300 dark:text-warmgray-600 cursor-grab flex-shrink-0 hidden sm:block" aria-hidden="true" />
                    <span className="w-5 text-xs font-bold text-warmgray-400 tabular-nums text-right flex-shrink-0">{index + 1}</span>
                    <Icon className={clsx("w-5 h-5 flex-shrink-0", item.enabled ? "text-clay-600 dark:text-clay-400" : "text-warmgray-300 dark:text-warmgray-600")} />
                    <div className="flex-1 min-w-0 flex items-center gap-2 flex-wrap">
                      <span className={clsx("text-sm font-semibold truncate", item.enabled ? "text-ink-900 dark:text-ink-50" : "text-warmgray-400 dark:text-warmgray-500 line-through")}>
                        {item.name}
                      </span>
                      {canAccessPath("cashier", item.path) && (
                        <Badge variant="neutral" size="sm">
                          Cashiers too
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <Button variant="ghost" size="sm" className="!px-2 !py-2" disabled={saving || index === 0} onClick={() => move(index, index - 1)} aria-label={`Move ${item.name} up`}>
                        <ArrowUp className="w-4 h-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="!px-2 !py-2"
                        disabled={saving || index === items.length - 1}
                        onClick={() => move(index, index + 1)}
                        aria-label={`Move ${item.name} down`}
                      >
                        <ArrowDown className="w-4 h-4" />
                      </Button>
                    </div>
                    <div className="w-11 flex justify-center flex-shrink-0">
                      {item.locked ? (
                        <span title="This page can't be switched off - it's where you turn pages back on.">
                          <Lock className="w-4 h-4 text-warmgray-400" aria-label="Always on" />
                        </span>
                      ) : (
                        <Switch checked={item.enabled} disabled={saving} onChange={(on) => toggle(item.path, on)} label={`Show ${item.name}`} />
                      )}
                    </div>
                  </li>
                );
              })}
        </ul>
      </Card>
    </main>
  );
}
