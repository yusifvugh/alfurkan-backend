import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import {
  FakeTokenVerifier,
  makeConfig,
  makeDeps,
  verifiedToken,
  authHeaders,
  call,
} from "./fakes.js";

const body = {
  type: "bug",
  category: "quran_content",
  title: "رقم الآية غير صحيح",
  message: "رقم الآية يظهر خطأ في صفحة البقرة",
  expectedBehavior: "الرقم الصحيح",
  actualBehavior: "رقم مختلف",
  frequency: "always",
  screen: "reader",
  surah: 2,
  ayah: 255,
  appVersion: "1.0.0+1",
  locale: "ar",
  severity: "annoying",
  diagnostics: { os: "android", model: "SM-T585" },
};

function deps() {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([
        ["ta", verifiedToken({ uid: "user-a" })],
        ["tb", verifiedToken({ uid: "user-b" })],
        ["tadmin", verifiedToken({ uid: "admin-1" })],
        ["tauditor", verifiedToken({ uid: "auditor-1" })],
      ]),
    ),
  });
}

async function seedAdmin(d: ReturnType<typeof deps>, uid: string, role: string) {
  await d.store.set(`admin_memberships/${uid}`, {
    uid,
    status: "active",
    roleTemplate: role,
    createdAt: "",
    updatedAt: "",
  });
}

async function submit(
  d: ReturnType<typeof deps>,
  token = "ta",
  payload: unknown = body,
) {
  return call(makeAppHandler(d), {
    method: "POST",
    url: "/feedback",
    headers: authHeaders(token, { "idempotency-key": randomUUID() }),
    body: payload,
  });
}

