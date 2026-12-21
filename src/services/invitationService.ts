import { randomUUID } from "node:crypto";
import { conflict, gone, notFound, badRequest } from "../lib/errors.js";
import { normalizeEmail, hmac, encrypt, decrypt, type EncEnvelope } from "../lib/crypto.js";
import type { Role } from "../domain/roles.js";
import { ROLES } from "../domain/roles.js";
import type { Membership } from "../domain/membership.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { writeAudit } from "./auditService.js";
import { consumeChallengeInTransaction, validateChallengeInTransaction, markChallengeConsumed, type SensitiveOperation } from "./stepUpService.js";

export interface StepUpProof {
  challengeId: string;
  operation: SensitiveOperation;
  target: string;
}

export type InvitationStatus = "pending" | "accepted" | "revoked" | "expired" | "superseded";
export interface Invitation {
  invitationId: string;
  emailHash: string;
  /** Masked display form stored at creation (never the plaintext). */
  maskedEmail?: string;
  emailCiphertext: EncEnvelope;
  roleTemplate: Role;
  status: InvitationStatus;
  createdByUid: string;
  createdAt: string;
  expiresAt: string;
  acceptedUid?: string;
  acceptedAt?: string;
  revokedByUid?: string;
  revokedAt?: string;
  deliveryStatus: "queued" | "sent" | "failed";
  deliveryAttempts: number;
  hmacKeyVersion: number;
}
export interface InvitationSummary {
  invitationId: string;
  maskedEmail: string;
  roleTemplate: Role;
  status: InvitationStatus;
  expiresAt: string;
  deliveryStatus: Invitation["deliveryStatus"];
}
interface LockRec {
  invitationId: string;
  keyVersion: number;
  updatedAt: string;
}

export interface InvitationCrypto {
  pepper: string;
  /** AES key per version, so retained versions stay decryptable. */
  aesKeys: Record<number, string>;
  keyVersion: number;
  retainedKeyVersions: number[];
}

function lockId(c: InvitationCrypto, email: string, version: number): string {
  return `admin_invitation_email_locks/${hmac(c.pepper, version, email)}`;
}
function mask(email: string): string {
  const [u, d] = email.split("@");
  if (!u || !d) return "***";
  return `${u[0]}***@${d}`;
}

export interface CreateInvitationInput {
  email: string;
  roleTemplate: Role;
  createdByUid: string;
  ttlMs: number;
}
export async function createInvitation(
  store: Store,
  input: CreateInvitationInput,
  c: InvitationCrypto,
  requestId: string,
  stepUp: StepUpProof,
): Promise<InvitationSummary> {
  if (!ROLES.includes(input.roleTemplate) || input.roleTemplate === "owner") {
    throw badRequest("Cannot invite owner or invalid role");
  }
  const email = normalizeEmail(input.email);
  if (!email.includes("@")) throw badRequest("Invalid email");
  const invitationId = randomUUID();
  const now = new Date();
  const rec: Invitation = {
    invitationId,
    emailHash: hmac(c.pepper, c.keyVersion, email),
    maskedEmail: mask(email),
    emailCiphertext: encrypt(email, c.aesKeys[c.keyVersion] ?? "", c.keyVersion),
    roleTemplate: input.roleTemplate,
    status: "pending",
    createdByUid: input.createdByUid,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + input.ttlMs).toISOString(),
    deliveryStatus: "queued",
    deliveryAttempts: 0,
    hmacKeyVersion: c.keyVersion,
  };

  await store.runTransaction(async (tx) => {
    // ---- READ PHASE (Firestore requires all reads before all writes) ----
    const actor: Identity = { uid: input.createdByUid, email: "", emailVerified: true, authTime: 0 };
    const challenge = await validateChallengeInTransaction(tx, stepUp.challengeId, actor, stepUp.operation, stepUp.target);
    // Read all reservation aliases (current + retained key versions) before writes.
    const toSupersede: Invitation[] = [];
    for (const version of c.retainedKeyVersions) {
      const lock = await tx.get<LockRec>(lockId(c, email, version));
      if (lock && lock.invitationId !== invitationId) {
        const existing = await tx.get<Invitation>(`admin_invitations/${lock.invitationId}`);
        if (existing && existing.status === "pending") toSupersede.push(existing);
      }
    }

    // ---- WRITE PHASE ----
    markChallengeConsumed(tx, challenge);
    for (const existing of toSupersede) {
      tx.set(`admin_invitations/${existing.invitationId}`, { ...existing, status: "superseded" });
    }
    tx.set(`admin_invitations/${invitationId}`, rec);
    tx.set(lockId(c, email, c.keyVersion), {
      invitationId,
      keyVersion: c.keyVersion,
      updatedAt: now.toISOString(),
    } satisfies LockRec);
    tx.set(`email_outbox/${invitationId}`, {
      jobId: invitationId,
      invitationId,
      recipientRef: `admin_invitations/${invitationId}`,
      templateId: "invite",
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: now.toISOString(),
      leaseUntil: null,
      createdAt: now.toISOString(),
      sentAt: null,
      providerMessageId: null,
      lastError: null,
    });
  });

  await writeAudit(store, {
    actorUid: input.createdByUid,
    action: "invitation.create",
    targetType: "invitation",
    targetId: invitationId,
    requestId,
  });
  return { invitationId, maskedEmail: mask(email), roleTemplate: rec.roleTemplate, status: rec.status, expiresAt: rec.expiresAt, deliveryStatus: rec.deliveryStatus };
}

