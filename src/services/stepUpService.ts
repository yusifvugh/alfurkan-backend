import { randomUUID } from "node:crypto";
import { badRequest, forbiddenPermission, gone } from "../lib/errors.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { writeAudit } from "./auditService.js";

// Finite server-side allowlist of sensitive operations. Only operations
// with a consuming route may be issued a challenge; previously
// admin.role_update/suspend/transfer_owner were issuable but had no
// consumer, which invited confusion and dead-end client flows.
export const SENSITIVE_OPERATIONS = [
  "invite.create",
  "invite.revoke",
  "invite.resend",
  "admin.revoke_sessions",
] as const;
export type SensitiveOperation = (typeof SENSITIVE_OPERATIONS)[number];

export interface StepUpChallenge {
  challengeId: string;
  uid: string;
  operation: SensitiveOperation;
  target: string; // server-reconstructed canonical target
  status: "issued" | "consumed" | "expired";
  createdAt: string;
  expiresAt: string;
  /// Timestamp حقيقي لسياسة TTL (انظر idempotencyService).
  expireAt?: Date;
  consumedAt?: string;
}

export interface IssueDeps {
  windowMs: number;
}
export async function issueChallenge(
  store: Store,
  identity: Identity,
  operation: SensitiveOperation,
  target: string,
  deps: IssueDeps,
): Promise<StepUpChallenge> {
  if (!SENSITIVE_OPERATIONS.includes(operation)) throw forbiddenPermission("Operation not allowlisted");
  const now = new Date();
  const ch: StepUpChallenge = {
    challengeId: randomUUID(),
    uid: identity.uid,
    operation,
    target,
    status: "issued",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + deps.windowMs).toISOString(),
    expireAt: new Date(now.getTime() + deps.windowMs),
  };
  await store.set(`admin_step_up_challenges/${ch.challengeId}`, ch);
  return ch;
}

// Read + validate a challenge WITHOUT writing. Must be called during the read
// phase of a Firestore transaction (all reads before all writes). Returns the
// challenge so the caller can mark it consumed in the write phase.
export async function validateChallengeInTransaction(
  tx: { get: <R = unknown>(p: string) => Promise<R | null> },
  challengeId: string,
  identity: Identity,
  operation: SensitiveOperation,
  target: string,
): Promise<StepUpChallenge> {
  const ch = await tx.get<StepUpChallenge>(`admin_step_up_challenges/${challengeId}`);
  if (!ch) throw notFoundChallenge();
  if (ch.uid !== identity.uid) throw forbiddenPermission("Challenge UID mismatch");
  if (ch.operation !== operation) throw forbiddenPermission("Challenge operation mismatch");
  if (ch.target !== target) throw forbiddenPermission("Challenge target mismatch");
  if (ch.status !== "issued") throw gone("Challenge already used");
  if (new Date(ch.expiresAt).getTime() <= Date.now()) throw gone("Challenge expired");
  return ch;
}

// Write-phase: mark a previously validated challenge consumed.
export function markChallengeConsumed(
  tx: { set: <R = unknown>(p: string, d: R) => void },
  ch: StepUpChallenge,
): void {
  tx.set(`admin_step_up_challenges/${ch.challengeId}`, {
    ...ch,
    status: "consumed",
    consumedAt: new Date().toISOString(),
  } satisfies StepUpChallenge);
}

// Consume inside the SAME transaction as the protected mutation. Target is
// reconstructed by the caller from the route resource + validated body (never trusted from client).
export function consumeChallengeInTransaction(
  tx: { get: <R = unknown>(p: string) => Promise<R | null>; set: <R = unknown>(p: string, d: R) => void },
  challengeId: string,
  identity: Identity,
  operation: SensitiveOperation,
  target: string,
): Promise<void> {
  return (async () => {
    const ch = await validateChallengeInTransaction(tx, challengeId, identity, operation, target);
    markChallengeConsumed(tx, ch);
  })();
}

function notFoundChallenge() {
  return badRequest("Challenge not found");
}

export async function auditStepUp(store: Store, ch: StepUpChallenge, actor: Identity, requestId: string): Promise<void> {
  await writeAudit(store, {
    actorUid: actor.uid,
    action: "stepup.consume",
    targetType: "step_up_challenge",
    targetId: ch.challengeId,
    requestId,
  });
}