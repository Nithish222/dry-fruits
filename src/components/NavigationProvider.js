"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/components/AuthProvider";
import { NAV_SETTINGS_DOC, resolveNavItems } from "@/lib/navigation";

const NavigationContext = createContext({ items: resolveNavItems(null), loaded: false });

// Live copy of settings/navigation (sidebar order + switched-off pages),
// shared by the Sidebar, the route guard in AppShell and the Sidebar Setup
// page. Only subscribes once the user is known to be staff - the rules
// reject the read otherwise. Until it answers (or if it errors) the
// default order with every page on is used.
export function NavigationProvider({ children }) {
  const { user, hasAccess } = useAuth();
  const uid = hasAccess ? user?.uid : null;
  const [state, setState] = useState({ uid: null, config: null, loaded: false });

  useEffect(() => {
    if (!uid) return;
    return onSnapshot(
      doc(db, ...NAV_SETTINGS_DOC),
      (snap) => setState({ uid, config: snap.exists() ? snap.data() : null, loaded: true }),
      (error) => {
        console.error("Failed to load sidebar settings: ", error);
        setState({ uid, config: null, loaded: true });
      }
    );
  }, [uid]);

  const current = state.uid === uid ? state : { config: null, loaded: false };
  const value = useMemo(() => ({ items: resolveNavItems(current.config), loaded: current.loaded }), [current.config, current.loaded]);
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

export const useNavigation = () => useContext(NavigationContext);
