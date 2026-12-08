import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { makeConfig, makeDeps, call } from "./fakes.js";

const ADMIN = "https://admin.example";

function deps() {
  return makeDeps({ config: makeConfig({ ALLOWED_ORIGIN: ADMIN }) });
}

describe("CORS", () => {
  it("answers preflight for an allow-listed origin without auth", async () => {
    const res = await call(makeAppHandler(deps()), {
      method: "OPTIONS",
      url: "/admin/me",
      headers: { origin: ADMIN },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(ADMIN);
  });

  it("does not reflect a foreign origin", async () => {
    const res = await call(makeAppHandler(deps()), {
      method: "OPTIONS",
      url: "/admin/me",
      headers: { origin: "https://evil.example" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("adds CORS headers to actual responses for an allow-listed origin", async () => {
    const res = await call(makeAppHandler(deps()), {
      method: "POST",
      url: "/feedback",
      headers: { origin: ADMIN, "x-firebase-appcheck": "ac" },
    });
    expect(res.headers["access-control-allow-origin"]).toBe(ADMIN);
    expect(res.statusCode).toBe(401);
  });
});
