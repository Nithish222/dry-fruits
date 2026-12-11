"use client";
import { useCallback, useEffect, useState } from "react";
import { auth } from "@/lib/firebase";
import { formatDateTime } from "@/lib/format";
import PageHeader from "@/components/ui/PageHeader";
import Card from "@/components/ui/Card";
import Button from "@/components/ui/Button";
import Input from "@/components/ui/Input";
import Select from "@/components/ui/Select";
import Badge from "@/components/ui/Badge";
import Modal from "@/components/ui/Modal";
import Skeleton from "@/components/ui/Skeleton";
import { Plus } from "@/components/ui/icons";
import { Table, THead, Th, Tr, Td } from "@/components/ui/Table";

const ROLE_LABELS = { owner: "Owner", cashier: "Cashier" };
const EMPTY_FORM = { name: "", email: "", password: "", role: "cashier" };

// Owner-only (route guard in AppShell, and /api/staff checks the role
// server-side). All changes go through /api/staff - users/{uid} docs
// aren't client-writable, and creating a login needs the Admin SDK since
// public sign-up is off.
async function staffApi(method, body) {
  const idToken = await auth.currentUser?.getIdToken();
  const res = await fetch("/api/staff", {
    method,
    headers: { Authorization: `Bearer ${idToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

export default function StaffPage() {
  const [staff, setStaff] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busyUid, setBusyUid] = useState(null);
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const { staff } = await staffApi("GET");
      setStaff(staff);
      setLoadError("");
    } catch (error) {
      console.error("Failed to load staff: ", error);
      setLoadError(error.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Runs once on mount; refresh() only sets state after its await.
    refresh(); // eslint-disable-line react-hooks/set-state-in-effect
  }, [refresh]);

  const update = async (member, change, confirmText) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusyUid(member.uid);
    try {
      await staffApi("PATCH", { uid: member.uid, ...change });
      await refresh();
    } catch (error) {
      alert(error.message);
    } finally {
      setBusyUid(null);
    }
  };

  const closeAdd = () => {
    setShowAdd(false);
    setForm(EMPTY_FORM);
    setFormError("");
  };

  const handleAdd = async () => {
    setSaving(true);
    setFormError("");
    try {
      await staffApi("POST", form);
      closeAdd();
      await refresh();
    } catch (error) {
      setFormError(error.message);
    } finally {
      setSaving(false);
    }
  };

  const actionsFor = (member) => {
    if (member.isSelf) return <span className="text-xs text-warmgray-400">You</span>;
    const busy = busyUid === member.uid;
    const otherRole = member.role === "owner" ? "cashier" : "owner";
    return (
      <div className="flex items-center justify-end gap-2 flex-wrap">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() =>
            update(
              member,
              { role: otherRole },
              otherRole === "owner"
                ? `Make ${member.name} an owner? Owners can see costs and profit, change prices, cancel vouchers and manage staff.`
                : null
            )
          }
        >
          Make {ROLE_LABELS[otherRole]}
        </Button>
        <Button
          variant={member.active ? "danger" : "secondary"}
          size="sm"
          disabled={busy}
          onClick={() =>
            update(
              member,
              { active: !member.active },
              member.active ? `Deactivate ${member.name}? Any open session is signed out straight away, and they can't log in until reactivated.` : null
            )
          }
        >
          {member.active ? "Deactivate" : "Reactivate"}
        </Button>
      </div>
    );
  };

  return (
    <main className="p-6 md:p-8 h-full flex flex-col w-full bg-cream-50 dark:bg-cream-950 min-h-screen transition-colors duration-300">
      <PageHeader
        title="Staff"
        subtitle="Who can sign in, and what they can do"
        className="flex-shrink-0"
        actions={
          <Button variant="primary" size="md" onClick={() => setShowAdd(true)}>
            <Plus className="w-4 h-4" /> Add Staff
          </Button>
        }
      />

      <p className="mb-4 text-sm text-warmgray-500 dark:text-warmgray-400 max-w-2xl">
        Cashiers can use the Register and Sales History. They can&apos;t see costs or profit, process returns, record khata payments, or open any other page.
      </p>

      {loadError && <p className="mb-4 text-sm font-semibold text-rust-600 dark:text-rust-400">{loadError}</p>}

      <Card padding="p-0" className="overflow-hidden">
        <Table variant="comfortable">
          <THead>
            <Th>Name</Th>
            <Th>Email</Th>
            <Th>Role</Th>
            <Th>Status</Th>
            <Th>Last sign-in</Th>
            <Th align="right" />
          </THead>
          <tbody>
            {loading ? (
              Array.from({ length: 2 }).map((_, i) => (
                <Tr key={i}>
                  <Td colSpan="6">
                    <Skeleton className="h-4 w-full" />
                  </Td>
                </Tr>
              ))
            ) : staff.length === 0 ? (
              <tr>
                <td colSpan="6" className="px-6 py-10 text-warmgray-500 dark:text-warmgray-400">
                  No staff yet.
                </td>
              </tr>
            ) : (
              staff.map((member) => (
                <Tr key={member.uid}>
                  <Td className="font-semibold">{member.name || "—"}</Td>
                  <Td className="text-warmgray-500 dark:text-warmgray-400">{member.email || "—"}</Td>
                  <Td>
                    {member.role ? (
                      <Badge variant={member.role === "owner" ? "info" : "neutral"} size="sm">
                        {ROLE_LABELS[member.role]}
                      </Badge>
                    ) : (
                      <Badge variant="warning" size="sm">No role</Badge>
                    )}
                  </Td>
                  <Td>
                    <Badge variant={member.active ? "success" : "neutral"} size="sm">
                      {member.active ? "Active" : "Deactivated"}
                    </Badge>
                  </Td>
                  <Td className="text-xs text-warmgray-500 dark:text-warmgray-400">
                    {member.lastSignIn ? formatDateTime(new Date(member.lastSignIn)) : "Never"}
                  </Td>
                  <Td align="right">{actionsFor(member)}</Td>
                </Tr>
              ))
            )}
          </tbody>
        </Table>
      </Card>

      <Modal
        isOpen={showAdd}
        // Not closable mid-save (Esc, backdrop, ✕) - closing would reset the
        // form, then a failed request would leave a stale error behind.
        onClose={saving ? undefined : closeAdd}
        title="Add Staff"
        footer={
          <div className="flex gap-3">
            <Button variant="secondary" size="md" className="flex-1" onClick={closeAdd} disabled={saving}>
              Cancel
            </Button>
            <Button variant="primary" size="md" className="flex-1" onClick={handleAdd} disabled={saving}>
              {saving ? "Creating..." : "Create Login"}
            </Button>
          </div>
        }
      >
        <div className="p-5 space-y-3">
          <Input label="Name" size="sm" className="w-full" autoComplete="off" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input
            label="Email"
            type="email"
            size="sm"
            className="w-full"
            autoComplete="off"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
          <Input
            label="Temporary password"
            type="text"
            size="sm"
            className="w-full"
            // "new-password" is honoured where "off" isn't - keeps password
            // managers from offering the owner's own saved login.
            autoComplete="new-password"
            placeholder="At least 8 characters"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
          <Select label="Role" size="sm" className="w-full" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            <option value="cashier">Cashier</option>
            <option value="owner">Owner</option>
          </Select>
          <p className="text-xs text-warmgray-500 dark:text-warmgray-400">
            Share the email and password with them in person. They sign in on the normal login page.
          </p>
          {formError && <p className="text-sm font-semibold text-rust-600 dark:text-rust-400">{formError}</p>}
        </div>
      </Modal>
    </main>
  );
}
