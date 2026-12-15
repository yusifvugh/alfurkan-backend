import { z } from "zod";

const bool = (d: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? d : v === "true" || v === "1"));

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
    // App Check is NOT enforced anywhere (removed by product decision);
    // there is intentionally no REQUIRE_APP_CHECK toggle.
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
    // owner membership (POST /admin/auth/google). The Firebase *web* app
    // config below is public client configuration (not a secret); it only
    // lets the static dashboard run Google sign-in. Leave empty to disable
    // the Google button (dashboard then shows a configuration error).
    DEVELOPER_GOOGLE_EMAIL: z.string().email().default("yusifvugh@gmail.com"),
    FIREBASE_WEB_API_KEY: z.string().default(""),
    FIREBASE_WEB_AUTH_DOMAIN: z.string().default(""),
    FIREBASE_WEB_APP_ID: z.string().default(""),
    INVITATION_HMAC_PEPPER: z.string().default(""),
    INVITATION_AES_KEY: z.string().default(""),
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
      const aesKey = Buffer.from(v.INVITATION_AES_KEY, "base64");
      if (aesKey.length !== 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "INVITATION_AES_KEY must be a base64-encoded 32-byte key in production",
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