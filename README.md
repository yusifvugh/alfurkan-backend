# AL-FURKAN backend

TypeScript/Node serverless API for the AL-FURKAN app and admin team: feedback
and developer chat, the notification inbox, FCM device registration and push
delivery, releases, invitations, memberships and the admin dashboard.

No web framework: a tiny router over Vercel's `(req, res)` interface, with
Firebase Admin as the only backend runtime dependency.

- API base: `https://alfurkan-backend.vercel.app/api/v1`
- Spec: [`openapi.yaml`](openapi.yaml)
- Deployment: [`DEPLOY_VERCEL_AR.md`](DEPLOY_VERCEL_AR.md)
- Dashboard: [`public/admin.html`](public/admin.html)

## Stack

| Layer | Choice |
|---|---|
| Runtime | Node 20+ on Vercel serverless |
| Language | TypeScript (strict) |
| Data | Firestore through the Admin SDK only |
| Identity | Firebase ID tokens (Google or anonymous), verified server-side |
| Push | Firebase Cloud Messaging |
| Tests | Vitest + in-memory store (+ Firestore emulator suite) |

## Layout

```
api/
  index.ts          Vercel entry (exports the /api/v1 handler)
  cron/email.ts     cron entry: email outbox
  cron/admin_action.ts  cron entry: admin action outbox
src/
  index.ts          dependency wiring + handler export
  routes/           router (auth -> authorize -> handler) and the route table
  services/         auth, membership, MFA, step-up, invitations, devices,
                    feedback, notifications, push, idempotency, rate limit,
                    outbox, audit, releases, telegram
  domain/           roles/permissions and membership types
  firebase/         Admin SDK adapters (token verifier, Auth, Firestore, FCM)
  config/env.ts     zod-validated environment
  http/             request path, responses, types
  lib/              errors, crypto, validation, logging, request context
public/admin.html   token-gated admin dashboard
test/               unit + contract tests (vitest), emulator integration tests
```

## Commands

```sh
npm ci
npm run typecheck
npm test                 # vitest, in-memory store
npm run emulators        # Firebase emulator suite
npm run test:emulator    # integration tests against the emulator
npm run verify           # typecheck + tests + build
npm run build            # tsc -> dist/
```

## Environment

Validated by `src/config/env.ts`; the server refuses to boot on invalid config.

| Variable | Required | Notes |
|---|---|---|
| `FIREBASE_PROJECT_ID` | yes | Must equal `EXPECTED_FIREBASE_PROJECT_ID` |
| `EXPECTED_FIREBASE_PROJECT_ID` | yes | Double-check against token audience |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | on Vercel | Full service-account JSON (Vercel has no ADC) |
| `CRON_SECRET` | in production | ≥16 chars; Vercel sends it as a bearer token |
| `INVITATION_HMAC_PEPPER` | in production | ≥16 chars |
| `INVITATION_AES_KEY` | in production | Base64 32-byte key |
| `INVITATION_KEY_VERSION` | optional | Version of the current AES key (default 1) |
| `INVITATION_AES_KEYS` | during rotation | JSON map of older versions: `{"1":"base64"}` |
| `INVITATION_RETAINED_KEY_VERSIONS` | during rotation | CSV of decryptable versions (default: current) |
| `ALLOWED_ORIGIN` | web clients | Comma-separated CORS allow-list |
| `DEVELOPER_GOOGLE_EMAIL` | for owner bootstrap | Empty disables Google owner provisioning |
| `FIREBASE_WEB_*` | dashboard only | Public web app config |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | optional | New-feedback alerts |
| `EMAIL_PROVIDER` + `RESEND_*` | optional | `noop` by default |
| `APPCHECK_MODE` | optional | `off` / `monitor` (default) / `enforce` |

### Credentials and key rotation

- **Service account:** on Vercel, `FIREBASE_SERVICE_ACCOUNT_JSON` is stored as an
  encrypted project secret. For hosts with workload identity / ADC, omit it and
  let the platform supply credentials. Rotate the key in Google Cloud, update the
  host secret, redeploy, and revoke the old key. Never paste the JSON into logs,
  issues or the repo.
- **Invitation AES key:** to rotate, set `INVITATION_AES_KEYS` to the old keys
  (JSON keyed by version), keep the old versions in
  `INVITATION_RETAINED_KEY_VERSIONS`, bump `INVITATION_KEY_VERSION`, and put the
  new key in `INVITATION_AES_KEY`. Pending invitations remain decryptable; drop a
  version from the retained list once no pending invitation uses it.
