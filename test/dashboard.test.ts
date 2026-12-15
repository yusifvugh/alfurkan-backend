import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { submitFeedback } from "../src/services/feedbackService.js";
import { ensureDeveloperMembership } from "../src/services/membershipService.js";
import {
  makeDeps,
  FakeTokenVerifier,
  verifiedToken,
  identity,
  authHeaders,
  call,
  type TestDeps,
} from "./fakes.js";

const DEV_UID = "dev-1";
const DEV_HEADERS = () => authHeaders("dev-token");

function depsWithOwner(): TestDeps {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([
        [
          "dev-token",
          verifiedToken({ uid: DEV_UID, email: "yusifvugh@gmail.com", emailVerified: true }),
        ],
        ["ut", verifiedToken({ uid: "user-1" })],
      ]),
    ),
  });
}

async function seed(deps: TestDeps) {
  await ensureDeveloperMembership(deps.store, DEV_UID);
  const base = {
    type: "suggestion" as const,
    message: "أقترح إضافة وضع ليلي أهدأ لقراءة الليل الطويلة",
    appVersion: "1.0.0+1",
    locale: "ar" as const,
    category: "reader" as const,
    severity: "normal" as const,
  };
  const a = await submitFeedback(deps.store, identity({ uid: "user-1" }), base, "req", {
    idempotencyKey: "seed-a-1",
    ttlMs: 60_000,
  });
  const b = await submitFeedback(
    deps.store,
    identity({ uid: "user-1" }),
    { ...base, message: "حدث خطأ عند فتح التفسير من قائمة الآية أحيانًا", category: "quran_content" as const },
    "req",
    { idempotencyKey: "seed-b-1", ttlMs: 60_000 },
  );
  return { a, b };
}

describe("admin dashboard (developer Bearer) endpoints", () => {
  it("rejects unauthenticated and non-member access", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    const handler = makeAppHandler(deps);
    const noTok = await call(handler, { method: "GET", url: "/admin-panel/feedback" });
    expect(noTok.statusCode).toBe(401);
    const wrong = await call(handler, {
      method: "GET",
      url: "/admin-panel/feedback",
      headers: authHeaders("unknown-token"),
    });
    expect(wrong.statusCode).toBe(401);
    // A verified non-admin user has no membership row: 403, never owner.
    const nonMember = await call(handler, {
      method: "GET",
      url: "/admin-panel/feedback",
      headers: authHeaders("ut"),
    });
    expect(nonMember.statusCode).toBe(403);
  });

  it("lists, replies, and the reply reaches the app chat (user view)", async () => {
    const deps = depsWithOwner();
    const { a } = await seed(deps);
    const handler = makeAppHandler(deps);

    const list = await call(handler, {
      method: "GET",
      url: "/admin-panel/feedback",
      headers: DEV_HEADERS(),
    });
    expect(list.statusCode).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    expect((list.body as unknown[]).length).toBe(2);

    const patched = await call(handler, {
      method: "PATCH",
      url: `/admin-panel/feedback/${a.feedbackId}`,
      headers: DEV_HEADERS(),
      body: { response: "شكرًا! وصل اقتراحك وسيُدرس في النسخة القادمة.", status: "in_progress" },
    });
    expect(patched.statusCode).toBe(200);
    const updated = patched.body as { responses: Array<{ message: string; adminId: string }>; status: string };
    expect(updated.status).toBe("in_progress");
    expect(updated.responses).toHaveLength(1);
    expect(updated.responses[0]!.message).toContain("شكرًا");
    expect(updated.responses[0]!.adminId).toBe(DEV_UID);

    // The submitting user sees the developer reply in their chat thread.
    const mine = await call(handler, {
      method: "GET",
      url: `/feedback/mine/${a.feedbackId}`,
      headers: authHeaders("ut"),
    });
    expect(mine.statusCode).toBe(200);
    const mineBody = mine.body as { responses: Array<{ message: string }> };
    expect(mineBody.responses).toHaveLength(1);
    expect(mineBody.responses[0]!.message).toContain("شكرًا");
  });

  it("reports stats counts and the full overview", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "GET",
      url: "/admin-panel/stats",
      headers: DEV_HEADERS(),
    });
    expect(res.statusCode).toBe(200);
    const stats = res.body as {
      total: number;
      byStatus: Record<string, number>;
      unanswered: number;
    };
    expect(stats.total).toBe(2);
    expect(stats.byStatus["received"]).toBe(2);
    expect(stats.unanswered).toBe(2);

    const overview = await call(handler, {
      method: "GET",
      url: "/admin-panel/overview",
      headers: DEV_HEADERS(),
    });
    expect(overview.statusCode).toBe(200);
    const body = overview.body as {
      feedback: { total: number };
      counts: { userDevices: { count: number }; notificationsSent: { count: number } };
      system: { appCheckMode: string };
      consoleLinks: { crashlytics: string };
    };
    expect(body.feedback.total).toBe(2);
    expect(body.counts.userDevices.count).toBe(0);
    expect(body.counts.notificationsSent.count).toBe(0);
    expect(body.system.appCheckMode).toBe("monitor");
    expect(body.consoleLinks.crashlytics).toContain("/crashlytics");
  });
});
