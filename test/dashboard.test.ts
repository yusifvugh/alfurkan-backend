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
    const noTok = await call(handler, { method: "GET", url: "/admin-panel/overview" });
    expect(noTok.statusCode).toBe(401);
    const wrong = await call(handler, {
      method: "GET",
      url: "/admin-panel/overview",
      headers: authHeaders("unknown-token"),
    });
    expect(wrong.statusCode).toBe(401);
    // A verified non-admin user has no membership row: 403, never owner.
    const nonMember = await call(handler, {
      method: "GET",
      url: "/admin-panel/overview",
      headers: authHeaders("ut"),
    });
    expect(nonMember.statusCode).toBe(403);
  });

  it("sends a notification and it reaches the user's inbox", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    const handler = makeAppHandler(deps);

    const sent = await call(handler, {
      method: "POST",
      url: "/admin/notifications/send",
      headers: DEV_HEADERS(),
      body: { title: "صيانة مجدولة", body: "المزامنة هتتوقف ساعتين الليلة", kind: "maintenance" },
    });
    expect(sent.statusCode).toBe(202);

    const inbox = await call(handler, {
      method: "GET",
      url: "/me/notifications",
      headers: authHeaders("ut"),
    });
    expect(inbox.statusCode).toBe(200);
    const body = inbox.body as { notifications: Array<{ title: string }> };
    expect(body.notifications.map((n) => n.title)).toContain("صيانة مجدولة");
  });

  it("reports the overview without feedback aggregates", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    const handler = makeAppHandler(deps);

    const overview = await call(handler, {
      method: "GET",
      url: "/admin-panel/overview",
      headers: DEV_HEADERS(),
    });
    expect(overview.statusCode).toBe(200);
    const body = overview.body as {
      counts: { userDevices: { count: number }; notificationsSent: { count: number } };
      system: { appCheckMode: string };
      consoleLinks: { crashlytics: string };
    };
    expect((body as { feedback?: unknown }).feedback).toBeUndefined();
    expect(body.counts.userDevices.count).toBe(0);
    expect(body.counts.notificationsSent.count).toBe(0);
    expect(body.system.appCheckMode).toBe("monitor");
    expect(body.consoleLinks.crashlytics).toContain("/crashlytics");
  });
});
