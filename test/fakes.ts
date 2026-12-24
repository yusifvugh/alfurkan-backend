import type { AppConfig } from "../src/config/env.js";
import type { Deps } from "../src/routes/router.js";
import type { UserAdmin, AuthUserSummary } from "../src/services/userAdminService.js";
import type { Identity, TokenVerifier, VerifiedToken } from "../src/services/authService.js";
import type { AdminUserReader } from "../src/services/mfaService.js";
import type { InvitationCrypto } from "../src/services/invitationService.js";
import type { SensitiveOperation } from "../src/services/stepUpService.js";
import type { EmailProvider, EmailRequest, EmailResult } from "../src/services/emailProvider.js";
import type { AdminActions, GenerateEmailLinkOptions } from "../src/services/adminActions.js";
import type { VercelRequestLike, VercelResponseLike, Handler } from "../src/http/types.js";
import type { Store } from "../src/services/store.js";
import { makeMemoryStore, type MemoryStore } from "./memoryStore.js";

const AES_KEY = Buffer.alloc(32, 7).toString("base64");

export function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    NODE_ENV: "test",
    FIREBASE_PROJECT_ID: "test-project",
    EXPECTED_FIREBASE_PROJECT_ID: "test-project",
    STEP_UP_WINDOW_MINUTES: 5,
    APPCHECK_MODE: "monitor",
    RATE_LIMIT_FEEDBACK_PER_DAY: 10,
    RATE_LIMIT_SENSITIVE_PER_HOUR: 1000,
    RATE_LIMIT_RELEASE_EVENTS_PER_HOUR: 120,
    RELEASE_EVENT_SALT: "test-salt",
    RELEASE_APK_HOSTS: "",
    RATE_LIMIT_THREAD_PER_HOUR: 1000,
    RATE_LIMIT_THREAD_PER_DAY: 5000,
    RATE_LIMIT_THREAD_IP_PER_HOUR: 1000,
    CRON_SECRET: "test-cron-secret-0123456789",
    EMAIL_PROVIDER: "noop",
    INVITE_ACTION_URL: "https://admin.example/accept",
    ALLOWED_ORIGIN: "",
    DEVELOPER_GOOGLE_EMAIL: "",
    FIREBASE_WEB_API_KEY: "",
    FIREBASE_WEB_AUTH_DOMAIN: "",
    FIREBASE_WEB_APP_ID: "",
    INVITATION_HMAC_PEPPER: "pepper",
    INVITATION_AES_KEY: AES_KEY,
    INVITATION_KEY_VERSION: 1,
    INVITATION_AES_KEYS: "",
    INVITATION_RETAINED_KEY_VERSIONS: "",
    ...overrides,
  };
}

export function makeCrypto(): InvitationCrypto {
  return { pepper: "pepper", aesKeys: { 1: AES_KEY }, keyVersion: 1, retainedKeyVersions: [1] };
}

export function identity(over: Partial<Identity> = {}): Identity {
  return { uid: "uid-1", email: "admin@example.com", emailVerified: true, authTime: Math.floor(Date.now() / 1000), ...over };
}

export function verifiedToken(over: Partial<VerifiedToken> = {}): VerifiedToken {
  return { uid: "uid-1", email: "admin@example.com", emailVerified: true, authTime: Math.floor(Date.now() / 1000), projectId: "test-project", ...over };
}

export class FakeTokenVerifier implements TokenVerifier {
  constructor(private readonly tokens: Map<string, VerifiedToken | Error>) {}
  async verify(token: string): Promise<VerifiedToken> {
    const v = this.tokens.get(token);
    if (!v) throw new Error("unknown token");
    if (v instanceof Error) throw v;
    return v;
  }
}

export class FakeUserReader implements AdminUserReader {
  constructor(private readonly factors: Map<string, string[]>) {}
  async get(uid: string) {
    const f = this.factors.get(uid);
    if (!f) return null;
    return { enrolledFactors: f.map((factorId) => ({ factorId })) };
  }
}

export class RecordingEmailProvider implements EmailProvider {
  readonly name = "noop" as const;
  readonly delivers = true;
  readonly sent: EmailRequest[] = [];
  async send(req: EmailRequest): Promise<EmailResult> {
    this.sent.push(req);
    return { providerMessageId: `msg-${this.sent.length}` };
  }
}

export class FakeAdminActions implements AdminActions {
  readonly revoked: string[] = [];
  readonly links: string[] = [];
  async revokeRefreshTokens(uid: string): Promise<void> {
    this.revoked.push(uid);
  }
  async generateEmailActionLink(email: string, _opts: GenerateEmailLinkOptions): Promise<string> {
    this.links.push(email);
    return `https://action.example/verify?email=${encodeURIComponent(email)}`;
  }
}

export interface TestDeps extends Deps {
  store: MemoryStore;
}

export class FakeUserAdmin implements UserAdmin {
  users: AuthUserSummary[] = [];
  deleted: string[] = [];
  async list(opts?: { pageToken?: string; maxResults?: number }) {
    const limit = opts?.maxResults ?? 50;
    return { users: this.users.slice(0, limit) };
  }
  async delete(uid: string) {
    this.deleted.push(uid);
    this.users = this.users.filter((u) => u.uid !== uid);
  }
  async get(uid: string) {
    return this.users.find((u) => u.uid === uid) ?? null;
  }
  disabled: string[] = [];
  async setDisabled(uid: string, disabled: boolean) {
    this.disabled.push(`${uid}:${disabled}`);
    const user = this.users.find((u) => u.uid === uid);
    if (user) user.disabled = disabled;
  }
}

export function makeDeps(over: Partial<Deps> = {}): TestDeps {
  const store = makeMemoryStore();
  const deps: TestDeps = {
    config: makeConfig(),
    tokenVerifier: new FakeTokenVerifier(new Map()),
    userReader: new FakeUserReader(new Map()),
    userAdmin: new FakeUserAdmin(),
    crypto: makeCrypto(),
    emailProvider: new RecordingEmailProvider(),
    adminActions: new FakeAdminActions(),
    ...over,
    store,
  };
  return deps;
}

export interface Res extends VercelResponseLike {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
}

export async function call(
  handler: Handler,
  req: { method?: string; url?: string; headers?: Record<string, string | string[] | undefined>; body?: unknown },
): Promise<Res> {
  const res: Res = {
    statusCode: 0,
    body: undefined,
    headers: {},
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
    setHeader(n: string, v: string) {
      this.headers[n.toLowerCase()] = v;
      return this;
    },
    end(b?: string) {
      if (b !== undefined) this.body = b;
      return this;
    },
  };
  const vreq: VercelRequestLike = {
    method: req.method,
    url: req.url,
    headers: req.headers ?? {},
    body: req.body,
  };
  await handler(vreq, res);
  return res;
}

// Builds the auth headers for an authenticated request.
export function authHeaders(token: string, over: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, "x-firebase-appcheck": "ac-ok", ...over };
}

let stepUpSeq = 0;

/** Seeds an issued step-up challenge and returns the proof the service expects. */
export async function seedStepUpChallenge(
  store: Store,
  opts: { uid: string; operation: SensitiveOperation; target: string },
): Promise<{ challengeId: string; operation: SensitiveOperation; target: string }> {
  const challengeId = `ch-test-${++stepUpSeq}`;
  await store.set(`admin_step_up_challenges/${challengeId}`, {
    challengeId,
    uid: opts.uid,
    operation: opts.operation,
    target: opts.target,
    status: "issued",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  return { challengeId, operation: opts.operation, target: opts.target };
}
