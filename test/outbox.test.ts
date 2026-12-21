import { describe, it, expect } from "vitest";
import { createInvitation, type Invitation } from "../src/services/invitationService.js";
import { dispatchEmailOutbox, dispatchAdminActionOutbox } from "../src/cron/dispatch.js";
import { claimDue, recoverLeases } from "../src/services/outboxService.js";
import { makeDeps, RecordingEmailProvider, FakeAdminActions, seedStepUpChallenge } from "./fakes.js";

const ttl = 7 * 24 * 3600_000;

describe("email outbox dispatch", () => {
  it("decrypts recipient, generates a link, sends, and marks the job sent", async () => {
    const deps = makeDeps();
    const provider = deps.emailProvider as RecordingEmailProvider;
    const actions = deps.adminActions as FakeAdminActions;
    const s = await createInvitation(
      deps.store,
      { email: "dispatch@example.com", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      deps.crypto,
      "r",
      await seedStepUpChallenge(deps.store, {
        uid: "owner-1",
        operation: "invite.create",
        target: "invite.create:support_agent",
      }),
    );

    const result = await dispatchEmailOutbox(deps);
    expect(result.claimed).toBe(1);
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]!.to).toBe("dispatch@example.com");
    expect(actions.links).toContain("dispatch@example.com");

    const inv = await deps.store.get<Invitation>(`admin_invitations/${s.invitationId}`);
    expect(inv?.deliveryStatus).toBe("sent");
    const job = await deps.store.get<{ status: string }>(`email_outbox/${s.invitationId}`);
    expect(job?.status).toBe("sent");
  });

  it("skips a job whose invitation is no longer pending", async () => {
    const deps = makeDeps();
    const provider = deps.emailProvider as RecordingEmailProvider;
    const s = await createInvitation(
      deps.store,
      { email: "skip@example.com", roleTemplate: "support_agent", createdByUid: "owner-1", ttlMs: ttl },
      deps.crypto,
      "r",
      await seedStepUpChallenge(deps.store, {
        uid: "owner-1",
        operation: "invite.create",
        target: "invite.create:support_agent",
      }),
    );
    const inv = await deps.store.get<Invitation>(`admin_invitations/${s.invitationId}`);
    await deps.store.set(`admin_invitations/${s.invitationId}`, { ...inv, status: "revoked" });

    await dispatchEmailOutbox(deps);
    expect(provider.sent).toHaveLength(0);
  });
});

describe("admin action outbox dispatch", () => {
  it("revokes refresh tokens for the target uid and completes the job", async () => {
    const deps = makeDeps();
    const actions = deps.adminActions as FakeAdminActions;
    const now = new Date().toISOString();
    await deps.store.set("admin_action_outbox/job-1", {
      jobId: "job-1",
      commandType: "revoke_refresh_tokens",
      targetUid: "target-uid",
      actorUid: "owner-1",
      requestId: "r",
      idempotencyKey: "job-1",
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: now,
      leaseUntil: null,
      createdAt: now,
      completedAt: null,
      lastError: null,
    });

    const result = await dispatchAdminActionOutbox(deps);
    expect(result.claimed).toBe(1);
    expect(actions.revoked).toContain("target-uid");
    const job = await deps.store.get<{ status: string }>("admin_action_outbox/job-1");
    expect(job?.status).toBe("done");
  });
});

describe("outbox lease recovery + backoff", () => {
  it("reclaims an expired inflight lease back to pending", async () => {
    const deps = makeDeps();
    const past = new Date(Date.now() - 1000).toISOString();
    await deps.store.set("email_outbox/stuck", {
      jobId: "stuck",
      invitationId: "x",
      recipientRef: "admin_invitations/x",
      templateId: "invite",
      status: "inflight",
      attempts: 1,
      maxAttempts: 5,
      nextAttemptAt: past,
      leaseUntil: past,
      createdAt: past,
      sentAt: null,
      providerMessageId: null,
      lastError: null,
    });
    await recoverLeases(deps.store, "email_outbox");
    const job = await deps.store.get<{ status: string }>("email_outbox/stuck");
    expect(job?.status).toBe("pending");
  });

  it("only claims due pending jobs", async () => {
    const deps = makeDeps();
    const future = new Date(Date.now() + 3600_000).toISOString();
    await deps.store.set("email_outbox/future", {
      jobId: "future",
      invitationId: "x",
      recipientRef: "admin_invitations/x",
      templateId: "invite",
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: future,
      leaseUntil: null,
      createdAt: future,
      sentAt: null,
      providerMessageId: null,
      lastError: null,
    });
    const claimed = await claimDue(deps.store, "email_outbox", 10, 1000);
    expect(claimed).toHaveLength(0);
  });
});