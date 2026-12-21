import { timingSafeEqual } from "node:crypto";
import type { Deps } from "../routes/router.js";
import type { VercelRequestLike, VercelResponseLike } from "../http/types.js";
import type { Handler } from "../http/types.js";
import { sendJson } from "../http/respond.js";
import { toErrorResponse } from "../lib/errors.js";
import { resolveRequestId } from "../lib/context.js";
import { createLogger } from "../lib/logger.js";
import { claimDue, completeJob, recoverLeases } from "../services/outboxService.js";
import { decrypt } from "../lib/crypto.js";
import type { EncEnvelope } from "../lib/crypto.js";
import type { Invitation } from "../services/invitationService.js";
import { writeAudit } from "../services/auditService.js";

const EMAIL = "email_outbox";
const ADMIN_ACTION = "admin_action_outbox";
const LEASE_MS = 120_000;

// Constant-time comparison of the internal Cron secret. Fail closed.
export function verifyCronSecret(provided: string | null, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function cronSecretFrom(headers: Record<string, string | string[] | undefined>): string | null {
  const v = headers["x-cron-secret"];
  const first = Array.isArray(v) ? v[0] : v;
  if (first) return first;
  // Vercel Cron sends `Authorization: Bearer $CRON_SECRET`.
  const auth = headers["authorization"];
  const raw = Array.isArray(auth) ? auth[0] : auth;
  const m = raw ? /^Bearer (.+)$/i.exec(raw) : null;
  return m ? m[1]! : null;
}

interface EmailJob {
  jobId: string;
  invitationId: string;
  recipientRef: string;
}

// Processes the email outbox: decrypt recipient, generate a Hosting action link,
// send via the configured provider, and mark the job done. No raw link is stored.
export async function dispatchEmailOutbox(deps: Deps): Promise<{ claimed: number }> {
  const log = createLogger({ component: "cron.email" });
  // With the no-op provider nothing leaves the server, yet jobs used to be
  // marked as sent and invitations as delivered. Leave the outbox untouched
  // until a real provider is configured.
  if (!deps.emailProvider.delivers) {
    log.warn("email provider is noop: outbox left untouched");
    return { claimed: 0 };
  }
  await recoverLeases(deps.store, EMAIL);
  const jobs = await claimDue(deps.store, EMAIL, 25, LEASE_MS);
  for (const raw of jobs) {
    const job = raw as unknown as EmailJob;
    try {
      const inv = await deps.store.get<Invitation>(`admin_invitations/${job.invitationId}`);
      if (!inv || inv.status !== "pending") {
        await completeJob(deps.store, EMAIL, job.jobId, true);
        continue;
      }
      const envelope = inv.emailCiphertext as EncEnvelope;
      const email = decrypt(envelope, deps.crypto.aesKeys[envelope.keyVersion] ?? "");
      const link = await deps.adminActions.generateEmailActionLink(email, {
        url: deps.config.INVITE_ACTION_URL,
        handleCodeInApp: true,
        ...(deps.config.INVITE_LINK_DOMAIN ? { linkDomain: deps.config.INVITE_LINK_DOMAIN } : {}),
      });
      const result = await deps.emailProvider.send({ to: email, subject: "دعوة للانضمام إلى لوحة إدارة الفرقان", actionUrl: link });
      await deps.store.set(`admin_invitations/${job.invitationId}`, { ...inv, deliveryStatus: "sent" });
      await completeJob(deps.store, EMAIL, job.jobId, true);
      log.info("email dispatched", { jobId: job.jobId, provider: deps.emailProvider.name, providerMessageId: result.providerMessageId });
    } catch (err) {
      const msg = err instanceof Error ? err.name : "error";
      await completeJob(deps.store, EMAIL, job.jobId, false, msg);
      log.warn("email dispatch failed", { jobId: job.jobId, error: msg });
    }
  }
  return { claimed: jobs.length };
}

interface AdminActionJob {
  jobId: string;
  commandType: string;
  targetUid: string;
  actorUid: string;
  requestId?: string;
}

// Processes the administrative action outbox (external privileged Firebase Auth
// actions). Revocation here does NOT affect already-issued backend authorization;
// membership suspension blocks future requests at authorize() time.
export async function dispatchAdminActionOutbox(deps: Deps): Promise<{ claimed: number }> {
  const log = createLogger({ component: "cron.admin_action" });
  await recoverLeases(deps.store, ADMIN_ACTION);
  const jobs = await claimDue(deps.store, ADMIN_ACTION, 25, LEASE_MS);
  for (const raw of jobs) {
    const job = raw as unknown as AdminActionJob;
    try {
      if (job.commandType === "revoke_refresh_tokens") {
        await deps.adminActions.revokeRefreshTokens(job.targetUid);
      } else {
        await completeJob(deps.store, ADMIN_ACTION, job.jobId, false, "unknown command");
        continue;
      }
      await deps.store.set(`${ADMIN_ACTION}/${job.jobId}`, {
        ...((await deps.store.get<Record<string, unknown>>(`${ADMIN_ACTION}/${job.jobId}`)) ?? {}),
        status: "done",
        leaseUntil: null,
        completedAt: new Date().toISOString(),
      });
      await writeAudit(deps.store, {
        actorUid: job.actorUid,
        action: "admin.action.completed",
        targetType: "admin_action",
        targetId: job.jobId,
        requestId: job.requestId,
      });
      log.info("admin action completed", { jobId: job.jobId, commandType: job.commandType });
    } catch (err) {
      const msg = err instanceof Error ? err.name : "error";
      await completeJob(deps.store, ADMIN_ACTION, job.jobId, false, msg);
      log.warn("admin action failed", { jobId: job.jobId, error: msg });
    }
  }
  return { claimed: jobs.length };
}

export type CronKind = "email" | "admin_action";

// Vercel-compatible protected dispatcher endpoint.
export function makeCronHandler(deps: Deps, kind: CronKind): Handler {
  return async (req: VercelRequestLike, res: VercelResponseLike): Promise<unknown> => {
    const requestId = resolveRequestId(req.headers);
    try {
      if (!verifyCronSecret(cronSecretFrom(req.headers), deps.config.CRON_SECRET)) {
        return sendJson(res, 401, { code: "unauthorized", message: "Invalid cron secret", requestId });
      }
      const result = kind === "email" ? await dispatchEmailOutbox(deps) : await dispatchAdminActionOutbox(deps);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const { status, body } = toErrorResponse(err, requestId);
      return sendJson(res, status, body);
    }
  };
}