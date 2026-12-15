import { timingSafeEqual } from "node:crypto";
import { unauthorized } from "../lib/errors.js";

export interface VerifiedToken {
  uid: string;
  email: string;
  emailVerified: boolean;
  authTime: number; // seconds since epoch
  signInSecondFactor?: string; // "totp" when the session used a second factor
  projectId: string;
}

export interface TokenVerifier {
  verify(idToken: string, checkRevoked: boolean): Promise<VerifiedToken>;
}
export interface Identity {
  uid: string;
  email: string;
  emailVerified: boolean;
  authTime: number;
  signInSecondFactor?: string;
}

export interface AuthDeps {
  tokenVerifier: TokenVerifier;
  expectedProject: string;
}

/** Verifies an App Check token (Play Integrity). Returns false if invalid. */
export interface AppCheckVerifier {
  verify(token: string): Promise<boolean>;
}

export type AppCheckMode = "off" | "monitor" | "enforce";

function bearer(headers: Record<string, string | string[] | undefined>): string | null {
  const v = headers["authorization"];
  const first = Array.isArray(v) ? v[0] : v;
  if (!first) return null;
  const m = /^Bearer (.+)$/i.exec(first);
  return m ? m[1]! : null;
}
// Static admin dashboard auth: a single shared secret (ADMIN_DASHBOARD_TOKEN,
// >= 32 chars) presented in the `x-admin-token` header. Fails closed when the
// env token is unset/short or the presented token mismatches (constant-time
// compare). The synthetic identity acts as the owner operator; every action
// is still audit-logged with uid "dashboard".
export async function verifyDashboardToken(
  headers: Record<string, string | string[] | undefined>,
  expectedToken: string,
): Promise<Identity> {
  const raw = headers["x-admin-token"];
  const presented = (Array.isArray(raw) ? raw[0] : raw) ?? "";
  if (
    !expectedToken ||
    expectedToken.length < 32 ||
    presented.length !== expectedToken.length
  ) {
    throw unauthorized("Dashboard token not configured or invalid");
  }
  const a = Buffer.from(presented);
  const b = Buffer.from(expectedToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw unauthorized("Dashboard token not configured or invalid");
  }
  return {
    uid: "dashboard",
    email: "dashboard@alfurkan.local",
    emailVerified: true,
    authTime: Math.floor(Date.now() / 1000),
  };
}

// Public non-user endpoints (e.g. the update check): no session required.
// App Check أُزيل بقرار المنتج ليصل أي جهاز.
export async function verifyAppCheckOnly(
  _headers: Record<string, string | string[] | undefined>,
): Promise<Identity> {
  return { uid: "public", email: "", emailVerified: false, authTime: 0 };
}

// Verifies the ID token (revocation-aware). Identity is derived exclusively
// from verified token data.
export async function authenticate(
  headers: Record<string, string | string[] | undefined>,
  deps: AuthDeps,
): Promise<Identity> {
  const token = bearer(headers);
  if (!token) throw unauthorized();
  let v: VerifiedToken;
  try {
    v = await deps.tokenVerifier.verify(token, true);
  } catch {
    throw unauthorized();
  }
  if (v.projectId !== deps.expectedProject) throw unauthorized();
  if (!v.uid) throw unauthorized();
  return {
    uid: v.uid,
    email: v.email,
    emailVerified: v.emailVerified,
    authTime: v.authTime,
    ...(v.signInSecondFactor ? { signInSecondFactor: v.signInSecondFactor } : {}),
  };
}