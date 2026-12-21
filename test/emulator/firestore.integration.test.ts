import { randomUUID } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import { describe, it, expect, beforeAll } from "vitest";
import { makeConfig, makeCrypto, identity, RecordingEmailProvider, FakeAdminActions, authHeaders, call, seedStepUpChallenge } from "../fakes.js";
import { makeFirestoreStore } from "../../src/services/firestoreStore.js";
import { makeTokenVerifier, makeUserReader, makeAdminActions, makeFirestore, getFirebaseApp } from "../../src/firebase/admin.js";
import { makeAppHandler } from "../../src/routes/handlers.js";
import { authenticate } from "../../src/services/authService.js";
import { authorize } from "../../src/services/membershipService.js";
import { createInvitation, acceptInvitation } from "../../src/services/invitationService.js";
import { submitFeedback } from "../../src/services/feedbackService.js";
import { issueChallenge, consumeChallengeInTransaction } from "../../src/services/stepUpService.js";
import { consume, rateKey } from "../../src/services/rateLimitService.js";
import { runIdempotent, hashRequest } from "../../src/services/idempotencyService.js";
import { claimDue, recoverLeases } from "../../src/services/outboxService.js";
import type { Deps } from "../../src/routes/router.js";
import type { Membership } from "../../src/domain/membership.js";

// These tests run ONLY against the local Firebase Emulator Suite. They are
// skipped unless `firebase emulators:exec` provides the emulator host env vars,
// so a normal `npm test` never touches the network or production.
const RUN = !!process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = "alfurkan-emulator-test";
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099";
const ttl = 7 * 24 * 3600_000;

const d = RUN ? describe : describe.skip;

