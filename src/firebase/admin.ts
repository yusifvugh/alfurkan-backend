import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { getAppCheck } from "firebase-admin/app-check";
import { getRemoteConfig } from "firebase-admin/remote-config";
import type { RemoteConfigTemplate } from "firebase-admin/remote-config";
import type { AppConfig } from "../config/env.js";
import type { TokenVerifier, VerifiedToken } from "../services/authService.js";
import type { AdminUserReader } from "../services/mfaService.js";
import type { UserAdmin } from "../services/userAdminService.js";
import type { AdminActions, GenerateEmailLinkOptions } from "../services/adminActions.js";
import type { PushSender } from "../services/pushService.js";
import type { AppCheckVerifier } from "../services/authService.js";
import type { RemoteConfigClient } from "../services/remoteConfigService.js";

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
    let parsed: {
      project_id?: string;
      private_key?: string;
      client_email?: string;
    };
    try {
      parsed = JSON.parse(config.FIREBASE_SERVICE_ACCOUNT_JSON) as typeof parsed;
    } catch {
      // V8's JSON.parse error message embeds an excerpt of the input, which
      // for a truncated service account can include private-key material.
      // Never propagate the original error.
      throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON");
    }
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

export function makeUserAdmin(config: AppConfig): UserAdmin {
  const a = getFirebaseApp(config);
  return {
    async list(opts) {
      const page = await getAuth(a).listUsers(
        Math.min(Math.max(opts?.maxResults ?? 50, 1), 100),
        opts?.pageToken,
      );
      return {
        users: page.users.map((u) => ({
          uid: u.uid,
          ...(u.email ? { email: u.email } : {}),
          ...(u.phoneNumber ? { phone: u.phoneNumber } : {}),
          ...(u.displayName ? { displayName: u.displayName } : {}),
          anonymous: !u.providerData || u.providerData.length === 0,
          providers: (u.providerData ?? []).map((p) => p.providerId),
          disabled: u.disabled,
          ...(u.metadata?.creationTime ? { createdAt: u.metadata.creationTime } : {}),
          ...(u.metadata?.lastSignInTime ? { lastSignInAt: u.metadata.lastSignInTime } : {}),
        })),
        ...(page.pageToken ? { nextPageToken: page.pageToken } : {}),
      };
    },
    async delete(uid: string) {
      await getAuth(a).deleteUser(uid);
    },
    async get(uid: string) {
      try {
        const u = await getAuth(a).getUser(uid);
        return {
          uid: u.uid,
          ...(u.email ? { email: u.email } : {}),
          ...(u.phoneNumber ? { phone: u.phoneNumber } : {}),
          ...(u.displayName ? { displayName: u.displayName } : {}),
          anonymous: !u.providerData || u.providerData.length === 0,
          providers: (u.providerData ?? []).map((p) => p.providerId),
          disabled: u.disabled,
          ...(u.metadata?.creationTime ? { createdAt: u.metadata.creationTime } : {}),
          ...(u.metadata?.lastSignInTime ? { lastSignInAt: u.metadata.lastSignInTime } : {}),
        };
      } catch {
        return null;
      }
    },
    async setDisabled(uid: string, disabled: boolean) {
      await getAuth(a).updateUser(uid, { disabled });
    },
  };
}

export function makeFirestore(config: AppConfig) {
  return getFirestore(getFirebaseApp(config));
}

const INVALID_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);

/**
 * Real FCM sender (Cloud Messaging is a no-cost product on every plan).
 * Sends are best-effort at the call site; permanently invalid tokens are
 * reported back so the caller can delete them from user_devices.
 */
export function makePushSender(config: AppConfig): PushSender {
  const messaging = getMessaging(getFirebaseApp(config));
  const toMessage = (p: { title: string; body: string; data?: Record<string, string> }) => ({
    notification: { title: p.title, body: p.body },
    data: p.data ?? {},
    android: {
      priority: "high" as const,
      // Must match the channel the app creates in WidgetNotification, and the
      // manifest's default_notification_channel_id for background messages.
      notification: { channelId: "fcm_alerts" },
    },
    apns: { payload: { aps: { sound: "default" } } },
  });
  return {
    async sendToTopic(topic, payload) {
      await messaging.send({ topic, ...toMessage(payload) });
    },
    async sendToTokens(tokens, payload) {
      if (tokens.length === 0) return { invalidTokens: [] };
      const res = await messaging.sendEachForMulticast({
        tokens,
        ...toMessage(payload),
      });
      const invalidTokens: string[] = [];
      res.responses.forEach((r, i) => {
        if (!r.success && r.error && INVALID_TOKEN_CODES.has(r.error.code)) {
          invalidTokens.push(tokens[i]!);
        }
      });
      return { invalidTokens };
    },
    async subscribeToTopic(tokens, topic) {
      if (tokens.length > 0) await messaging.subscribeToTopic(tokens, topic);
    },
    async unsubscribeFromTopic(tokens, topic) {
      if (tokens.length > 0) await messaging.unsubscribeFromTopic(tokens, topic);
    },
  };
}

/** App Check token verifier (Play Integrity on Android). Free product. */
export function makeAppCheckVerifier(config: AppConfig): AppCheckVerifier {
  const appCheck = getAppCheck(getFirebaseApp(config));
  return {
    async verify(token: string): Promise<boolean> {
      try {
        await appCheck.verifyToken(token);
        return true;
      } catch {
        return false;
      }
    },
  };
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

/** Default (unconditional) values of a Remote Config template. */
function templateDefaults(template: RemoteConfigTemplate): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, parameter] of Object.entries(template.parameters)) {
    const value = parameter.defaultValue;
    if (value && "value" in value && typeof value.value === "string") {
      out[key] = value.value;
    }
  }
  return out;
}

/**
 * Real Remote Config transport (Admin SDK).
 *
 * Publishing is a read-modify-write of the whole template guarded by its ETag,
 * so two concurrent admins cannot silently clobber each other: the loser gets
 * an ETag error and we retry once against the fresh template (the updates are
 * absolute values, so re-applying them is idempotent).
 */
export function makeRemoteConfigClient(config: AppConfig): RemoteConfigClient {
  const rc = getRemoteConfig(getFirebaseApp(config));
  return {
    async getParameters(): Promise<Record<string, string>> {
      return templateDefaults(await rc.getTemplate());
    },
    async publishParameters(updates: Record<string, string>): Promise<Record<string, string>> {
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        const template = await rc.getTemplate();
        for (const [key, value] of Object.entries(updates)) {
          template.parameters[key] = {
            ...(template.parameters[key] ?? {}),
            defaultValue: { value },
          };
        }
        try {
          return templateDefaults(await rc.publishTemplate(template));
        } catch (err) {
          lastError = err;
        }
      }
      throw lastError;
    },
  };
}