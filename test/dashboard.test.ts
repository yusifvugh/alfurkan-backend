import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { submitFeedback } from "../src/services/feedbackService.js";
import {
  makeDeps,
  makeConfig,
  FakeTokenVerifier,
  verifiedToken,
  identity,
  authHeaders,
  call,
  type TestDeps,
} from "./fakes.js";

const TOKEN = "d".repeat(40);
const dashHeaders = (token: string = TOKEN) => ({ "x-admin-token": token });

function depsWithToken(token: string = TOKEN): TestDeps {
  return makeDeps({
    config: makeConfig({ ADMIN_DASHBOARD_TOKEN: token }),
    tokenVerifier: new FakeTokenVerifier(
      new Map([["ut", verifiedToken({ uid: "user-1" })]]),
    ),
  });
}

async function seed(deps: TestDeps) {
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

describe("admin dashboard token endpoints", () => {
  it("fails closed when no dashboard token is configured", async () => {
    const deps = depsWithToken("");
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "GET",
      url: "/admin-panel/feedback",
      headers: dashHeaders("whatever-token-here-1234567890ab"),
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects missing and wrong tokens", async () => {
    const deps = depsWithToken();
    const handler = makeAppHandler(deps);
    const noTok = await call(handler, { method: "GET", url: "/admin-panel/feedback" });
    expect(noTok.statusCode).toBe(401);
    const wrong = await call(handler, {
      method: "GET",
      url: "/admin-panel/feedback",
      headers: dashHeaders("x".repeat(40)),
    });
    expect(wrong.statusCode).toBe(401);
  });

  it("lists, replies, and the reply reaches the app chat (user view)", async () => {
    const deps = depsWithToken();
    const { a } = await seed(deps);
    const handler = makeAppHandler(deps);

    const list = await call(handler, {
      method: "GET",
      url: "/admin-panel/feedback",
      headers: dashHeaders(),
    });
    expect(list.statusCode).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    expect((list.body as unknown[]).length).toBe(2);

    const patched = await call(handler, {
      method: "PATCH",
      url: `/admin-panel/feedback/${a.feedbackId}`,
      headers: dashHeaders(),
      body: { response: "شكرًا! وصل اقتراحك وسيُدرس في النسخة القادمة.", status: "in_progress" },
    });
    expect(patched.statusCode).toBe(200);
    const updated = patched.body as { responses: Array<{ message: string; adminId: string }>; status: string };
    expect(updated.status).toBe("in_progress");
    expect(updated.responses).toHaveLength(1);
    expect(updated.responses[0]!.message).toContain("شكرًا");
    expect(updated.responses[0]!.adminId).toBe("dashboard");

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

  it("reports stats counts", async () => {
    const deps = depsWithToken();
    await seed(deps);
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "GET",
      url: "/admin-panel/stats",
      headers: dashHeaders(),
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
  });
});
