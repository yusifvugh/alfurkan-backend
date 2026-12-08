import { describe, it, expect } from "vitest";
import { resolveRequestPath } from "../src/http/requestPath.js";

describe("resolveRequestPath", () => {
  it("strips the /api/v1 prefix", () => {
    expect(resolveRequestPath("/api/v1/releases/android")).toBe("/releases/android");
    expect(resolveRequestPath("/api/v1/feedback?limit=5")).toBe("/feedback");
  });

  it("keeps the root", () => {
    expect(resolveRequestPath("/api/v1")).toBe("/");
    expect(resolveRequestPath("/api/v1/")).toBe("/");
  });

  it("leaves other paths untouched", () => {
    expect(resolveRequestPath("/health")).toBe("/health");
    expect(resolveRequestPath(undefined)).toBe("/");
  });

  it("uses the forwarded original path when the host rewrote the URL", () => {
    expect(resolveRequestPath("/api/index?originalPath=releases/android")).toBe(
      "/releases/android",
    );
    expect(resolveRequestPath("/api/index?originalPath=")).toBe("/");
  });
});
