import { describe, it, expect } from "vitest";
import { consume, rateKey } from "../src/services/rateLimitService.js";
import { makeMemoryStore } from "./memoryStore.js";

describe("rate limiting", () => {
  it("allows up to the limit then returns 429", async () => {
    const store = makeMemoryStore();
    const key = rateKey(["feedback", "uid-1"]);
    for (let i = 0; i < 3; i++) {
      await consume(store, key, 3, 60_000);
    }
    await expect(consume(store, key, 3, 60_000)).rejects.toThrow(/rate limit exceeded/i);
  });

  it("resets the window after expiry", async () => {
    const store = makeMemoryStore();
    const key = rateKey(["feedback", "uid-2"]);
    await consume(store, key, 1, 0);
    await expect(consume(store, key, 1, 60_000)).resolves.toBeUndefined();
  });

  it("isolates counters per key", async () => {
    const store = makeMemoryStore();
    await consume(store, rateKey(["a"]), 1, 60_000);
    await expect(consume(store, rateKey(["a"]), 1, 60_000)).rejects.toThrow();
    await expect(consume(store, rateKey(["b"]), 1, 60_000)).resolves.toBeUndefined();
  });
});