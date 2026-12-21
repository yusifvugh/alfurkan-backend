import { describe, it, expect } from "vitest";
import { makeMemoryStore } from "./memoryStore.js";

describe("MemoryStore query semantics", () => {
  it("honours startAfter for descending order (pagination)", async () => {
    const store = makeMemoryStore();
    for (const [i, ts] of ["2026-01-01", "2026-01-02", "2026-01-03"].entries()) {
      await store.set(`items/${i}`, { id: String(i), createdAt: ts });
    }
    const page1 = (await store.query("items", {
      order: ["createdAt", "desc"],
      limit: 2,
    })) as Array<{ createdAt: string }>;
    expect(page1.map((r) => r.createdAt)).toEqual(["2026-01-03", "2026-01-02"]);

    const page2 = (await store.query("items", {
      order: ["createdAt", "desc"],
      startAfter: ["2026-01-02"],
      limit: 2,
    })) as Array<{ createdAt: string }>;
    expect(page2.map((r) => r.createdAt)).toEqual(["2026-01-01"]);
  });

  it("honours startAfter for ascending order", async () => {
    const store = makeMemoryStore();
    for (const [i, ts] of ["a", "b", "c"].entries()) {
      await store.set(`items/${i}`, { id: String(i), updatedAt: ts });
    }
    const rows = (await store.query("items", {
      order: ["updatedAt", "asc"],
      startAfter: ["a"],
    })) as Array<{ updatedAt: string }>;
    expect(rows.map((r) => r.updatedAt)).toEqual(["b", "c"]);
  });
});
