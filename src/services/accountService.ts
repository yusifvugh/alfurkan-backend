import type { Store } from "./store.js";
import { deleteThread, getThread } from "./threadService.js";

// Deleting an account from the console means removing the person's data first
// and the Firebase Auth user last. Everything here is idempotent: a second run
// finds nothing to do and reports zeros instead of failing.

export interface PurgeSummary {
  threadDeleted: boolean;
  devicesDeleted: number;
  notificationReadsDeleted: number;
  membershipDeleted: boolean;
}

export async function purgeUserData(store: Store, uid: string): Promise<PurgeSummary> {
  const summary: PurgeSummary = {
    threadDeleted: false,
    devicesDeleted: 0,
    notificationReadsDeleted: 0,
    membershipDeleted: false,
  };

  if (await getThread(store, uid)) {
    await deleteThread(store, uid);
    summary.threadDeleted = true;
  }

  const devices = (await store.query("user_devices", {
    where: [["uid", "==", uid]],
    limit: 200,
  })) as Array<{ deviceId?: string }>;
  for (const d of devices) {
    if (!d.deviceId) continue;
    await store.delete(`user_devices/${d.deviceId}`);
    summary.devicesDeleted++;
  }

  const reads = (await store.query("notification_reads", {
    where: [["uid", "==", uid]],
    limit: 200,
  })) as Array<{ notificationId?: string }>;
  for (const r of reads) {
    if (!r.notificationId) continue;
    await store.delete(`notification_reads/${uid}_${r.notificationId}`);
    summary.notificationReadsDeleted++;
  }

  return summary;
}

export async function deleteMembership(store: Store, uid: string): Promise<boolean> {
  const path = `admin_memberships/${uid}`;
  if (!(await store.get(path))) return false;
  await store.delete(path);
  return true;
}

/** Every feedback document left from before reports moved to Telegram. */
export async function purgeFeedbackCollection(
  store: Store,
  limit = 200,
): Promise<{ deleted: number; remaining: boolean }> {
  const rows = (await store.query("feedback", { limit })) as Array<{ feedbackId?: string }>;
  let deleted = 0;
  for (const row of rows) {
    if (!row.feedbackId) continue;
    await store.delete(`feedback/${row.feedbackId}`);
    deleted++;
  }
  return { deleted, remaining: rows.length >= limit };
}