- **HMAC pepper:** the pepper is mixed with the key version, so rotating it
  invalidates email lookups for pending invitations; keep the old keyring until
  they expire.

Secrets never go into Git or the app.

## API surface

All routes are under `/api/v1`. Highlights:

- **Public**: `GET /health`, `GET /releases/{platform}`,
  `GET /admin-panel/public-config`.
- **User (verified Firebase session, anonymous included)**:
  - `POST /feedback`, `GET /feedback/mine`, `GET /feedback/mine/{id}`
  - `POST /me/devices`, `POST /me/devices/unregister`
  - `GET /me/notifications`, `POST /me/notifications/{id}/read`,
    `POST /me/notifications/read-all`
- **Admin (role + permission)**: feedback review/replies, releases, devices,
  admins, invitations, MFA/step-up, session revocation,
  `POST /admin/notifications/send`.
- **Dashboard token**: `/admin-panel/*` for the static admin page.

Authorization is always server-side: role templates map to permissions in
`src/domain/roles.ts`; clients never send permissions.

## Security model

- Every protected request: a Firebase ID token (revocation-aware), then a
  project-id check. Identity comes only from the verified token.
- App Check is **not enforced** (product decision); do not rely on it.
- MFA completion requires a real TOTP factor and a fresh `auth_time`.
- Step-up challenges are bound to `(uid, operation, server-reconstructed
  target)` and consumed in the same transaction as the mutation.
- Invitations store an HMAC of the email plus an AES-256-GCM ciphertext.
- `firestore.rules` denies all client access: only the Admin SDK touches data.

## Notifications and push

Storage model (Firestore):

- `notifications/{id}`: one record per announcement/message
  (`targetUid: ""` = broadcast).
- `notification_reads/{uid}_{id}`: per-user read state.
- `user_devices/{sha256(token)}`: FCM token registered to a user.

Flow:

1. The app registers its FCM token at `POST /me/devices` and joins the
   `all_users` topic.
2. An admin sends `POST /admin/notifications/send` (or a developer reply
   triggers one). The record is stored first (durable inbox).
3. FCM delivers a notification to the topic or the user's tokens, with
   `android.notification.channelId = fcm_alerts` (the channel the app creates).
4. The app refreshes the inbox on foreground messages and deep-links on tap.

Push failures never fail the API request. Permanently invalid tokens are
deleted from `user_devices`.

## Troubleshooting

- **Inbox/chat returns HTTP 500 with a valid token**: Firestore queries that
  combine `where` + `orderBy` need composite indexes. `listMyNotifications`
  and `listMyFeedback` no longer depend on them (they sort in memory). Admin
  list queries still do: deploy `firestore.indexes.json` with
  `firebase deploy --only firestore:indexes`.
- **401 unauthorized**: missing/expired ID token or a project mismatch.
- **Push not shown**: Android 13 permission, missing `fcm_alerts` channel, or
  an unregistered token.
- **CORS**: only origins in `ALLOWED_ORIGIN` get CORS headers.

## Operational notes

- **TTL:** `idempotency/*`, `rate_limits/*` and expired
  `admin_step_up_challenges/*` carry `expireAt` (a real Timestamp) for
  Firestore TTL policies on those three collection groups. Notifications
  honour an optional `expiresInDays`. Retention for `feedback`,
  `notification_reads`, `user_devices` and `admin_activity_logs` is a product/
  legal decision and is not enforced by code yet; enable TTL policies only
  after that decision.
- **Observability:** every request emits one structured `request` log
  (requestId, method, path, route, status, durationMs, uid) plus
  `request_failed`/`request_rejected` for errors. Forward them with a Vercel
  log drain; metrics, tracing and alerting are not wired yet.
- **Outbox:** email and admin actions are at-least-once; a crash between
  provider success and the status write can resend.
- **Cron:** `/cron/*` requires `x-cron-secret` or Vercel's
  `Authorization: Bearer <CRON_SECRET>`. Vercel Hobby only allows daily
  schedules; `.github/workflows/cron-dispatch.yml` takes over for every-5-minute
  dispatch when the `CRON_SECRET` repository secret exists.

## Testing

```sh
npm test
npm run test:emulator   # needs the Firebase emulator suite
```

153 tests cover auth, routing/security, feedback lifecycle and storage,
notifications, devices, invitations, MFA, step-up, releases, rate limiting,
outbox, cron and the dashboard. Emulator suites cover real Firestore behavior
and TTL cleanup.
