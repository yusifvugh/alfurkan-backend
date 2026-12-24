import { badRequest, serviceUnavailable } from "../lib/errors.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import type { UserAdmin } from "./userAdminService.js";
import { writeAudit } from "./auditService.js";

// Suspension is the console's "ban" control: the Firebase Auth account is
// disabled (new sign-ins and refreshes stop working) and a marker document
// makes existing sessions fail immediately. Both are needed: disabling alone
// leaves a valid ID token working until it expires.

export const USER_STATUS_PATH = (uid: string) => `user_status/${uid}`;

export interface UserStatus {
  uid: string;
  suspended: boolean;
  reasonAr?: string;
  updatedAt: string;
  updatedBy: string;
}

const CACHE_TTL_MS = 20_000;
const cache = new WeakMap<object, Map<string, { at: number; suspended: boolean }>>();

export function invalidateUserStatusCache(store: Store, uid?: string): void {
  const map = cache.get(store);
  if (!map) return;
  if (uid) map.delete(uid);
  else cache.delete(store);
}

export async function readStatus(store: Store, uid: string): Promise<UserStatus | null> {
  return store.get<UserStatus>(USER_STATUS_PATH(uid));
}

/** Fail-closed only on a real marker; a store error must not lock users out. */
export async function isSuspended(store: Store, uid: string): Promise<boolean> {
  let map = cache.get(store);
  if (!map) {
    map = new Map();
    cache.set(store, map);
  }
  const hit = map.get(uid);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.suspended;
  let suspended = false;
  try {
    const doc = await store.get<UserStatus>(USER_STATUS_PATH(uid));
    suspended = doc?.suspended === true;
  } catch {
    suspended = false;
  }
  map.set(uid, { at: Date.now(), suspended });
  return suspended;
}

export async function setSuspended(
  store: Store,
  userAdmin: UserAdmin | undefined,
  identity: Identity,
  uid: string,
  suspended: boolean,
  reasonAr: string,
  requestId: string,
): Promise<UserStatus> {
  if (!userAdmin?.setDisabled) throw serviceUnavailable("Auth admin access is not configured");
  if (uid === identity.uid) throw badRequest("You cannot suspend your own account");
  if (reasonAr.length > 200) throw badRequest("reason must be at most 200 characters");

  // Disable first: if the marker write then fails, the account is still
  // blocked at sign-in and the next console action can retry the marker.
  await userAdmin.setDisabled(uid, suspended);

  const doc: UserStatus = {
    uid,
    suspended,
    ...(reasonAr.trim() ? { reasonAr: reasonAr.trim() } : {}),
    updatedAt: new Date().toISOString(),
    updatedBy: identity.uid,
  };
  await store.set(USER_STATUS_PATH(uid), doc);
  invalidateUserStatusCache(store, uid);

  await writeAudit(store, {
    actorUid: identity.uid,
    action: suspended ? "user.suspend" : "user.unsuspend",
    targetType: "user",
    targetId: uid,
    requestId,
    changeSummary: suspended ? (doc.reasonAr ?? "suspended") : "unsuspended",
  });
  return doc;
}

export async function listSuspended(store: Store, limit = 200): Promise<UserStatus[]> {
  return (await store.query("user_status", {
    where: [["suspended", "==", true]],
    limit,
  })) as UserStatus[];
}
