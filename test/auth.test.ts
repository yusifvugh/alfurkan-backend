import { describe, it, expect } from "vitest";
import { makeHandler } from "../src/routes/handlers.js";
import { roleHasPermission, permissionsForRole, roleRequiresTotp } from "../src/domain/roles.js";
import type { Membership } from "../src/domain/membership.js";
import {
  makeDeps,
  makeConfig,
  FakeTokenVerifier,
  FakeAppCheck,
  verifiedToken,
  authHeaders,
  call,
} from "./fakes.js";

function activeMembership(over: Partial<Membership> = {}): Membership {
  return { uid: "uid-1", status: "active", roleTemplate: "support_agent", createdAt: "t", updatedAt: "t", ...over };
}

describe("authentication + App Check", () => {
  it("rejects a missing App Check header (403)", async () => {
    const deps = makeDeps();
    const res = await call(makeHandler(deps), {
      method: "GET",
      url: "/admin/me",
      headers: { authorization: "Bearer t" },
    });
    expect(res.statusCode).toBe(403);
    expect((res.body as { code: string }).code).toBe("forbidden_appcheck");
  });

  it("rejects an invalid App Check token (403)", async () => {
    const deps = makeDeps({ appCheckVerifier: new FakeAppCheck(false) });
    const res = await call(makeHandler(deps), {
      method: "GET",
      url: "/admin/me",
      headers: { authorization: "Bearer t", "x-firebase-appcheck": "bad" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("rejects a missing bearer token (401)", async () => {
    const deps = makeDeps();
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/me", headers: { "x-firebase-appcheck": "ok" } });
    expect(res.statusCode).toBe(401);
  });

  it("rejects an invalid/revoked token (401)", async () => {
    const deps = makeDeps({
      tokenVerifier: new FakeTokenVerifier(new Map([["t", new Error("revoked")]])),
    });
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/me", headers: authHeaders("t") });
    expect(res.statusCode).toBe(401);
    expect((res.body as { code: string }).code).toBe("unauthorized");
  });

  it("rejects a token for the wrong Firebase project (401)", async () => {
    const deps = makeDeps({
      tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken({ projectId: "other-project" })]])),
    });
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/me", headers: authHeaders("t") });
    expect(res.statusCode).toBe(401);
  });
});

describe("membership authorization", () => {
  it("returns 404 when membership is missing", async () => {
    const deps = makeDeps({ tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken()]])) });
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/me", headers: authHeaders("t") });
    expect(res.statusCode).toBe(404);
  });

  it("denies a suspended membership on active_admin (403)", async () => {
    const deps = makeDeps({ tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken()]])) });
    await deps.store.set("admin_memberships/uid-1", activeMembership({ status: "suspended" }));
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/invitations", headers: authHeaders("t") });
    expect(res.statusCode).toBe(403);
  });

  it("denies mfa_pending on a normal active_admin route (403)", async () => {
    const deps = makeDeps({ tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken()]])) });
    await deps.store.set("admin_memberships/uid-1", activeMembership({ status: "mfa_pending", roleTemplate: "technical_admin" }));
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/invitations", headers: authHeaders("t") });
    expect(res.statusCode).toBe(403);
  });

  it("allows mfa_pending to read a restricted /admin/me profile (200)", async () => {
    const deps = makeDeps({ tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken()]])) });
    await deps.store.set("admin_memberships/uid-1", activeMembership({ status: "mfa_pending", roleTemplate: "technical_admin" }));
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/me", headers: authHeaders("t") });
    expect(res.statusCode).toBe(200);
    expect((res.body as { status: string }).status).toBe("mfa_pending");
  });

  it("denies a role lacking the exact permission (403)", async () => {
    const deps = makeDeps({ tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken()]])) });
    await deps.store.set("admin_memberships/uid-1", activeMembership({ roleTemplate: "support_agent" }));
    // support_agent lacks admins.manage
    const res = await call(makeHandler(deps), { method: "GET", url: "/admin/invitations", headers: authHeaders("t") });
    expect(res.statusCode).toBe(403);
  });
});

describe("role-permission matrix", () => {
  it("grants owner every MVP permission and denies non-MVP send to non-owners", () => {
    expect(roleHasPermission("owner", "admins.manage")).toBe(true);
    expect(roleHasPermission("owner", "config.update")).toBe(true);
    expect(roleHasPermission("support_agent", "admins.manage")).toBe(false);
    expect(roleHasPermission("support_agent", "feedback.read")).toBe(true);
    // notifications.send is reserved/deferred: not an MVP permission for anyone.
    expect(roleHasPermission("content_reviewer", "notifications.send")).toBe(false);
  });

  it("filters deferred permissions out of effective MVP permission lists", () => {
    for (const role of ["owner", "technical_admin", "support_agent", "content_reviewer", "auditor"] as const) {
      expect(permissionsForRole(role).includes("notifications.send")).toBe(false);
    }
  });

  it("requires TOTP only for owner and technical_admin", () => {
    expect(roleRequiresTotp("owner")).toBe(true);
    expect(roleRequiresTotp("technical_admin")).toBe(true);
    expect(roleRequiresTotp("support_agent")).toBe(false);
  });
});