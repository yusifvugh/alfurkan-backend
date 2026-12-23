import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import {
  RELEASE_EVENT_TTL_DAYS,
  aggregateReleaseEvents,
  hashInstallId,
  type ReleaseEventRecord,
} from "../src/services/releaseEventService.js";
import {
  FakeTokenVerifier,
  makeConfig,
  makeDeps,
  verifiedToken,
  authHeaders,
  call,
  type TestDeps,
} from "./fakes.js";

const release = {
  latestVersionCode: 2,
  latestVersionName: "1.0.1",
  minSupportedVersionCode: 1,
  apkUrl: "https://example.com/app-release.apk",
  force: true,
};

function adminDeps(): TestDeps {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([["t", verifiedToken({ uid: "admin-1" })]]),
    ),
  });
}

async function seedAdmin(deps: TestDeps, role = "owner") {
  await deps.store.set("admin_memberships/admin-1", {
    uid: "admin-1",
    status: "active",
    roleTemplate: role,
    createdAt: "",
    updatedAt: "",
  });
}

function event(over: Record<string, unknown> = {}) {
  return { versionCode: 2, type: "shown", ...over };
}

describe("release events: validation", () => {
  it("accepts a strict body and answers 202", async () => {
    const deps = makeDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/releases/android/events",
      headers: { "x-firebase-appcheck": "ac", "x-forwarded-for": "10.0.0.1" },
      body: event({ type: "tapped", source: "dialog", installId: "install-abc-123" }),
    });
    expect(res.statusCode).toBe(202);
    expect(res.body).toEqual({ accepted: true });
  });

  it.each([
    ["missing body", undefined],
    ["unknown type", event({ type: "opened" })],
    ["zero version code", event({ versionCode: 0 })],
    ["non-integer version code", event({ versionCode: 1.5 })],
    ["unknown field", { ...event(), uid: "user-1" }],
    ["raw token field", { ...event(), token: "fcm-token" }],
    ["bad install id", event({ installId: "bad/id" })],
    ["oversized source", event({ source: "x".repeat(41) })],
  ])("rejects %s with 400", async (_label, body) => {
    const deps = makeDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/releases/android/events",
      headers: { "x-firebase-appcheck": "ac" },
      body,
    });
    expect(res.statusCode).toBe(400);
    expect(deps.store.rows("release_events")).toHaveLength(0);
  });

  it("rejects an unsupported platform with 400", async () => {
    const deps = makeDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/releases/ios/events",
      headers: { "x-firebase-appcheck": "ac" },
      body: event(),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("release events: storage", () => {
  it("stores an anonymous record with a 400-day TTL and a salted device hash", async () => {
    const deps = makeDeps();
    const installId = "install-secret-12345";
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/releases/android/events",
      headers: { "x-firebase-appcheck": "ac", "x-forwarded-for": "10.0.0.2" },
      body: event({ type: "shown", installId }),
    });
    expect(res.statusCode).toBe(202);
    const rows = deps.store.rows("release_events") as unknown as ReleaseEventRecord[];
    expect(rows).toHaveLength(1);
    const rec = rows[0]!;
    expect(rec.platform).toBe("android");
    expect(rec.versionCode).toBe(2);
    expect(rec.type).toBe("shown");
    expect(rec.deviceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.expireAt).toBeInstanceOf(Date);
    const days = (rec.expireAt.getTime() - new Date(rec.createdAt).getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(RELEASE_EVENT_TTL_DAYS);
    // No personal data and never the raw install id.
    expect(rec).not.toHaveProperty("uid");
    expect(rec).not.toHaveProperty("installId");
    expect(JSON.stringify(rec)).not.toContain(installId);
  });

  it("omits the device hash when no salt is configured (never stores the raw id)", async () => {
    const deps = makeDeps({ config: makeConfig({ RELEASE_EVENT_SALT: "" }) });
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/releases/android/events",
      headers: { "x-firebase-appcheck": "ac" },
      body: event({ installId: "install-secret-999" }),
    });
    expect(res.statusCode).toBe(202);
    const rec = deps.store.rows("release_events")[0] as unknown as ReleaseEventRecord;
    expect(rec.deviceHash).toBeUndefined();
    expect(JSON.stringify(rec)).not.toContain("install-secret-999");
  });

  it("collapses duplicates per device+version+type inside the window", async () => {
    const deps = makeDeps();
    const handler = makeAppHandler(deps);
    const send = (over: Record<string, unknown>) =>
      call(handler, {
        method: "POST",
        url: "/releases/android/events",
        headers: { "x-firebase-appcheck": "ac", "x-forwarded-for": "10.0.0.3" },
        body: event({ installId: "same-device-1", ...over }),
      });
    expect((await send({ type: "shown" })).statusCode).toBe(202);
    expect((await send({ type: "shown" })).statusCode).toBe(202); // deduped
    expect(deps.store.rows("release_events")).toHaveLength(1);
    await send({ type: "tapped" }); // different type
    await send({ type: "shown", versionCode: 3 }); // different version
    expect(deps.store.rows("release_events")).toHaveLength(3);
  });

  it("hashes the same install id identically within one salt and differently across salts", () => {
    const a = hashInstallId("salt-a", "install-1");
    expect(a).toBe(hashInstallId("salt-a", "install-1"));
    expect(a).not.toBe(hashInstallId("salt-b", "install-1"));
    expect(a).not.toBe(hashInstallId("salt-a", "install-2"));
    expect(hashInstallId("", "install-1")).toBeNull();
  });
});

