import { describe, it, expect } from "vitest";
import { verifyCronSecret, makeCronHandler } from "../src/cron/dispatch.js";
import { makeDeps, makeConfig, call } from "./fakes.js";

describe("cron secret verification", () => {
  it("accepts a matching secret", () => {
    expect(verifyCronSecret("test-cron-secret-0123456789", "test-cron-secret-0123456789")).toBe(true);
  });

  it("rejects a wrong or missing secret (fail closed)", () => {
    expect(verifyCronSecret("nope", "test-cron-secret-0123456789")).toBe(false);
    expect(verifyCronSecret(null, "test-cron-secret-0123456789")).toBe(false);
    expect(verifyCronSecret("x", "")).toBe(false);
  });
});

describe("protected cron dispatcher endpoint", () => {
  it("returns 401 without the correct secret", async () => {
    const deps = makeDeps();
    const res = await call(makeCronHandler(deps, "email"), { method: "POST", url: "/cron/email", headers: {} });
    expect(res.statusCode).toBe(401);
  });

  it("accepts the Vercel Cron Authorization header", async () => {
    const deps = makeDeps({ config: makeConfig() });
    const res = await call(makeCronHandler(deps, "email"), {
      method: "GET",
      url: "/cron/email",
      headers: { authorization: `Bearer ${deps.config.CRON_SECRET}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it("runs the dispatcher with the correct secret", async () => {
    const deps = makeDeps({ config: makeConfig() });
    const res = await call(makeCronHandler(deps, "email"), {
      method: "POST",
      url: "/cron/email",
      headers: { "x-cron-secret": deps.config.CRON_SECRET },
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { ok: boolean }).ok).toBe(true);
  });
});