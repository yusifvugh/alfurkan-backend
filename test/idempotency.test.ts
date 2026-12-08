import { describe, it, expect } from "vitest";
import { runIdempotent, hashRequest } from "../src/services/idempotencyService.js";
import { makeMemoryStore } from "./memoryStore.js";

describe("idempotency", () => {
  it("replays the stored response for the same key + same request hash", async () => {
    const store = makeMemoryStore();
    let calls = 0;
    const fn = async () => {
      calls++;
      return { ok: true, n: calls };
    };
    const h = hashRequest({ a: 1 });
    const first = await runIdempotent(store, "k1", h, 60_000, fn);
    const second = await runIdempotent(store, "k1", h, 60_000, fn);
    expect(first).toEqual(second);
    expect(calls).toBe(1);
  });

  it("returns 409 when the same key is reused with a different request", async () => {
    const store = makeMemoryStore();
    await runIdempotent(store, "k2", hashRequest({ a: 1 }), 60_000, async () => ({ ok: true }));
    await expect(
      runIdempotent(store, "k2", hashRequest({ a: 2 }), 60_000, async () => ({ ok: true })),
    ).rejects.toThrow(/different request/i);
  });

  it("allows reuse after the idempotency record expires", async () => {
    const store = makeMemoryStore();
    let calls = 0;
    const fn = async () => ({ n: ++calls });
    await runIdempotent(store, "k3", hashRequest({ a: 1 }), 0, fn);
    await runIdempotent(store, "k3", hashRequest({ a: 1 }), 60_000, fn);
    expect(calls).toBe(2);
  });
});