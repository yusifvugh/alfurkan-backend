import { authenticate, verifyAppCheckOnly, type AppCheckMode, type AppCheckVerifier, type Identity, type TokenVerifier } from "../services/authService.js";
import { authorize } from "../services/membershipService.js";
import type { AuthPolicy, Permission } from "../domain/roles.js";
import type { Membership } from "../domain/membership.js";
import type { Store } from "../services/store.js";
import type { AppConfig } from "../config/env.js";
import type { AdminUserReader } from "../services/mfaService.js";
import type { UserAdmin } from "../services/userAdminService.js";
import type { InvitationCrypto } from "../services/invitationService.js";
import type { EmailProvider } from "../services/emailProvider.js";
import type { AdminActions } from "../services/adminActions.js";
import type { PushSender } from "../services/pushService.js";
import type { RemoteConfigClient } from "../services/remoteConfigService.js";
import { resolveRequestId } from "../lib/context.js";
import { badRequest, forbiddenAppCheck, forbiddenPermission, serviceUnavailable, toErrorResponse } from "../lib/errors.js";
import { readSettings } from "../services/settingsService.js";
import { isSuspended } from "../services/userStatusService.js";
import { createLogger } from "../lib/logger.js";
import { sendJson, isStatusResult } from "../http/respond.js";
import type { VercelRequestLike, VercelResponseLike } from "../http/types.js";

export interface Deps {
  store: Store;
  config: AppConfig;
  tokenVerifier: TokenVerifier;
  userReader: AdminUserReader;
  /** Optional so unit tests can run without Firebase Auth admin access. */
  userAdmin?: UserAdmin;
  crypto: InvitationCrypto;
  emailProvider: EmailProvider;
  adminActions: AdminActions;
  /** Optional so unit tests can run without Firebase messaging. */
  pushSender?: PushSender;
  /** Optional Remote Config transport; dashboard config routes 503 without it. */
  remoteConfig?: RemoteConfigClient;
  /** Optional App Check verifier; mode defaults to config ("monitor"). */
  appCheckVerifier?: AppCheckVerifier;
  appCheckMode?: AppCheckMode;
}
export interface Ctx {
  req: VercelRequestLike;
  identity: Identity;
  membership: Membership;
  params: Record<string, string>;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  requestId: string;
  deps: Deps;
}
export interface Route {
  method: string;
  pattern: string;
  policy: AuthPolicy;
  permission?: Permission;
  handler: (ctx: Ctx) => Promise<unknown>;
  /**
   * "app" = a route the mobile app calls. Only these are affected by
   * maintenance mode: the console keeps working so maintenance can be
   * switched off again.
   */
  surface?: "app" | "console";
}

function match(pattern: string, path: string): Record<string, string> | null {
  const pp = pattern.split("/");
  const ap = path.split("/");
  if (pp.length !== ap.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    const p = pp[i]!;
    const raw = ap[i]!;
    if (p.startsWith("{")) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        // Malformed percent-encoding is a bad path, not a 500.
        return null;
      }
      params[p.slice(1, -1)] = decoded;
    } else if (p !== raw) return null;
  }
  return params;
}

