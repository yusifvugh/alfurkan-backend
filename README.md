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
  firebase/admin.ts Firebase Admin adapters (token, App Check, Auth, Firestore)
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

- Every request: App Check token verified, then a Firebase ID token
  (revocation-aware), then project-id check. Identity comes only from the
  verified token.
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
  `admin_step_up_challenges/*` documents carry an `expiresAt` field but are not
  deleted by code. Configure Firestore TTL policies on `expiresAt` for those
  collections (or add a cron cleanup) so storage stays bounded.
- **CORS:** the API does not emit CORS headers. Serve the admin dashboard from
  the same origin, or add an allow-listed origin at the edge/proxy.
- **Outbox:** email delivery is at-least-once; a crash between provider success
  and the status write can resend an invitation email.
- **Cron:** `/cron/*` handlers require the `x-cron-secret` header and are meant
  to be called by Vercel Cron only.

## Release management

- `GET /releases/{platform}` — public (App Check only) release info used by the
  mobile update check. Returns `null` when nothing is published.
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
