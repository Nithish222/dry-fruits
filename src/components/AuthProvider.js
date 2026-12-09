"use client";

import { useState, useEffect, createContext, useContext } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { usePathname, useRouter } from 'next/navigation';

const AuthContext = createContext();

// Firestore rules only let a signed-in user in if they have a users/{uid}
// doc not marked active: false (see firestore.rules). Mirrors that check
// so an account without one gets a clear "no access" screen instead of a
// page full of permission errors. "granted" | "denied" | null (checking).
async function checkAccess(uid) {
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    return snap.exists() && snap.data().active !== false ? 'granted' : 'denied';
  } catch (error) {
    if (error?.code === 'permission-denied') return 'denied';
    // Offline with nothing cached - don't lock the till out; the rules
    // still enforce access on every read/write once back online.
    console.error('Could not verify access: ', error);
    return 'granted';
  }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [access, setAccess] = useState({ uid: null, status: null });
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
    checkAccess(uid).then((status) => {
      if (!cancelled) setAccess({ uid, status });
    });
    return () => {
      cancelled = true;
    };
  }, [uid]);

  const accessStatus = uid && access.uid === uid ? access.status : null;
  const loading = authLoading || (!!uid && accessStatus === null);
  const hasAccess = !!uid && accessStatus === 'granted';

  return <AuthContext.Provider value={{ user, loading, hasAccess }}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
