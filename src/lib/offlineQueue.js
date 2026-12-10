const STORAGE_KEY = "pos_pending_transactions";

// Firestore signals a connectivity problem with error.code === "unavailable".
// We also treat the browser's own offline signal as authoritative, since a
// stale/slow connection can fail in ways Firestore doesn't label that way.
export function isOfflineError(error) {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  return error?.code === "unavailable";
}

export function getPendingTransactions() {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (error) {
    console.error("Failed to read pending transactions queue: ", error);
    return [];
  }
}

function savePendingTransactions(queue) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(queue));
  } catch (error) {
    console.error("Failed to persist pending transactions queue: ", error);
  }
}

// localId doubles as the sale's transactions/{id} doc ID when it syncs
// (pass the sale's pre-assigned id), which is what makes a sync retry -
// or two tabs flushing the same queue - idempotent.
export function queueTransaction(payload, localId) {
  const queue = getPendingTransactions();
  if (localId && queue.some((entry) => entry.localId === localId)) {
    return queue.find((entry) => entry.localId === localId);
  }
  const entry = {
    localId: localId || `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    queuedAt: new Date().toISOString(),
    payload,
  };
  queue.push(entry);
  savePendingTransactions(queue);
  return entry;
}

export function removePendingTransaction(localId) {
  savePendingTransactions(getPendingTransactions().filter((entry) => entry.localId !== localId));
}

// A queued sale Firestore rejected for a reason retrying won't fix (out of
// stock, or the cashier who rang it up was deactivated - see
// firestore.rules). Kept in the queue, never dropped, but skipped by the
// automatic flush until someone retries it from the Register.
export function markPendingTransactionFailed(localId, reason) {
  savePendingTransactions(
    getPendingTransactions().map((entry) =>
      entry.localId === localId ? { ...entry, failedReason: reason, failedAt: new Date().toISOString() } : entry
    )
  );
}

export function clearPendingTransactionFailures() {
  savePendingTransactions(
    getPendingTransactions().map(({ failedReason, failedAt, ...entry }) => entry)
  );
}
