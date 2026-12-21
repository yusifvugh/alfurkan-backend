import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { makeAppHandler } from "../src/routes/handlers.js";
import {
  createNotification,
  listMyNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  maxDevicesPerUser,
  registerUserDevice,
  sendNotification,
  unregisterUserDevice,
} from "../src/services/notificationService.js";
import type { PushPayload, PushSender } from "../src/services/pushService.js";
import { FakeTokenVerifier, verifiedToken, makeDeps, call, authHeaders } from "./fakes.js";
import { makeMemoryStore } from "./memoryStore.js";

class FakePush implements PushSender {
  topicSends: Array<{ topic: string; payload: PushPayload }> = [];
  tokenSends: Array<{ tokens: string[]; payload: PushPayload }> = [];
  subscribed: string[] = [];
  invalidTokens: string[] = [];
  async sendToTopic(topic: string, payload: PushPayload) {
    this.topicSends.push({ topic, payload });
  }
  async sendToTokens(tokens: string[], payload: PushPayload) {
    this.tokenSends.push({ tokens, payload });
    return { invalidTokens: this.invalidTokens };
  }
  async subscribeToTopic(tokens: string[], topic: string) {
    this.subscribed.push(...tokens.map((t) => `${topic}:${t}`));
  }
  async unsubscribeFromTopic() {}
}

describe("notificationService", () => {
  it("registers a device hashed by token and subscribes it to the topic", async () => {
    const store = makeMemoryStore();
    const push = new FakePush();
    const d = await registerUserDevice(store, "user-1", "token-abcdef-123456", "android", push);
    expect(d.uid).toBe("user-1");
    expect(d.deviceId).not.toContain("token-abcdef");
    expect(push.subscribed).toEqual(["all_users:token-abcdef-123456"]);
    await unregisterUserDevice(store, "user-1", "token-abcdef-123456", push);
    expect(store.rows("user_devices")).toHaveLength(0);
  });

  it("caps devices per user by evicting the oldest", async () => {
    const store = makeMemoryStore();
    for (let i = 0; i <= maxDevicesPerUser; i++) {
      // updatedAt is ISO time; force a distinct order without waiting.
      const token = `token-${i.toString().padStart(4, "0")}-abcdef`;
      await registerUserDevice(store, "user-1", token);
      const path = `user_devices/${createHash("sha256").update(token).digest("hex")}`;
      const row = (await store.get<{ updatedAt: string }>(path))!;
      await store.set(path, { ...row, updatedAt: new Date(2020, 0, 1, 0, i).toISOString() });
    }
    expect(store.rows("user_devices").length).toBe(maxDevicesPerUser);
    const remaining = store.rows("user_devices").map((r) => r["token"] as string);
    expect(remaining).not.toContain("token-0000-abcdef");
    expect(remaining).toContain(`token-${maxDevicesPerUser.toString().padStart(4, "0")}-abcdef`);
  });

  it("lists broadcasts + own notifications, tracks reads per user", async () => {
    const store = makeMemoryStore();
    const b = await createNotification(store, { title: "عام", body: "للكل" });
    const mine = await createNotification(store, {
      title: "رد",
      body: "خاص",
      kind: "reply",
      route: "chat",
      targetUid: "user-1",
    });
    await createNotification(store, { title: "غريب", body: "لا يراه", targetUid: "user-2" });

    const list = await listMyNotifications(store, "user-1");
    expect(list.map((n) => n.notificationId).sort()).toEqual(
      [b.notificationId, mine.notificationId].sort(),
    );
    expect(list.every((n) => !n.read)).toBe(true);

    await markNotificationRead(store, "user-1", b.notificationId);
    const after = await listMyNotifications(store, "user-1");
    expect(after.find((n) => n.notificationId === b.notificationId)?.read).toBe(true);

    const marked = await markAllNotificationsRead(store, "user-1");
    expect(marked).toBe(1);
  });

  it("refuses to mark another user's notification as read", async () => {
    const store = makeMemoryStore();
    const others = await createNotification(store, {
      title: "خاص",
      body: "لغيرك",
      targetUid: "user-2",
    });
    await expect(markNotificationRead(store, "user-1", others.notificationId)).rejects.toThrow();
  });

  it("broadcasts via topic and cleans up invalid tokens on personal sends", async () => {
    const store = makeMemoryStore();
    const push = new FakePush();
    await registerUserDevice(store, "user-1", "bad-token-00000001", "android", push);
    push.invalidTokens = ["bad-token-00000001"];

    const broadcast = await sendNotification(store, push, { title: "T", body: "B" });
    expect(broadcast.pushed).toBe(true);
    expect(push.topicSends[0]?.topic).toBe("all_users");

    await sendNotification(store, push, {
      title: "T2",
      body: "B2",
      targetUid: "user-1",
      route: "chat",
    });
    expect(push.tokenSends[0]?.tokens).toEqual(["bad-token-00000001"]);
    expect(store.rows("user_devices")).toHaveLength(0); // invalid token deleted
  });

  it("keeps the inbox record even when no push sender is configured", async () => {
    const store = makeMemoryStore();
    const { notification, pushed } = await sendNotification(store, undefined, {
      title: "T",
      body: "B",
    });
    expect(pushed).toBe(false);
    const list = await listMyNotifications(store, "anyone");
    expect(list.map((n) => n.notificationId)).toContain(notification.notificationId);
  });
});

describe("notification routes", () => {
  it("registers a device and lists notifications for the authenticated user", async () => {
    const push = new FakePush();
    const deps = makeDeps({
      tokenVerifier: new FakeTokenVerifier(
        new Map([["user-token", verifiedToken({ uid: "user-1", email: "" })]]),
      ),
      pushSender: push,
    });
    await createNotification(deps.store, { title: "أهلًا", body: "إعلان عام" });
    const handler = makeAppHandler(deps);
    const headers = authHeaders("user-token");

    const reg = await call(handler, {
      method: "POST",
      url: "/me/devices",
      headers,
      body: { token: "token-abcdef-123456", platform: "android" },
    });
    expect(reg.statusCode).toBe(200);
    expect(push.subscribed.length).toBe(1);

    const list = await call(handler, {
      method: "GET",
      url: "/me/notifications",
      headers,
    });
    expect(list.statusCode).toBe(200);
    const body = list.body as { notifications: Array<{ title: string; read: boolean }> };
    expect(body.notifications).toHaveLength(1);
    expect(body.notifications[0]?.title).toBe("أهلًا");
  });

  it("rejects unauthenticated notification access", async () => {
    const deps = makeDeps();
    const handler = makeAppHandler(deps);
    const res = await call(handler, { method: "GET", url: "/me/notifications", headers: {} });
    expect(res.statusCode).toBe(401);
  });
});
