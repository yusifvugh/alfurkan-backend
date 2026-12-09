import { describe, it, expect, vi, afterEach } from "vitest";
import {
  telegramConfig,
  sendTelegramMessage,
  sendTelegramMedia,
} from "../src/services/telegramService.js";
import { makeConfig } from "./fakes.js";

type FetchArgs = [input: unknown, init?: RequestInit];

function stubFetch(impl: () => Promise<Response>) {
  const mock = vi.fn<(...args: FetchArgs) => Promise<Response>>(impl);
  vi.stubGlobal("fetch", mock);
  return mock;
}

afterEach(() => vi.unstubAllGlobals());

describe("telegram notifications", () => {
  it("is disabled unless both token and chat id are configured", () => {
    expect(telegramConfig(makeConfig())).toBeNull();
    expect(
      telegramConfig(makeConfig({ TELEGRAM_BOT_TOKEN: "1:a" })),
    ).toBeNull();
    expect(
      telegramConfig(
        makeConfig({ TELEGRAM_BOT_TOKEN: "1:a", TELEGRAM_CHAT_ID: "42" }),
      ),
    ).toEqual({ botToken: "1:a", chatId: "42" });
  });

  it("sends a text message without putting the token in the body", async () => {
    const mock = stubFetch(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const cfg = { botToken: "123:abc", chatId: "42" };
    expect(await sendTelegramMessage(cfg, "hello")).toBe(true);
    const [url, init] = mock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(String(init?.body)).not.toContain("bot123");
  });

  it("sends an image as multipart photo", async () => {
    const mock = stubFetch(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const ok = await sendTelegramMedia(
      { botToken: "123:abc", chatId: "42" },
      {
        kind: "image",
        mime: "image/jpeg",
        name: "a.jpg",
        dataBase64: Buffer.from("xx").toString("base64"),
      },
      "caption",
    );
    expect(ok).toBe(true);
    const [url, init] = mock.mock.calls[0]!;
    expect(String(url)).toContain("/sendPhoto");
    expect(init?.body).toBeInstanceOf(FormData);
  });

  it("returns false on network or API failure (never throws)", async () => {
    stubFetch(async () => {
      throw new Error("net");
    });
    expect(
      await sendTelegramMessage({ botToken: "a:b", chatId: "1" }, "x"),
    ).toBe(false);
  });
});
