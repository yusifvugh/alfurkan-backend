import { authenticate, verifyAppCheckOnly, type AppCheckMode, type AppCheckVerifier, type Identity, type TokenVerifier } from "../services/authService.js";
import { authorize } from "../services/membershipService.js";
import type { AuthPolicy, Permission } from "../domain/roles.js";
import type { Membership } from "../domain/membership.js";
import type { Store } from "../services/store.js";
import type { AppConfig } from "../config/env.js";
import type { AdminUserReader } from "../services/mfaService.js";
import type { InvitationCrypto } from "../services/invitationService.js";
import type { EmailProvider } from "../services/emailProvider.js";
import type { AdminActions } from "../services/adminActions.js";
import type { PushSender } from "../services/pushService.js";
import { resolveRequestId } from "../lib/context.js";
import { forbiddenAppCheck, toErrorResponse } from "../lib/errors.js";
import { createLogger } from "../lib/logger.js";
import { sendJson, isStatusResult } from "../http/respond.js";
import type { VercelRequestLike, VercelResponseLike } from "../http/types.js";

export interface Deps {
  store: Store;
  config: AppConfig;
  tokenVerifier: TokenVerifier;
  userReader: AdminUserReader;
  crypto: InvitationCrypto;
  emailProvider: EmailProvider;
  adminActions: AdminActions;
  /** Optional so unit tests can run without Firebase messaging. */
  pushSender?: PushSender;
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
}

function match(pattern: string, path: string): Record<string, string> | null {
  const pp = pattern.split("/");
  const ap = path.split("/");
  if (pp.length !== ap.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    const p = pp[i]!;
    const a = ap[i]!;
    if (p.startsWith("{")) params[p.slice(1, -1)] = decodeURIComponent(a);
    else if (p !== a) return null;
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
        res.setHeader("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
      }
      if ((req.method ?? "GET").toUpperCase() === "OPTIONS") {
        return res.status(204).end();
      }
      const method = (req.method ?? "GET").toUpperCase();
      const path = (req.url ?? "/").split("?")[0]!;
      const route = routes.find((r) => r.method === method && match(r.pattern, path));
      if (!route) return sendJson(res, 404, { code: "not_found", message: "Route not found", requestId });
      const params = match(route.pattern, path) ?? {};
      const identity = route.policy === "public"
        ? await verifyAppCheckOnly(req.headers)
        : route.policy === "dashboard_token"
          // Dashboard routes (public/admin.html) authenticate with a real
          // Firebase Bearer session (developer Google login); authorize()
          // checks the actual membership row. The legacy shared-token
          // path was removed — there is no synthetic owner anymore.
          ? await authenticate(req.headers, authDeps)
          : await authenticate(req.headers, authDeps);
      const membership = await authorize(deps.store, identity, route.policy, route.permission);
      // App Check (Play Integrity): protect user/public surfaces from abuse
      // of the free quotas. "monitor" (default) only logs; "enforce"
      // rejects missing/invalid tokens; dashboard_token routes are exempt
      // (they authenticate with the shared secret, not a Firebase session).
      const appCheckMode = deps.appCheckMode ?? deps.config.APPCHECK_MODE ?? "monitor";
      if (deps.appCheckVerifier && appCheckMode !== "off" && route.policy !== "dashboard_token") {
        const acHeader = req.headers["x-firebase-appcheck"];
        const acToken = Array.isArray(acHeader) ? acHeader[0] : acHeader;
        const acOk = acToken ? await deps.appCheckVerifier.verify(acToken) : false;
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
      // Structured, redacted server-side logging (previously 5xx responses
      // left no trace). Only safe fields: request id, status, error code.
      const meta = { requestId, status, code: body.code };
      if (status >= 500) logger.error("request_failed", meta);
      else logger.warn("request_rejected", meta);
      return sendJson(res, status, body);
    }
  };
}