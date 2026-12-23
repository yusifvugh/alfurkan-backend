import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { FakeTokenVerifier, makeConfig, makeDeps, verifiedToken, authHeaders, call } from "./fakes.js";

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
    await deps.store.set("app_releases/android", { ...body, platform: "android", publishedAt: "2026-01-01T00:00:00.000Z", updatedBy: "admin-1", updatedAt: "2026-01-01T00:00:00.000Z", storeUrl: "", titleAr: body.titleAr, messageAr: body.messageAr, force: false });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/releases/android",
    });
    expect(res.statusCode).toBe(200);
  });

  it("public GET works with App Check only (no user token)", async () => {
    const deps = makeDeps();
    await deps.store.set("app_releases/android", { ...body, platform: "android", publishedAt: "2026-01-01T00:00:00.000Z", updatedBy: "admin-1", updatedAt: "2026-01-01T00:00:00.000Z", storeUrl: "", titleAr: body.titleAr, messageAr: body.messageAr, force: false });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/releases/android",
      headers: { "x-firebase-appcheck": "ac" },
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { latestVersionCode: number }).latestVersionCode).toBe(2);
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

  it("admin GET returns the full stored record (OpenAPI ReleaseRecord)", async () => {
    const deps = await adminDeps();
    const handler = makeAppHandler(deps);
    await call(handler, { method: "PUT", url: "/admin/releases/android", headers: authHeaders("t"), body });
    const got = await call(handler, { method: "GET", url: "/admin/releases/android", headers: authHeaders("t") });
    expect(got.statusCode).toBe(200);
    const rec = got.body as {
      platform: string;
      updatedBy: string;
      publishedAt: string;
      latestVersionCode: number;
    };
    expect(rec.platform).toBe("android");
    expect(rec.updatedBy).toBe("admin-1");
    expect(rec.latestVersionCode).toBe(2);
    expect(rec.publishedAt).toBeTruthy();
    // The public endpoint must not leak the admin identity fields.
    const pub = await call(handler, { method: "GET", url: "/releases/android", headers: { "x-firebase-appcheck": "ac" } });
    expect(pub.body as Record<string, unknown>).not.toHaveProperty("updatedBy");
    expect(pub.body as Record<string, unknown>).not.toHaveProperty("platform");
  });

  it("announce additionally requires notifications.send and mutates nothing when denied", async () => {
    // technical_admin has release.write but not notifications.send.
    const deps = await adminDeps("technical_admin");
    const handler = makeAppHandler(deps);
    const denied = await call(handler, {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: { ...body, announce: true },
    });
    expect(denied.statusCode).toBe(403);
    expect(await deps.store.get("app_releases/android")).toBeNull();
    expect(deps.store.rows("notifications")).toHaveLength(0);

    // Without announce the same role may publish.
    const ok = await call(handler, {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body,
    });
    expect(ok.statusCode).toBe(200);
  });

  it("withdraw clears force + minSupportedVersionCode, keeps the record and audits", async () => {
    const deps = await adminDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: { ...body, force: true, minSupportedVersionCode: 2 },
    });
    const res = await call(handler, {
      method: "POST",
      url: "/admin/releases/android/withdraw",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    const rec = res.body as {
      platform: string;
      latestVersionCode: number;
      minSupportedVersionCode: number;
      force: boolean;
      updatedBy: string;
    };
    // The release itself is kept; only the blocking constraints are cleared.
    expect(rec.platform).toBe("android");
    expect(rec.latestVersionCode).toBe(2);
    expect(rec.minSupportedVersionCode).toBe(0);
    expect(rec.force).toBe(false);
    expect(rec.updatedBy).toBe("admin-1");

    // The app sees the relaxed constraints on its next check.
    const pub = await call(handler, {
      method: "GET",
      url: "/releases/android",
      headers: { "x-firebase-appcheck": "ac" },
    });
    const publicBody = pub.body as { force: boolean; minSupportedVersionCode: number };
    expect(publicBody.force).toBe(false);
    expect(publicBody.minSupportedVersionCode).toBe(0);

    const audits = deps.store.rows("admin_activity_logs") as Array<{
      action: string;
      actorUid: string;
      targetId: string;
      changeSummary?: string;
    }>;
    const withdraw = audits.find((a) => a.action === "release.withdraw");
    expect(withdraw).toBeTruthy();
    expect(withdraw!.actorUid).toBe("admin-1");
    expect(withdraw!.targetId).toBe("android");
    expect(withdraw!.changeSummary).toContain("min 2 -> 0");
  });

  it("withdraw requires release.write and mutates nothing when denied", async () => {
    const deps = await adminDeps("support_agent");
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin/releases/android/withdraw",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(403);
    expect(await deps.store.get("app_releases/android")).toBeNull();
  });

  it("withdraw returns 404 when nothing was ever published", async () => {
    const deps = await adminDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin/releases/android/withdraw",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(404);
  });

  it("withdraw rejects an unsupported platform (400)", async () => {
    const deps = await adminDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin/releases/ios/withdraw",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(400);
  });

  it("owner announce publishes the release and broadcasts a notification", async () => {
    const deps = await adminDeps("owner");
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: { ...body, announce: true, announceTitle: "تحديث مهم", announceBody: "الإصدار الجديد متوفر" },
    });
    expect(res.statusCode).toBe(200);
    const notifications = deps.store.rows("notifications") as Array<{ title: string; kind: string }>;
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.title).toBe("تحديث مهم");
    expect(notifications[0]!.kind).toBe("release");
  });
});

