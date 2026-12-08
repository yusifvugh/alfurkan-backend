import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getAppCheck } from "firebase-admin/app-check";
import { getFirestore } from "firebase-admin/firestore";
import type { AppConfig } from "../config/env.js";
import type { AppCheckVerifier, TokenVerifier, VerifiedToken } from "../services/authService.js";
import type { AdminUserReader } from "../services/mfaService.js";
import type { AdminActions, GenerateEmailLinkOptions } from "../services/adminActions.js";

let app: App | null = null;

// True when the Firebase Emulator Suite endpoints are configured. The Admin SDK
// reads FIREBASE_AUTH_EMULATOR_HOST / FIRESTORE_EMULATOR_HOST automatically.
export function isEmulatorMode(): boolean {
  return !!process.env.FIREBASE_AUTH_EMULATOR_HOST || !!process.env.FIRESTORE_EMULATOR_HOST;
}

export function getFirebaseApp(config: AppConfig): App {
  // Fail closed: never allow the test profile to reach production Firebase.
  if (config.NODE_ENV === "test" && !isEmulatorMode()) {
    throw new Error(
      "Refusing to initialize Firebase Admin under NODE_ENV=test without emulator hosts. " +
        "Set FIREBASE_AUTH_EMULATOR_HOST and FIRESTORE_EMULATOR_HOST (firebase emulators:exec sets these).",
    );
  }
  if (app) return app;
  const existing = getApps();
  if (existing.length > 0) {
    app = existing[0]!;
  } else if (config.FIREBASE_SERVICE_ACCOUNT_JSON) {
    // Serverless hosts (Vercel) have no ADC: use the service account from env.
    const parsed = JSON.parse(config.FIREBASE_SERVICE_ACCOUNT_JSON) as {
      project_id?: string;
      private_key?: string;
      client_email?: string;
    };
    const projectId = parsed.project_id;
    const clientEmail = parsed.client_email;
    const privateKey = parsed.private_key?.replace(/\\n/g, "\n");
    if (!projectId || !clientEmail || !privateKey) {
      throw new Error(
        "FIREBASE_SERVICE_ACCOUNT_JSON must contain project_id, client_email and private_key",
      );
    }
    app = initializeApp({
      credential: cert({ projectId, clientEmail, privateKey }),
      projectId: config.FIREBASE_PROJECT_ID,
    });
  } else {
    // ADC / runtime identity. No hardcoded credentials.
    app = initializeApp({ projectId: config.FIREBASE_PROJECT_ID });
  }
  if (app.options.projectId !== config.EXPECTED_FIREBASE_PROJECT_ID) {
    throw new Error("Firebase project id mismatch");
  }
  return app;
}

export function makeTokenVerifier(config: AppConfig): TokenVerifier {
  const a = getFirebaseApp(config);
  return {
    async verify(idToken: string, checkRevoked: boolean): Promise<VerifiedToken> {
      const d = await getAuth(a).verifyIdToken(idToken, checkRevoked);
      const firebase = (d as unknown as { firebase?: { sign_in_second_factor?: string } }).firebase;
      return {
        uid: d.uid,
        email: d.email ?? "",
        emailVerified: d.email_verified ?? false,
        authTime: (d as unknown as { auth_time?: number }).auth_time ?? 0,
        ...(firebase?.sign_in_second_factor ? { signInSecondFactor: firebase.sign_in_second_factor } : {}),
        projectId: (d as unknown as { aud?: string }).aud ?? config.EXPECTED_FIREBASE_PROJECT_ID,
      };
    },
  };
}

export function makeAppCheckVerifier(config: AppConfig): AppCheckVerifier {
  const a = getFirebaseApp(config);
  return {
    async verify(token: string): Promise<boolean> {
      try {
        await getAppCheck(a).verifyToken(token);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function makeUserReader(config: AppConfig): AdminUserReader {
  const a = getFirebaseApp(config);
  return {
    async get(uid: string) {
      const u = await getAuth(a).getUser(uid);
      const mf = (u as unknown as { multiFactor?: { enrolledFactors?: Array<{ factorId?: string }> } }).multiFactor;
      return { enrolledFactors: (mf?.enrolledFactors ?? []).map((f) => ({ factorId: f.factorId ?? "" })) };
    },
  };
}

export function makeFirestore(config: AppConfig) {
  return getFirestore(getFirebaseApp(config));
}

export function makeAdminActions(config: AppConfig): AdminActions {
  const a = getFirebaseApp(config);
  return {
    async revokeRefreshTokens(uid: string): Promise<void> {
      await getAuth(a).revokeRefreshTokens(uid);
    },
    async generateEmailActionLink(email: string, opts: GenerateEmailLinkOptions): Promise<string> {
      return getAuth(a).generateSignInWithEmailLink(email, {
        url: opts.url,
        handleCodeInApp: opts.handleCodeInApp,
        ...(opts.linkDomain ? { linkDomain: opts.linkDomain } : {}),
      });
    },
  };
}