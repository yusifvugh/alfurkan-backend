import { badRequest } from "../lib/errors.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { writeAudit } from "./auditService.js";

export const RELEASE_PLATFORMS = ["android"] as const;
export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[0];

export function isReleasePlatform(value: string): value is ReleasePlatform {
  return (RELEASE_PLATFORMS as readonly string[]).includes(value);
}

export interface ReleaseInput {
  latestVersionCode: number;
  latestVersionName: string;
  minSupportedVersionCode: number;
  apkUrl: string;
  storeUrl?: string;
  titleAr?: string;
  messageAr?: string;
  force?: boolean;
}

export interface ReleaseRecord extends ReleaseInput {
  platform: ReleasePlatform;
  storeUrl: string;
  titleAr: string;
  messageAr: string;
  force: boolean;
  publishedAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** What the app is allowed to see: no admin identity or internal fields. */
export interface ReleasePublic {
  latestVersionCode: number;
  latestVersionName: string;
  minSupportedVersionCode: number;
  apkUrl: string;
  storeUrl: string;
  titleAr: string;
  messageAr: string;
  force: boolean;
  publishedAt: string;
}

const releasePath = (platform: string) => `app_releases/${platform}`;

export function toPublicRelease(r: ReleaseRecord): ReleasePublic {
  return {
    latestVersionCode: r.latestVersionCode,
    latestVersionName: r.latestVersionName,
    minSupportedVersionCode: r.minSupportedVersionCode,
    apkUrl: r.apkUrl,
    storeUrl: r.storeUrl,
    titleAr: r.titleAr,
    messageAr: r.messageAr,
    force: r.force,
    publishedAt: r.publishedAt,
  };
}

export async function getRelease(
  store: Store,
  platform: string,
): Promise<ReleasePublic | null> {
  if (!isReleasePlatform(platform)) throw badRequest("Unsupported platform");
  const r = await store.get<ReleaseRecord>(releasePath(platform));
  return r ? toPublicRelease(r) : null;
}

/**
 * Admin view of the stored release: includes platform, publisher identity and
 * timestamps (the public endpoint strips them). Matches the OpenAPI
 * ReleaseRecord contract.
 */
export async function getReleaseRecord(
  store: Store,
  platform: string,
): Promise<ReleaseRecord | null> {
  if (!isReleasePlatform(platform)) throw badRequest("Unsupported platform");
  return store.get<ReleaseRecord>(releasePath(platform));
}

export async function updateRelease(
  store: Store,
  identity: Identity,
  platform: string,
  input: ReleaseInput,
  requestId: string,
): Promise<ReleasePublic> {
  if (!isReleasePlatform(platform)) throw badRequest("Unsupported platform");
  if (input.latestVersionCode < 1) throw badRequest("latestVersionCode must be >= 1");
  if (input.minSupportedVersionCode < 0) {
    throw badRequest("minSupportedVersionCode must be >= 0");
  }
  if (input.minSupportedVersionCode > input.latestVersionCode) {
    throw badRequest("minSupportedVersionCode cannot exceed latestVersionCode");
  }
  const now = new Date().toISOString();
  const existing = await store.get<ReleaseRecord>(releasePath(platform));
  const rec: ReleaseRecord = {
    platform,
    latestVersionCode: input.latestVersionCode,
    latestVersionName: input.latestVersionName,
    minSupportedVersionCode: input.minSupportedVersionCode,
    apkUrl: input.apkUrl,
    storeUrl: input.storeUrl ?? "",
    titleAr: input.titleAr ?? "إصدار جديد متاح",
    messageAr: input.messageAr ?? "",
    force: input.force ?? false,
    // Keep the first publication date when editing an existing release.
    publishedAt: existing?.publishedAt ?? now,
    updatedBy: identity.uid,
    updatedAt: now,
  };
  await store.set(releasePath(platform), rec);
  await writeAudit(store, {
    actorUid: identity.uid,
    action: "release.update",
    targetType: "release",
    targetId: platform,
    requestId,
    changeSummary: `v${rec.latestVersionName} (${rec.latestVersionCode})`,
  });
  return toPublicRelease(rec);
}
