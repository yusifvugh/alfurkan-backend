import { describe, it, expect } from "vitest";
import { completeMfa } from "../src/services/mfaService.js";
import type { Membership } from "../src/domain/membership.js";
import { makeMemoryStore } from "./memoryStore.js";
import { FakeUserReader, identity, makeConfig } from "./fakes.js";

const windowMs = 5 * 60_000;

function mfaPending(over: Partial<Membership> = {}): Membership {
  return { uid: "uid-1", status: "mfa_pending", roleTemplate: "technical_admin", createdAt: "t", updatedAt: "t", ...over };
}

describe("MFA completion", () => {
  it("activates mfa_pending when a TOTP factor is enrolled and auth is fresh", async () => {
    const store = makeMemoryStore();
    await store.set("admin_memberships/uid-1", mfaPending());
    const deps = { userReader: new FakeUserReader(new Map([["uid-1", ["totp"]]])), windowMs };
    const fresh = identity({ uid: "uid-1", signInSecondFactor: "totp" });
    const m = await completeMfa(store, fresh, deps, "r");
    expect(m.status).toBe("active");
  });

  it("rejects when no TOTP factor is enrolled (400)", async () => {
    const store = makeMemoryStore();
    await store.set("admin_memberships/uid-1", mfaPending());
    const deps = { userReader: new FakeUserReader(new Map([["uid-1", []]])), windowMs };
    const fresh = identity({ uid: "uid-1", signInSecondFactor: "totp" });
    await expect(completeMfa(store, fresh, deps, "r")).rejects.toThrow(/TOTP factor not enrolled/i);
  });

  it("rejects a session that is not MFA-authenticated (400)", async () => {
    const store = makeMemoryStore();
    await store.set("admin_memberships/uid-1", mfaPending());
    const deps = { userReader: new FakeUserReader(new Map([["uid-1", ["totp"]]])), windowMs };
    const noSecondFactor = identity({ uid: "uid-1" });
    await expect(completeMfa(store, noSecondFactor, deps, "r")).rejects.toThrow(/not MFA-authenticated/i);
  });

  it("rejects stale auth_time beyond the window (400)", async () => {
    const store = makeMemoryStore();
    await store.set("admin_memberships/uid-1", mfaPending());
    const deps = { userReader: new FakeUserReader(new Map([["uid-1", ["totp"]]])), windowMs };
    const stale = identity({ uid: "uid-1", signInSecondFactor: "totp", authTime: Math.floor(Date.now() / 1000) - 3600 });
    await expect(completeMfa(store, stale, deps, "r")).rejects.toThrow(/Re-authentication required/i);
  });

  it("rejects a membership that is not mfa_pending (409) — no MFA bypass", async () => {
    const store = makeMemoryStore();
    await store.set("admin_memberships/uid-1", mfaPending({ status: "active" }));
    const deps = { userReader: new FakeUserReader(new Map([["uid-1", ["totp"]]])), windowMs };
    const fresh = identity({ uid: "uid-1", signInSecondFactor: "totp" });
    await expect(completeMfa(store, fresh, deps, "r")).rejects.toThrow(/not mfa_pending/i);
  });

  it("rejects a role that does not require TOTP (409)", async () => {
    const store = makeMemoryStore();
    await store.set("admin_memberships/uid-1", mfaPending({ roleTemplate: "support_agent" }));
    const deps = { userReader: new FakeUserReader(new Map([["uid-1", ["totp"]]])), windowMs };
    const fresh = identity({ uid: "uid-1", signInSecondFactor: "totp" });
    await expect(completeMfa(store, fresh, deps, "r")).rejects.toThrow(/does not require TOTP/i);
  });

  it("first Owner always requires TOTP (role policy)", async () => {
    // owner is a mandatory-TOTP role; there is no bootstrap bypass path.
    const store = makeMemoryStore();
    await store.set("admin_memberships/owner-1", mfaPending({ roleTemplate: "owner" }));
    const deps = { userReader: new FakeUserReader(new Map([["owner-1", []]])), windowMs };
    const fresh = identity({ uid: "owner-1", signInSecondFactor: "totp" });
    await expect(completeMfa(store, fresh, deps, "r")).rejects.toThrow(/TOTP factor not enrolled/i);
  });
});