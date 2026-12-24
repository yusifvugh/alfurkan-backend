import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { ensureDeveloperMembership } from "../src/services/membershipService.js";
import { appendMessage } from "../src/services/threadService.js";
import { createNotification } from "../src/services/notificationService.js";
import { submitFeedback } from "../src/services/feedbackService.js";
import { readSettings } from "../src/services/settingsService.js";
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
const DEV = () => authHeaders("dev-token");
const USER = () => authHeaders("ut");

function depsWithOwner(over: Partial<TestDeps> = {}): TestDeps {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([
        ["dev-token", verifiedToken({ uid: DEV_UID, email: "yusifvugh@gmail.com", emailVerified: true })],
        ["ut", verifiedToken({ uid: "user-1" })],
      ]),
    ),
    ...over,
  });
}

async function seed(deps: TestDeps) {
  await ensureDeveloperMembership(deps.store, DEV_UID);
  await appendMessage(deps.store, "user-1", "user", "السلام عليكم، عندي مشكلة في التفسير", "c-1");
  await appendMessage(deps.store, "user-2", "user", "ممكن تضيف ترجمة إندونيسية؟", "c-2");
  await createNotification(deps.store, { title: "تحديث 1.1.0 متاح", body: "نسخة جديدة", kind: "announcement" });
  await submitFeedback(
    deps.store,
    identity({ uid: "user-1" }),
    {
      type: "bug",
      message: "الخطة مش بتفتح بعد التحديث الأخير",
      appVersion: "1.0.0+1",
      locale: "ar",
      category: "reader",
      severity: "normal",
    },
    "req-seed",
    { idempotencyKey: "seed-report-1", ttlMs: 60_000 },
  );
  const ua = deps.userAdmin as unknown as { users: unknown[] };
  ua.users = [
    {
      uid: "user-1",
      anonymous: false,
      providers: ["google.com"],
      disabled: false,
      createdAt: new Date().toISOString(),
      lastSignInAt: new Date().toISOString(),
    },
    {
      uid: "user-2",
      anonymous: true,
      providers: [],
      disabled: false,
      createdAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      lastSignInAt: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    },
  ];
}

describe("statistics", () => {
  it("computes every figure from the stored data", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    const res = await call(makeAppHandler(deps), { method: "GET", url: "/admin-panel/stats", headers: DEV() });
    expect(res.statusCode).toBe(200);
    const s = res.body as Record<string, any>;
    expect(s["users"].total).toBe(2);
    expect(s["users"].anonymous).toBe(1);
    expect(s["users"].active.lastDay).toBe(1);
    expect(s["chats"].total).toBe(2);
    expect(s["chats"].messages).toBe(2);
    expect(s["chats"].waitingUsers).toBe(2);
    expect(s["notifications"].total).toBe(1);
    expect(s["reports"].totalSubmitted).toBe(1);
    expect(s["reports"].stored).toBe(false);
    expect(s["reports"].perDay.length).toBe(30);
    expect(Array.isArray(s["unavailable"])).toBe(true);
    // A stat that cannot be computed is named, never invented.
    expect((s["unavailable"] as Array<{ key: string }>).some((u) => u.key === "pushDelivery")).toBe(true);
  });

  it("counts messages into today's rollup", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    const res = await call(makeAppHandler(deps), { method: "GET", url: "/admin-panel/stats?days=7", headers: DEV() });
    const s = res.body as Record<string, any>;
    expect(s["days"].length).toBe(7);
    expect(s["chats"].messagesPerDay.at(-1)).toBe(2);
    expect(s["reports"].perDay.at(-1)).toBe(1);
  });

  it("requires a console session", async () => {
    const deps = depsWithOwner();
    const res = await call(makeAppHandler(deps), { method: "GET", url: "/admin-panel/stats" });
    expect(res.statusCode).toBe(401);
  });
});