export async function listInvitations(
  store: Store,
  crypto: InvitationCrypto,
  status?: InvitationStatus,
): Promise<InvitationSummary[]> {
  const rows = (await store.query("admin_invitations", {
    ...(status ? { where: [["status", "==", status] as [string, "==", unknown]] } : {}),
    order: ["createdAt", "desc"],
  })) as Invitation[];
  return rows.map((r) => ({
    invitationId: r.invitationId,
    // Prefer the stored masked form; decrypt server-side only for legacy rows.
    maskedEmail:
      r.maskedEmail ?? mask(decryptEmailOrEmpty(r.emailCiphertext, crypto.aesKeys)),
    roleTemplate: r.roleTemplate,
    // A pending invitation past its expiry is dead even if nothing wrote the
    // "expired" status: never show it as still actionable.
    status:
      r.status === "pending" && new Date(r.expiresAt).getTime() <= Date.now()
        ? "expired"
        : r.status,
    expiresAt: r.expiresAt,
    deliveryStatus: r.deliveryStatus,
  }));
}
function decryptEmailOrEmpty(e: EncEnvelope, aesKeys: Record<number, string>): string {
  // Legacy rows (no stored mask) may use an older key version; failure is
  // non-fatal and the summary falls back to "***".
  try {
    return decrypt(e, aesKeys[e.keyVersion] ?? "");
  } catch {
    return "";
  }
}

export async function revokeInvitation(
  store: Store,
  id: string,
  actor: Identity,
  requestId: string,
  stepUp: StepUpProof,
): Promise<void> {
  await store.runTransaction(async (tx) => {
    const inv = await tx.get<Invitation>(`admin_invitations/${id}`);
    if (!inv) throw notFound();
    if (inv.status !== "pending") throw gone("Invitation not pending");
    await consumeChallengeInTransaction(tx, stepUp.challengeId, actor, stepUp.operation, stepUp.target);
    tx.set(`admin_invitations/${id}`, {
      ...inv,
      status: "revoked",
      revokedByUid: actor.uid,
      revokedAt: new Date().toISOString(),
    } satisfies Invitation);
  });
  await writeAudit(store, { actorUid: actor.uid, action: "invitation.revoke", targetType: "invitation", targetId: id, requestId });
}

// Re-queues the invitation email by resetting its outbox job. Step-up consumed
// in the same transaction. No new invitation is created; single-use is preserved.
export async function resendInvitation(
  store: Store,
  id: string,
  actor: Identity,
  requestId: string,
  stepUp: StepUpProof,
): Promise<void> {
  const now = new Date();
  await store.runTransaction(async (tx) => {
    const inv = await tx.get<Invitation>(`admin_invitations/${id}`);
    if (!inv) throw notFound();
    if (inv.status !== "pending") throw gone("Invitation not pending");
    await consumeChallengeInTransaction(tx, stepUp.challengeId, actor, stepUp.operation, stepUp.target);
    tx.set(`admin_invitations/${id}`, { ...inv, deliveryStatus: "queued" } satisfies Invitation);
    tx.set(`email_outbox/${id}`, {
      jobId: id,
      invitationId: id,
      recipientRef: `admin_invitations/${id}`,
      templateId: "invite",
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: now.toISOString(),
      leaseUntil: null,
      createdAt: now.toISOString(),
      sentAt: null,
      providerMessageId: null,
      lastError: null,
    });
  });
  await writeAudit(store, { actorUid: actor.uid, action: "invitation.resend", targetType: "invitation", targetId: id, requestId });
}

export interface AcceptDeps extends InvitationCrypto {
  roleRequiresTotp: (r: Role) => boolean;
}
export async function acceptInvitation(
  store: Store,
  invitationId: string,
  identity: Identity,
  c: AcceptDeps,
  requestId: string,
): Promise<Membership> {
  if (!identity.emailVerified) throw badRequest("Email not verified");
  const now = new Date();
  return store.runTransaction(async (tx) => {
    const inv = await tx.get<Invitation>(`admin_invitations/${invitationId}`);
    if (!inv) throw notFound();
    if (inv.status !== "pending") throw gone("Invitation not pending");
    if (new Date(inv.expiresAt).getTime() <= now.getTime()) throw gone("Invitation expired");
    if (inv.emailHash !== hmac(c.pepper, inv.hmacKeyVersion, normalizeEmail(identity.email))) {
      throw badRequest("Email does not match invitation");
    }
    // Never overwrite an existing membership: an owner accepting an invitation
    // would otherwise be silently downgraded to the invitation's role.
    const existing = await tx.get<Membership>(`admin_memberships/${identity.uid}`);
    if (existing) {
      throw conflict("Admin membership already exists");
    }
    const status = c.roleRequiresTotp(inv.roleTemplate) ? "mfa_pending" : "active";
    const membership: Membership = {
      uid: identity.uid,
      status,
      roleTemplate: inv.roleTemplate,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    tx.set(`admin_invitations/${invitationId}`, { ...inv, status: "accepted", acceptedUid: identity.uid, acceptedAt: now.toISOString() });
    tx.set(`admin_memberships/${identity.uid}`, membership);
    return membership;
  });
}