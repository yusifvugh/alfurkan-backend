import { loadConfig, configIssuePaths } from "./config/env.js";
import type { AppConfig } from "./config/env.js";
import type { Deps } from "./routes/router.js";
import { makeAppHandler } from "./routes/handlers.js";
import { makeCronHandler } from "./cron/dispatch.js";
import { makeFirestoreStore } from "./services/firestoreStore.js";
import { makeEmailProvider } from "./services/emailProvider.js";
import {
  makeTokenVerifier,
  makeUserReader,
  makeAdminActions,
  makeFirestore,
  makePushSender,
  makeAppCheckVerifier,
  makeRemoteConfigClient,
  makeUserAdmin,
} from "./firebase/admin.js";
import type { InvitationCrypto } from "./services/invitationService.js";
import type { Handler } from "./http/types.js";
import { parseInvitationKeyring } from "./services/invitationKeys.js";
import { resolveRequestPath } from "./http/requestPath.js";
import { resolveRequestId } from "./lib/context.js";
import { sendJson } from "./http/respond.js";

function invitationCrypto(config: AppConfig): InvitationCrypto {
  const keyring = parseInvitationKeyring({
    currentKey: config.INVITATION_AES_KEY,
    keysJson: config.INVITATION_AES_KEYS,
    keyVersion: config.INVITATION_KEY_VERSION,
    retained: config.INVITATION_RETAINED_KEY_VERSIONS,
  });
  return {
    pepper: config.INVITATION_HMAC_PEPPER,
    aesKeys: keyring.keys,
    keyVersion: keyring.keyVersion,
    retainedKeyVersions: keyring.retainedKeyVersions,
  };
}

// Builds the full dependency graph from environment + Firebase Admin (ADC).
// Firebase is initialized lazily on first adapter use; no duplicate init.
export function buildDeps(config: AppConfig = loadConfig()): Deps {
  const db = makeFirestore(config);
  return {
    store: makeFirestoreStore(db),
    config,
    tokenVerifier: makeTokenVerifier(config),
    userReader: makeUserReader(config),
    userAdmin: makeUserAdmin(config),
    crypto: invitationCrypto(config),
    emailProvider: makeEmailProvider(config),
    adminActions: makeAdminActions(config),
    pushSender: makePushSender(config),
    appCheckVerifier: makeAppCheckVerifier(config),
    appCheckMode: config.APPCHECK_MODE,
    remoteConfig: makeRemoteConfigClient(config),
  };
}

// Lazy, failure-safe initialization. Previously buildDeps() ran at module
// load, so any environment problem (missing FIREBASE_PROJECT_ID, malformed
// FIREBASE_SERVICE_ACCOUNT_JSON, project mismatch) crashed the serverless
// function before it could answer — Vercel reported an opaque
// FUNCTION_INVOCATION_FAILED 500 for every route. Now init failures surface
// as a diagnosable 503 JSON body (no secret values), and /health answers
// even while misconfigured.
let cachedAppHandler: Handler | null = null;
let cachedCronHandlers: Record<string, Handler> | null = null;
let initError: unknown = null;

function logInitError(err: unknown): void {
  // Error messages from config validation / JSON parsing never embed
  // secret values; log name+message only, never the environment.
  const e = err instanceof Error ? err : new Error(String(err));
  console.error(JSON.stringify({
    level: "error",
    msg: "backend_init_failed",
    errorName: e.name,
    errorMessage: e.message,
    ts: new Date().toISOString(),
  }));
}

function misconfigured(req: { headers: Record<string, string | string[] | undefined> }, res: Parameters<Handler>[1]) {
  const requestId = resolveRequestId(req.headers);
  return sendJson(res, 503, {
    code: "service_unavailable",
    message: "Backend is misconfigured (check server environment variables)",
    requestId,
  });
}

function getAppHandler(): Handler | null {
  if (cachedAppHandler) return cachedAppHandler;
  if (initError) return null;
  try {
    cachedAppHandler = makeAppHandler(buildDeps());
    return cachedAppHandler;
  } catch (err) {
    initError = err;
    logInitError(err);
    return null;
  }
}

function getCronHandler(kind: "email" | "admin_action"): Handler | null {
  try {
    cachedCronHandlers ??= {};
    return (cachedCronHandlers[kind] ??= makeCronHandler(buildDeps(), kind));
  } catch (err) {
    if (!initError) {
      initError = err;
      logInitError(err);
    }
    return null;
  }
}

// Liveness probe that never touches Firebase: 200 when the environment is
// valid, 503 (still JSON) when it is not.
function healthHandler(req: Parameters<Handler>[0], res: Parameters<Handler>[1]) {
  const requestId = resolveRequestId(req.headers);
  // Report which variable names are invalid/missing (never values) so the
  // operator can fix the hosting dashboard from this response alone.
  const missing = configIssuePaths();
  // Actually attempt full initialization so misconfiguration (e.g. malformed
  // service-account JSON) is reported, not just schema validity.
  const configured = missing.length === 0 && getAppHandler() !== null;
  return sendJson(res, configured ? 200 : 503, {
    status: configured ? "ok" : "misconfigured",
    service: "alfurkan-backend",
    time: new Date().toISOString(),
    requestId,
    ...(missing.length > 0 ? { missing } : {}),
    ...(!configured && missing.length === 0 ? { stage: "firebase_init" } : {}),
  });
}

// Default export: the /api/v1 application router (public + admin).
const handler: Handler = async (req, res) => {
  const url = resolveRequestPath(req.url);
  const pathOnly = url.split("?")[0] ?? url;
  if ((req.method ?? "GET").toUpperCase() === "GET" && pathOnly === "/health") {
    return await healthHandler(req, res);
  }
  const baseHandler = getAppHandler();
  if (!baseHandler) return await misconfigured(req, res);
  // Explicit request object — never spread Vercel's req: spreading invokes
  // its enumerable accessors (e.g. body/rawBody getters on the Node
  // IncomingMessage subclass) and crashes the invocation before routing.
  // This was the live FUNCTION_INVOCATION_FAILED on every routed path
  // while /health (which passes the original req) worked.
  return baseHandler(
    { method: req.method, url, headers: req.headers, body: req.body },
    res,
  );
};

export default handler;

// Protected background dispatchers (Vercel Cron), each lazily initialized
// so a config failure yields the same diagnosable 503 instead of a crash.
export const cronEmail: Handler = async (req, res) => {
  const h = getCronHandler("email");
  return h ? h(req, res) : await misconfigured(req, res);
};
export const cronAdminAction: Handler = async (req, res) => {
  const h = getCronHandler("admin_action");
  return h ? h(req, res) : await misconfigured(req, res);
};