import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { makeDeps, makeConfig, FakeTokenVerifier, verifiedToken, authHeaders, call } from "./fakes.js";

function depsWithAdmin() {
  return makeDeps({
    tokenVerifier: new FakeTokenVerifier(
      new Map([["t", verifiedToken({ uid: "admin-1" })]]),
    ),
  });
}

describe("GET /admin/me", () => {
  it("returns the role permissions for an active admin", async () => {
    const deps = depsWithAdmin();
    await deps.store.set("admin_memberships/admin-1", {
      uid: "admin-1",
      status: "active",
      roleTemplate: "support_agent",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin/me",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { status: string; permissions: string[] };
    expect(body.status).toBe("active");
    expect(body.permissions).toContain("feedback.reply");
    expect(body.permissions).not.toContain("admins.manage");
  });

  it("can run without App Check when REQUIRE_APP_CHECK=false", async () => {
    const deps = makeDeps({
      config: makeConfig({ REQUIRE_APP_CHECK: false }),
      tokenVerifier: new FakeTokenVerifier(
        new Map([["t", verifiedToken({ uid: "admin-1" })]]),
      ),
    });
    await deps.store.set("admin_memberships/admin-1", {
      uid: "admin-1",
      status: "active",
      roleTemplate: "owner",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin/me",
      headers: { authorization: "Bearer t" }, // no x-firebase-appcheck
    });
    expect(res.statusCode).toBe(200);
  });

  it("returns no permissions while MFA is pending", async () => {
    const deps = depsWithAdmin();
    await deps.store.set("admin_memberships/admin-1", {
      uid: "admin-1",
      status: "mfa_pending",
      roleTemplate: "technical_admin",
      createdAt: "",
      updatedAt: "",
    });
    const res = await call(makeAppHandler(deps), {
      method: "GET",
      url: "/admin/me",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { permissions: string[] }).permissions).toEqual([]);
  });
});
