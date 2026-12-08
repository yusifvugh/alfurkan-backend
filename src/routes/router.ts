import { authenticate, verifyAppCheckOnly, type AppCheckVerifier, type Identity, type TokenVerifier } from "../services/authService.js";
import { authorize } from "../services/membershipService.js";
import type { AuthPolicy, Permission } from "../domain/roles.js";
import type { Membership } from "../domain/membership.js";
import type { Store } from "../services/store.js";
import type { AppConfig } from "../config/env.js";
import type { AdminUserReader } from "../services/mfaService.js";
import type { InvitationCrypto } from "../services/invitationService.js";
import type { EmailProvider } from "../services/emailProvider.js";
import type { AdminActions } from "../services/adminActions.js";
import { resolveRequestId } from "../lib/context.js";
import { toErrorResponse } from "../lib/errors.js";
import { sendJson, isStatusResult } from "../http/respond.js";
import type { VercelRequestLike, VercelResponseLike } from "../http/types.js";

export interface Deps {
  store: Store;
  config: AppConfig;
  tokenVerifier: TokenVerifier;
  appCheckVerifier: AppCheckVerifier;
  userReader: AdminUserReader;
  crypto: InvitationCrypto;
  emailProvider: EmailProvider;
  adminActions: AdminActions;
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
  const authDeps = {
    tokenVerifier: deps.tokenVerifier,
    appCheckVerifier: deps.appCheckVerifier,
    expectedProject: deps.config.EXPECTED_FIREBASE_PROJECT_ID,
    requireAppCheck: deps.config.REQUIRE_APP_CHECK,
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
        ? await verifyAppCheckOnly(req.headers, authDeps)
        : await authenticate(req.headers, authDeps);
      const membership = await authorize(deps.store, identity, route.policy, route.permission);
      const result = await route.handler({ req, identity, membership, params, body: req.body, headers: req.headers, requestId, deps });
      if (result === undefined) return res.status(204).end();
      if (isStatusResult(result)) return sendJson(res, result.__alfurkanStatus, result.body);
      return sendJson(res, 200, result);
    } catch (err) {
      const { status, body } = toErrorResponse(err, requestId);
      return sendJson(res, status, body);
    }
  };
}