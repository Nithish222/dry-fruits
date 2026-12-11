"use client";

import { useState, useEffect, createContext, useContext } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { usePathname, useRouter } from 'next/navigation';

const AuthContext = createContext();
const ROLES = ['owner', 'cashier'];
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
  const uid = user?.uid || null;
  useEffect(() => {
    if (!uid) return;
    const unsubscribe = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        const next = profileFromDoc(snap.exists() ? snap.data() : null);
        writeCachedRole(uid, next.role);
        setProfile({ uid, role: next.role, name: next.name, loaded: true });
        if (next.deactivated) signOut(auth).catch((error) => console.error('Sign-out failed: ', error));
      },
      (error) => {
        if (error?.code === 'permission-denied') {
          setProfile({ uid, role: null, name: null, loaded: true });
          return;
        }
        // Offline with nothing cached - keep the last known role rather
        // than locking the till out; the rules still enforce the real one.
        console.error('Could not verify access: ', error);
        setProfile({ uid, role: readCachedRole(uid), name: null, loaded: true });
      }
    );
    return () => unsubscribe();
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