describe("feedback lifecycle", () => {
  it("returns a reference id and lists it for the owner only", async () => {
    const d = deps();
    const sent = await submit(d);
    expect(sent.statusCode).toBe(202);
    const { feedbackId, referenceId } = sent.body as {
      feedbackId: string;
      referenceId: string;
    };
    expect(referenceId).toMatch(/^AFQ-FB-\d{4}-\d{6}$/);

    const mine = await call(makeAppHandler(d), {
      method: "GET",
      url: "/feedback/mine",
      headers: authHeaders("ta"),
    });
    expect(mine.statusCode).toBe(200);
    expect((mine.body as Array<{ referenceId: string }>)[0]!.referenceId).toBe(
      referenceId,
    );

    const detail = await call(makeAppHandler(d), {
      method: "GET",
      url: `/feedback/mine/${feedbackId}`,
      headers: authHeaders("ta"),
    });
    expect(detail.statusCode).toBe(200);

    const other = await call(makeAppHandler(d), {
      method: "GET",
      url: `/feedback/mine/${feedbackId}`,
      headers: authHeaders("tb"),
    });
    expect(other.statusCode).toBe(404);
  });

  it("admin can list, triage and reply; permissions are enforced", async () => {
    const d = deps();
    await seedAdmin(d, "admin-1", "owner");
    await seedAdmin(d, "auditor-1", "auditor");
    const sent = await submit(d);
    const { feedbackId } = sent.body as { feedbackId: string };

    const list = await call(makeAppHandler(d), {
      method: "GET",
      url: "/admin/feedback",
      headers: authHeaders("tadmin"),
    });
    expect(list.statusCode).toBe(200);
    expect((list.body as unknown[]).length).toBe(1);

    const patched = await call(makeAppHandler(d), {
      method: "PATCH",
      url: `/admin/feedback/${feedbackId}`,
      headers: authHeaders("tadmin"),
      body: {
        status: "in_progress",
        priority: "high",
        response: "شكرًا، جارٍ التحقق من الآية.",
        internalNote: "راجع quranV4 مقابل qpc-v4",
      },
    });
    expect(patched.statusCode).toBe(200);
    const rec = patched.body as {
      status: string;
      priority: string;
      statusHistory: unknown[];
      responses: unknown[];
      internalNotes: unknown[];
    };
    expect(rec.status).toBe("in_progress");
    expect(rec.priority).toBe("high");
    expect(rec.statusHistory.length).toBe(2);
    expect(rec.responses.length).toBe(1);
    expect(rec.internalNotes.length).toBe(1);

    // Internal notes are gated by their own permission: the auditor has
    // feedback.read but not feedback.internal_note.read.
    const ownerDetail = await call(makeAppHandler(d), {
      method: "GET",
      url: `/admin/feedback/${feedbackId}`,
      headers: authHeaders("tadmin"),
    });
    expect(
      (ownerDetail.body as { internalNotes: unknown[] }).internalNotes.length,
    ).toBe(1);
    const auditorList = await call(makeAppHandler(d), {
      method: "GET",
      url: "/admin/feedback",
      headers: authHeaders("tauditor"),
    });
    expect(auditorList.statusCode).toBe(200);
    const auditorRow = (auditorList.body as { internalNotes: unknown[]; responses: unknown[] }[])[0]!;
    expect(auditorRow.internalNotes).toEqual([]);
    expect(auditorRow.responses.length).toBe(1);
    const auditorDetail = await call(makeAppHandler(d), {
      method: "GET",
      url: `/admin/feedback/${feedbackId}`,
      headers: authHeaders("tauditor"),
    });
    expect(
      (auditorDetail.body as { internalNotes: unknown[] }).internalNotes,
    ).toEqual([]);

    const denied = await call(makeAppHandler(d), {
      method: "PATCH",
      url: `/admin/feedback/${feedbackId}`,
      headers: authHeaders("tauditor"),
      body: { status: "resolved" },
    });
    expect(denied.statusCode).toBe(403);
  });

  it("rejects an invalid status and an empty patch", async () => {
    const d = deps();
    await seedAdmin(d, "admin-1", "owner");
    const sent = await submit(d);
    const { feedbackId } = sent.body as { feedbackId: string };
    const bad = await call(makeAppHandler(d), {
      method: "PATCH",
      url: `/admin/feedback/${feedbackId}`,
      headers: authHeaders("tadmin"),
      body: { status: "done" },
    });
    expect(bad.statusCode).toBe(400);
    const empty = await call(makeAppHandler(d), {
      method: "PATCH",
      url: `/admin/feedback/${feedbackId}`,
      headers: authHeaders("tadmin"),
      body: {},
    });
    expect(empty.statusCode).toBe(400);
  });

  it("requires authentication for my feedback", async () => {
    const d = deps();
    const res = await call(makeAppHandler(d), {
      method: "GET",
      url: "/feedback/mine",
      headers: { "x-firebase-appcheck": "ac" },
    });
    expect(res.statusCode).toBe(401);
  });
});


describe("feedback -> Telegram", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("forwards attachments without persisting their bytes", async () => {
    const fetchMock = vi.fn(
      async (_input: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const d = makeDeps({
      config: makeConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        TELEGRAM_CHAT_ID: "8206402839",
      }),
      tokenVerifier: new FakeTokenVerifier(
        new Map([["ta", verifiedToken({ uid: "user-a" })]]),
      ),
    });
    const secret = Buffer.from("fake-image-bytes-123").toString("base64");
    const res = await submit(d, "ta", {
      ...body,
      attachments: [
        { kind: "image", mime: "image/jpeg", name: "shot.jpg", dataBase64: secret },
      ],
    });
    expect(res.statusCode).toBe(202);
    const row = d.store.rows("feedback")[0]!;
    expect(JSON.stringify(row)).not.toContain(secret);
    expect((row["attachmentMeta"] as Array<{ bytes: number }>)[0]!.bytes).toBe(
      Buffer.from(secret, "base64").length,
    );
    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes("/sendMessage"))).toBe(true);
    expect(urls.some((u) => u.includes("/sendPhoto"))).toBe(true);
  });

  it("still accepts the report when Telegram is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("telegram down");
    }));
    const d = makeDeps({
      config: makeConfig({
        TELEGRAM_BOT_TOKEN: "123:abc",
        TELEGRAM_CHAT_ID: "1",
      }),
      tokenVerifier: new FakeTokenVerifier(
        new Map([["ta", verifiedToken({ uid: "user-a" })]]),
      ),
    });
    const res = await submit(d);
    expect(res.statusCode).toBe(202);
  });
});
