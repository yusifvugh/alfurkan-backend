import { describe, it, expect } from "vitest";
import { makeHandler } from "../src/routes/handlers.js";
import { issueChallenge } from "../src/services/stepUpService.js";
import { makeDeps, FakeTokenVerifier, verifiedToken, identity, authHeaders, call } from "./fakes.js";

describe("session revocation semantics", () => {
  it("queues an admin_action_outbox job and returns 202 (not completed)", async () => {
    const deps = makeDeps({
      tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken({ uid: "owner-1" })]])),
    });
    await deps.store.set("admin_memberships/owner-1", {
      uid: "owner-1",
      status: "active",
      roleTemplate: "owner",
      createdAt: "t",
      updatedAt: "t",
    });
    await deps.store.set("admin_memberships/target-9", {
      uid: "target-9",
      status: "active",
      roleTemplate: "support_agent",
      createdAt: "t",
      updatedAt: "t",
    });
    const actor = identity({ uid: "owner-1", signInSecondFactor: "totp" });
    const ch = await issueChallenge(deps.store, actor, "admin.revoke_sessions", "admin:target-9", { windowMs: 60_000 });

    const res = await call(makeHandler(deps), {
      method: "POST",
      url: "/admin/admins/target-9/revoke-sessions",
      headers: authHeaders("t", { "x-step-up-challenge": ch.challengeId }),
    });

    expect(res.statusCode).toBe(202);
    expect((res.body as { status: string }).status).toBe("accepted");
    const jobs = deps.store.rows("admin_action_outbox");
    expect(jobs).toHaveLength(1);
    expect((jobs[0] as { status: string }).status).toBe("pending");
    // Challenge consumed exactly once.
    const after = await deps.store.get<{ status: string }>(`admin_step_up_challenges/${ch.challengeId}`);
    expect(after?.status).toBe("consumed");
  });

  it("rejects revoke-sessions without a step-up challenge (400)", async () => {
    const deps = makeDeps({
      tokenVerifier: new FakeTokenVerifier(new Map([["t", verifiedToken({ uid: "owner-1" })]])),
    });
    await deps.store.set("admin_memberships/owner-1", {
      uid: "owner-1",
      status: "active",
      roleTemplate: "owner",
      createdAt: "t",
      updatedAt: "t",
    });
    await deps.store.set("admin_memberships/target-9", {
      uid: "target-9",
      status: "active",
      roleTemplate: "support_agent",
      createdAt: "t",
      updatedAt: "t",
    });
    const res = await call(makeHandler(deps), {
      method: "POST",
      url: "/admin/admins/target-9/revoke-sessions",
      headers: authHeaders("t"),
    });
    expect(res.statusCode).toBe(400);
    expect(deps.store.rows("admin_action_outbox")).toHaveLength(0);
  });
});