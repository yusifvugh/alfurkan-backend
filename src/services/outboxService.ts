import type { Store } from "./store.js";

export interface OutboxJob {
  jobId: string;
  status: "pending" | "inflight" | "sent" | "done" | "failed";
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  leaseUntil: string | null;
  createdAt: string;
  lastError?: string | null;
}

// Claims up to `batch` due jobs (read-before-write), setting inflight + lease.
// Idempotent dispatch is the caller's responsibility (stable jobId).
export async function claimDue(
  store: Store,
  collection: string,
  batch: number,
  leaseMs: number,
): Promise<Array<Record<string, unknown>>> {
  const now = new Date();
  const due = (await store.query(collection, {
    where: [
      ["status", "==", "pending"],
      ["nextAttemptAt", "<=", now.toISOString()],
    ],
    order: ["nextAttemptAt", "asc"],
    limit: batch,
  })) as Array<Record<string, unknown>>;
  const claimed: Array<Record<string, unknown>> = [];
  for (const job of due) {
    const jobId = String(job["jobId"]);
    await store.runTransaction(async (tx) => {
      const cur = await tx.get<OutboxJob>(`${collection}/${jobId}`);
      if (!cur || cur.status !== "pending") return;
      if (new Date(cur.nextAttemptAt).getTime() > now.getTime()) return;
      tx.set(`${collection}/${jobId}`, {
        ...cur,
        status: "inflight",
        attempts: cur.attempts + 1,
        leaseUntil: new Date(now.getTime() + leaseMs).toISOString(),
      } satisfies OutboxJob);
      claimed.push({ ...cur, status: "inflight" });
    });
  }
  return claimed;
}

export async function completeJob(
  store: Store,
  collection: string,
  jobId: string,
  ok: boolean,
  error?: string,
): Promise<void> {
  await store.runTransaction(async (tx) => {
    const cur = await tx.get<OutboxJob>(`${collection}/${jobId}`);
    if (!cur) return;
    if (ok) {
      tx.set(`${collection}/${jobId}`, { ...cur, status: "sent", leaseUntil: null, lastError: null } satisfies OutboxJob);
    } else if (cur.attempts >= cur.maxAttempts) {
      tx.set(`${collection}/${jobId}`, { ...cur, status: "failed", leaseUntil: null, lastError: error ?? "max attempts" } satisfies OutboxJob);
    } else {
      const backoff = Math.min(2 ** cur.attempts * 1000, 5 * 60_000);
      tx.set(`${collection}/${jobId}`, {
        ...cur,
        status: "pending",
        leaseUntil: null,
        nextAttemptAt: new Date(Date.now() + backoff).toISOString(),
        lastError: error ?? "retry",
      } satisfies OutboxJob);
    }
  });
}

// Reclaims expired inflight leases back to pending (lease recovery).
export async function recoverLeases(store: Store, collection: string, batch = 100): Promise<void> {
  const now = new Date();
  const stuck = (await store.query(collection, {
    where: [
      ["status", "==", "inflight"],
      ["leaseUntil", "<=", now.toISOString()],
    ],
    order: ["leaseUntil", "asc"],
    limit: batch,
  })) as Array<Record<string, unknown>>;
  for (const job of stuck) {
    const jobId = String(job["jobId"]);
    await store.runTransaction(async (tx) => {
      const cur = await tx.get<OutboxJob>(`${collection}/${jobId}`);
      if (!cur || cur.status !== "inflight") return;
      if (!cur.leaseUntil || new Date(cur.leaseUntil).getTime() > now.getTime()) return;
      tx.set(`${collection}/${jobId}`, { ...cur, status: "pending", leaseUntil: null } satisfies OutboxJob);
    });
  }
}