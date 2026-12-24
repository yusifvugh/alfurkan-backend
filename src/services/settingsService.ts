import { badRequest } from "../lib/errors.js";
import type { AppConfig } from "../config/env.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { writeAudit } from "./auditService.js";

// Runtime settings the console owns: maintenance mode and the rate limits that
// used to live only in environment variables. Stored in one document so a read
// is a single document fetch (cached briefly per process), and every change is
// validated and audited exactly like Remote Config updates.

export const SETTINGS_PATH = "settings/app";

export const RATE_LIMIT_KEYS = [
  "feedbackPerDay",
  "threadPerHour",
  "threadPerDay",
  "threadIpPerHour",
  "releaseEventsPerHour",
  "sensitivePerHour",
] as const;
export type RateLimitKey = (typeof RATE_LIMIT_KEYS)[number];

export interface RateLimitEntry {
  limit: number;
  windowMs: number;
}

export interface RateLimitSpec {
  key: RateLimitKey;
  labelAr: string;
  descriptionAr: string;
  /** Env variable that supplies the fallback when no override is stored. */
  env: keyof AppConfig;
  defaultWindowMs: number;
}

export const RATE_LIMIT_SPECS: readonly RateLimitSpec[] = [
  {
    key: "feedbackPerDay",
    labelAr: "بلاغات لكل مستخدم / يوم",
    descriptionAr: "أقصى عدد بلاغات يبعتها المستخدم الواحد في اليوم.",
    env: "RATE_LIMIT_FEEDBACK_PER_DAY",
    defaultWindowMs: 86_400_000,
  },
  {
    key: "threadPerHour",
    labelAr: "رسائل محادثة لكل مستخدم / ساعة",
    descriptionAr: "أقصى عدد رسائل يبعتها المستخدم في محادثة المطوّر خلال ساعة.",
    env: "RATE_LIMIT_THREAD_PER_HOUR",
    defaultWindowMs: 3_600_000,
  },
  {
    key: "threadPerDay",
    labelAr: "رسائل محادثة لكل مستخدم / يوم",
    descriptionAr: "الحد اليومي لرسائل المحادثة لنفس المستخدم.",
    env: "RATE_LIMIT_THREAD_PER_DAY",
    defaultWindowMs: 86_400_000,
  },
  {
    key: "threadIpPerHour",
    labelAr: "رسائل محادثة لكل IP / ساعة",
    descriptionAr: "حماية من إغراق المحادثة من نفس عنوان الشبكة.",
    env: "RATE_LIMIT_THREAD_IP_PER_HOUR",
    defaultWindowMs: 3_600_000,
  },
  {
    key: "releaseEventsPerHour",
    labelAr: "أحداث التحديث لكل مستخدم / ساعة",
    descriptionAr: "أحداث دورة حياة التحديث (ظهر/ضغط/تجاهل/ثُبِّت) لكل مستخدم.",
    env: "RATE_LIMIT_RELEASE_EVENTS_PER_HOUR",
    defaultWindowMs: 3_600_000,
  },
  {
    key: "sensitivePerHour",
    labelAr: "عمليات حساسة / ساعة",
    descriptionAr: "سقف العمليات الحساسة التي تحتاج خطوة تحقق إضافية.",
    env: "RATE_LIMIT_SENSITIVE_PER_HOUR",
    defaultWindowMs: 3_600_000,
  },
];

export interface MaintenanceState {
  enabled: boolean;
  messageAr: string;
}

export interface AppSettings {
  maintenance: MaintenanceState;
  rateLimits: Record<RateLimitKey, RateLimitEntry>;
  updatedAt: string | null;
  updatedBy: string | null;
}

export const DEFAULT_MAINTENANCE_MESSAGE =
  "التطبيق تحت صيانة سريعة. جرّب تاني بعد شوية.";

export function defaultRateLimits(config: AppConfig): Record<RateLimitKey, RateLimitEntry> {
  const out = {} as Record<RateLimitKey, RateLimitEntry>;
  for (const spec of RATE_LIMIT_SPECS) {
    const raw = config[spec.env];
    const limit = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 60;
    out[spec.key] = { limit, windowMs: spec.defaultWindowMs };
  }
  return out;
}

export function defaultSettings(config: AppConfig): AppSettings {
  return {
    maintenance: { enabled: false, messageAr: DEFAULT_MAINTENANCE_MESSAGE },
    rateLimits: defaultRateLimits(config),
    updatedAt: null,
    updatedBy: null,
  };
}

const MAX_MESSAGE = 300;
const MIN_WINDOW_MS = 60_000;
const MAX_WINDOW_MS = 86_400_000;
const MAX_LIMIT = 1_000_000;

