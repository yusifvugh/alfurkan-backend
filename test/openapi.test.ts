import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { buildFeedbackRoutes, buildRoutes } from "../src/routes/handlers.js";

const allRoutes = [...buildFeedbackRoutes(), ...buildRoutes()];

// The published contract must not drift from the router: every route the server
// registers has to appear in openapi.yaml under the same path and method, so a
// client reading the spec never calls something that is not there, and a new
// route cannot ship undocumented.
const spec = readFileSync("openapi.yaml", "utf8");

function documented(): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  let current: string | null = null;
  for (const line of spec.split("\n")) {
    const path = /^ {2}(\/[^:]+):\s*$/.exec(line);
    if (path) {
      current = path[1]!;
      map.set(current, new Set());
      continue;
    }
    const method = /^ {4}(get|post|put|patch|delete):/.exec(line);
    if (method && current) map.get(current)!.add(method[1]!.toUpperCase());
  }
  return map;
}

describe("openapi contract", () => {
  it("documents every registered route with its method", () => {
    const doc = documented();
    const missing: string[] = [];
    for (const route of allRoutes) {
      const methods = doc.get(route.pattern);
      if (!methods) missing.push(`${route.method} ${route.pattern} (no path entry)`);
      else if (!methods.has(route.method)) missing.push(`${route.method} ${route.pattern} (path entry lacks the method)`);
    }
    expect(missing).toEqual([]);
  });

  it("does not describe routes the server no longer serves", () => {
    const patterns = new Set(allRoutes.map((r) => r.pattern));
    const stale = [...documented().keys()].filter((path) => !patterns.has(path) && path !== "/health");
    expect(stale).toEqual([]);
  });

  it("documents the chat routes as text only", () => {
    for (const path of ["/me/thread", "/me/thread/messages", "/me/thread/read", "/admin/threads", "/admin/threads/stats", "/admin/threads/{uid}", "/admin/threads/{uid}/messages", "/admin/threads/{uid}/read"]) {
      expect(documented().has(path), path).toBe(true);
    }
    expect(spec).toContain("ChatMessageInput");
    expect(spec).toContain("Text only");
  });
});
