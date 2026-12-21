import { describe, it, expect } from "vitest";
import {
  issueChallenge,
  consumeChallengeInTransaction,
  type StepUpChallenge,
} from "../src/services/stepUpService.js";
import { createInvitation } from "../src/services/invitationService.js";
import { makeMemoryStore } from "./memoryStore.js";
import { makeCrypto, identity } from "./fakes.js";

const crypto = makeCrypto();
const win = { windowMs: 5 * 60_000 };

describe("step-up challenge issuance", () => {
  it("rejects issuance without a fresh TOTP sign-in", async () => {
    const store = makeMemoryStore();
    // No MFA factor on the session.
    await expect(
      issueChallenge(store, identity({ uid: "owner-1" }), "invite.create", "invite.create:support_agent", win),
    ).rejects.toThrow(/TOTP/i);
    // TOTP happened, but too long ago for the step-up window.
    const stale = identity({
      uid: "owner-1",
      signInSecondFactor: "totp",
      authTime: Math.floor(Date.now() / 1000) - 3600,
    });
    await expect(
      issueChallenge(store, stale, "invite.create", "invite.create:support_agent", win),
    ).rejects.toThrow(/TOTP/i);
  });

  it("issues a challenge bound to uid/operation/target", async () => {
    const store = makeMemoryStore();
    const ch = await issueChallenge(store, identity({ uid: "owner-1", signInSecondFactor: "totp" }), "invite.create", "invite.create:support_agent", win);
    expect(ch.status).toBe("issued");
    expect(ch.uid).toBe("owner-1");
    const stored = await store.get<StepUpChallenge>(`admin_step_up_challenges/${ch.challengeId}`);
    expect(stored?.target).toBe("invite.create:support_agent");
  });
});

describe("step-up consumption", () => {
  async function issued(over: Partial<StepUpChallenge> = {}) {
    const store = makeMemoryStore();
    const ch = await issueChallenge(store, identity({ uid: "owner-1", signInSecondFactor: "totp" }), "invite.create", "invite.create:support_agent", win);
    const rec = { ...ch, ...over };
    await store.set(`admin_step_up_challenges/${ch.challengeId}`, rec);
    return { store, ch: rec };
  }

  it("consumes a valid challenge inside a transaction", async () => {
    const { store, ch } = await issued();
    await store.runTransaction((tx) =>
      consumeChallengeInTransaction(tx, ch.challengeId, identity({ uid: "owner-1" }), "invite.create", "invite.create:support_agent"),
    );
    const after = await store.get<StepUpChallenge>(`admin_step_up_challenges/${ch.challengeId}`);
    expect(after?.status).toBe("consumed");
  });

  it("rejects replay of a consumed challenge (410)", async () => {
    const { store, ch } = await issued();
    await store.runTransaction((tx) =>
      consumeChallengeInTransaction(tx, ch.challengeId, identity({ uid: "owner-1" }), "invite.create", "invite.create:support_agent"),
    );
    await expect(
      store.runTransaction((tx) =>
        consumeChallengeInTransaction(tx, ch.challengeId, identity({ uid: "owner-1" }), "invite.create", "invite.create:support_agent"),
      ),
    ).rejects.toThrow(/already used/i);
  });

  it("rejects an expired challenge (410)", async () => {
    const { store, ch } = await issued({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    await expect(
      store.runTransaction((tx) =>
        consumeChallengeInTransaction(tx, ch.challengeId, identity({ uid: "owner-1" }), "invite.create", "invite.create:support_agent"),
      ),
    ).rejects.toThrow(/expired/i);
  });

  it("rejects a UID mismatch (403)", async () => {
    const { store, ch } = await issued();
    await expect(
      store.runTransaction((tx) =>
        consumeChallengeInTransaction(tx, ch.challengeId, identity({ uid: "attacker" }), "invite.create", "invite.create:support_agent"),
      ),
    ).rejects.toThrow(/UID mismatch/i);
  });

  it("rejects an operation mismatch (403)", async () => {
    const { store, ch } = await issued();
    await expect(
      store.runTransaction((tx) =>
        consumeChallengeInTransaction(tx, ch.challengeId, identity({ uid: "owner-1" }), "invite.revoke", "invite.create:support_agent"),
      ),
    ).rejects.toThrow(/operation mismatch/i);
  });

  it("rejects a target mismatch (403)", async () => {
    const { store, ch } = await issued();
    await expect(
      store.runTransaction((tx) =>
        consumeChallengeInTransaction(tx, ch.challengeId, identity({ uid: "owner-1" }), "invite.create", "invite.create:auditor"),
      ),
    ).rejects.toThrow(/target mismatch/i);
  });
});

describe("step-up atomic consumption with a protected mutation", () => {
  it("creates the invitation and consumes the challenge in one transaction; replay creates nothing", async () => {
    const store = makeMemoryStore();
    const actor = identity({ uid: "owner-1" });
    const ch = await issueChallenge(store, identity({ uid: "owner-1", signInSecondFactor: "totp" }), "invite.create", "invite.create:support_agent", win);
    const proof = { challengeId: ch.challengeId, operation: "invite.create" as const, target: "invite.create:support_agent" };

    await createInvitation(
      store,
      { email: "atomic@example.com", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: 1000 },
      crypto,
      "r",
      proof,
    );
    expect(store.rows("admin_invitations")).toHaveLength(1);

    await expect(
      createInvitation(
        store,
        { email: "atomic2@example.com", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: 1000 },
        crypto,
        "r",
        proof,
      ),
    ).rejects.toThrow(/already used/i);
    // No second invitation was written.
    expect(store.rows("admin_invitations")).toHaveLength(1);
  });
});