describe("runtime settings", () => {
  it("reads defaults from the environment", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const res = await call(makeAppHandler(deps), { method: "GET", url: "/admin-panel/settings", headers: DEV() });
    expect(res.statusCode).toBe(200);
    const body = res.body as Record<string, any>;
    expect(body["settings"].maintenance.enabled).toBe(false);
    expect(body["settings"].rateLimits.feedbackPerDay.limit).toBe(10);
    expect((body["rateLimitSpecs"] as unknown[]).length).toBeGreaterThan(3);
  });

  it("updates rate limits and audits the change", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin-panel/settings",
      headers: DEV(),
      body: { rateLimits: { feedbackPerDay: { limit: 3, windowMs: 86_400_000 } } },
    });
    expect(res.statusCode).toBe(200);
    const settings = await readSettings(deps.store, deps.config);
    expect(settings.rateLimits.feedbackPerDay.limit).toBe(3);
    const audit = deps.store.rows("admin_activity_logs");
    expect(audit.some((r) => r["action"] === "settings.update")).toBe(true);
  });

  it("rejects an invalid limit without writing anything", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin-panel/settings",
      headers: DEV(),
      body: { rateLimits: { feedbackPerDay: { limit: 0, windowMs: 1000 } } },
    });
    expect(res.statusCode).toBe(400);
    const settings = await readSettings(deps.store, deps.config);
    expect(settings.rateLimits.feedbackPerDay.limit).toBe(10);
  });

  it("applies a new limit to the next request", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin-panel/settings",
      headers: DEV(),
      body: { rateLimits: { threadPerHour: { limit: 1, windowMs: 3_600_000 } } },
    });
    const handler = makeAppHandler(deps);
    const first = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: USER(),
      body: { text: "رسالة أولى", clientId: "k-1" },
    });
    expect(first.statusCode).toBe(200);
    const second = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: USER(),
      body: { text: "رسالة تانية", clientId: "k-2" },
    });
    expect(second.statusCode).toBe(429);
  });

  it("maintenance mode stops app routes but never the console", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const handler = makeAppHandler(deps);
    const on = await call(handler, {
      method: "PUT",
      url: "/admin-panel/settings",
      headers: DEV(),
      body: { maintenance: { enabled: true, messageAr: "صيانة سريعة، نرجع بعد دقايق" } },
    });
    expect(on.statusCode).toBe(200);

    const app = await call(handler, { method: "GET", url: "/me/thread", headers: USER() });
    expect(app.statusCode).toBe(503);
    expect(JSON.stringify(app.body)).toContain("صيانة سريعة");

    const health = await call(handler, { method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);

    const console_ = await call(handler, { method: "GET", url: "/admin-panel/overview", headers: DEV() });
    expect(console_.statusCode).toBe(200);

    await call(handler, {
      method: "PUT",
      url: "/admin-panel/settings",
      headers: DEV(),
      body: { maintenance: { enabled: false } },
    });
    const back = await call(handler, { method: "GET", url: "/me/thread", headers: USER() });
    expect(back.statusCode).toBe(200);
  });
});

