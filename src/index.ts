import { loadConfig } from "./config/env.js";
import type { AppConfig } from "./config/env.js";
import type { Deps } from "./routes/router.js";
import { makeAppHandler } from "./routes/handlers.js";
import { makeCronHandler } from "./cron/dispatch.js";
import { makeFirestoreStore } from "./services/firestoreStore.js";
import { makeEmailProvider } from "./services/emailProvider.js";
import {
  makeTokenVerifier,
  makeAppCheckVerifier,
  makeUserReader,
  makeAdminActions,
  makeFirestore,
} from "./firebase/admin.js";
import type { InvitationCrypto } from "./services/invitationService.js";
import type { Handler } from "./http/types.js";

const KEY_VERSION = 1;
const RETAINED_KEY_VERSIONS = [1];

function invitationCrypto(config: AppConfig): InvitationCrypto {
  return {
    pepper: config.INVITATION_HMAC_PEPPER,
    aesKey: config.INVITATION_AES_KEY,
    keyVersion: KEY_VERSION,
    retainedKeyVersions: RETAINED_KEY_VERSIONS,
  };
}

// Builds the full dependency graph from environment + Firebase Admin (ADC).
// Firebase is initialized lazily on first adapter use; no duplicate init.
export function buildDeps(config: AppConfig = loadConfig()): Deps {
  const db = makeFirestore(config);
  return {
    store: makeFirestoreStore(db),
    config,
    tokenVerifier: makeTokenVerifier(config),
    appCheckVerifier: makeAppCheckVerifier(config),
    userReader: makeUserReader(config),
    crypto: invitationCrypto(config),
    emailProvider: makeEmailProvider(config),
    adminActions: makeAdminActions(config),
  };
}

// Normalizes the incoming path so the router can mount under /api/v1.
function normalizePath(url: string | undefined): string {
  const path = (url ?? "/").split("?")[0]!;
  const prefix = "/api/v1";
  return path.startsWith(prefix) ? path.slice(prefix.length) || "/" : path;
}

const baseHandler = makeAppHandler(buildDeps());

// Default export: the /api/v1 application router (public + admin).
const handler: Handler = (req, res) => baseHandler({ ...req, url: normalizePath(req.url) }, res);

export default handler;

// Protected background dispatchers (Vercel Cron). Never deployed here.
export const cronEmail = makeCronHandler(buildDeps(), "email");
export const cronAdminAction = makeCronHandler(buildDeps(), "admin_action");