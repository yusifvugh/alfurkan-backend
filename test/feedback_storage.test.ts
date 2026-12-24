import { describe, it, expect } from "vitest";
import { submitFeedback } from "../src/services/feedbackService.js";
import { notifyFeedbackTelegram, type TelegramAttachment } from "../src/services/telegramService.js";
import { identity, makeDeps } from "./fakes.js";

// Storage policy (owner decision): a report exists only in Telegram. Nothing
// about it — text, metadata or attachment bytes — is written to Firestore.
describe("feedback attachment storage policy", () => {
  it("never persists attachment bytes to the store", async () => {
    const deps = makeDeps();
    const sentinel = "AAAABASE64SENTINELDATA";
    const result = await submitFeedback(
      deps.store,
      identity({ uid: "user-9" }),
      {
        type: "bug",
        message: "صورة الخطأ مرفقة هنا للتفصيل الكامل",
        appVersion: "1.0.0+1",
        locale: "ar",
        category: "reader",
        severity: "normal",
        attachments: [
          {
            kind: "image",
            mime: "image/jpeg",
            name: "shot.jpg",
            dataBase64: sentinel,
          },
        ],
      },
      "req-storage",
      { idempotencyKey: "storage-1", ttlMs: 60_000 },
    );
    expect(result.status).toBe("accepted");
    const dumpJson = JSON.stringify([...deps.store.dump().values()]);
    expect(dumpJson).not.toContain(sentinel);
    expect(dumpJson).not.toContain("dataBase64");
    // Not even the file name survives: there is no stored report at all.
    expect(dumpJson).not.toContain("shot.jpg");
    expect(deps.store.rows("feedback")).toHaveLength(0);
  });

  it("groups multiple images into one Telegram album", async () => {
    const calls: string[] = [];
    const { vi } = await import("vitest");
    const mock = vi.fn(async (url: unknown) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", mock);
    try {
      const deps = makeDeps();
      const result = await submitFeedback(
        deps.store,
        identity({ uid: "user-9" }),
        {
          type: "bug",
          message: "صور الشاشة مرفقة بالكامل هنا",
          appVersion: "1.0.0+1",
          locale: "ar",
          category: "reader",
          severity: "normal",
          attachments: [
            { kind: "image", mime: "image/jpeg", name: "a.jpg", dataBase64: Buffer.from("a").toString("base64") },
            { kind: "image", mime: "image/jpeg", name: "b.jpg", dataBase64: Buffer.from("b").toString("base64") },
            { kind: "video", mime: "video/mp4", name: "c.mp4", dataBase64: Buffer.from("c").toString("base64") },
          ],
        },
        "req-tg",
        {
          idempotencyKey: "storage-2",
          ttlMs: 60_000,
          onAccepted: async (record, attachments) => {
            const out = await notifyFeedbackTelegram(
              { botToken: "1:t", chatId: "42" },
              record,
              attachments as TelegramAttachment[],
            );
            expect(out.media).toBe(3);
          },
        },
      );
      expect(result.status).toBe("accepted");
      expect(calls.some((u) => u.includes("/sendMediaGroup"))).toBe(true);
      expect(calls.some((u) => u.includes("/sendVideo"))).toBe(true);
      expect(calls.filter((u) => u.includes("/sendPhoto"))).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
