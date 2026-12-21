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
// Public non-user endpoints (e.g. the update check): no session required.
// Public endpoints intentionally skip App Check so any device can check for updates; non-public routes are verified according to APPCHECK_MODE (monitor by default).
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