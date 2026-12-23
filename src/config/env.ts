import { z } from "zod";
import { invalidKeyringVersions, parseInvitationKeyring } from "../services/invitationKeys.js";

const int = (d: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? d : Number(v)))
    .pipe(z.number().int().nonnegative());

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    FIREBASE_PROJECT_ID: z.string().min(1),
    // Vercel/Cloud Run have no Application Default Credentials: paste the
    // Firebase service-account JSON (or use workload identity elsewhere).
    FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
    // Optional Telegram notifications for new feedback (token stays server-side).
    TELEGRAM_BOT_TOKEN: z.string().optional(),
    TELEGRAM_CHAT_ID: z.string().optional(),
    EXPECTED_FIREBASE_PROJECT_ID: z.string().min(1),
    STEP_UP_WINDOW_MINUTES: int(5),
    // App Check rollout: "monitor" (default) logs invalid/missing tokens
    // but never blocks; "enforce" rejects them; "off" skips verification.
    APPCHECK_MODE: z.enum(["off", "monitor", "enforce"]).default("monitor"),
    RATE_LIMIT_FEEDBACK_PER_DAY: int(10),
    // Generic abuse guard for sensitive endpoints (invite/accept/step-up). Configurable;
    // not an Owner-approved product number, just a safe default.
    RATE_LIMIT_SENSITIVE_PER_HOUR: int(60),
    // Anonymous update-lifecycle events (POST /releases/{platform}/events) are
    // public: bound them per client IP. Events are cheap telemetry, not a
    // product quota.
    RATE_LIMIT_RELEASE_EVENTS_PER_HOUR: int(120),
    // Chat with the developer: per-account and per-IP windows, plus a daily
    // ceiling so a single device cannot flood the console overnight.
    RATE_LIMIT_THREAD_PER_HOUR: int(20),
    RATE_LIMIT_THREAD_PER_DAY: int(100),
    RATE_LIMIT_THREAD_IP_PER_HOUR: int(40),
    // Salt for SHA-256 of the client install id (release events). Empty = no
    // device hash is stored (the raw id is never stored either); set it to
    // enable per-device dedupe. Never commit a real salt.
    RELEASE_EVENT_SALT: z.string().default(""),
    // Comma-separated hosts allowed to serve APK files whose URL does not end
    // in ".apk" (a CDN that hands out signed links, for example). Empty means
    // only URLs whose path ends in ".apk" are accepted.
    RELEASE_APK_HOSTS: z.string().default(""),
    CRON_SECRET: z.string().default(""),
    EMAIL_PROVIDER: z.enum(["noop", "resend"]).default("noop"),
    RESEND_API_KEY: z.string().optional(),
    RESEND_FROM_EMAIL: z.string().optional(),
    // Firebase Hosting-based action link config (no Dynamic Links).
    INVITE_ACTION_URL: z.string().default("https://admin.alfurkan.app/accept"),
    INVITE_LINK_DOMAIN: z.string().optional(),
    // Comma-separated allow-list for the admin dashboard origin. Empty = no CORS.
    ALLOWED_ORIGIN: z.string().default(""),
    // Google developer login: only this verified Gmail may provision the
    // owner membership (POST /admin/auth/google). Empty (the default) DISABLES
    // the Google bootstrap, so a deployment that forgets to configure it does
    // not hand owner to a hardcoded account. The Firebase *web* app config
    // below is public client configuration (not a secret); it only lets the
    // static dashboard run Google sign-in.
    DEVELOPER_GOOGLE_EMAIL: z.union([z.literal(""), z.string().email()]).default(""),
    FIREBASE_WEB_API_KEY: z.string().default(""),
    FIREBASE_WEB_AUTH_DOMAIN: z.string().default(""),
    FIREBASE_WEB_APP_ID: z.string().default(""),
    INVITATION_HMAC_PEPPER: z.string().default(""),
    INVITATION_AES_KEY: z.string().default(""),
    // Key rotation: the current version plus any older versions still needed
    // to decrypt pending invitations (see invitationKeys.ts).
    INVITATION_KEY_VERSION: int(1),
    INVITATION_AES_KEYS: z.string().default(""),
    INVITATION_RETAINED_KEY_VERSIONS: z.string().default(""),
  })
  .superRefine((v, ctx) => {
    if (v.FIREBASE_PROJECT_ID !== v.EXPECTED_FIREBASE_PROJECT_ID) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "FIREBASE_PROJECT_ID must equal EXPECTED_FIREBASE_PROJECT_ID",
        path: ["EXPECTED_FIREBASE_PROJECT_ID"],
      });
    }
    if (v.NODE_ENV === "production" && v.CRON_SECRET.length < 16) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "CRON_SECRET is required (>=16 chars) in production",
        path: ["CRON_SECRET"],
      });
    }
    if (v.NODE_ENV === "production") {
      // Invitation crypto must be real in production: a silent empty pepper
      // weakens the email hash and an invalid AES key crashes at first invite.
      if (v.INVITATION_HMAC_PEPPER.length < 16) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "INVITATION_HMAC_PEPPER is required (>=16 chars) in production",
          path: ["INVITATION_HMAC_PEPPER"],
        });
      }
      let keyring;
      try {
        keyring = parseInvitationKeyring({
          currentKey: v.INVITATION_AES_KEY,
          keysJson: v.INVITATION_AES_KEYS,
          keyVersion: v.INVITATION_KEY_VERSION,
          retained: v.INVITATION_RETAINED_KEY_VERSIONS,
        });
      } catch (e) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: e instanceof Error ? e.message : "Invalid invitation keyring",
          path: ["INVITATION_AES_KEYS"],
        });
        return;
      }
      const invalid = invalidKeyringVersions(keyring);
      if (invalid.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Missing or invalid 32-byte AES key for version(s): ${invalid.join(", ")}`,
          path: ["INVITATION_AES_KEY"],
        });
      }
    }
    if (v.EMAIL_PROVIDER === "resend" && !v.RESEND_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "RESEND_API_KEY is required when EMAIL_PROVIDER=resend",
        path: ["RESEND_API_KEY"],
      });
    }
  });

export type AppConfig = z.infer<typeof schema>;

let cached: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (cached) return cached;
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/// Names of invalid/missing environment variables (never values), for
/// safe health reporting: operators can see exactly what to fix in the
/// hosting dashboard without leaking secrets.
export function configIssuePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const parsed = schema.safeParse(env);
  if (parsed.success) return [];
  return [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(root)"))];
}

export function resetConfigForTests(): void {
  cached = null;
}