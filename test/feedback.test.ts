import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { submitFeedback } from "../src/services/feedbackService.js";
import { makeDeps, makeConfig, FakeTokenVerifier, verifiedToken, identity, authHeaders, call } from "./fakes.js";

const body = {
  type: "bug",
  message: "المصحف لا يفتح الصفحة بشكل صحيح عند التمرير السريع",
  appVersion: "1.0.0+1",
  locale: "ar",
  category: "reader",
  severity: "annoying",
  steps: "فتحت التفسير ثم اخترت سورة البقرة",
  diagnostics: { os: "android", release: true, theme: "dark" },
};

function depsWithUser() {
  return makeDeps({ tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken({ uid: "user-1" })]])) });
}

describe("feedback submission (service)", () => {
  it("issues a reference and stores no report", async () => {
    const deps = makeDeps();
    let delivered: { referenceId: string; uid: string } | null = null;
    const r = await submitFeedback(deps.store, identity({ uid: "user-1" }), body, "req", {
      idempotencyKey: "key-1",
      ttlMs: 1000,
      onAccepted: async (record) => {
        delivered = { referenceId: record.referenceId, uid: record.uid };
      },
    });
    expect(r.status).toBe("accepted");
    expect(r.referenceId).toMatch(/^AFQ-FB-\d{4}-\d{6}$/);
    // Reports live on Telegram only: nothing lands in Firestore.
    expect(deps.store.rows("feedback")).toHaveLength(0);
    expect(delivered).not.toBeNull();
    expect(delivered!.uid).toBe("user-1");
    expect(delivered!.referenceId).toBe(r.referenceId);
  });

  it("rejects unbounded diagnostics", async () => {
    const deps = makeDeps();
    const diagnostics = Object.fromEntries(
      Array.from({ length: 21 }, (_, i) => [`k${i}`, "v"]),
    );
    await expect(
      submitFeedback(deps.store, identity({ uid: "user-1" }), { ...body, diagnostics }, "req", {
        idempotencyKey: "key-diag",
        ttlMs: 1000,
      }),
    ).rejects.toThrow();
  });

  it("rejects an invalid payload (too-short message)", async () => {
    const deps = makeDeps();
    await expect(
      submitFeedback(deps.store, identity({ uid: "user-1" }), { ...body, message: "قصير" }, "req", {
        idempotencyKey: "key-2",
        ttlMs: 1000,
      }),
    ).rejects.toThrow();
  });

  it("is idempotent: replay returns the same id without a duplicate", async () => {
    const deps = makeDeps();
    const opts = { idempotencyKey: "key-3", ttlMs: 60_000 };
    const a = await submitFeedback(deps.store, identity({ uid: "user-1" }), body, "req", opts);
    const b = await submitFeedback(deps.store, identity({ uid: "user-1" }), body, "req", opts);
    expect(b.feedbackId).toBe(a.feedbackId);
    expect(b.status).toBe("replayed");
    expect(deps.store.rows("feedback")).toHaveLength(0);
  });

  it("rejects the same key with a different payload (409)", async () => {
    const deps = makeDeps();
    const opts = { idempotencyKey: "key-4", ttlMs: 60_000 };
    await submitFeedback(deps.store, identity({ uid: "user-1" }), body, "req", opts);
    await expect(
      submitFeedback(deps.store, identity({ uid: "user-1" }), { ...body, message: "رسالة مختلفة تماماً هنا" }, "req", opts),
    ).rejects.toThrow(/different request/i);
  });
});

describe("feedback endpoint (HTTP)", () => {
  it("returns 202 with a feedbackId", async () => {
    const deps = depsWithUser();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/feedback",
      headers: authHeaders("t", { "idempotency-key": randomUUID() }),
      body,
    });
    expect(res.statusCode).toBe(202);
    expect((res.body as { feedbackId: string }).feedbackId).toBeDefined();
  });

  it("requires an Idempotency-Key header (400)", async () => {
    const deps = depsWithUser();
    const res = await call(makeAppHandler(deps), { method: "POST", url: "/feedback", headers: authHeaders("t"), body });
    expect(res.statusCode).toBe(400);
  });

  it("rejects an Idempotency-Key with path characters (400)", async () => {
    const deps = depsWithUser();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/feedback",
      headers: authHeaders("t", { "idempotency-key": "../../admin_memberships/x" }),
      body,
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects an unauthenticated request (401)", async () => {
    const deps = makeDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/feedback",
      headers: { "x-firebase-appcheck": "ok", "idempotency-key": randomUUID() },
      body,
    });
    expect(res.statusCode).toBe(401);
  });

  it("enforces the per-UID daily quota (429)", async () => {
    const deps = makeDeps({
      config: makeConfig({ RATE_LIMIT_FEEDBACK_PER_DAY: 1 }),
      tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken({ uid: "user-1" })]])),
    });
    const h = () => authHeaders("t", { "idempotency-key": randomUUID() });
    const first = await call(makeAppHandler(deps), { method: "POST", url: "/feedback", headers: h(), body });
    expect(first.statusCode).toBe(202);
    const second = await call(makeAppHandler(deps), { method: "POST", url: "/feedback", headers: h(), body });
    expect(second.statusCode).toBe(429);
  });

  it("replays a duplicate submission for the same key", async () => {
    const deps = depsWithUser();
    const key = randomUUID();
    const h = () => authHeaders("t", { "idempotency-key": key });
    const a = await call(makeAppHandler(deps), { method: "POST", url: "/feedback", headers: h(), body });
    const b = await call(makeAppHandler(deps), { method: "POST", url: "/feedback", headers: h(), body });
    expect((a.body as { feedbackId: string }).feedbackId).toBe((b.body as { feedbackId: string }).feedbackId);
    expect(deps.store.rows("feedback")).toHaveLength(0);
  });
});