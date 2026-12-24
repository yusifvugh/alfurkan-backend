import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { submitFeedback } from "../src/services/feedbackService.js";
import { ensureDeveloperMembership } from "../src/services/membershipService.js";
import { createNotification } from "../src/services/notificationService.js";
import { appendMessage } from "../src/services/threadService.js";
import {
  makeDeps,
  FakeTokenVerifier,
  FakeUserAdmin,
  verifiedToken,
  identity,
  authHeaders,
  call,
  type TestDeps,
} from "./fakes.js";

const DEV_UID = "dev-1";
const DEV_HEADERS = () => authHeaders("dev-token");
const OTHER_UID = "user-1";

function depsWithOwner(): TestDeps {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([
        [
          "dev-token",
          verifiedToken({ uid: DEV_UID, email: "yusifvugh@gmail.com", emailVerified: true }),
        ],
        ["ut", verifiedToken({ uid: OTHER_UID })],
      ]),
    ),
  });
}

async function seedOwner(deps: TestDeps) {
  await ensureDeveloperMembership(deps.store, DEV_UID);
}

// Reports are delivered to Telegram and never stored, so the admin surface for
// them is gone. What the console needs instead is the ability to delete things:
// accounts, notifications, and the reports that were stored before the move.
describe("reports are Telegram only", () => {
  it("no longer exposes the feedback console routes", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    const handler = makeAppHandler(deps);
    for (const [method, url] of [
      ["GET", "/admin/feedback"],
      ["GET", "/admin-panel/feedback"],
      ["PATCH", "/admin-panel/feedback/abc"],
    ] as const) {
      const res = await call(handler, { method, url, headers: DEV_HEADERS() });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    // /admin-panel/stats is a real route again (live statistics), not the old
    // feedback stats: it answers 401 without a console session, never 404.
    const stats = await call(handler, { method: "GET", url: "/admin-panel/stats" });
    expect(stats.statusCode).toBe(401);
  });

  it("keeps an empty list for older app builds instead of a 404", async () => {
    const deps = depsWithOwner();
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/feedback/mine",
      headers: authHeaders("ut"),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { items: unknown[]; deprecated: boolean };
    expect(body.items).toEqual([]);
    expect(body.deprecated).toBe(true);
  });

  it("delivers a report with its reference and the reporter uid", async () => {
    const deps = makeDeps();
    let seen: { referenceId: string; uid: string } | null = null;
    await submitFeedback(deps.store, identity({ uid: OTHER_UID }), {
      type: "bug",
      message: "الختمة مش بتفتح بعد آخر تحديث",
      appVersion: "1.1.0",
      locale: "ar",
    }, "req", {
      idempotencyKey: "telegram-only-1",
      ttlMs: 60_000,
      onAccepted: async (record) => {
        seen = { referenceId: record.referenceId, uid: record.uid };
      },
    });
    expect(seen).not.toBeNull();
    expect(seen!.uid).toBe(OTHER_UID);
    expect(seen!.referenceId).toMatch(/^AFQ-FB-\d{4}-\d{6}$/);
    expect(deps.store.rows("feedback")).toHaveLength(0);
  });
});

