import { forbiddenAppCheck, unauthorized } from "../lib/errors.js";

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
export interface AppCheckVerifier {
  verify(appCheckToken: string): Promise<boolean>;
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
  appCheckVerifier: AppCheckVerifier;
  expectedProject: string;
  /// When false, the App Check header is not required (beta deployments
  /// without an App Check registration). ID-token verification still applies.
  requireAppCheck?: boolean;
}

function bearer(headers: Record<string, string | string[] | undefined>): string | null {
  const v = headers["authorization"];
  const first = Array.isArray(v) ? v[0] : v;
  if (!first) return null;
  const m = /^Bearer (.+)$/i.exec(first);
  return m ? m[1]! : null;
}
function appCheck(headers: Record<string, string | string[] | undefined>): string | null {
  const v = headers["x-firebase-appcheck"];
  const first = Array.isArray(v) ? v[0] : v;
  return first ?? null;
}

// App Check only, for public non-user endpoints (e.g. the update check).
// Still proves the caller is the real app, but requires no user session.
export async function verifyAppCheckOnly(
  headers: Record<string, string | string[] | undefined>,
  deps: Pick<AuthDeps, "appCheckVerifier" | "requireAppCheck">,
): Promise<Identity> {
  if (deps.requireAppCheck ?? true) {
    const ac = appCheck(headers);
    if (!ac || !(await deps.appCheckVerifier.verify(ac))) throw forbiddenAppCheck();
  }
  return { uid: "public", email: "", emailVerified: false, authTime: 0 };
}

// Verifies App Check independently, then the ID token (revocation-aware).
// Identity is derived exclusively from verified token data.
export async function authenticate(
  headers: Record<string, string | string[] | undefined>,
  deps: AuthDeps,
): Promise<Identity> {
  if (deps.requireAppCheck ?? true) {
    const ac = appCheck(headers);
    if (!ac || !(await deps.appCheckVerifier.verify(ac))) throw forbiddenAppCheck();
  }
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