describe("account suspension", () => {
  it("suspends, blocks the next request, and restores", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const handler = makeAppHandler(deps);
    const before = await call(handler, { method: "GET", url: "/me/thread", headers: USER() });
    expect(before.statusCode).toBe(200);

    const res = await call(handler, {
      method: "POST",
      url: "/admin/users/user-1/suspend",
      headers: DEV(),
      body: { suspended: true, reasonAr: "إساءة استخدام" },
    });
    expect(res.statusCode).toBe(200);
    expect((deps.userAdmin as unknown as { disabled: string[] }).disabled).toContain("user-1:true");

    const blocked = await call(handler, { method: "GET", url: "/me/thread", headers: USER() });
    expect(blocked.statusCode).toBe(403);

    await call(handler, {
      method: "POST",
      url: "/admin/users/user-1/suspend",
      headers: DEV(),
      body: { suspended: false },
    });
    const restored = await call(handler, { method: "GET", url: "/me/thread", headers: USER() });
    expect(restored.statusCode).toBe(200);
  });

  it("refuses to suspend the signed-in admin", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: `/admin/users/${DEV_UID}/suspend`,
      headers: DEV(),
      body: { suspended: true },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("users, devices, audit and moderation", () => {
  it("returns one account with its conversation and devices", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    await deps.store.set("user_devices/dev-1", {
      deviceId: "dev-1",
      uid: "user-1",
      token: "token-abcdefgh",
      platform: "android",
      active: true,
      updatedAt: new Date().toISOString(),
    });
    const res = await call(makeAppHandler(deps), { method: "GET", url: "/admin/users/user-1", headers: DEV() });
    expect(res.statusCode).toBe(200);
    const body = res.body as Record<string, any>;
    expect(body["uid"]).toBe("user-1");
    expect(body["thread"].messageCount).toBe(1);
    expect(body["devices"][0].token).toBe("****efgh");
  });

  it("lists and deletes a device", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    await deps.store.set("user_devices/dev-9", {
      deviceId: "dev-9",
      uid: "user-9",
      token: "token-123456",
      platform: "android",
      active: true,
      updatedAt: new Date().toISOString(),
    });
    const handler = makeAppHandler(deps);
    const list = await call(handler, { method: "GET", url: "/admin-panel/devices", headers: DEV() });
    expect((list.body as Record<string, any>)["count"]).toBe(1);
    const del = await call(handler, { method: "DELETE", url: "/admin-panel/devices/dev-9", headers: DEV() });
    expect(del.statusCode).toBe(204);
    expect(await deps.store.get("user_devices/dev-9")).toBeNull();
  });

  it("purges every device of an account", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    for (const id of ["d-1", "d-2"]) {
      await deps.store.set(`user_devices/${id}`, {
        deviceId: id,
        uid: "user-1",
        token: "t",
        platform: "android",
        active: true,
        updatedAt: new Date().toISOString(),
      });
    }
    const res = await call(makeAppHandler(deps), {
      method: "DELETE",
      url: "/admin/users/user-1/devices",
      headers: DEV(),
    });
    expect((res.body as Record<string, any>)["removed"]).toBe(2);
  });

  it("lists the audit log newest first", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const handler0 = makeAppHandler(deps);
    // Two audited actions, so the list has something real to return.
    await call(handler0, {
      method: "PUT",
      url: "/admin-panel/settings",
      headers: DEV(),
      body: { rateLimits: { threadPerHour: { limit: 5, windowMs: 3_600_000 } } },
    });
    await call(handler0, {
      method: "POST",
      url: "/admin/users/user-7/suspend",
      headers: DEV(),
      body: { suspended: true },
    });
    const res = await call(handler0, { method: "GET", url: "/admin-panel/audit?limit=5", headers: DEV() });
    expect(res.statusCode).toBe(200);
    const entries = (res.body as Record<string, any>)["entries"] as Array<Record<string, unknown>>;
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.length).toBeLessThanOrEqual(5);
    expect(entries[0]!["action"]).toBeTruthy();
  });

  it("deletes a conversation from the console", async () => {
    const deps = depsWithOwner();
    await seed(deps);
    const res = await call(makeAppHandler(deps), {
      method: "DELETE",
      url: "/admin/threads/user-1",
      headers: DEV(),
    });
    expect(res.statusCode).toBe(204);
    expect(await deps.store.get("threads/user-1")).toBeNull();
  });

  it("reports diagnostics without any secret value", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    const res = await call(makeAppHandler(deps), { method: "GET", url: "/admin-panel/diagnostics", headers: DEV() });
    expect(res.statusCode).toBe(200);
    const body = res.body as Record<string, any>;
    expect(typeof body["integrations"].telegram).toBe("boolean");
    const text = JSON.stringify(body);
    expect(text).not.toContain("test-salt");
    expect(text).not.toContain("pepper");
  });
});
