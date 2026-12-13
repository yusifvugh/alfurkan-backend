# AL-FURKAN backend

TypeScript/Node serverless API for the AL-FURKAN admin team and the app's
feedback endpoint. No web framework: a tiny router over Vercel's
`(req, res)` interface, with Firebase Admin as the only backend dependency.

## Layout

```
src/
  index.ts          entry: builds deps, exports the /api/v1 handler + cron handlers
  routes/           router (auth -> authorize -> handler) and the route table
  services/         auth, membership, MFA, step-up, invitations, devices,
                    feedback, idempotency, rate limit, outbox, audit
  domain/           roles/permissions and membership types
  firebase/admin.ts Firebase Admin adapters (token verifier, Auth, Firestore)
  config/env.ts     zod-validated environment
  lib/              errors, crypto, validation, logging, request context
test/               unit + contract tests (vitest) and Firestore emulator tests
```

## Commands

```sh
npm ci
npm run typecheck
npm test                 # vitest, in-memory store
npm run emulators        # Firebase emulator suite
npm run test:emulator    # integration tests against the emulator
npm run verify           # typecheck + tests + build
```

## Security model

- Every protected request: a Firebase ID token (revocation-aware), then a
  project-id check. Identity comes only from the verified token. App Check
  is **not** enforced (removed by product decision; the header is accepted
  but ignored) — do not rely on it for authorization.
- Authorization is server-side: role templates map to permissions in
  `src/domain/roles.ts`; clients never send permissions.
- MFA completion requires a real TOTP factor and a fresh `auth_time`.
- Step-up challenges are bound to (uid, operation, server-reconstructed target)
  and consumed in the same transaction as the protected mutation.
- Invitations store an HMAC of the email (peppered, versioned) plus an
  AES-256-GCM ciphertext; one pending invitation per email across key versions.
- `firestore.rules` denies all client access: only the Admin SDK touches data.
- Production requires `CRON_SECRET`, `INVITATION_HMAC_PEPPER` and a 32-byte
  base64 `INVITATION_AES_KEY` (validated at boot).

## Operational notes

- **TTL:** `idempotency/*`, `rate_limits/*` and expired
  `admin_step_up_challenges/*` documents carry `expiresAt` (ISO string, used by
  code) and `expireAt` (a real Timestamp, written for Firestore TTL). Configure
  Firestore TTL policies on **`expireAt`** for those three collection groups
  (Firestore TTL ignores string fields). Documents written before this field was
  introduced have no `expireAt` and will not be auto-deleted.
- **CORS:** the API emits CORS headers only for origins listed in
  `ALLOWED_ORIGIN` (comma-separated), and answers `OPTIONS` preflight before
  authentication. The admin dashboard can also be served from the same origin.
- **Outbox:** email delivery is at-least-once; a crash between provider success
  and the status write can resend an invitation email.
- **Cron:** `/cron/*` handlers require `x-cron-secret` or Vercel's
  `Authorization: Bearer <CRON_SECRET>`. Entry points exist at
  `api/cron/email.ts` and `api/cron/admin_action.ts`. Vercel Hobby only
  allows **daily** schedules — a sub-daily expression (`*/5 * * * *`)
  fails deployment validation — so `vercel.json` schedules both jobs
  daily (`0 0 * * *`) as a backstop. For every-5-minutes dispatch, add
  the `CRON_SECRET` repository secret and the GitHub Actions workflow in
  `.github/workflows/cron-dispatch.yml` takes over (it no-ops cleanly
  until the secret exists). On a Pro plan you may switch `vercel.json`
  back to `*/5 * * * *` and delete the workflow.

## Release management

- `GET /releases/{platform}` — public (no authentication at all) release info
  used by the mobile update check. Returns `null` when nothing is published.
- `GET /admin/releases/{platform}` / `PUT /admin/releases/{platform}` —
  admin read/write (`release.read` / `release.write`), stored at
  `app_releases/{platform}` in Firestore.
- Admin client: Flutter Android app (planned; see `docs/BACKEND_UPDATE_ADMIN_AR.md` in the app repo).

## Feedback

- `POST /feedback` — authenticated user submission (idempotent, rate limited).
  Returns `feedbackId` + human reference `AFQ-FB-YYYY-NNNNNN`.
- `GET /feedback/mine` / `GET /feedback/mine/{feedbackId}` — the caller's own
  reports only (paged, no internal notes).
- `GET /admin/feedback` / `GET /admin/feedback/{feedbackId}` — admin inbox
  (`feedback.read`), filters: status, category, appVersion, referenceId.
- `PATCH /admin/feedback/{feedbackId}` — status/priority/response/internal note.
  The route guards `feedback.status`; each field is checked against its own
  permission inside the handler.
