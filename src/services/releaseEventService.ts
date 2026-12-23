import { createHash, randomUUID } from "node:crypto";
import type { Store } from "./store.js";

// Anonymous update-lifecycle telemetry for the release dialog.
//
// Storage model (Firestore via the Store contract, Admin SDK only):
// - release_events/{id} one record per lifecycle event:
//     { eventId, platform, versionCode, type, source?, deviceHash?,
//       createdAt, expireAt }
//   deviceHash is a SALTED SHA-256 of the client install id; the raw id is
//   never stored (and never logged). No uid, no token, no personal data.
// - expireAt is a real Date so a Firestore TTL policy can delete the record
//   after RELEASE_EVENT_TTL_DAYS (400 days by default).
//
// Events are best-effort telemetry: the endpoint always accepts a valid event
// with 202, duplicates within a short window are collapsed, and nothing here
// ever blocks the app from updating.

export const RELEASE_EVENT_TYPES = [
  "shown",
  "tapped",
  "dismissed",
  "installed",
] as const;
export type ReleaseEventType = (typeof RELEASE_EVENT_TYPES)[number];

/** How long an event is kept; Firestore TTL deletes it at `expireAt`. */
export const RELEASE_EVENT_TTL_DAYS = 400;
/** At most one event per device+version+type per window. */
export const RELEASE_EVENT_DEDUPE_WINDOW_MS = 10 * 60_000;
/** Hard cap per event type when aggregating dashboard stats. */
export const RELEASE_EVENT_STATS_CAP = 1000;

export interface ReleaseEventInput {
  versionCode: number;
  type: ReleaseEventType;
  source?: string;
  installId?: string;
}

export interface ReleaseEventRecord {
  eventId: string;
  platform: string;
  versionCode: number;
  type: ReleaseEventType;
  source?: string;
  deviceHash?: string;
  createdAt: string;
  /// Real timestamp for the TTL policy (see DATA_RETENTION.md).
  expireAt: Date;
}

export interface ReleaseEventCounts {
  shown: number;
  tapped: number;
  dismissed: number;
  installed: number;
}

export interface ReleaseEventStats {
  platform: string;
  /** latestVersionCode of the stored release (null when none is published). */
  latestVersionCode: number | null;
  /** Version the counts below belong to (same as latestVersionCode). */
  versionCode: number | null;
  counts: ReleaseEventCounts;
  total: number;
  /**
   * tapped / shown (4 decimals), or null when there were no shown events.
   * May exceed 1 when a tap arrives without a matching shown event.
   */
  tapThroughRate: number | null;
  capPerType: number;
  /** True when any type hit the cap: counts are lower bounds, not exact. */
  capped: boolean;
  /** Alias of `capped` for the UI: data is partial and labelled as such. */
  partial: boolean;
  generatedAt: string;
}

export const releaseEventPath = (eventId: string) => `release_events/${eventId}`;

/**
 * Salted SHA-256 of a client install id. Returns null when no salt is
 * configured: without a salt the hash would be brute-forceable, so the raw id
 * is simply not persisted (the event is still recorded, just without dedupe).
 */
export function hashInstallId(salt: string, installId: string): string | null {
  if (!salt || !installId) return null;
  return createHash("sha256").update(`${salt}:${installId}`).digest("hex");
}

export interface RecordReleaseEventOptions {
  platform: string;
  input: ReleaseEventInput;
  deviceHash?: string | null;
  now?: Date;
  ttlDays?: number;
  dedupeWindowMs?: number;
}

/**
 * Stores one event. With a deviceHash the document id is deterministic per
 * (platform, versionCode, type, deviceHash, window bucket), so repeats inside
 * the window collapse onto the same document instead of inflating counts.
 * Without a deviceHash each event gets a random id.
 */
export async function recordReleaseEvent(
  store: Store,
  opts: RecordReleaseEventOptions,
): Promise<{ eventId: string; deduped: boolean }> {
  const now = opts.now ?? new Date();
  const ttlDays = opts.ttlDays ?? RELEASE_EVENT_TTL_DAYS;
  const windowMs = opts.dedupeWindowMs ?? RELEASE_EVENT_DEDUPE_WINDOW_MS;
  let eventId = randomUUID();
  if (opts.deviceHash) {
    const bucket = Math.floor(now.getTime() / windowMs);
    eventId =
      "evt_" +
      createHash("sha256")
        .update(
          [
            opts.platform,
            String(opts.input.versionCode),
            opts.input.type,
            opts.deviceHash,
            String(bucket),
          ].join("|"),
        )
        .digest("hex")
        .slice(0, 40);
    // Read-then-write: a concurrent duplicate can only overwrite with the
    // same shape, so the count still stays at one per window.
    if (await store.get(releaseEventPath(eventId))) {
      return { eventId, deduped: true };
    }
  }
  const record: ReleaseEventRecord = {
    eventId,
    platform: opts.platform,
    versionCode: opts.input.versionCode,
    type: opts.input.type,
    ...(opts.input.source ? { source: opts.input.source } : {}),
    ...(opts.deviceHash ? { deviceHash: opts.deviceHash } : {}),
    createdAt: now.toISOString(),
    expireAt: new Date(now.getTime() + ttlDays * 86_400_000),
  };
  await store.set(releaseEventPath(eventId), record);
  return { eventId, deduped: false };
}

export interface AggregateOptions {
  cap?: number;
  now?: Date;
}

/**
 * Counts the retained events of one version per lifecycle type. Each query is
 * capped (RELEASE_EVENT_STATS_CAP by default) so a dashboard request can never
 * scan an unbounded collection; `capped`/`partial` tell the UI when a number is
 * a lower bound instead of pretending it is exact.
 */
export async function aggregateReleaseEvents(
  store: Store,
  platform: string,
  latestVersionCode: number | null,
  opts: AggregateOptions = {},
): Promise<ReleaseEventStats> {
  const cap = opts.cap ?? RELEASE_EVENT_STATS_CAP;
  const counts: ReleaseEventCounts = {
    shown: 0,
    tapped: 0,
    dismissed: 0,
    installed: 0,
  };
  let capped = false;
  if (latestVersionCode != null) {
    for (const type of RELEASE_EVENT_TYPES) {
      const rows = await store.query("release_events", {
        where: [
          ["platform", "==", platform],
          ["versionCode", "==", latestVersionCode],
          ["type", "==", type],
        ],
        limit: cap,
      });
      counts[type] = rows.length;
      if (rows.length >= cap) capped = true;
    }
  }
  const total =
    counts.shown + counts.tapped + counts.dismissed + counts.installed;
  return {
    platform,
    latestVersionCode,
    versionCode: latestVersionCode,
    counts,
    total,
    tapThroughRate:
      counts.shown > 0
        ? Math.round((counts.tapped / counts.shown) * 10_000) / 10_000
        : null,
    capPerType: cap,
    capped,
    partial: capped,
    generatedAt: (opts.now ?? new Date()).toISOString(),
  };
}
