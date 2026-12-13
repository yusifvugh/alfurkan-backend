import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { FakeTokenVerifier, makeDeps, verifiedToken, authHeaders, call } from "./fakes.js";

const body = {
  latestVersionCode: 2,
  latestVersionName: "1.0.1",
  minSupportedVersionCode: 1,
  apkUrl: "https://example.com/app-release.apk",
  storeUrl: "https://play.google.com/store/apps/details?id=com.youssefmahesh.alfurkan",
  titleAr: "إصدار جديد متاح",
  messageAr: "حدّث التطبيق للحصول على آخر الإصلاحات.",
  force: false,
};

async function adminDeps(role = "owner") {
  const deps = makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([["t", verifiedToken({ uid: "admin-1" })]]),
    ),
  });
  await deps.store.set("admin_memberships/admin-1", {
    uid: "admin-1",
    status: "active",
    roleTemplate: role,
    createdAt: "",
    updatedAt: "",
  });
  return deps;
}

describe("release endpoints", () => {
  it("public GET works without App Check (removed by product decision)", async () => {
    const deps = makeDeps();
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/releases/android",
    });
    expect(res.statusCode).toBe(200);
  });

  it("public GET works with App Check only (no user token)", async () => {
    const deps = makeDeps();
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/releases/android",
      headers: { "x-firebase-appcheck": "ac" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBeNull();
  });

  it("admin PUT publishes and public GET reads it back", async () => {
    const deps = await adminDeps();
    const put = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body,
    });
    expect(put.statusCode).toBe(200);
    const get = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/releases/android",
      headers: { "x-firebase-appcheck": "ac" },
    });
    expect(get.statusCode).toBe(200);
    expect((get.body as { latestVersionCode: number }).latestVersionCode).toBe(2);
    expect((get.body as { force: boolean }).force).toBe(false);
  });

  it("rejects minSupportedVersionCode above latestVersionCode (400)", async () => {
    const deps = await adminDeps();
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: { ...body, minSupportedVersionCode: 9 },
    });
    expect(res.statusCode).toBe(400);
  });

  it("requires release.write (support agent 403)", async () => {
    const deps = await adminDeps("support_agent");
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body,
    });
    expect(res.statusCode).toBe(403);
  });

  it("rejects an unsupported platform (400)", async () => {
    const deps = await adminDeps();
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin/releases/ios",
      headers: authHeaders("t"),
      body,
    });
    expect(res.statusCode).toBe(400);
  });
});
