import { NextResponse } from "next/server";
import { getApps, initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

// Server-only Admin SDK access for route handlers. This app is deployed on
// Vercel, not a GCP-hosted runtime, so bare initializeApp() (Application
// Default Credentials) has no metadata server to resolve against. Uses the
// service account provisioned as GOOGLE_CLOUD_PROJECT_ID/
// GOOGLE_CLOUD_CLIENT_EMAIL/GOOGLE_CLOUD_PRIVATE_KEY on Vercel. Private
// keys stored in env vars usually have their newlines escaped as literal
// "\n", hence the .replace().
export function getAdminApp() {
  if (getApps().length) return getApps()[0];
  return initializeApp({
    credential: cert({
      projectId: process.env.GOOGLE_CLOUD_PROJECT_ID,
      clientEmail: process.env.GOOGLE_CLOUD_CLIENT_EMAIL,
      privateKey: (process.env.GOOGLE_CLOUD_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
    }),
  });
}

export const ROLES = ["owner", "cashier"];

// Verifies the Bearer ID token and the caller's users/{uid} doc - the same
// allowlist firestore.rules enforces, which the Admin SDK bypasses, so
// every route has to check it itself. Returns { uid, role, profile } on
// success or { error: NextResponse } (401/403/500) to return as-is.
export async function authorizeRequest(request, { roles = ROLES } = {}) {
  const idToken = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!idToken) return { error: NextResponse.json({ error: "Unauthorized." }, { status: 401 }) };

  const app = getAdminApp();
  let decoded;
  try {
    // checkRevoked: a deactivated user's tokens are revoked (see the staff
    // route), so they stop working here immediately rather than in an hour.
    decoded = await getAuth(app).verifyIdToken(idToken, true);
  } catch (error) {
    console.error("Invalid or revoked token: ", error);
    return { error: NextResponse.json({ error: "Unauthorized." }, { status: 401 }) };
  }

  try {
    const snap = await getFirestore(app).collection("users").doc(decoded.uid).get();
    const profile = snap.exists ? snap.data() : null;
    if (!profile || profile.active === false || !roles.includes(profile.role)) {
      return { error: NextResponse.json({ error: "Forbidden." }, { status: 403 }) };
    }
    return { uid: decoded.uid, role: profile.role, profile };
  } catch (error) {
    console.error("Access check failed: ", error);
    return { error: NextResponse.json({ error: "Access check failed - try again." }, { status: 500 }) };
  }
}
