"use client";

import { useState, useEffect, createContext, useContext } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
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
// Resolves to { role, name } with role "owner" | "cashier" | null (no access).
async function loadProfile(uid) {
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    const data = snap.exists() ? snap.data() : null;
    const role = data && data.active !== false && ROLES.includes(data.role) ? data.role : null;
    writeCachedRole(uid, role);
    return { role, name: data?.name || null };
  } catch (error) {
    if (error?.code === 'permission-denied') return { role: null, name: null };
    console.error('Could not verify access: ', error);
    return { role: readCachedRole(uid), name: null };
  }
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

  // Once per signed-in uid, not per navigation.
  const uid = user?.uid || null;
  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    loadProfile(uid).then(({ role, name }) => {
      if (!cancelled) setProfile({ uid, role, name, loaded: true });
    });
    return () => {
      cancelled = true;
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
