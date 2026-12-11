"use client";

import { useState, useEffect, createContext, useContext } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { usePathname, useRouter } from 'next/navigation';

const AuthContext = createContext();
const ROLES = ['owner', 'cashier'];
const ROLE_RANK = { cashier: 1, owner: 2 };
// Last known role per uid, so a till that reloads while offline (and has
// nothing cached) keeps the role it had instead of being locked out or,
// worse, guessing. Firestore rules still enforce the real role once online.
const ROLE_CACHE_KEY = 'pos_role_cache';

function readCachedRole(uid) {
  try {
    return JSON.parse(localStorage.getItem(ROLE_CACHE_KEY) || '{}')[uid] || null;
  } catch {
    return null;
  }
}

function writeCachedRole(uid, role) {
  try {
    const cache = JSON.parse(localStorage.getItem(ROLE_CACHE_KEY) || '{}');
    if (role) cache[uid] = role;
    else delete cache[uid];
    localStorage.setItem(ROLE_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Storage blocked - just no offline fallback.
  }
}

// Firestore rules only let a signed-in user in if their users/{uid} doc
// exists, isn't marked active: false, and carries a known role (see
// firestore.rules). Mirrors that check so the app can show the right
// pages, or a clear "no access" screen instead of permission errors.
// role is "owner" | "cashier" | null (no access).
function profileFromDoc(data) {
  const role = data && data.active !== false && ROLES.includes(data.role) ? data.role : null;
  return { role, name: data?.name || null, deactivated: data?.active === false };
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [profile, setProfile] = useState({ uid: null, role: null, name: null, loaded: false });
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setUser(user);
      setAuthLoading(false);
      if (!user && pathname !== '/login') {
        router.push('/login');
      }
    });
    return () => unsubscribe();
  }, [router, pathname]);

  // A live listener on the user's own users doc (once per uid, not per
  // navigation), so changes from the Staff page apply straight away on an
  // already-open session: a role change re-routes the app, and
  // deactivation signs the person out. The rules always let a user read
  // their own doc, even when inactive, so this keeps working after they
  // lose access to everything else. Deactivating also disables the login
  // and revokes its sessions (/api/staff), so they can't sign back in.
  //
  // Firestore runs with a persistent IndexedDB cache that outlives sign-out,
  // so a snapshot can be a stale local copy. Only a server-confirmed
  // snapshot may grant-then-revoke, sign someone out, or overwrite the
  // remembered role: otherwise a cashier reactivated by the owner would be
  // signed straight back out by the cached "active: false" copy from their
  // last session. includeMetadataChanges delivers the server confirmation
  // even when its data matches the cache.
  const uid = user?.uid || null;
  useEffect(() => {
    if (!uid) return;
    let unsubscribe = () => {};
    let retryTimer = null;
    let fallbackTimer = null;
    let settledFromServer = false;
    let failures = 0;
    const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
    const applyRememberedRole = () => setProfile({ uid, role: readCachedRole(uid), name: null, loaded: true });

    const subscribe = () => {
      unsubscribe = onSnapshot(
        doc(db, 'users', uid),
        { includeMetadataChanges: true },
        (snap) => {
          const next = profileFromDoc(snap.exists() ? snap.data() : null);

          if (snap.metadata.fromCache) {
            if (settledFromServer) return; // already have the server's answer
            const remembered = readCachedRole(uid);
            if (next.role && remembered) {
              // A cached grant can start the session - the server snapshot
              // follows and corrects it, and the rules enforce the real role -
              // but never above the last server-confirmed role, so a demoted
              // owner doesn't flash owner pages from a stale copy.
              const role = ROLE_RANK[next.role] <= ROLE_RANK[remembered] ? next.role : remembered;
              setProfile({ uid, role, name: next.name, loaded: true });
            } else if (next.role && isOffline()) {
              setProfile({ uid, role: next.role, name: next.name, loaded: true });
            } else if (isOffline()) {
              // Cached "no access" or no cached doc at all, and no server to
              // ask: fall back to the last role this device saw confirmed.
              applyRememberedRole();
            }
            // Online with a cached "no access", or a cached role this device
            // has never seen confirmed: wait for the server rather than act
            // on a stale copy.
            return;
          }

          settledFromServer = true;
          failures = 0;
          clearTimeout(fallbackTimer);
          writeCachedRole(uid, next.role);
          setProfile({ uid, role: next.role, name: next.name, loaded: true });
          if (next.deactivated) signOut(auth).catch((error) => console.error('Sign-out failed: ', error));
        },
        (error) => {
          if (error?.code === 'permission-denied') {
            setProfile({ uid, role: null, name: null, loaded: true });
            return;
          }
          // A listener that errors is closed for good - resubscribe, or
          // deactivation and role changes would stop reaching this session.
          // Backs off 5s, 10s, 20s... up to 5 min so a persistent error
          // doesn't spin. Meanwhile keep the last confirmed role; the rules
          // enforce it.
          const delay = Math.min(5000 * 2 ** failures, 5 * 60 * 1000);
          failures += 1;
          console.error(`Access listener failed, retrying in ${delay / 1000}s: `, error);
          if (!settledFromServer) applyRememberedRole();
          retryTimer = setTimeout(subscribe, delay);
        }
      );
    };

    subscribe();
    // Online but the server never answers (flaky connection): don't hold
    // the loading screen forever - use the last confirmed role.
    fallbackTimer = setTimeout(() => {
      if (!settledFromServer) setProfile((prev) => (prev.uid === uid && prev.loaded ? prev : { uid, role: readCachedRole(uid), name: null, loaded: true }));
    }, 8000);

    return () => {
      unsubscribe();
      clearTimeout(retryTimer);
      clearTimeout(fallbackTimer);
    };
  }, [uid]);

  const current = uid && profile.uid === uid ? profile : null;
  // Held true until the role is known, so owner-only pages never flash for
  // a cashier before the route guard kicks in.
  const loading = authLoading || (!!uid && !current?.loaded);
  const role = current?.role || null;

  const value = {
    user,
    loading,
    role,
    staffName: current?.name || null,
    hasAccess: !!role,
    isOwner: role === 'owner',
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