describe("deleting data from the console", () => {
  it("lists accounts from the user directory", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    const userAdmin = deps.userAdmin as FakeUserAdmin;
    userAdmin.users = [
      { uid: "u-1", anonymous: true, providers: [], disabled: false },
      { uid: "u-2", email: "x@y.z", anonymous: false, providers: ["google.com"], disabled: false },
    ];
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin/users",
      headers: DEV_HEADERS(),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { users: Array<{ uid: string }> };
    expect(body.users.map((u) => u.uid)).toEqual(["u-1", "u-2"]);
  });

  it("deletes an account's data and then the auth user", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    const userAdmin = deps.userAdmin as FakeUserAdmin;
    userAdmin.users = [{ uid: OTHER_UID, anonymous: true, providers: [], disabled: false }];
    await appendMessage(deps.store, OTHER_UID, "user", "السلام عليكم", "c-1", "app");
    await deps.store.set("user_devices/dev-1", {
      deviceId: "dev-1",
      uid: OTHER_UID,
      token: "t",
      platform: "android",
      active: true,
      updatedAt: new Date().toISOString(),
    });

    const res = await call(makeAppHandler(deps), {
      method: "DELETE",
      url: `/admin/users/${OTHER_UID}`,
      headers: DEV_HEADERS(),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { threadDeleted: boolean; devicesDeleted: number };
    expect(body.threadDeleted).toBe(true);
    expect(body.devicesDeleted).toBe(1);
    expect(userAdmin.deleted).toContain(OTHER_UID);
    expect(deps.store.rows("threads")).toHaveLength(0);
    expect(deps.store.rows("user_devices")).toHaveLength(0);
  });

  it("refuses to delete the signed-in account or another admin", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    const handler = makeAppHandler(deps);
    const self = await call(handler, {
      method: "DELETE",
      url: `/admin/users/${DEV_UID}`,
      headers: DEV_HEADERS(),
    });
    expect(self.statusCode).toBe(400);

    await ensureDeveloperMembership(deps.store, "admin-2");
    const other = await call(handler, {
      method: "DELETE",
      url: "/admin/users/admin-2",
      headers: DEV_HEADERS(),
    });
    expect(other.statusCode).toBe(409);
  });

  it("deletes one notification and then all of them", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    const one = await createNotification(deps.store, { title: "أ", body: "ب" });
    await createNotification(deps.store, { title: "ج", body: "د" });
    const handler = makeAppHandler(deps);

    const single = await call(handler, {
      method: "DELETE",
      url: `/admin-panel/notifications/${one.notificationId}`,
      headers: DEV_HEADERS(),
    });
    expect(single.statusCode).toBe(204);
    expect(deps.store.rows("notifications")).toHaveLength(1);

    const all = await call(handler, {
      method: "DELETE",
      url: "/admin-panel/notifications",
      headers: DEV_HEADERS(),
    });
    expect(all.statusCode).toBe(200);
    expect((all.body as { deleted: number }).deleted).toBe(1);
    expect(deps.store.rows("notifications")).toHaveLength(0);
  });

  it("removes an admin membership but never the last owner", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    await ensureDeveloperMembership(deps.store, "owner-2");
    const handler = makeAppHandler(deps);

    const gone = await call(handler, {
      method: "DELETE",
      url: "/admin/admins/owner-2",
      headers: DEV_HEADERS(),
    });
    expect(gone.statusCode).toBe(200);
    expect(await deps.store.get("admin_memberships/owner-2")).toBeNull();

    // The remaining owner is the signed-in one, so removing them is refused.
    const last = await call(handler, {
      method: "DELETE",
      url: `/admin/admins/${DEV_UID}`,
      headers: DEV_HEADERS(),
    });
    expect(last.statusCode).toBe(400);
  });

  it("purges the reports that were stored before the move to Telegram", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    await deps.store.set("feedback/old-1", { feedbackId: "old-1", message: "قديم" });
    await deps.store.set("feedback/old-2", { feedbackId: "old-2", message: "قديم" });
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/admin-panel/feedback/purge",
      headers: DEV_HEADERS(),
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { deleted: number }).deleted).toBe(2);
    expect(deps.store.rows("feedback")).toHaveLength(0);
  });

  it("reports whether Telegram is configured", async () => {
    const deps = depsWithOwner();
    await seedOwner(deps);
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin-panel/telegram",
      headers: DEV_HEADERS(),
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { configured: boolean }).configured).toBe(false);
  });

  it("requires the delete permission, not just a membership", async () => {
    const deps = depsWithOwner();
    await ensureDeveloperMembership(deps.store, DEV_UID);
    // A support agent may read chats but must not delete data.
    await deps.store.set("admin_memberships/user-1", {
      uid: OTHER_UID,
      status: "active",
      roleTemplate: "support_agent",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "DELETE",
      url: "/admin-panel/notifications",
      headers: authHeaders("ut"),
    });
    expect(res.statusCode).toBe(403);
  });
});