describe("unpublish and APK validation", () => {
  const published = {
    ...body,
    platform: "android" as const,
    storeUrl: "",
    titleAr: body.titleAr,
    messageAr: body.messageAr,
    force: false,
    publishedAt: "2026-01-01T00:00:00.000Z",
    updatedBy: "admin-1",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("public GET answers 404 when nothing is published", async () => {
    const deps = makeDeps();
    const res = await call(makeAppHandler(deps), { method: "GET", url: "/releases/android" });
    expect(res.statusCode).toBe(404);
    expect((res.body as { code: string }).code).toBe("not_found");
  });

  it("unpublish deletes the release and the public route stops serving it", async () => {
    const deps = await adminDeps();
    await deps.store.set("app_releases/android", published);

    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin/releases/android/unpublish",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { previousVersionCode: number }).previousVersionCode).toBe(2);
    expect(await deps.store.get("app_releases/android")).toBeNull();

    const after = await call(makeAppHandler(deps), { method: "GET", url: "/releases/android" });
    expect(after.statusCode).toBe(404);

    const logs = await deps.store.query("admin_activity_logs", { limit: 50 });
    expect(
      (logs as Array<{ action: string }>).some((l) => l.action === "release.unpublish"),
    ).toBe(true);
  });

  it("unpublish requires release.write", async () => {
    const deps = await adminDeps("support_agent");
    await deps.store.set("app_releases/android", published);
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin/releases/android/unpublish",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(403);
  });

  it("unpublish with nothing published is 404", async () => {
    const deps = await adminDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin/releases/android/unpublish",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects an apkUrl that is not an APK", async () => {
    const deps = await adminDeps();
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: { ...body, apkUrl: "https://google.com" },
    });
    expect(res.statusCode).toBe(400);
    expect(await deps.store.get("app_releases/android")).toBeNull();
  });

  it("rejects a plain-http apkUrl", async () => {
    const deps = await adminDeps();
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: { ...body, apkUrl: "http://example.com/app.apk" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("allows a host listed in RELEASE_APK_HOSTS even without an .apk path", async () => {
    const deps = makeDeps({
      config: makeConfig({ RELEASE_APK_HOSTS: "cdn.example.com" }),
      tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken({ uid: "admin-1" })]])),
    });
    await deps.store.set("admin_memberships/admin-1", {
      uid: "admin-1",
      status: "active",
      roleTemplate: "owner",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "PUT",
      url: "/admin/releases/android",
      headers: authHeaders("t"),
      body: { ...body, apkUrl: "https://cdn.example.com/download/abc123" },
    });
    expect(res.statusCode).toBe(200);
  });
});
