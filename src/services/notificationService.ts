import { createHash, randomUUID } from "node:crypto";
import { notFound } from "../lib/errors.js";
import type { Store } from "./store.js";
import { bumpDaily } from "./dailyStats.js";
import { ALL_USERS_TOPIC, type PushSender } from "./pushService.js";

// Server-side notification center + FCM delivery.
//
// Storage model (Firestore via the Store contract, Admin SDK only):
// - notifications/{id}            one record per announcement/message.
//     targetUid: "" = broadcast to every user, otherwise one user.
// - notification_reads/{uid}_{id} read state per user (broadcasts have
//     no per-user copy, so reads live here instead of duplicating docs).
// - user_devices/{sha256(token)}  FCM token registered to a user. The doc
//     id is a hash so a token can never inject path segments; the token
//     itself is stored because the server must be able to send to it.
//
// Delivery is best-effort: the in-app inbox is the durable record, FCM is
// the wake-up signal. A push failure never fails the API request.

export const NOTIFICATION_KINDS = [
  "announcement",
  "reply",
  "release",
  "maintenance",
  "custom",
  // One push per developer reply in a /me/thread conversation.
  "chat_reply",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** In-app destinations a notification may deep-link to (allow-list only). */
export const NOTIFICATION_ROUTES = [
  "reader",
  "chat",
  "settings",
  "releases",
  "prayer",
  "azkar",
  "khatma",
] as const;
export type NotificationRoute = (typeof NOTIFICATION_ROUTES)[number];

export interface AppNotification {
  notificationId: string;
  title: string;
  body: string;
  kind: NotificationKind;
  route?: NotificationRoute;
  targetUid: string; // "" = broadcast
  feedbackId?: string;
  createdAt: string;
  expiresAt?: string;
}

export interface UserNotificationView extends AppNotification {
  read: boolean;
}

export interface UserDevice {
  deviceId: string;
  uid: string;
  token: string;
  platform: "android";
  active: boolean;
  updatedAt: string;
}

export interface CreateNotificationInput {
  title: string;
  body: string;
  kind?: NotificationKind;
  route?: NotificationRoute;
  targetUid?: string;
  feedbackId?: string;
  expiresInDays?: number;
}

const notificationsPath = (id: string) => `notifications/${id}`;
const readPath = (uid: string, id: string) => `notification_reads/${uid}_${id}`;
const deviceDocId = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export async function createNotification(
  store: Store,
  input: CreateNotificationInput,
): Promise<AppNotification> {
  const now = new Date();
  const record: AppNotification = {
    notificationId: randomUUID(),
    title: input.title,
    body: input.body,
    kind: input.kind ?? "announcement",
    ...(input.route ? { route: input.route } : {}),
    targetUid: input.targetUid ?? "",
    ...(input.feedbackId ? { feedbackId: input.feedbackId } : {}),
    createdAt: now.toISOString(),
    ...(input.expiresInDays
      ? {
          expiresAt: new Date(
            now.getTime() + input.expiresInDays * 86_400_000,
          ).toISOString(),
        }
      : {}),
  };
  await store.set(notificationsPath(record.notificationId), record);
  await bumpDaily(store, "notifications");
  return record;
}

/** Maximum FCM devices kept per user; the oldest is evicted beyond it. */
export const maxDevicesPerUser = 20;

export async function registerUserDevice(
  store: Store,
  uid: string,
  token: string,
  platform: "android" = "android",
  push?: PushSender,
): Promise<UserDevice> {
  const deviceId = deviceDocId(token);
  // Bound per-user growth: any authenticated account could otherwise create
  // unlimited device documents. Evict the least recently updated token.
  const rows = (await store.query("user_devices", {
    where: [["uid", "==", uid]],
    limit: maxDevicesPerUser + 1,
  })) as UserDevice[];
  if (!rows.some((r) => r.deviceId === deviceId) && rows.length >= maxDevicesPerUser) {
    rows.sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1));
    await store.delete(`user_devices/${rows[0]!.deviceId}`);
  }
  const device: UserDevice = {
    deviceId,
    uid,
    token,
    platform,
    active: true,
    updatedAt: new Date().toISOString(),
  };
  await store.set(`user_devices/${deviceId}`, device);
  // Best-effort: join the broadcast topic so announcements reach this
  // device without the server enumerating every token on each send.
  if (push) {
    try {
      await push.subscribeToTopic([token], ALL_USERS_TOPIC);
    } catch {
      // Topic membership is an optimization; token sends still work.
    }
  }
  return device;
}

