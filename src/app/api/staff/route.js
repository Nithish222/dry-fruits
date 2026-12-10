import { NextResponse } from "next/server";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAdminApp, authorizeRequest, ROLES } from "@/lib/firebaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Owner-only staff management behind the Staff page. Every change goes
// through here (Admin SDK) rather than client writes: users/{uid} docs are
// never client-writable (firestore.rules), and creating a login needs the
// Admin SDK anyway since public sign-up is turned off.

const badRequest = (message) => NextResponse.json({ error: message }, { status: 400 });

// GET - every users/{uid} doc joined with its Auth login.
export async function GET(request) {
  const access = await authorizeRequest(request, { roles: ["owner"] });
  if (access.error) return access.error;
  const app = getAdminApp();

  try {
    const snapshot = await getFirestore(app).collection("users").get();
    const uids = snapshot.docs.map((d) => ({ uid: d.id }));
    const authByUid = new Map();
    // getUsers takes at most 100 identifiers per call.
    for (let i = 0; i < uids.length; i += 100) {
      const result = await getAuth(app).getUsers(uids.slice(i, i + 100));
      for (const u of result.users) authByUid.set(u.uid, u);
    }
    const staff = snapshot.docs.map((d) => {
      const data = d.data();
      const authUser = authByUid.get(d.id);
      return {
        uid: d.id,
        name: data.name || "",
        role: data.role || null,
        active: data.active !== false,
        email: authUser?.email || null,
        lastSignIn: authUser?.metadata?.lastSignInTime || null,
        isSelf: d.id === access.uid,
      };
    });
    staff.sort((a, b) => (a.role === b.role ? a.name.localeCompare(b.name) : a.role === "owner" ? -1 : 1));
    return NextResponse.json({ staff });
  } catch (error) {
    console.error("Failed to list staff: ", error);
    return NextResponse.json({ error: "Failed to load staff - try again." }, { status: 500 });
  }
}

// POST { email, password, name, role } - creates the login and its users doc.
export async function POST(request) {
  const access = await authorizeRequest(request, { roles: ["owner"] });
  if (access.error) return access.error;

  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("Invalid request body.");
  }
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const name = String(body.name || "").trim();
  const role = body.role;
  if (!name) return badRequest("Name is required.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return badRequest("Enter a valid email address.");
  if (password.length < 8) return badRequest("Password must be at least 8 characters.");
  if (!ROLES.includes(role)) return badRequest("Role must be owner or cashier.");

  const app = getAdminApp();
  let created;
  try {
    created = await getAuth(app).createUser({ email, password, displayName: name });
  } catch (error) {
    if (error?.code === "auth/email-already-exists") return badRequest("A login with that email already exists.");
    if (error?.code === "auth/invalid-password") return badRequest("Password is too weak.");
    console.error("Failed to create login: ", error);
    return NextResponse.json({ error: "Failed to create the login - try again." }, { status: 500 });
  }

  try {
    await getFirestore(app).collection("users").doc(created.uid).set({
      name,
      role,
      active: true,
      createdAt: FieldValue.serverTimestamp(),
      createdBy: access.uid,
    });
  } catch (error) {
    // Don't leave a login behind that has no access record.
    console.error("Failed to create users doc, rolling back login: ", error);
    await getAuth(app).deleteUser(created.uid).catch(() => {});
    return NextResponse.json({ error: "Failed to create the staff record - try again." }, { status: 500 });
  }

  return NextResponse.json({ uid: created.uid }, { status: 201 });
}

// PATCH { uid, name?, role?, active? } - edits a staff member. Deactivating
// also disables the login and revokes its sessions, so it stops working
// right away rather than when its ID token expires.
export async function PATCH(request) {
  const access = await authorizeRequest(request, { roles: ["owner"] });
  if (access.error) return access.error;

  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("Invalid request body.");
  }
  const uid = String(body.uid || "");
  if (!uid) return badRequest("uid is required.");

  const update = {};
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return badRequest("Name can't be empty.");
    update.name = name;
  }
  if (body.role !== undefined) {
    if (!ROLES.includes(body.role)) return badRequest("Role must be owner or cashier.");
    update.role = body.role;
  }
  if (body.active !== undefined) update.active = body.active === true;
  if (Object.keys(update).length === 0) return badRequest("Nothing to change.");

  // An owner can't demote or deactivate themselves - otherwise the last
  // owner could lock everyone out of staff management.
  if (uid === access.uid && (update.role === "cashier" || update.active === false)) {
    return badRequest("You can't remove your own owner access. Ask another owner to do it.");
  }

  const app = getAdminApp();
  const db = getFirestore(app);
  const ref = db.collection("users").doc(uid);
  try {
    // In a transaction, re-reading every active owner, so two owners
    // demoting each other at the same moment can't both succeed and leave
    // nobody able to manage staff - one of the two commits retries and
    // sees the other's change.
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return "not-found";
      const target = snap.data();
      const removesOwner =
        target.role === "owner" && target.active !== false && (update.role === "cashier" || update.active === false);
      if (removesOwner) {
        const owners = await tx.get(db.collection("users").where("role", "==", "owner"));
        const otherActiveOwners = owners.docs.filter((d) => d.id !== uid && d.data().active !== false);
        if (otherActiveOwners.length === 0) return "last-owner";
      }
      tx.update(ref, { ...update, updatedAt: FieldValue.serverTimestamp(), updatedBy: access.uid });
      return "ok";
    });
    if (outcome === "not-found") return NextResponse.json({ error: "Staff member not found." }, { status: 404 });
    if (outcome === "last-owner") return badRequest("There must always be at least one active owner.");
    if (update.active !== undefined) {
      await getAuth(app).updateUser(uid, { disabled: !update.active });
      if (!update.active) await getAuth(app).revokeRefreshTokens(uid);
    }
    if (update.name) await getAuth(app).updateUser(uid, { displayName: update.name }).catch(() => {});
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Failed to update staff member: ", error);
    return NextResponse.json({ error: "Failed to save - try again." }, { status: 500 });
  }
}