d("Firebase Emulator integration", () => {
  let deps: Deps;
  let auth: ReturnType<typeof getAuth>;

  beforeAll(() => {
    const config = makeConfig({ FIREBASE_PROJECT_ID: PROJECT, EXPECTED_FIREBASE_PROJECT_ID: PROJECT });
    makeFirestore(config); // initialize app against emulator
    auth = getAuth(getFirebaseApp(config));
    deps = {
      store: makeFirestoreStore(makeFirestore(config)),
      config,
      tokenVerifier: makeTokenVerifier(config),
      // App Check valid-token emulator verification is a documented limitation
      // (needs App Check emulator + debug token). Enforcement is unit-tested.
      userReader: makeUserReader(config),
      crypto: makeCrypto(),
      emailProvider: new RecordingEmailProvider(),
      adminActions: makeAdminActions(config),
    };
  });

  async function mintIdToken(uid: string, email: string): Promise<string> {
    try {
      await auth.createUser({ uid, email, emailVerified: true });
    } catch {
      /* already exists */
    }
    const custom = await auth.createCustomToken(uid);
    const res = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=local`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: custom, returnSecureToken: true }),
    });
    if (!res.ok) throw new Error(`token mint failed: ${res.status}`);
    const data = (await res.json()) as { idToken: string };
    return data.idToken;
  }

  function authDeps(expected = PROJECT) {
    return { tokenVerifier: deps.tokenVerifier, expectedProject: expected };
  }

  it("verifies a valid Firebase ID token (real Auth emulator)", async () => {
    const uid = `uid-${randomUUID()}`;
    const token = await mintIdToken(uid, `${uid}@example.com`);
    const id = await authenticate({ authorization: `Bearer ${token}`, "x-firebase-appcheck": "ok" }, authDeps());
    expect(id.uid).toBe(uid);
  });

  it("rejects an invalid token (401)", async () => {
    await expect(
      authenticate({ authorization: "Bearer not-a-token", "x-firebase-appcheck": "ok" }, authDeps()),
    ).rejects.toThrow();
  });

  it("rejects a revoked session (verifyIdToken checkRevoked=true)", async () => {
    const uid = `uid-${randomUUID()}`;
    const token = await mintIdToken(uid, `${uid}@example.com`);
    // The Auth emulator records revocation with per-second granularity; wait for
    // the token's auth_time second to pass so tokensValidAfterTime > auth_time.
    await new Promise((r) => setTimeout(r, 1200));
    await auth.revokeRefreshTokens(uid);
    await expect(
      authenticate({ authorization: `Bearer ${token}`, "x-firebase-appcheck": "ok" }, authDeps()),
    ).rejects.toThrow();
  });

  it("rejects a token whose audience is the wrong project (401)", async () => {
    const uid = `uid-${randomUUID()}`;
    const token = await mintIdToken(uid, `${uid}@example.com`);
    await expect(
      authenticate({ authorization: `Bearer ${token}`, "x-firebase-appcheck": "ok" }, authDeps("wrong-project")),
    ).rejects.toThrow();
  });

  it("authorizes against fresh membership (no stale cache): active then suspended", async () => {
    const uid = `uid-${randomUUID()}`;
    const id = identity({ uid });
    const active: Membership = { uid, status: "active", roleTemplate: "support_agent", createdAt: "t", updatedAt: "t" };
    await deps.store.set(`admin_memberships/${uid}`, active);
    const m = await authorize(deps.store, id, "active_admin", "feedback.read");
    expect(m.status).toBe("active");
    await deps.store.set(`admin_memberships/${uid}`, { ...active, status: "suspended" });
    await expect(authorize(deps.store, id, "active_admin", "feedback.read")).rejects.toThrow();
  });

  it("serializes concurrent same-email invitations via real Firestore transactions", async () => {
    const email = `dup-${randomUUID()}@example.com`;
    const input = { email, roleTemplate: "support_agent" as const, createdByUid: "owner-1", ttlMs: ttl };
    const before = (await deps.store.query("admin_invitations", { limit: 1 })).length;
    await Promise.all([
      createInvitation(deps.store, input, deps.crypto, "r1", await seedStepUpChallenge(deps.store, { uid: "owner-1", operation: "invite.create", target: "invite.create:support_agent" })),
      createInvitation(deps.store, input, deps.crypto, "r2", await seedStepUpChallenge(deps.store, { uid: "owner-1", operation: "invite.create", target: "invite.create:support_agent" })),
    ]);
    // Supersession only happens through the deterministic reservation lock, so a
    // superseded record proves the two concurrent creates serialized correctly.
    const all = (await deps.store.query("admin_invitations", { order: ["createdAt", "desc"], limit: 100 })) as Array<{ status: string }>;
    expect(all.length).toBeGreaterThan(before);
    expect(all.filter((r) => r.status === "superseded").length).toBeGreaterThanOrEqual(1);
    expect(all.filter((r) => r.status === "pending").length).toBeGreaterThanOrEqual(1);
  });

  it("consumes a step-up challenge atomically with the mutation; replay is rejected", async () => {
    const actor = identity({ uid: "owner-1" });
    const target = `invite.create:support_agent`;
    const ch = await issueChallenge(deps.store, actor, "invite.create", target, { windowMs: 60_000 });
    const proof = { challengeId: ch.challengeId, operation: "invite.create" as const, target };
    await createInvitation(
      deps.store,
      { email: `su-${randomUUID()}@example.com`, roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      deps.crypto,
      "r",
      proof,
    );
    await expect(
      createInvitation(
        deps.store,
        { email: `su2-${randomUUID()}@example.com`, roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
        deps.crypto,
        "r",
        proof,
      ),
    ).rejects.toThrow(/already used/i);
  });

  it("does not consume the challenge when the protected mutation fails", async () => {
    const actor = identity({ uid: "owner-1" });
    const target = "invite.create:support_agent";
    const ch = await issueChallenge(deps.store, actor, "invite.create", target, { windowMs: 60_000 });
    // Invalid role makes createInvitation throw before/within the txn.
    await expect(
      createInvitation(
        deps.store,
        { email: `fail-${randomUUID()}@example.com`, roleTemplate: "owner", createdByUid: "owner-1", ttlMs: ttl },
        deps.crypto,
        "r",
        { challengeId: ch.challengeId, operation: "invite.create", target },
      ),
    ).rejects.toThrow();
    const after = await deps.store.get<{ status: string }>(`admin_step_up_challenges/${ch.challengeId}`);
    expect(after?.status).toBe("issued");
  });

  it("claims due outbox jobs and recovers expired leases (real Firestore)", async () => {
    const id = `job-${randomUUID()}`;
    const past = new Date(Date.now() - 1000).toISOString();
    await deps.store.set(`email_outbox/${id}`, {
      jobId: id, invitationId: "x", recipientRef: "admin_invitations/x", templateId: "invite",
      status: "inflight", attempts: 1, maxAttempts: 5, nextAttemptAt: past, leaseUntil: past,
      createdAt: past, sentAt: null, providerMessageId: null, lastError: null,
    });
    await recoverLeases(deps.store, "email_outbox");
    const rec = await deps.store.get<{ status: string }>(`email_outbox/${id}`);
    expect(rec?.status).toBe("pending");
  });

  it("enforces idempotency under repeated requests (real Firestore)", async () => {
    let calls = 0;
    const fn = async () => ({ n: ++calls });
    const h = hashRequest({ a: 1 });
    const key = `k-${randomUUID()}`;
    const first = await runIdempotent(deps.store, key, h, 60_000, fn);
    const second = await runIdempotent(deps.store, key, h, 60_000, fn);
    expect(first).toEqual(second);
    expect(calls).toBe(1);
  });

  it("enforces per-user rate limits with 429 (real Firestore)", async () => {
    const key = rateKey(["feedback", randomUUID()]);
    for (let i = 0; i < 3; i++) await consume(deps.store, key, 3, 60_000);
    await expect(consume(deps.store, key, 3, 60_000)).rejects.toThrow(/rate limit exceeded/i);
  });

  it("submits feedback idempotently (real Firestore transaction)", async () => {
    const opts = { idempotencyKey: `key-${randomUUID()}`, ttlMs: 60_000 };
    const body = {
      type: "bug", message: "بلاغ تجريبي من اختبار المحاكي للتأكد من الكتابة الفعلية", appVersion: "1.0.0+1", locale: "ar",
    };
    const uid = `u-${randomUUID()}`;
    const a = await submitFeedback(deps.store, identity({ uid }), body, "r", opts);
    const b = await submitFeedback(deps.store, identity({ uid }), body, "r", opts);
    expect(b.feedbackId).toBe(a.feedbackId);
    const doc = await deps.store.get<{ feedbackId: string }>(`feedback/${a.feedbackId}`);
    expect(doc?.feedbackId).toBe(a.feedbackId);
  });

  it("activates the correct membership state on accept (real Firestore)", async () => {
    const email = `acc-${randomUUID()}@example.com`;
    const s = await createInvitation(
      deps.store,
      { email, roleTemplate: "technical_admin", createdByUid: "owner-1", ttlMs: ttl },
      deps.crypto,
      "r",
      await seedStepUpChallenge(deps.store, { uid: "owner-1", operation: "invite.create", target: "invite.create:technical_admin" }),
    );
    const m = await acceptInvitation(deps.store, s.invitationId, identity({ uid: `u-${randomUUID()}`, email }), {
      ...deps.crypto,
      roleRequiresTotp: (r) => r === "owner" || r === "technical_admin",
    }, "r");
    expect(m.status).toBe("mfa_pending");
  });

  it("handles the full POST /feedback contract over HTTP (real token + Firestore)", async () => {
    const uid = `http-${randomUUID()}`;
    const token = await mintIdToken(uid, `${uid}@example.com`);
    // App Check valid-token emulator verification is a documented limitation;
    // enforcement (missing/invalid -> 403) is unit-tested. Stub it here.
    const httpDeps: Deps = { ...deps };
    const handler = makeAppHandler(httpDeps);
    const body = { type: "bug", message: "بلاغ عبر الـHTTP للتحقق من العقد الكامل", appVersion: "1.0.0+1", locale: "ar" };

    const key = randomUUID();
    const a = await call(handler, { method: "POST", url: "/feedback", headers: authHeaders(token, { "idempotency-key": key }), body });
    expect(a.statusCode).toBe(202);
    const idA = (a.body as { feedbackId: string }).feedbackId;

    // Same key + same body -> replay, no duplicate.
    const b = await call(handler, { method: "POST", url: "/feedback", headers: authHeaders(token, { "idempotency-key": key }), body });
    expect((b.body as { feedbackId: string }).feedbackId).toBe(idA);
    expect((b.body as { status: string }).status).toBe("replayed");

    // Same key + different body -> 409.
    const c = await call(handler, { method: "POST", url: "/feedback", headers: authHeaders(token, { "idempotency-key": key }), body: { ...body, message: "محتوى مختلف تماماً لاختبار التعارض" } });
    expect(c.statusCode).toBe(409);

    // Invalid token -> 401.
    const d = await call(handler, { method: "POST", url: "/feedback", headers: authHeaders("bad", { "idempotency-key": randomUUID() }), body });
    expect(d.statusCode).toBe(401);

    // Persisted + audited.
    const doc = await deps.store.get<{ feedbackId: string }>(`feedback/${idA}`);
    expect(doc?.feedbackId).toBe(idA);
    const audits = (await deps.store.query("admin_activity_logs", { where: [["action", "==", "feedback.submit"]], limit: 50 })) as Array<{ targetId: string }>;
    expect(audits.some((x) => x.targetId === idA)).toBe(true);
  });
});