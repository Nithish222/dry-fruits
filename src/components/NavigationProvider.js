"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/components/AuthProvider";
import { NAV_SETTINGS_DOC, resolveNavItems } from "@/lib/navigation";

const NavigationContext = createContext({ items: resolveNavItems(null), loaded: false, confirmed: false });

// Live copy of settings/navigation (sidebar order + switched-off pages),
// shared by the Sidebar, the route guard in AppShell and the Sidebar Setup
// page. Only subscribes once the user is known to be staff - the rules
// reject the read otherwise.
//
//   loaded    - some copy has arrived (possibly from the local cache).
//               Good enough to draw the sidebar in the saved order.
//   confirmed - the server has answered (or the till is offline, so the
//               cache is the best there is). Only then may the route guard
//               bounce someone off a switched-off page: Firestore's
//               persistent cache can hold an old "off" for a page the owner
//               has since switched back on.
//
// Until loaded (or if the read errors) the default order with every page
// on is used.
export function NavigationProvider({ children }) {
  const { user, hasAccess } = useAuth();
  const uid = hasAccess ? user?.uid : null;
  const [state, setState] = useState({ uid: null, config: null, loaded: false, confirmed: false });

  useEffect(() => {
    if (!uid) return;
    const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;
    return onSnapshot(
      doc(db, ...NAV_SETTINGS_DOC),
      { includeMetadataChanges: true },
      (snap) => {
        const confirmed = !snap.metadata.fromCache || isOffline();
        // Always take the newest data (a cache-only event can carry a local
        // write, e.g. the owner saving on a till whose connection dropped),
        // but once the server has answered, never un-confirm.
        setState((prev) => ({
          uid,
          config: snap.exists() ? snap.data() : null,
          loaded: true,
          confirmed: confirmed || (prev.uid === uid && prev.confirmed),
        }));
      },
      (error) => {
        console.error("Failed to load sidebar settings: ", error);
        // Never bounce anyone on a setting we couldn't read.
        setState({ uid, config: null, loaded: true, confirmed: false });
      }
    );
  }, [uid]);

  const current = state.uid === uid ? state : { config: null, loaded: false, confirmed: false };
  const value = useMemo(
    () => ({ items: resolveNavItems(current.config), loaded: current.loaded, confirmed: current.confirmed }),
    [current.config, current.loaded, current.confirmed]
  );
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

export const useNavigation = () => useContext(NavigationContext);