describe("release events: rate limit", () => {
  it("silently drops over-quota events (still 202) and isolates other IPs", async () => {
    const deps = makeDeps({
      config: makeConfig({ RATE_LIMIT_RELEASE_EVENTS_PER_HOUR: 1 }),
    });
    const handler = makeAppHandler(deps);
    const post = (ip: string) =>
      call(handler, {
        method: "POST",
        url: "/releases/android/events",
        headers: { "x-firebase-appcheck": "ac", "x-forwarded-for": ip },
        body: event(),
      });
    expect((await post("1.1.1.1")).statusCode).toBe(202);
    // Always 202: the over-quota event is dropped, not reported as an error.
    expect((await post("1.1.1.1")).statusCode).toBe(202);
    expect((await post("2.2.2.2")).statusCode).toBe(202);
    // Only the two accepted events were stored.
    expect(deps.store.rows("release_events")).toHaveLength(2);
  });
});

describe("release events: dashboard stats", () => {
  async function seeded() {
    const deps = adminDeps();
    await seedAdmin(deps);
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: release,
    });
    const send = (body: Record<string, unknown>) =>
      call(handler, {
        method: "POST",
        url: "/releases/android/events",
        headers: { "x-firebase-appcheck": "ac" },
        body,
      });
    // Latest version (2): 2 shown, 1 tapped, 1 dismissed, 1 installed.
    await send(event({ type: "shown" }));
    await send(event({ type: "shown" }));
    await send(event({ type: "tapped" }));
    await send(event({ type: "dismissed" }));
    await send(event({ type: "installed" }));
    // Older version (1) must not leak into the latest counts.
    await send(event({ versionCode: 1, type: "shown" }));
    await send(event({ versionCode: 1, type: "shown" }));
    await send(event({ versionCode: 1, type: "shown" }));
    return { deps, handler };
  }

  it("aggregates the latest version with a tap-through rate", async () => {
    const { handler } = await seeded();
    const res = await call(handler, {
      method: "GET",
      url: "/admin-panel/releases/android/stats",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    const stats = res.body as {
      latestVersionCode: number;
      counts: Record<string, number>;
      total: number;
      tapThroughRate: number;
      capped: boolean;
      partial: boolean;
    };
    expect(stats.latestVersionCode).toBe(2);
    expect(stats.counts).toEqual({ shown: 2, tapped: 1, dismissed: 1, installed: 1 });
    expect(stats.total).toBe(5);
    expect(stats.tapThroughRate).toBe(0.5);
    expect(stats.capped).toBe(false);
    expect(stats.partial).toBe(false);
  });

  it("returns honest zeros when no release is published", async () => {
    const deps = adminDeps();
    await seedAdmin(deps);
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/releases/android/stats",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    const stats = res.body as {
      latestVersionCode: number | null;
      counts: Record<string, number>;
      tapThroughRate: number | null;
    };
    expect(stats.latestVersionCode).toBeNull();
    expect(stats.counts).toEqual({ shown: 0, tapped: 0, dismissed: 0, installed: 0 });
    expect(stats.tapThroughRate).toBeNull();
  });

  it("marks counts partial when a per-type cap is hit", async () => {
    const { deps } = await seeded();
    const stats = await aggregateReleaseEvents(deps.store, "android", 2, { cap: 1 });
    expect(stats.capped).toBe(true);
    expect(stats.partial).toBe(true);
    expect(stats.counts.shown).toBe(1); // lower bound, not the real 2
  });

  it("requires release.read (support agent 403, anonymous 401)", async () => {
    const deps = adminDeps();
    await seedAdmin(deps, "support_agent");
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/releases/android/stats",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(403);
    const anon = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/releases/android/stats",
    });
    expect(anon.statusCode).toBe(401);
  });

  it("rejects an unsupported platform with 400", async () => {
    const deps = adminDeps();
    await seedAdmin(deps);
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/releases/ios/stats",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("release history", () => {
  it("returns release-scoped audit entries newest first", async () => {
    const deps = adminDeps();
    await seedAdmin(deps);
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: release,
    });
    await call(handler, {
      method: "POST",
      url: "/admin/releases/android/withdraw",
      headers: authHeaders("t"),
    });
    const res = await call(handler, {
      method: "GET",
      url: "/admin-panel/releases/android/history",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as {
      history: Array<{ action: string; actorUid: string; createdAt: string }>;
      capped: boolean;
    };
    expect(body.history.map((h) => h.action)).toEqual([
      "release.withdraw",
      "release.update",
    ]);
    expect(body.history.every((h) => h.actorUid === "admin-1")).toBe(true);
    expect(body.capped).toBe(false);
  });
});

describe("notification center list", () => {
  it("lists newest first with read counts", async () => {
    const deps = adminDeps();
    await seedAdmin(deps);
    await deps.store.set("notifications/n1", {
      notificationId: "n1",
      title: "تحديث",
      body: "إصدار جديد",
      kind: "release",
      route: "releases",
      targetUid: "",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await deps.store.set("notification_reads/u1_n1", { uid: "u1", notificationId: "n1" });
    await deps.store.set("notification_reads/u2_n1", { uid: "u2", notificationId: "n1" });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/notifications",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { notifications: Array<{ notificationId: string; readCount: number }>; capped: boolean };
    expect(body.notifications[0]!.notificationId).toBe("n1");
    expect(body.notifications[0]!.readCount).toBe(2);
    expect(body.capped).toBe(false);
  });

  it("requires an active dashboard membership (no member 403, anonymous 401)", async () => {
    const deps = adminDeps(); // no membership seeded
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/notifications",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(403);
    const anon = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/notifications",
    });
    expect(anon.statusCode).toBe(401);
  });
});
