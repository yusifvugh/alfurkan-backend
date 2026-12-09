import { notFound, forbiddenPermission } from "../lib/errors.js";

import type { Identity } from "./authService.js";
import type { Store } from "./store.js";

export interface AdminDevice {
  deviceId: string;
  ownerUid: string;
  fcmToken: string;
  platform: "android";
  active: boolean;
  updatedAt: string;
}

function path(id: string): string {
  return `admin_devices/${id}`;
}

export async function registerDevice(store: Store, identity: Identity, deviceId: string, fcmToken: string): Promise<AdminDevice> {
  const dev: AdminDevice = {
    deviceId,
    ownerUid: identity.uid,
    fcmToken,
    platform: "android",
    active: true,
    updatedAt: new Date().toISOString(),
  };
  // Registration used to overwrite blindly: any admin could claim another
  // admin's deviceId (and its FCM token). The ownership check must be inside
  // the transaction to avoid two concurrent registrations both passing it.
  await store.runTransaction(async (tx) => {
    const existing = await tx.get<AdminDevice>(path(deviceId));
    if (existing && existing.ownerUid !== identity.uid) {
      throw forbiddenPermission("Device not owned");
    }
    tx.set(path(deviceId), dev);
  });
  return dev;
}

async function owned(store: Store, identity: Identity, deviceId: string): Promise<AdminDevice> {
  const dev = await store.get<AdminDevice>(path(deviceId));
  if (!dev) throw notFound();
  if (dev.ownerUid !== identity.uid) throw forbiddenPermission("Device not owned");
  return dev;
}

export async function refreshDevice(store: Store, identity: Identity, deviceId: string, fcmToken: string): Promise<void> {
  const dev = await owned(store, identity, deviceId);
  await store.set(path(deviceId), { ...dev, fcmToken, updatedAt: new Date().toISOString() });
}

export async function removeDevice(store: Store, identity: Identity, deviceId: string): Promise<void> {
  await owned(store, identity, deviceId);
  await store.delete(path(deviceId));
}
export async function listDevices(store: Store, limit = 100): Promise<AdminDevice[]> {
  const rows = (await store.query("admin_devices", {
    order: ["updatedAt", "desc"],
    limit: Math.min(Math.max(limit, 1), 100),
  })) as AdminDevice[];
  // The list is readable by every active admin; full FCM tokens are push
  // credentials and should not be exposed to unrelated admins.
  return rows.map((d) => ({
    ...d,
    fcmToken: d.fcmToken.length <= 4 ? "****" : `****${d.fcmToken.slice(-4)}`,
  }));
}