function validLimit(key: string, entry: unknown): RateLimitEntry {
  if (!entry || typeof entry !== "object") throw badRequest(`Invalid rate limit: ${key}`);
  const e = entry as Record<string, unknown>;
  const limit = Number(e["limit"]);
  const windowMs = Number(e["windowMs"]);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw badRequest(`${key}.limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  if (!Number.isInteger(windowMs) || windowMs < MIN_WINDOW_MS || windowMs > MAX_WINDOW_MS) {
    throw badRequest(`${key}.windowMs must be between ${MIN_WINDOW_MS} and ${MAX_WINDOW_MS}`);
  }
  return { limit, windowMs };
}

/** Merges a stored (possibly partial or corrupt) document over the defaults. */
export function normalizeSettings(raw: unknown, config: AppConfig): AppSettings {
  const base = defaultSettings(config);
  if (!raw || typeof raw !== "object") return base;
  const doc = raw as Record<string, unknown>;
  const maintenanceRaw = doc["maintenance"];
  if (maintenanceRaw && typeof maintenanceRaw === "object") {
    const m = maintenanceRaw as Record<string, unknown>;
    base.maintenance.enabled = m["enabled"] === true;
    const msg = typeof m["messageAr"] === "string" ? m["messageAr"].trim() : "";
    if (msg) base.maintenance.messageAr = msg.slice(0, MAX_MESSAGE);
  }
  const limitsRaw = doc["rateLimits"];
  if (limitsRaw && typeof limitsRaw === "object") {
    for (const spec of RATE_LIMIT_SPECS) {
      const entry = (limitsRaw as Record<string, unknown>)[spec.key];
      if (!entry) continue;
      try {
        base.rateLimits[spec.key] = validLimit(spec.key, entry);
      } catch {
        // A stored value that no longer validates falls back to the default
        // rather than breaking every request that reads settings.
      }
    }
  }
  if (typeof doc["updatedAt"] === "string") base.updatedAt = doc["updatedAt"];
  if (typeof doc["updatedBy"] === "string") base.updatedBy = doc["updatedBy"];
  return base;
}

// Settings are read on app requests (maintenance) and by the rate limiter, so a
// short per-process cache keeps Firestore reads bounded. Keyed by store so
// tests with separate stores never share a cached value.
const CACHE_TTL_MS = 20_000;
const cache = new WeakMap<object, { at: number; value: AppSettings }>();

export function invalidateSettingsCache(store: Store): void {
  cache.delete(store);
}

export async function readSettings(store: Store, config: AppConfig): Promise<AppSettings> {
  const hit = cache.get(store);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  let raw: unknown = null;
  try {
    raw = await store.get<unknown>(SETTINGS_PATH);
  } catch {
    raw = null;
  }
  const value = normalizeSettings(raw, config);
  cache.set(store, { at: Date.now(), value });
  return value;
}

/** The effective limits, used by the request handlers instead of the env. */
export async function effectiveRateLimits(
  store: Store,
  config: AppConfig,
): Promise<Record<RateLimitKey, RateLimitEntry>> {
  return (await readSettings(store, config)).rateLimits;
}

export interface SettingsPatch {
  maintenance?: Partial<MaintenanceState>;
  rateLimits?: Partial<Record<RateLimitKey, RateLimitEntry>>;
}

export async function updateSettings(
  store: Store,
  config: AppConfig,
  identity: Identity,
  patch: SettingsPatch,
  requestId: string,
): Promise<AppSettings> {
  const current = await readSettings(store, config);
  const next: AppSettings = {
    maintenance: { ...current.maintenance },
    rateLimits: { ...current.rateLimits },
    updatedAt: current.updatedAt,
    updatedBy: current.updatedBy,
  };

  if (patch.maintenance) {
    if (typeof patch.maintenance.enabled === "boolean") {
      next.maintenance.enabled = patch.maintenance.enabled;
    }
    if (patch.maintenance.messageAr !== undefined) {
      const msg = String(patch.maintenance.messageAr).trim();
      if (msg.length === 0 || msg.length > MAX_MESSAGE) {
        throw badRequest(`maintenance.messageAr must be 1-${MAX_MESSAGE} characters`);
      }
      next.maintenance.messageAr = msg;
    }
  }

  if (patch.rateLimits) {
    for (const [key, entry] of Object.entries(patch.rateLimits)) {
      if (!(RATE_LIMIT_KEYS as readonly string[]).includes(key)) {
        throw badRequest(`Unknown rate limit: ${key}`);
      }
      next.rateLimits[key as RateLimitKey] = validLimit(key, entry);
    }
  }

  const changed: string[] = [];
  if (next.maintenance.enabled !== current.maintenance.enabled) {
    changed.push(`maintenance: ${current.maintenance.enabled} -> ${next.maintenance.enabled}`);
  }
  if (next.maintenance.messageAr !== current.maintenance.messageAr) {
    changed.push("maintenance.message: changed");
  }
  for (const key of RATE_LIMIT_KEYS) {
    const a = current.rateLimits[key];
    const b = next.rateLimits[key];
    if (a.limit !== b.limit || a.windowMs !== b.windowMs) {
      changed.push(`${key}: ${a.limit}/${a.windowMs} -> ${b.limit}/${b.windowMs}`);
    }
  }

  next.updatedAt = new Date().toISOString();
  next.updatedBy = identity.uid;
  await store.set(SETTINGS_PATH, {
    maintenance: next.maintenance,
    rateLimits: next.rateLimits,
    updatedAt: next.updatedAt,
    updatedBy: next.updatedBy,
  });
  invalidateSettingsCache(store);

  if (changed.length > 0) {
    await writeAudit(store, {
      actorUid: identity.uid,
      action: "settings.update",
      targetType: "settings",
      targetId: "app",
      requestId,
      changeSummary: changed.join("; ").slice(0, 900),
    });
  }
  return next;
}