export async function unregisterUserDevice(
  store: Store,
  uid: string,
  token: string,
  push?: PushSender,
): Promise<void> {
  const path = `user_devices/${deviceDocId(token)}`;
  const existing = await store.get<UserDevice>(path);
  if (!existing || existing.uid !== uid) return;
  await store.delete(path);
  if (push) {
    try {
      await push.unsubscribeFromTopic([token], ALL_USERS_TOPIC);
    } catch {
      // The token is gone server-side; unsubscribe failure is harmless.
    }
  }
}

export async function listUserTokens(
  store: Store,
  uid: string,
): Promise<string[]> {
  const rows = (await store.query("user_devices", {
    where: [["uid", "==", uid]],
    limit: 20,
  })) as UserDevice[];
  return rows.filter((r) => r.active && r.token).map((r) => r.token);
}

/**
 * Records a notification and delivers it over FCM when a sender is
 * configured. Returns whether a push attempt was made. Push failures are
 * swallowed (the inbox record is the durable copy); permanently invalid
 * tokens are cleaned up.
 */
export async function sendNotification(
  store: Store,
  push: PushSender | undefined,
  input: CreateNotificationInput,
): Promise<{ notification: AppNotification; pushed: boolean }> {
  const notification = await createNotification(store, input);
  if (!push) return { notification, pushed: false };
  const payload = {
    title: notification.title,
    body: notification.body,
    data: {
      notificationId: notification.notificationId,
      kind: notification.kind,
      ...(notification.route ? { route: notification.route } : {}),
      ...(notification.feedbackId
        ? { feedbackId: notification.feedbackId }
        : {}),
    },
  };
  try {
    if (notification.targetUid) {
      const tokens = await listUserTokens(store, notification.targetUid);
      if (tokens.length > 0) {
        const { invalidTokens } = await push.sendToTokens(tokens, payload);
        for (const t of invalidTokens) {
          await store.delete(`user_devices/${deviceDocId(t)}`);
        }
      }
    } else {
      await push.sendToTopic(ALL_USERS_TOPIC, payload);
    }
    return { notification, pushed: true };
  } catch {
    return { notification, pushed: false };
  }
}

export interface AdminNotificationRow extends AppNotification {
  /** Number of users who marked this notification read (0 when none). */
  readCount: number;
}

export interface AdminNotificationList {
  notifications: AdminNotificationRow[];
  /** True when the notification scan hit its cap (older ones may be missing). */
  capped: boolean;
  /** True when the read-state scan hit its cap (readCount may be low). */
  readCountsCapped: boolean;
}

/**
 * Dashboard view of the notification center: newest first with per-record read
 * counts. Both scans are hard-capped so the endpoint stays bounded; the caps
 * are reported instead of silently truncating.
 */
export async function listAdminNotifications(
  store: Store,
  limit = 50,
): Promise<AdminNotificationList> {
  const cap = Math.min(Math.max(limit, 1), 100);
  const scanCap = 200;
  const readsCap = 1000;
  const [rows, reads] = await Promise.all([
    store.query("notifications", {
      order: ["createdAt", "desc"],
      limit: scanCap,
    }) as Promise<AppNotification[]>,
    store.query("notification_reads", { limit: readsCap }) as Promise<
      Array<{ notificationId: string }>
    >,
  ]);
  const readCounts = new Map<string, number>();
  for (const r of reads) {
    if (!r.notificationId) continue;
    readCounts.set(r.notificationId, (readCounts.get(r.notificationId) ?? 0) + 1);
  }
  return {
    notifications: rows.slice(0, cap).map((n) => ({
      ...n,
      readCount: readCounts.get(n.notificationId) ?? 0,
    })),
    capped: rows.length > cap,
    readCountsCapped: reads.length >= readsCap,
  };
}

