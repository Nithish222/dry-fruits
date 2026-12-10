// Which pages each role may open - shared by the route guard (AppShell)
// and the navigation (Sidebar) so they can't disagree. Firestore rules are
// the real enforcement; this only keeps cashiers off pages whose data
// they can't load anyway.
export const CASHIER_PATHS = ["/", "/transactions"];

export function canAccessPath(role, pathname) {
  if (role === "owner") return true;
  if (role === "cashier") return CASHIER_PATHS.includes(pathname);
  return false;
}
