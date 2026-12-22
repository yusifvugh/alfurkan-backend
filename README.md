# AL-FURKAN backend

TypeScript/Node serverless API for the AL-FURKAN app and admin team: feedback
and developer replies, the notification inbox, FCM device registration and push
delivery, releases, Remote Config feature flags, invitations, memberships and
the admin dashboard.

No web framework: a tiny router over Vercel's `(req, res)` interface, with
Firebase Admin as the only backend runtime dependency.

- API base: `https://alfurkan-backend.vercel.app/api/v1`
- Spec: [`openapi.yaml`](openapi.yaml)
- Deployment: [`DEPLOY_VERCEL_AR.md`](DEPLOY_VERCEL_AR.md)
- Dashboard: [`public/admin.html`](public/admin.html) + [`public/admin.js`](public/admin.js)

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
                    outbox, audit, releases, remote config, telegram
  domain/           roles/permissions and membership types
  firebase/         Admin SDK adapters (token verifier, Auth, Firestore, FCM,
                    Remote Config)
  config/env.ts     zod-validated environment
  http/             request path, responses, types
  lib/              errors, crypto, validation, logging, request context
public/admin.html   admin dashboard markup + styles
public/admin.js     admin dashboard logic (tabs: overview, feedback,
                    notifications, updates, app features)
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
- **Dashboard session (real Bearer, `dashboard_token` policy)**: `/admin-panel/*`
  for the static admin page: stats, overview, feedback, notifications and
  `GET`/`PUT /admin-panel/config` (`config.read` / `config.update`).

Authorization is always server-side: role templates map to permissions in
`src/domain/roles.ts`; clients never send permissions.

### Admin permission matrix (dashboard-relevant)

| Operation | Route | Permission | Owner | Technical admin | Support | Content reviewer | Auditor |
|---|---|---|---|---|---|---|---|
| Read feature flags | `GET /admin-panel/config` | `config.read` | ✓ | ✓ | — | — | ✓ |
| Change feature flags | `PUT /admin-panel/config` | `config.update` | ✓ | ✓ | — | — | — |
| Read release | `GET /admin/releases/{platform}` | `release.read` | ✓ | ✓ | — | — | ✓ |
| Publish release | `PUT /admin/releases/{platform}` | `release.write` | ✓ | ✓ | — | — | — |
| Announce a release | same PUT with `announce: true` | `release.write` + `notifications.send` | ✓ | — | — | —* | — |
| Send notification | `POST /admin/notifications/send`, `POST /admin-panel/notifications/send` | `notifications.send` | ✓ | — | — | ✓ | — |

\* A content reviewer holds `notifications.send` but not `release.write`, so
they cannot announce a release; a technical admin holds `release.write` but
not `notifications.send`, so they publish without the announcement.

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

## Remote Config (live feature flags)

`GET`/`PUT /admin-panel/config` manage the same Remote Config template the app
reads: `update_check_enabled`, `feedback_enabled`, `liquid_glass_enabled`,
`min_supported_version_code`, plus any extra key through the dashboard's
generic editor. Changes take effect without an app release (the app picks them
up on its next fetch).

- Validation is strict per key: booleans accept exactly `true`/`false`, the
  minimum supported version code is a non-negative integer, keys are
  `[A-Za-z][A-Za-z0-9_]*` and values are non-empty (max 2000 characters).
- A multi-key update is all-or-nothing: every value is validated first, then a
  single template publish applies them. A concurrent publish is retried once
  against the fresh template (ETag); it is never force-overwritten.
- Every effective change is audited in `admin_activity_logs` (`config.update`,
  one entry per key; unknown keys are recorded without their value).
- The runtime service account needs Remote Config admin access
  (`roles/firebaseremoteconfig.admin`) unless it already has an owner-level role.

## Troubleshooting

- **Inbox returns HTTP 500 with a valid token**: Firestore queries that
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
  `notification_reads`, `user_devices` and `admin_activity_logs` is defined in
  [`DATA_RETENTION.md`](DATA_RETENTION.md); enable TTL policies only after
  that policy is approved.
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

178 tests cover auth, routing/security, feedback lifecycle and storage,
notifications, devices, invitations, MFA, step-up, releases, Remote Config
(read/update validation, permissions, audit), rate limiting, outbox, cron and
the dashboard (API contract + static UI contract). Emulator suites cover real
Firestore behavior and TTL cleanup.