export async function listMyNotifications(
  store: Store,
  uid: string,
  limit = 50,
): Promise<UserNotificationView[]> {
  const cap = Math.min(Math.max(limit, 1), 100);
  // No orderBy here on purpose: targetUid + createdAt needs a composite
  // Firestore index, and when the index is missing the whole inbox returned
  // HTTP 500. Sorting happens in memory below; the hard cap bounds the scan.
  const scanCap = 500;
  const [mine, broadcasts, reads] = await Promise.all([
    store.query("notifications", {
      where: [["targetUid", "==", uid]],
      limit: scanCap,
    }) as Promise<AppNotification[]>,
    store.query("notifications", {
      where: [["targetUid", "==", ""]],
      limit: scanCap,
    }) as Promise<AppNotification[]>,
    store.query("notification_reads", {
      where: [["uid", "==", uid]],
      limit: 500,
    }) as Promise<Array<{ notificationId: string }>>,
  ]);
  const readIds = new Set(reads.map((r) => r.notificationId));
  const now = new Date().toISOString();
  const merged = [...mine, ...broadcasts]
    .filter((n) => !n.expiresAt || n.expiresAt > now)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, cap);
  return merged.map((n) => ({ ...n, read: readIds.has(n.notificationId) }));
}

async function assertVisible(
  store: Store,
  uid: string,
  notificationId: string,
): Promise<AppNotification> {
  const record = await store.get<AppNotification>(
    notificationsPath(notificationId),
  );
  if (!record || (record.targetUid !== "" && record.targetUid !== uid)) {
    throw notFound();
  }
  return record;
}

export async function markNotificationRead(
  store: Store,
  uid: string,
  notificationId: string,
): Promise<void> {
  await assertVisible(store, uid, notificationId);
  await store.set(readPath(uid, notificationId), {
    uid,
    notificationId,
    readAt: new Date().toISOString(),
  });
}

/** Deletes one notification and every per-user read row that points at it. */
export async function deleteNotification(store: Store, notificationId: string): Promise<boolean> {
  const path = notificationsPath(notificationId);
  if (!(await store.get(path))) return false;
  const reads = (await store.query("notification_reads", {
    where: [["notificationId", "==", notificationId]],
    limit: 500,
  })) as Array<{ uid?: string }>;
  for (const r of reads) {
    if (!r.uid) continue;
    await store.delete(readPath(r.uid, notificationId));
  }
  await store.delete(path);
  return true;
}

/** Clears the whole notification center. Returns how many were removed. */
export async function deleteAllNotifications(
  store: Store,
  limit = 500,
): Promise<{ deleted: number; remaining: boolean }> {
  const rows = (await store.query("notifications", { limit })) as Array<{ notificationId?: string }>;
  let deleted = 0;
  for (const row of rows) {
    if (!row.notificationId) continue;
    if (await deleteNotification(store, row.notificationId)) deleted++;
  }
  return { deleted, remaining: rows.length >= limit };
}

export async function markAllNotificationsRead(
  store: Store,
  uid: string,
): Promise<number> {
  const items = await listMyNotifications(store, uid, 100);
  const unread = items.filter((i) => !i.read);
  const readAt = new Date().toISOString();
  // One batched write instead of up to 100 sequential round trips.
  await store.batchSet(
    unread.map((item) => ({
      path: readPath(uid, item.notificationId),
      data: { uid, notificationId: item.notificationId, readAt },
    })),
  );
  return unread.length;
}
