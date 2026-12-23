import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import {
  FakeTokenVerifier,
  makeConfig,
  makeDeps,
  verifiedToken,
  authHeaders,
  call,
} from "./fakes.js";

const userToken = "user-token";
const adminToken = "admin-token";

function userDeps(over: Parameters<typeof makeDeps>[0] = {}) {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([
        [userToken, verifiedToken({ uid: "user-1" })],
        [adminToken, verifiedToken({ uid: "admin-1" })],
      ]),
    ),
    ...over,
  });
}

async function adminDeps(over: Parameters<typeof makeDeps>[0] = {}) {
  const deps = userDeps(over);
  await deps.store.set("admin_memberships/admin-1", {
    uid: "admin-1",
    status: "active",
    roleTemplate: "support_agent",
    createdAt: "",
    updatedAt: "",
  });
  return deps;
}

const msg = (text: string, clientId: string) => ({ text, clientId });

describe("chat with the developer: user side", () => {
  it("creates the thread on the first message and counts it for the developer", async () => {
    const deps = userDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("الختمة مش بتفتح عندي", "client-0001"),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { thread: { unreadForDev: number; messageCount: number }; created: boolean };
    expect(body.created).toBe(true);
    expect(body.thread.unreadForDev).toBe(1);
    expect(body.thread.messageCount).toBe(1);
  });

  it("is idempotent on clientId: a replay does not duplicate or recount", async () => {
    const deps = userDeps();
    const handler = makeAppHandler(deps);
    const first = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("رسالة واحدة", "client-0002"),
    });
    const second = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("رسالة واحدة", "client-0002"),
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect((second.body as { created: boolean }).created).toBe(false);
    const thread = await deps.store.get<{ messageCount: number; unreadForDev: number }>(
      "threads/user-1",
    );
    expect(thread?.messageCount).toBe(1);
    expect(thread?.unreadForDev).toBe(1);
  });

  it("rejects an empty message", async () => {
    const deps = userDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("   \n  ", "client-0003"),
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a message longer than 2000 characters", async () => {
    const deps = userDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("ا".repeat(2001), "client-0004"),
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects an image smuggled in as text", async () => {
    const deps = userDeps();
    const handler = makeAppHandler(deps);
    const dataUri = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("data:image/png;base64,iVBORw0KGgo=", "client-0005"),
    });
    expect(dataUri.statusCode).toBe(415);
    const blob = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("A".repeat(600), "client-0006"),
    });
    expect(blob.statusCode).toBe(415);
  });

  it("rejects multipart uploads outright", async () => {
    const deps = userDeps();
    const res = await call(makeAppHandler(deps), {
      method: "POST",
      url: "/me/thread/messages",
      headers: { ...authHeaders(userToken), "content-type": "multipart/form-data; boundary=x" },
      body: msg("hi", "client-0007"),
    });
    expect(res.statusCode).toBe(415);
  });

  it("reads the thread back with the unread count", async () => {
    const deps = userDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("أول رسالة", "client-0008"),
    });
    const res = await call(handler, {
      method: "GET",
      url: "/me/thread",
      headers: authHeaders(userToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { messages: unknown[]; unread: number };
    expect(body.messages.length).toBe(1);
    expect(body.unread).toBe(0);
  });

  it("an empty thread reads back as null without creating one", async () => {
    const deps = userDeps();
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/me/thread",
      headers: authHeaders(userToken),
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { thread: unknown }).thread).toBeNull();
    expect(await deps.store.get("threads/user-1")).toBeNull();
  });

  it("marking read clears the counter and flags the messages", async () => {
    const deps = await adminDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/admin/threads/user-1/messages",
      headers: authHeaders(adminToken),
      body: msg("رد المطور", "dev-0001"),
    });
    const before = await deps.store.get<{ unreadForUser: number }>("threads/user-1");
    expect(before?.unreadForUser).toBe(1);
    const res = await call(handler, {
      method: "POST",
      url: "/me/thread/read",
      headers: authHeaders(userToken),
    });
    expect(res.statusCode).toBe(200);
    const after = await deps.store.get<{ unreadForUser: number }>("threads/user-1");
    expect(after?.unreadForUser).toBe(0);
    const rows = await deps.store.query("threads/user-1/messages", { limit: 10 });
    expect((rows as Array<{ readByUser: boolean }>).every((m) => m.readByUser)).toBe(true);
  });

  it("deleting the conversation removes it and its messages", async () => {
    const deps = userDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("رسالة", "client-0009"),
    });
    const del = await call(handler, {
      method: "DELETE",
      url: "/me/thread",
      headers: authHeaders(userToken),
    });
    expect(del.statusCode).toBe(204);
    expect(await deps.store.get("threads/user-1")).toBeNull();
    expect(await deps.store.query("threads/user-1/messages", { limit: 10 })).toEqual([]);
  });

  it("enforces the per-account hourly window", async () => {
    const deps = userDeps({ config: makeConfig({ RATE_LIMIT_THREAD_PER_HOUR: 1 }) });
    const handler = makeAppHandler(deps);
    const first = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("واحدة", "client-0010"),
    });
    const second = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("تانية", "client-0011"),
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
  });
});

