import { describe, it, expect } from "vitest";
import {
  createInvitation,
  acceptInvitation,
  revokeInvitation,
  resendInvitation,
  listInvitations,
  type Invitation,
} from "../src/services/invitationService.js";
import { makeCrypto, identity } from "./fakes.js";
import { makeMemoryStore } from "./memoryStore.js";

const crypto = makeCrypto();
const ttl = 7 * 24 * 3600_000;

function acceptDeps() {
  return { ...crypto, roleRequiresTotp: (r: string) => r === "owner" || r === "technical_admin" };
}

describe("invitation creation", () => {
  it("creates a pending invitation, reservation lock, and email outbox job", async () => {
    const store = makeMemoryStore();
    const summary = await createInvitation(
      store,
      { email: "New.User@Example.com ", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      crypto,
      "req-1",
    );
    expect(summary.status).toBe("pending");
    expect(summary.maskedEmail).not.toContain("new.user");
    const inv = await store.get<Invitation>(`admin_invitations/${summary.invitationId}`);
    expect(inv?.emailHash).toMatch(/^[0-9a-f]{64}$/);
    expect(store.rows("admin_invitation_email_locks")).toHaveLength(1);
    expect(store.rows("email_outbox")).toHaveLength(1);
  });

  it("refuses to invite an owner", async () => {
    const store = makeMemoryStore();
    await expect(
      createInvitation(store, { email: "x@example.com", roleTemplate: "owner", createdByUid: "o", ttlMs: ttl }, crypto, "r"),
    ).rejects.toThrow(/owner/i);
  });

  it("serializes concurrent same-email invitations (one pending, one superseded)", async () => {
    const store = makeMemoryStore();
    const input = { email: "dup@example.com", roleTemplate: "support_agent" as const, createdByUid: "owner-1", ttlMs: ttl };
    await Promise.all([
      createInvitation(store, input, crypto, "r1"),
      createInvitation(store, input, crypto, "r2"),
    ]);
    const rows = store.rows("admin_invitations");
    expect(rows.filter((r) => r["status"] === "pending")).toHaveLength(1);
    expect(rows.filter((r) => r["status"] === "superseded")).toHaveLength(1);
  });
});

describe("invitation acceptance", () => {
  async function seed(email = "admin@example.com") {
    const store = makeMemoryStore();
    const s = await createInvitation(
      store,
      { email, roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      crypto,
      "r",
    );
    return { store, id: s.invitationId };
  }

  it("activates a non-MFA role on matching verified email", async () => {
    const { store, id } = await seed();
    const m = await acceptInvitation(store, id, identity({ email: "admin@example.com", emailVerified: true }), acceptDeps(), "r");
    expect(m.status).toBe("active");
    expect(m.roleTemplate).toBe("support_agent");
  });

  it("sets mfa_pending for a mandatory-TOTP role", async () => {
    const store = makeMemoryStore();
    const s = await createInvitation(
      store,
      { email: "tech@example.com", roleTemplate: "technical_admin", createdByUid: "owner-1", ttlMs: ttl },
      crypto,
      "r",
    );
    const m = await acceptInvitation(store, s.invitationId, identity({ email: "tech@example.com" }), acceptDeps(), "r");
    expect(m.status).toBe("mfa_pending");
  });

  it("rejects an email mismatch (400)", async () => {
    const { store, id } = await seed();
    await expect(
      acceptInvitation(store, id, identity({ email: "other@example.com" }), acceptDeps(), "r"),
    ).rejects.toThrow(/email does not match/i);
  });

  it("rejects an expired invitation (410)", async () => {
    const { store, id } = await seed();
    const inv = await store.get<Invitation>(`admin_invitations/${id}`);
    await store.set(`admin_invitations/${id}`, { ...inv, expiresAt: new Date(Date.now() - 1000).toISOString() });
    await expect(
      acceptInvitation(store, id, identity({ email: "admin@example.com" }), acceptDeps(), "r"),
    ).rejects.toThrow(/expired/i);
  });

  it("rejects a revoked invitation (410)", async () => {
    const { store, id } = await seed();
    await revokeInvitation(store, id, identity({ uid: "owner-1" }), "r");
    await expect(
      acceptInvitation(store, id, identity({ email: "admin@example.com" }), acceptDeps(), "r"),
    ).rejects.toThrow(/not pending/i);
  });

  it("enforces single-use acceptance (second accept → 410)", async () => {
    const { store, id } = await seed();
    await acceptInvitation(store, id, identity({ email: "admin@example.com" }), acceptDeps(), "r");
    await expect(
      acceptInvitation(store, id, identity({ email: "admin@example.com" }), acceptDeps(), "r"),
    ).rejects.toThrow(/not pending/i);
  });
});

describe("invitation revoke + resend", () => {
  it("revokes a pending invitation", async () => {
    const store = makeMemoryStore();
    const s = await createInvitation(
      store,
      { email: "r@example.com", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      crypto,
      "r",
    );
    await revokeInvitation(store, s.invitationId, identity({ uid: "owner-1" }), "r");
    const inv = await store.get<Invitation>(`admin_invitations/${s.invitationId}`);
    expect(inv?.status).toBe("revoked");
  });

  it("resend re-queues the email outbox job", async () => {
    const store = makeMemoryStore();
    const s = await createInvitation(
      store,
      { email: "resend@example.com", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      crypto,
      "r",
    );
    await resendInvitation(store, s.invitationId, identity({ uid: "owner-1" }), "r");
    const job = await store.get<{ status: string }>(`email_outbox/${s.invitationId}`);
    expect(job?.status).toBe("pending");
  });
});

describe("invitation listing", () => {
  it("returns a real masked email, never a bare ***", async () => {
    const store = makeMemoryStore();
    await createInvitation(
      store,
      { email: "reader@example.com", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      crypto,
      "r",
    );
    const rows = await listInvitations(store, crypto);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.maskedEmail).toBe("r***@example.com");
    expect(rows[0]!.maskedEmail).not.toContain("reader@");
  });
});