export function createRouter(routes: Route[], deps: Deps) {
  const logger = createLogger();
  const authDeps = {
    tokenVerifier: deps.tokenVerifier,
    expectedProject: deps.config.EXPECTED_FIREBASE_PROJECT_ID,
  };
  return async (req: VercelRequestLike, res: VercelResponseLike): Promise<unknown> => {
    const requestId = resolveRequestId(req.headers);
    const startedAt = Date.now();
    let uid: string | null = null;
    let routeLabel: string | null = null;
    try {
      // CORS for the admin dashboard. Only an explicitly allow-listed origin
      // gets headers; preflight is answered before authentication.
      const originHeader = req.headers["origin"];
      const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
      const allowed = (deps.config.ALLOWED_ORIGIN ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (origin && allowed.includes(origin)) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "Origin");
        res.setHeader(
          "access-control-allow-headers",
          "authorization, content-type, x-firebase-appcheck, idempotency-key, x-step-up-challenge",
        );
        res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      }
      if ((req.method ?? "GET").toUpperCase() === "OPTIONS") {
        return res.status(204).end();
      }
      const method = (req.method ?? "GET").toUpperCase();
      const path = (req.url ?? "/").split("?")[0]!;
      const route = routes.find((r) => r.method === method && match(r.pattern, path));
      if (!route) return sendJson(res, 404, { code: "not_found", message: "Route not found", requestId });
      routeLabel = `${route.method} ${route.pattern}`;
      const params = match(route.pattern, path) ?? {};
      // Path params are interpolated into Firestore document paths by the
      // services. Reject exactly what Firestore rejects as a document id
      // ('/' segments, '.' and '..') after decoding, empty values (which make
      // db.doc('collection/') throw a 500), oversized ids (Firestore counts
      // UTF-8 bytes, not characters) and anything outside the id charset our
      // ids use. A client can never steer a read/write to another path.
      for (const [name, value] of Object.entries(params)) {
        if (
          value.length === 0 ||
          value.includes("/") ||
          value === "." ||
          value === ".." ||
          Buffer.byteLength(value, "utf8") > 1500 ||
          !/^[A-Za-z0-9_-]+$/.test(value)
        ) {
          throw badRequest(`Invalid path parameter: ${name}`);
        }
      }
      // Maintenance mode is enforced here, before authentication, so the app
      // gets one clear 503 with the operator's message instead of a mix of
      // failures. A settings read failure never takes the app down.
      if (route.surface === "app") {
        const settings = await readSettings(deps.store, deps.config).catch(() => null);
        if (settings?.maintenance.enabled) {
          throw serviceUnavailable(settings.maintenance.messageAr);
        }
      }
      const identity = route.policy === "public"
        ? await verifyAppCheckOnly(req.headers)
        : await authenticate(req.headers, authDeps);
      uid = identity.uid;
      // Suspended accounts keep a valid ID token until it expires; the marker
      // document stops them on the very next request.
      if (route.policy === "authenticated" && (await isSuspended(deps.store, identity.uid).catch(() => false))) {
        throw forbiddenPermission("Account suspended");
      }
      const membership = await authorize(deps.store, identity, route.policy, route.permission);
      // App Check (Play Integrity): protect user/public surfaces from abuse
      // of the free quotas. "monitor" (default) only logs; "enforce"
      // rejects missing/invalid tokens; dashboard_token routes are exempt
      // (they authenticate with the shared secret, not a Firebase session).
      const appCheckMode = deps.appCheckMode ?? deps.config.APPCHECK_MODE ?? "monitor";
      if (appCheckMode !== "off" && route.policy !== "dashboard_token") {
        const acHeader = req.headers["x-firebase-appcheck"];
        const acToken = Array.isArray(acHeader) ? acHeader[0] : acHeader;
        // A security control must fail closed: in enforce mode a missing
        // verifier is a configuration error, never a silent bypass.
        const acOk =
          deps.appCheckVerifier && acToken
            ? await deps.appCheckVerifier.verify(acToken)
            : false;
        if (!acOk) {
          if (appCheckMode === "enforce") throw forbiddenAppCheck();
          logger.warn("appcheck_invalid_or_missing", { requestId, policy: route.policy });
        }
      }
      const result = await route.handler({ req, identity, membership, params, body: req.body, headers: req.headers, requestId, deps });
      if (result === undefined) return res.status(204).end();
      if (isStatusResult(result)) return sendJson(res, result.__alfurkanStatus, result.body);
      return sendJson(res, 200, result);
    } catch (err) {
      const { status, body } = toErrorResponse(err, requestId);
      // Structured, redacted server-side logging. The response body stays
      // generic, but the log keeps the error identity so a 5xx can actually
      // be diagnosed (it previously recorded only status + code).
      const errorName = err instanceof Error ? err.name : typeof err;
      const errorMessage =
        err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500);
      const meta = { requestId, status, code: body.code, errorName, errorMessage };
      if (status >= 500) logger.error("request_failed", meta);
      else logger.warn("request_rejected", meta);
      return sendJson(res, status, body);
    } finally {
      // One structured access log per request: latency, outcome and actor are
      // what a log drain needs for metrics/alerting without a vendor SDK.
      logger.info("request", {
        requestId,
        method: (req.method ?? "GET").toUpperCase(),
        path: (req.url ?? "/").split("?")[0],
        route: routeLabel,
        status: res.statusCode ?? 0,
        durationMs: Date.now() - startedAt,
        uid,
      });
    }
  };
}