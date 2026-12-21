import { describe, it, expect } from "vitest";
import { resolveRequestPath } from "../src/http/requestPath.js";

describe("resolveRequestPath", () => {
  it("strips the /api/v1 prefix", () => {
    expect(resolveRequestPath("/api/v1/releases/android")).toBe("/releases/android");
  });

  it("preserves the query string so filters and pagination reach handlers", () => {
    expect(resolveRequestPath("/api/v1/feedback?limit=5")).toBe("/feedback?limit=5");
    expect(
      resolveRequestPath("/api/v1/admin/feedback?status=received&cursor=abc"),
    ).toBe("/admin/feedback?status=received&cursor=abc");
  });

  it("keeps the root", () => {
    expect(resolveRequestPath("/api/v1")).toBe("/");
    expect(resolveRequestPath("/api/v1/")).toBe("/");
    expect(resolveRequestPath("/api/v1?x=1")).toBe("/?x=1");
  });

  it("leaves other paths untouched", () => {
    expect(resolveRequestPath("/health")).toBe("/health");
    expect(resolveRequestPath("/health?probe=1")).toBe("/health?probe=1");
    expect(resolveRequestPath(undefined)).toBe("/");
  });

  it("uses the forwarded original path when the host rewrote the URL", () => {
    expect(resolveRequestPath("/api/index?originalPath=releases/android")).toBe(
      "/releases/android",
    );
    expect(resolveRequestPath("/api/index?originalPath=")).toBe("/");
    expect(
      resolveRequestPath("/api/index?originalPath=feedback/mine&status=received"),
    ).toBe("/feedback/mine?status=received");
  });
});
