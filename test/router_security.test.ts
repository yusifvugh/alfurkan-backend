import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { createNotification } from "../src/services/notificationService.js";
import { FakeTokenVerifier, verifiedToken, makeDeps, call, authHeaders } from "./fakes.js";

// Regression suite for the request plumbing between the host and the router:
// query strings must reach handlers, decoded path params must never steer
// Firestore paths, and App Check enforcement must actually reject.

function depsForUser(uid = "user-1") {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([["tok", verifiedToken({ uid, email: "u@example.com" })]]),
    ),
  });
}

describe("request plumbing", () => {
  it("passes query parameters to handlers (?limit)", async () => {
    const deps = depsForUser();
    await createNotification(deps.store, { title: "a", body: "1" });
    await createNotification(deps.store, { title: "b", body: "2" });
    const handler = makeAppHandler(deps);

    const all = await call(handler, {
      method: "GET",
      url: "/me/notifications",
      headers: authHeaders("tok"),
    });
    expect(all.statusCode).toBe(200);
    expect((all.body as { count: number }).count).toBe(2);

    const one = await call(handler, {
      method: "GET",
      url: "/me/notifications?limit=1",
      headers: authHeaders("tok"),
    });
    expect(one.statusCode).toBe(200);
    expect((one.body as { count: number }).count).toBe(1);
  });

  it("rejects decoded path params that would inject Firestore path segments", async () => {
    const deps = depsForUser();
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "GET",
      url: "/me/notifications/%2E%2E%2Fcounters%2Ffeedback/read",
      headers: authHeaders("tok"),
    });
    // Rejected before any Firestore call: a 400 when the encoded value still
    // matches the route, a 404 when the decoded path no longer does. Never a
    // 500 from a bad document path, and never a 200.
    expect([400, 404]).toContain(res.statusCode);
    if (res.statusCode === 400) {
      expect((res.body as { code: string }).code).toBe("bad_request");
    }
  });

  it("treats malformed percent-encoding as not found (never 500)", async () => {
    const deps = depsForUser();
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "GET",
      url: "/me/notifications/%E0%A4%A/read",
      headers: authHeaders("tok"),
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects an empty path parameter instead of reaching Firestore", async () => {
    const deps = depsForUser();
    await deps.store.set("admin_memberships/user-1", {
      uid: "user-1",
      status: "active",
      roleTemplate: "owner",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin/users/",
      headers: authHeaders("tok"),
    });
    expect([400, 404]).toContain(res.statusCode);
  });

  it("rejects a deviceId that would steer a Firestore path", async () => {
    const deps = depsForUser();
    await deps.store.set("admin_memberships/user-1", {
      uid: "user-1",
      status: "active",
      roleTemplate: "owner",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin/devices",
      headers: authHeaders("tok"),
      body: { deviceId: "../app_releases/android", fcmToken: "x".repeat(20) },
    });
    expect(res.statusCode).toBe(400);
  });
});


// A published release, so a 200 from the public route proves App Check let the
// request through rather than proving the store was empty.
const seededRelease = {
  platform: "android",
  latestVersionCode: 2,
  latestVersionName: "1.0.1",
  minSupportedVersionCode: 0,
  apkUrl: "https://example.com/app-release.apk",
  storeUrl: "",
  titleAr: "تحديث",
  messageAr: "",
  force: false,
  publishedAt: "2026-01-01T00:00:00.000Z",
  updatedBy: "admin-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("App Check enforcement", () => {
  const verifier = { verify: async (token: string) => token === "good" };

  it("enforce: rejects a missing or invalid token on a public route", async () => {
    const deps = makeDeps({ appCheckVerifier: verifier, appCheckMode: "enforce" });
    const handler = makeAppHandler(deps);

    const missing = await call(handler, { method: "GET", url: "/releases/android" });
    expect(missing.statusCode).toBe(403);
    expect((missing.body as { code: string }).code).toBe("forbidden_appcheck");

    const bad = await call(handler, {
      method: "GET",
      url: "/releases/android",
      headers: { "x-firebase-appcheck": "bad" },
    });
    expect(bad.statusCode).toBe(403);
  });

  it("enforce: accepts a valid token", async () => {
    const deps = makeDeps({ appCheckVerifier: verifier, appCheckMode: "enforce" });
    await deps.store.set("app_releases/android", seededRelease);
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "GET",
      url: "/releases/android",
      headers: { "x-firebase-appcheck": "good" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("monitor: never blocks, even with a missing token", async () => {
    const deps = makeDeps({ appCheckVerifier: verifier, appCheckMode: "monitor" });
    await deps.store.set("app_releases/android", seededRelease);
    const handler = makeAppHandler(deps);
    const res = await call(handler, { method: "GET", url: "/releases/android" });
    expect(res.statusCode).toBe(200);
  });

  it("off: skips verification entirely", async () => {
    let called = 0;
    const deps = makeDeps({
      appCheckVerifier: {
        verify: async () => {
          called++;
          return false;
        },
      },
      appCheckMode: "off",
    });
    await deps.store.set("app_releases/android", seededRelease);
    const handler = makeAppHandler(deps);
    const res = await call(handler, { method: "GET", url: "/releases/android" });
    expect(res.statusCode).toBe(200);
    expect(called).toBe(0);
  });
});
