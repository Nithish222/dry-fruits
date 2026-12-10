"use client";

import { useEffect } from "react";
import { useAuth } from "@/components/AuthProvider";
import { usePathname, useRouter } from "next/navigation";
import { signOut } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { canAccessPath } from "@/lib/roles";
import Sidebar from "@/components/Sidebar";

const fullScreenMessage = "w-full h-screen flex items-center justify-center bg-cream-50 dark:bg-cream-950 text-ink-900 dark:text-ink-50";

export default function AppShell({ children }) {
  const { user, loading, hasAccess, role } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const allowed = canAccessPath(role, pathname);

  // Cashiers only get the Register and Sales History - anything else
  // (typed URL, old bookmark) bounces back to the Register.
  useEffect(() => {
    if (!loading && user && hasAccess && pathname !== "/login" && !allowed) {
      router.replace("/");
    }
  }, [loading, user, hasAccess, allowed, pathname, router]);

  if (loading) {
    return <div className={fullScreenMessage}>Loading...</div>;
  }

  // Don't show the main layout shell on the login page
  if (pathname === '/login') {
    return <>{children}</>;
  }

  // Signed in, but not on the staff allowlist (no users/{uid} doc, no
  // role, or marked inactive) - Firestore would reject every read anyway.
  if (user && !hasAccess) {
    return (
      <div className="w-full h-screen flex items-center justify-center bg-cream-50 dark:bg-cream-950 px-4">
        <div className="max-w-md w-full p-8 space-y-4 bg-white dark:bg-warmgray-900 rounded-2xl shadow-lg text-center">
          <h1 className="text-xl font-black text-ink-900 dark:text-ink-50">No access</h1>
          <p className="text-sm text-warmgray-600 dark:text-warmgray-400">
            {user.email || "This account"} isn&apos;t set up to use this app yet. Ask the owner to give you access.
          </p>
          <button
            onClick={() => signOut(auth)}
            className="w-full py-3 px-4 font-bold text-white bg-clay-400 rounded-lg hover:bg-clay-600"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  // Waiting on the redirect above - render nothing owner-only meanwhile.
  if (user && !allowed) {
    return <div className={fullScreenMessage}>Loading...</div>;
  }

  // Show the main layout shell for all other authenticated pages
  return (
    <div className="h-full m-0 p-0 flex overflow-hidden bg-cream-50 dark:bg-cream-950 font-sans">
      <Sidebar />
      <main className="flex-1 h-full overflow-y-auto bg-cream-50 dark:bg-cream-950 pt-16 lg:pt-0">
        {children}
      </main>
    </div>
  );
}
