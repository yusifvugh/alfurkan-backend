import { describe, it, expect, beforeEach } from "vitest";
import { loadConfig, resetConfigForTests } from "../src/config/env.js";

const aesKey = Buffer.alloc(32, 7).toString("base64");

const productionEnv = {
  NODE_ENV: "production",
  FIREBASE_PROJECT_ID: "alfurkan-prod",
  EXPECTED_FIREBASE_PROJECT_ID: "alfurkan-prod",
  CRON_SECRET: "0123456789abcdef",
  INVITATION_HMAC_PEPPER: "0123456789abcdef",
  INVITATION_AES_KEY: aesKey,
} as unknown as NodeJS.ProcessEnv;

beforeEach(() => resetConfigForTests());

describe("environment validation", () => {
  it("accepts a fully configured production environment", () => {
    const c = loadConfig(productionEnv);
    expect(c.NODE_ENV).toBe("production");
    expect(c.INVITATION_HMAC_PEPPER).toHaveLength(16);
  });

  it("rejects production without invitation secrets", () => {
    expect(() =>
      loadConfig({
        ...productionEnv,
        INVITATION_HMAC_PEPPER: "",
        INVITATION_AES_KEY: "",
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/INVITATION/);
  });

  it("rejects a production AES key that is not 32 bytes", () => {
    expect(() =>
      loadConfig({
        ...productionEnv,
        INVITATION_AES_KEY: Buffer.alloc(16, 1).toString("base64"),
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/INVITATION_AES_KEY/);
  });

  it("rejects a project id mismatch", () => {
    expect(() =>
      loadConfig({
        ...productionEnv,
        EXPECTED_FIREBASE_PROJECT_ID: "another-project",
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/must equal/i);
  });
});
