import { describe, it, expect } from "vitest";
import handler from "../src/index.js";
import type { VercelRequestLike, VercelResponseLike } from "../src/http/types.js";

function fakeRes() {
  return {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
    setHeader(n: string, v: string) {
      this.headers[n.toLowerCase()] = v;
      return this;
    },
    end(b?: string) {
      if (b !== undefined) this.body = b;
      return this;
    },
  };
}

// Regression: Vercel's req is a Node IncomingMessage subclass with
// enumerable accessors; spreading it ({ ...req }) in the entrypoint
// crashed every routed request (FUNCTION_INVOCATION_FAILED) while
// /health (original req) worked. The handler must build an explicit
// request object and never enumerate the host req.
function hostLikeReq(method: string, url: string): VercelRequestLike {
  const req: Record<string, unknown> = {
    method,
    url,
    headers: {},
    body: undefined,
  };
  Object.defineProperty(req, "rawBody", {
    enumerable: true,
    get() {
      throw new Error("enumerating host req must not happen");
    },
  });
  return req as unknown as VercelRequestLike;
}

describe("entrypoint handler (src/index.ts)", () => {
  it("answers /health without enumerating the host req", async () => {
    const res = fakeRes();
    await handler(hostLikeReq("GET", "/api/v1/health"), res as unknown as VercelResponseLike);
    expect([200, 503]).toContain(res.statusCode);
    expect(res.body).toBeDefined();
  });

  it("routes other paths without enumerating the host req", async () => {
    const res = fakeRes();
    await handler(hostLikeReq("GET", "/api/v1/releases/android"), res as unknown as VercelResponseLike);
    // Not throwing is the regression assertion; the exact status depends
    // on whether test-env credentials exist (503 misconfigured locally).
    expect([200, 401, 404, 500, 502, 503]).toContain(res.statusCode);
    expect(res.body).toBeDefined();
  });
});