describe("chat with the developer: console side", () => {
  it("lists threads with the developer's unread counts", async () => {
    const deps = await adminDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("سؤال", "client-1001"),
    });
    const res = await call(handler, {
      method: "GET",
      url: "/admin/threads",
      headers: authHeaders(adminToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { threads: Array<{ uid: string; unreadForDev: number }> };
    expect(body.threads.length).toBe(1);
    expect(body.threads[0]?.uid).toBe("user-1");
    expect(body.threads[0]?.unreadForDev).toBe(1);
  });

  it("stats counts waiting conversations", async () => {
    const deps = await adminDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("سؤال", "client-1002"),
    });
    const res = await call(handler, {
      method: "GET",
      url: "/admin/threads/stats",
      headers: authHeaders(adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { waiting: number }).waiting).toBe(1);
  });

  it("a developer reply is stored as dev and notifies the user once", async () => {
    const deps = await adminDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("سؤال", "client-1003"),
    });
    const res = await call(handler, {
      method: "POST",
      url: "/admin/threads/user-1/messages",
      headers: authHeaders(adminToken),
      body: msg("رد", "dev-1003"),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { message: { from: string }; thread: { unreadForUser: number } };
    expect(body.message.from).toBe("dev");
    expect(body.thread.unreadForUser).toBe(1);
    const notifications = (await deps.store.query("notifications", {
      limit: 10,
    })) as Array<{ kind: string; targetUid: string }>;
    expect(notifications.length).toBe(1);
    expect(notifications[0]?.kind).toBe("chat_reply");
    expect(notifications[0]?.targetUid).toBe("user-1");
  });

  it("a blocked conversation refuses new user messages", async () => {
    const deps = await adminDeps();
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("سؤال", "client-1004"),
    });
    const blocked = await call(handler, {
      method: "PATCH",
      url: "/admin/threads/user-1",
      headers: authHeaders(adminToken),
      body: { status: "blocked" },
    });
    expect(blocked.statusCode).toBe(200);
    const res = await call(handler, {
      method: "POST",
      url: "/me/thread/messages",
      headers: authHeaders(userToken),
      body: msg("تاني", "client-1005"),
    });
    expect(res.statusCode).toBe(403);
  });

  it("requires chat.read for the console routes", async () => {
    const deps = await adminDeps();
    await deps.store.set("admin_memberships/admin-1", {
      uid: "admin-1",
      status: "active",
      roleTemplate: "content_reviewer",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin/threads",
      headers: authHeaders(adminToken),
    });
    expect(res.statusCode).toBe(403);
  });
});
