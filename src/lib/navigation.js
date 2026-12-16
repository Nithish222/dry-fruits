import { ShoppingCart, Tag, Receipt, LayoutDashboard, Wallet, BookOpen, PackageCheck, History, Users, SlidersHorizontal } from "@/components/ui/icons";

// Every page the sidebar can show, in the default order. The owner can
// reorder them and switch them off on the Sidebar Setup page; that choice
// is stored shop-wide in settings/navigation and applies to every role
// (on top of the role split in src/lib/roles.js).
export const NAV_ITEMS = [
  { name: "Register", path: "/", icon: ShoppingCart },
  { name: "Dashboard", path: "/dashboard", icon: LayoutDashboard },
  { name: "Price Setup", path: "/admin", icon: Tag },
  { name: "Transactions", path: "/transactions", icon: Receipt },
  { name: "Purchases", path: "/purchases/receive", icon: PackageCheck },
  { name: "Purchase History", path: "/purchases", icon: History },
  { name: "Bought & Sold", path: "/bought-sold", icon: Wallet },
  { name: "Accounting", path: "/accounts", icon: BookOpen },
  { name: "Staff", path: "/staff", icon: Users },
  { name: "Sidebar Setup", path: "/sidebar-setup", icon: SlidersHorizontal },
];

// Can't be switched off - otherwise the owner could hide the only page
// that turns pages back on.
export const LOCKED_PATHS = ["/sidebar-setup"];

export const NAV_SETTINGS_DOC = ["settings", "navigation"];

const KNOWN_PATHS = new Set(NAV_ITEMS.map((item) => item.path));

// Pages that moved to a new path. A saved order/disabled list written
// before the move still names the old path, so it's read as the new one
// and the page keeps its place (and its on/off state) in the sidebar.
const RENAMED_PATHS = { "/payables-receivables": "/bought-sold" };
const currentPath = (path) => RENAMED_PATHS[path] || path;

// Turns the stored { order, disabled } into the full item list, ordered,
// each with an `enabled` flag. Pages the doc doesn't mention (one added
// after the owner last saved) go at the end, enabled; unknown paths (a
// page since removed) are dropped.
export function resolveNavItems(config) {
  const order = Array.isArray(config?.order) ? config.order.map(currentPath).filter((p) => KNOWN_PATHS.has(p)) : [];
  const disabled = new Set(Array.isArray(config?.disabled) ? config.disabled.map(currentPath) : []);
  const seen = new Set();
  const ordered = [];
  for (const path of order) {
    if (seen.has(path)) continue;
    seen.add(path);
    ordered.push(NAV_ITEMS.find((item) => item.path === path));
  }
  for (const item of NAV_ITEMS) {
    if (!seen.has(item.path)) ordered.push(item);
  }
  return ordered.map((item) => ({
    ...item,
    locked: LOCKED_PATHS.includes(item.path),
    enabled: LOCKED_PATHS.includes(item.path) || !disabled.has(item.path),
  }));
}

// The shape written back to Firestore from a resolved item list.
export function toNavConfig(items) {
  return {
    order: items.map((item) => item.path),
    disabled: items.filter((item) => !item.enabled && !item.locked).map((item) => item.path),
  };
}

// Pages outside the sidebar (e.g. /login) aren't governed by this setting.
export function isPathEnabled(items, pathname) {
  const item = items.find((i) => i.path === pathname);
  return !item || item.enabled;
}
