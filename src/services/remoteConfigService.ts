import { badRequest, serviceUnavailable } from "../lib/errors.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { writeAudit } from "./auditService.js";

// Remote Config is the app's live feature-flag store: changing a value takes
// effect on the next fetch, with no app release. This module owns validation
// and the audit trail; the Firebase transport is injected so unit tests never
// touch the network (the real adapter lives in firebase/admin.ts).

/** Transport contract for Remote Config templates. */
export interface RemoteConfigClient {
  /** Default values of the current published template, by parameter key. */
  getParameters(): Promise<Record<string, string>>;
  /**
   * Merges the updates into the live template and publishes them in one
   * operation (optimistic etag, retried once on conflict). Returns the
   * published default values.
   */
  publishParameters(updates: Record<string, string>): Promise<Record<string, string>>;
}

export interface ConfigParameterSpec {
  key: string;
  type: "boolean" | "integer" | "string";
  defaultValue: string;
  labelAr: string;
  descriptionAr: string;
}

/**
 * Parameters the dashboard renders as first-class controls. The defaults are
 * also the fallback shown when Remote Config has no value (or cannot be read):
 * they mirror the app's own baked-in defaults.
 */
export const CONFIG_PARAMETERS: readonly ConfigParameterSpec[] = [
  {
    key: "update_check_enabled",
    type: "boolean",
    defaultValue: "true",
    labelAr: "فحص التحديثات",
    descriptionAr: "إظهار حوار التحديث عند توفر إصدار جديد.",
  },
  {
    key: "feedback_enabled",
    type: "boolean",
    defaultValue: "true",
    labelAr: "البلاغات والاقتراحات",
    descriptionAr: "السماح للمستخدمين بإرسال البلاغات من داخل التطبيق.",
  },
  {
    key: "liquid_glass_enabled",
    type: "boolean",
    defaultValue: "false",
    labelAr: "التصميم الزجاجي (Liquid Glass)",
    descriptionAr: "تفعيل المظهر الزجاجي الجديد في واجهات التطبيق.",
  },
  {
    key: "min_supported_version_code",
    type: "integer",
    defaultValue: "0",
    labelAr: "أدنى إصدار مدعوم (كود)",
    descriptionAr: "0 = بلا حد. أي إصدار أقدم يُطلب منه التحديث إجباريًا.",
  },
];

export const CONFIG_DEFAULTS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(CONFIG_PARAMETERS.map((p) => [p.key, p.defaultValue])),
);

// Remote Config keys: letters, digits and underscores. Same shape as the app's
// own keys, bounded well below Firebase's 256-char limit.
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const MAX_VALUE_LENGTH = 2000;
const MAX_PARAMETERS_PER_UPDATE = 50;
const NON_NEGATIVE_INT_RE = /^(0|[1-9][0-9]{0,6})$/;

export function configSpec(key: string): ConfigParameterSpec | undefined {
  return CONFIG_PARAMETERS.find((p) => p.key === key);
}

/**
 * Strict per-key validation. Known keys only accept their own type (booleans
 * exactly "true"/"false", the min version a non-negative integer); any other
 * key is a free-form string but still bounded in key and value length.
 */
export function validateConfigParameter(key: string, value: string): string {
  if (!KEY_RE.test(key)) {
    throw badRequest("Invalid Remote Config key (letters, digits, underscore)", { key });
  }
  if (value.length === 0) throw badRequest("Remote Config values cannot be empty", { key });
  if (value.length > MAX_VALUE_LENGTH) {
    throw badRequest(`Remote Config value too long (max ${MAX_VALUE_LENGTH})`, { key });
  }
  const spec = configSpec(key);
  if (spec?.type === "boolean" && value !== "true" && value !== "false") {
    throw badRequest(`${key} must be exactly "true" or "false"`, { key });
  }
  if (spec?.type === "integer" && !NON_NEGATIVE_INT_RE.test(value)) {
    throw badRequest(`${key} must be a non-negative integer`, { key });
  }
  return value;
}

export interface RemoteConfigView {
  /** Effective values: the published template merged over the defaults. */
  parameters: Record<string, string>;
  /** Only the keys actually present in the published template. */
  raw: Record<string, string>;
  defaults: Record<string, string>;
  specs: ConfigParameterSpec[];
  /** "defaults" means Remote Config could not be read; values are not live. */
  source: "remote_config" | "defaults";
}

/** Reads the live template. A transport failure degrades to the defaults. */
export async function readRemoteConfig(
  client: RemoteConfigClient,
): Promise<RemoteConfigView> {
  let current: Record<string, string> | null = null;
  try {
    current = await client.getParameters();
  } catch {
    current = null;
  }
  return {
    parameters: { ...CONFIG_DEFAULTS, ...(current ?? {}) },
    raw: { ...(current ?? {}) },
    defaults: { ...CONFIG_DEFAULTS },
    specs: [...CONFIG_PARAMETERS],
    source: current ? "remote_config" : "defaults",
  };
}

export interface RemoteConfigUpdateResult {
  parameters: Record<string, string>;
  /** Keys whose effective value actually changed (and were audited). */
  changed: string[];
}

/**
 * Validates every parameter first, then publishes all of them in one Remote
 * Config template operation: a single invalid value means nothing changes.
 * Each effective change is audited separately.
 */
export async function updateRemoteConfig(
  client: RemoteConfigClient,
  store: Store,
  identity: Identity,
  updates: Record<string, string>,
  requestId: string,
): Promise<RemoteConfigUpdateResult> {
  const keys = Object.keys(updates);
  if (keys.length === 0) throw badRequest("No Remote Config parameters to update");
  if (keys.length > MAX_PARAMETERS_PER_UPDATE) {
    throw badRequest(`At most ${MAX_PARAMETERS_PER_UPDATE} parameters per update`);
  }
  for (const [key, value] of Object.entries(updates)) {
    validateConfigParameter(key, value);
  }

  let current: Record<string, string>;
  try {
    current = await client.getParameters();
  } catch {
    throw serviceUnavailable("Remote Config is unavailable");
  }
  const changed = keys.filter((key) => (current[key] ?? CONFIG_DEFAULTS[key] ?? "") !== updates[key]);
  if (changed.length === 0) {
    return { parameters: { ...CONFIG_DEFAULTS, ...current }, changed: [] };
  }

  let published: Record<string, string>;
  try {
    published = await client.publishParameters(updates);
  } catch {
    // The template may have changed concurrently (etag) or the API may be
    // down; the SDK message can embed project details, so keep it generic.
    throw serviceUnavailable("Remote Config publish failed; retry");
  }

  for (const key of changed) {
    const spec = configSpec(key);
    const before = current[key] ?? CONFIG_DEFAULTS[key] ?? "";
    await writeAudit(store, {
      actorUid: identity.uid,
      action: "config.update",
      targetType: "remote_config",
      targetId: key,
      requestId,
      // Known flags are non-secret product toggles: old -> new is useful.
      // Unknown keys may hold anything, so only record that they changed.
      changeSummary: spec ? `${key}: ${before} -> ${updates[key]}` : `${key}: changed`,
    });
  }

  return {
    parameters: { ...CONFIG_DEFAULTS, ...published },
    changed,
  };
}
