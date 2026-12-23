import { z } from "zod";
import { parse, nonEmpty, safeId } from "../lib/validation.js";
import { createRouter, type Ctx, type Deps, type Route } from "./router.js";
import { completeMfa } from "../services/mfaService.js";
import { issueChallenge, consumeChallengeInTransaction, SENSITIVE_OPERATIONS, type SensitiveOperation } from "../services/stepUpService.js";
import {
  createInvitation,
  listInvitations,
  revokeInvitation,
  resendInvitation,
  acceptInvitation,
} from "../services/invitationService.js";
import { registerDevice, refreshDevice, removeDevice, listDevices } from "../services/deviceService.js";
import {
  submitFeedback,
  auditFeedback,
  listMyFeedback,
  getMyFeedback,
  listAdminFeedback,
  getAdminFeedback,
  updateAdminFeedback,
  FEEDBACK_STATUSES,
  FEEDBACK_PRIORITIES,
} from "../services/feedbackService.js";
import {
  getRelease,
  getReleaseRecord,
  isReleasePlatform,
  listReleaseHistory,
  unpublishRelease,
  updateRelease,
  withdrawRelease,
} from "../services/releaseService.js";
import {
  RELEASE_EVENT_TYPES,
  aggregateReleaseEvents,
  hashInstallId,
  recordReleaseEvent,
} from "../services/releaseEventService.js";
import { readRemoteConfig, updateRemoteConfig } from "../services/remoteConfigService.js";
import {
  notifyFeedbackTelegram,
  telegramConfig,
} from "../services/telegramService.js";
import { writeAudit } from "../services/auditService.js";
import { configIssuePaths } from "../config/env.js";
import {
  listAdminNotifications,
  listMyNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  registerUserDevice,
  sendNotification,
  unregisterUserDevice,
  NOTIFICATION_KINDS,
  NOTIFICATION_ROUTES,
} from "../services/notificationService.js";
import { consume as rateConsume, rateKey } from "../services/rateLimitService.js";
import {
  appendMessage as appendThreadMessage,
  assertTextOnly,
  deleteThread,
  getThread,
  isMultipart,
  listMessages as listThreadMessages,
  listThreads,
  markRead as markThreadRead,
  sanitizeText,
  setThreadStatus,
  threadStats,
} from "../services/threadService.js";
import { respondWith } from "../http/respond.js";
import { createHash, randomUUID } from "node:crypto";
import { AppError, badRequest, forbiddenPermission, notFound, serviceUnavailable } from "../lib/errors.js";
import { ROLE_PERMISSIONS, roleHasPermission } from "../domain/roles.js";
import { ensureDeveloperMembership, listAdmins } from "../services/membershipService.js";

const roleEnum = z.enum(["technical_admin", "support_agent", "content_reviewer", "auditor"]);
const HOUR_MS = 3600_000;

// Generic per-UID abuse guard for sensitive endpoints. Configurable default;
// distinct from the feedback/day quota and from infra 503s.
async function guardSensitive(ctx: Ctx, bucket: string): Promise<void> {
  await rateConsume(
    ctx.deps.store,
    rateKey(["sensitive", bucket, ctx.identity.uid]),
    ctx.deps.config.RATE_LIMIT_SENSITIVE_PER_HOUR,
    HOUR_MS,
  );
}

/**
 * Developer Google login: the presented Firebase ID token must belong to
 * the allow-listed developer Gmail (config DEVELOPER_GOOGLE_EMAIL) with a
 * verified email. On match, provisions/refreshes the owner membership so
 * every /admin/* and /admin-panel/* route then works with the same Bearer
 * session — no shared dashboard token needed for the developer anymore.
 */
async function googleAuthHandler(ctx: Ctx) {
  const expected = ctx.deps.config.DEVELOPER_GOOGLE_EMAIL.toLowerCase();
  const email = ctx.identity.email.toLowerCase();
  // Empty DEVELOPER_GOOGLE_EMAIL disables the Google bootstrap entirely.
  if (!expected || !ctx.identity.emailVerified || email !== expected) {
    throw forbiddenPermission("Developer Google account required");
  }
  await guardSensitive(ctx, "admin.google");
  const membership = await ensureDeveloperMembership(ctx.deps.store, ctx.identity.uid);
  await writeAudit(ctx.deps.store, {
    actorUid: ctx.identity.uid,
    action: "admin.google_login",
    targetType: "admin",
    targetId: ctx.identity.uid,
    requestId: ctx.requestId,
  });
  return {
    uid: membership.uid,
    email,
    roleTemplate: membership.roleTemplate,
    status: membership.status,
    permissions: [...ROLE_PERMISSIONS[membership.roleTemplate]],
  };
}

/** Public client config for the static dashboard's Google sign-in button. */
async function publicConfigHandler(ctx: Ctx) {
  return {
    developerEmail: ctx.deps.config.DEVELOPER_GOOGLE_EMAIL,
    firebaseWeb: {
      apiKey: ctx.deps.config.FIREBASE_WEB_API_KEY,
      authDomain: ctx.deps.config.FIREBASE_WEB_AUTH_DOMAIN,
      appId: ctx.deps.config.FIREBASE_WEB_APP_ID,
    },
  };
}

async function me(ctx: Ctx) {
  const m = ctx.membership;
  // Active admins get their role's permissions; mfa_pending gets none until the
  // second factor is completed. (Previously the condition was inverted, so an
  // active admin received no permission list at all.)
  const permissions =
    m.status === "active" ? [...ROLE_PERMISSIONS[m.roleTemplate]] : [];
  return {
    uid: m.uid,
    roleTemplate: m.roleTemplate,
    status: m.status,
    permissions,
  };
}

async function createInvitationHandler(ctx: Ctx) {
  const body = parse(z.object({ email: nonEmpty(320), roleTemplate: roleEnum }), ctx.body);
  await guardSensitive(ctx, "invite.create");
  const proof = stepUpProof(ctx, "invite.create", `invite.create:${body.roleTemplate}`);
  return createInvitation(
    ctx.deps.store,
    { email: body.email, roleTemplate: body.roleTemplate, createdByUid: ctx.identity.uid, ttlMs: 7 * 24 * HOUR_MS },
    ctx.deps.crypto,
    ctx.requestId,
    proof,
  );
}
async function revokeInvitationHandler(ctx: Ctx) {
  const id = ctx.params["invitationId"]!;
  await guardSensitive(ctx, "invite.revoke");
  const proof = stepUpProof(ctx, "invite.revoke", `invitation:${id}`);
  await revokeInvitation(ctx.deps.store, id, ctx.identity, ctx.requestId, proof);
  return undefined;
}
async function resendInvitationHandler(ctx: Ctx) {
  const id = ctx.params["invitationId"]!;
  await guardSensitive(ctx, "invite.resend");
  const proof = stepUpProof(ctx, "invite.resend", `invitation:${id}`);
  await resendInvitation(ctx.deps.store, id, ctx.identity, ctx.requestId, proof);
  return { invitationId: id, deliveryStatus: "queued" };
}
async function acceptInvitationHandler(ctx: Ctx) {
  const body = parse(z.object({ invitationId: safeId(64) }), ctx.body);
  await guardSensitive(ctx, "invite.accept");
  return acceptInvitation(ctx.deps.store, body.invitationId, ctx.identity, {
    ...ctx.deps.crypto,
    roleRequiresTotp: (r) => r === "owner" || r === "technical_admin",
  }, ctx.requestId);
}
async function mfaCompleteHandler(ctx: Ctx) {
  return completeMfa(ctx.deps.store, ctx.identity, { userReader: ctx.deps.userReader, windowMs: ctx.deps.config.STEP_UP_WINDOW_MINUTES * 60_000 }, ctx.requestId);
}
async function stepUpIssueHandler(ctx: Ctx) {
  const body = parse(z.object({ operation: z.enum(SENSITIVE_OPERATIONS), target: nonEmpty(128) }), ctx.body);
  await guardSensitive(ctx, "stepup.issue");
  return issueChallenge(ctx.deps.store, ctx.identity, body.operation as SensitiveOperation, body.target, { windowMs: ctx.deps.config.STEP_UP_WINDOW_MINUTES * 60_000 });
}
async function listInvitationsHandler(ctx: Ctx) {
  return listInvitations(ctx.deps.store, ctx.deps.crypto);
}
async function revokeSessionsHandler(ctx: Ctx) {
  const adminId = ctx.params["adminId"]!;
  // The target must be an existing admin: previously any arbitrary UID was
  // accepted and queued for revocation.
  const targetMembership = await ctx.deps.store.get(`admin_memberships/${adminId}`);
  if (!targetMembership) throw notFound();
  const target = `admin:${adminId}`;
  await guardSensitive(ctx, "admin.revoke_sessions");
  const proof = stepUpProof(ctx, "admin.revoke_sessions", target);
  const jobId = randomUUID();
  const now = new Date();
  await ctx.deps.store.runTransaction(async (tx) => {
    // Consume the step-up challenge inside the SAME transaction that queues the
    // command (atomic: no mutation without a valid, single-use challenge).
    await consumeChallengeInTransaction(tx, proof.challengeId, ctx.identity, proof.operation, proof.target);
    tx.set(`admin_action_outbox/${jobId}`, {
      jobId,
      commandType: "revoke_refresh_tokens",
      targetUid: adminId,
      actorUid: ctx.identity.uid,
      requestId: ctx.requestId,
      idempotencyKey: jobId,
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: now.toISOString(),
      leaseUntil: null,
      createdAt: now.toISOString(),
      completedAt: null,
      lastError: null,
    });
  });
  await writeAudit(ctx.deps.store, { actorUid: ctx.identity.uid, action: "admin.revoke_sessions.queued", targetType: "admin", targetId: adminId, requestId: ctx.requestId });
  // 202 Accepted: revocation is queued, not yet completed.
  return respondWith(202, { jobId, status: "accepted" });
}
async function listDevicesHandler(ctx: Ctx) {
  return listDevices(ctx.deps.store);
}

async function listAdminsHandler(ctx: Ctx) {
  return listAdmins(ctx.deps.store);
}

async function registerDeviceHandler(ctx: Ctx) {
  const body = parse(z.object({ deviceId: safeId(128), fcmToken: nonEmpty(512) }), ctx.body);
  return registerDevice(ctx.deps.store, ctx.identity, body.deviceId, body.fcmToken);
}
async function refreshDeviceHandler(ctx: Ctx) {
  const body = parse(z.object({ fcmToken: nonEmpty(512) }), ctx.body);
  await refreshDevice(ctx.deps.store, ctx.identity, ctx.params["deviceId"]!, body.fcmToken);
  return undefined;
}
async function removeDeviceHandler(ctx: Ctx) {
  await removeDevice(ctx.deps.store, ctx.identity, ctx.params["deviceId"]!);
  return undefined;
}

function stepUpProof(ctx: Ctx, operation: SensitiveOperation, target: string) {
  const h = ctx.headers["x-step-up-challenge"];
  const challengeId = Array.isArray(h) ? h[0] : h;
  if (!challengeId) throw badRequest("X-Step-Up-Challenge required");
  // The id is interpolated into a Firestore document path: only the UUIDs
  // the server issues are accepted (no slashes, no '.', no empty value).
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(challengeId)) {
    throw badRequest("X-Step-Up-Challenge is not a valid challenge id");
  }
  return { challengeId, operation, target };
}

const releaseBody = z.object({
  latestVersionCode: z.number().int().min(1).max(1_000_000),
  latestVersionName: nonEmpty(40),
  minSupportedVersionCode: z.number().int().min(0).max(1_000_000),
  apkUrl: z.string().url().max(500),
  storeUrl: z.string().url().max(500).optional(),
  titleAr: nonEmpty(120).optional(),
  messageAr: nonEmpty(600).optional(),
  force: z.boolean().optional(),
  // When true, publishing also broadcasts an update announcement
  // (in-app inbox record + FCM topic push).
  announce: z.boolean().optional(),
  announceTitle: nonEmpty(120).optional(),
  announceBody: nonEmpty(600).optional(),
});

async function publicReleaseHandler(ctx: Ctx) {
  const release = await getRelease(ctx.deps.store, ctx.params["platform"]!);
  // 404, not 200 null: "no release" is a state the app already handles (it
  // treats any non-2xx as "no update"), and a null body is not a contract.
  if (!release) throw notFound("No release published");
  return release;
}

async function adminReleaseHandler(ctx: Ctx) {
  // Matches the OpenAPI ReleaseRecord contract (platform, updatedBy,
  // timestamps): the dashboard needs the full record, the app must not see it.
  return getReleaseRecord(ctx.deps.store, ctx.params["platform"]!);
}

async function updateReleaseHandler(ctx: Ctx) {
  const platform = ctx.params["platform"]!;
  const body = parse(releaseBody, ctx.body);
  // Publishing requires release.write; broadcasting the announcement is a
  // separate permission (notifications.send). Check before mutating so a
  // denied announce never leaves a half-applied update.
  if (body.announce && !roleHasPermission(ctx.membership.roleTemplate, "notifications.send")) {
    throw forbiddenPermission("announce requires notifications.send");
  }
  const release = await updateRelease(
    ctx.deps.store,
    ctx.identity,
    platform,
    body,
    ctx.requestId,
    (ctx.deps.config.RELEASE_APK_HOSTS ?? "").split(","),
  );
  if (body.announce) {
    await sendNotification(ctx.deps.store, ctx.deps.pushSender, {
      title: body.announceTitle ?? body.titleAr ?? "تحديث جديد للتطبيق",
      body:
        body.announceBody ??
        body.messageAr ??
        `الإصدار ${release.latestVersionName} متوفر الآن`,
      kind: "release",
      route: "releases",
    });
    await writeAudit(ctx.deps.store, {
      actorUid: ctx.identity.uid,
      action: "release.announced",
      targetType: "release",
      targetId: platform,
      requestId: ctx.requestId,
    });
  }
  return release;
}

// ── Update lifecycle events (anonymous) + retraction ───────────────────

const releaseEventBody = z
  .object({
    versionCode: z.number().int().min(1).max(1_000_000),
    type: z.enum(RELEASE_EVENT_TYPES),
    // Free-form origin tag (dialog, store, settings…), bounded and
    // path-safe even though it is only stored, never used as a path.
    source: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[A-Za-z0-9_.-]+$/)
      .optional(),
    // Client-generated install id. It is hashed with RELEASE_EVENT_SALT and
    // only the hash is stored; the raw value never reaches Firestore/logs.
    installId: z
      .string()
      .trim()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/, "invalid install id characters")
      .optional(),
  })
  .strict();

/** Client IP for per-IP abuse limits: platform headers first, then XFF. */
function clientIp(headers: Record<string, string | string[] | undefined>): string {
  const raw =
    headers["x-real-ip"] ??
    headers["x-vercel-forwarded-for"] ??
    headers["cf-connecting-ip"] ??
    headers["x-forwarded-for"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return (value ?? "unknown").split(",")[0]!.trim() || "unknown";
}

async function releaseEventHandler(ctx: Ctx) {
  const platform = ctx.params["platform"]!;
  // Same platform allow-list as GET /releases/{platform}: no arbitrary ids
  // are ever written into event records.
  if (!isReleasePlatform(platform)) throw badRequest("Unsupported platform");
  const body = parse(releaseEventBody, ctx.body);
  // Public route (no user identity): rate limit per client IP. The IP is
  // hashed before it becomes part of a Firestore document path, so a
  // header value can never inject path segments.
  const ipHash = createHash("sha256").update(clientIp(ctx.headers)).digest("hex").slice(0, 32);
  try {
    await rateConsume(
      ctx.deps.store,
      rateKey(["release_event", ipHash]),
      ctx.deps.config.RATE_LIMIT_RELEASE_EVENTS_PER_HOUR,
      HOUR_MS,
    );
  } catch (err) {
    // Telemetry is best-effort and the endpoint always answers 202: an
    // over-quota event is dropped without being stored, never surfaced as a
    // 429 the app would have to handle. Infrastructure failures still 503.
    if (err instanceof AppError && err.code === "rate_limited") {
      return respondWith(202, { accepted: true });
    }
    throw err;
  }
  const deviceHash = body.installId
    ? hashInstallId(ctx.deps.config.RELEASE_EVENT_SALT, body.installId)
    : null;
  await recordReleaseEvent(ctx.deps.store, { platform, input: body, deviceHash });
  // Always 202 for an accepted (or deduped) event: the client never learns
  // whether it was counted, so the endpoint cannot be used as an oracle.
  return respondWith(202, { accepted: true });
}

async function withdrawReleaseHandler(ctx: Ctx) {
  return withdrawRelease(
    ctx.deps.store,
    ctx.identity,
    ctx.params["platform"]!,
    ctx.requestId,
  );
}

async function unpublishReleaseHandler(ctx: Ctx) {
  return unpublishRelease(
    ctx.deps.store,
    ctx.identity,
    ctx.params["platform"]!,
    ctx.requestId,
  );
}

async function releaseStatsHandler(ctx: Ctx) {
  const platform = ctx.params["platform"]!;
  if (!isReleasePlatform(platform)) throw badRequest("Unsupported platform");
  const release = await getReleaseRecord(ctx.deps.store, platform);
  return aggregateReleaseEvents(
    ctx.deps.store,
    platform,
    release?.latestVersionCode ?? null,
  );
}

async function releaseHistoryHandler(ctx: Ctx) {
  const platform = ctx.params["platform"]!;
  const q = parse(
    z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }),
    queryOf(ctx),
  );
  return listReleaseHistory(ctx.deps.store, platform, q.limit ?? 50);
}

// ── Notification center + user devices ──────────────────────────────────

const deviceBody = z.object({
  token: z.string().min(16).max(512),
  platform: z.enum(["android"]).default("android"),
});

async function registerMyDeviceHandler(ctx: Ctx) {
  const body = parse(deviceBody, ctx.body);
  const device = await registerUserDevice(
    ctx.deps.store,
    ctx.identity.uid,
    body.token,
    body.platform,
    ctx.deps.pushSender,
  );
  return { deviceId: device.deviceId, registered: true };
}

async function unregisterMyDeviceHandler(ctx: Ctx) {
  const body = parse(deviceBody, ctx.body);
  await unregisterUserDevice(
    ctx.deps.store,
    ctx.identity.uid,
    body.token,
    ctx.deps.pushSender,
  );
  return undefined;
}

async function myNotificationsHandler(ctx: Ctx) {
  const q = parse(
    z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }),
    queryOf(ctx),
  );
  const notifications = await listMyNotifications(
    ctx.deps.store,
    ctx.identity.uid,
    q.limit ?? 50,
  );
  return { notifications, count: notifications.length };
}

async function markMineReadHandler(ctx: Ctx) {
  await markNotificationRead(
    ctx.deps.store,
    ctx.identity.uid,
    ctx.params["notificationId"]!,
  );
  return undefined;
}

async function markAllMineReadHandler(ctx: Ctx) {
  const marked = await markAllNotificationsRead(ctx.deps.store, ctx.identity.uid);
  return { marked };
}

const sendNotificationBody = z.object({
  title: nonEmpty(120),
  body: nonEmpty(600),
  kind: z.enum(NOTIFICATION_KINDS).optional(),
  route: z.enum(NOTIFICATION_ROUTES).optional(),
  targetUid: nonEmpty(128).optional(),
  feedbackId: nonEmpty(128).optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

async function adminSendNotificationHandler(ctx: Ctx) {
  const body = parse(sendNotificationBody, ctx.body);
  await guardSensitive(ctx, "notifications.send");
  const { notification, pushed } = await sendNotification(
    ctx.deps.store,
    ctx.deps.pushSender,
    body,
  );
  await writeAudit(ctx.deps.store, {
    actorUid: ctx.identity.uid,
    action: "notifications.send",
    targetType: "notification",
    targetId: notification.notificationId,
    requestId: ctx.requestId,
    changeSummary: notification.targetUid ? "user" : "broadcast",
  });
  return respondWith(202, { notificationId: notification.notificationId, pushed });
}

async function adminNotificationsHandler(ctx: Ctx) {
  const q = parse(
    z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }),
    queryOf(ctx),
  );
  return listAdminNotifications(ctx.deps.store, q.limit ?? 50);
}

function queryOf(ctx: Ctx): Record<string, string> {
  const url = ctx.req.url ?? "/";
  const i = url.indexOf("?");
  if (i < 0) return {};
  return Object.fromEntries(new URLSearchParams(url.slice(i + 1)));
}

const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: nonEmpty(40).optional(),
  status: z.enum(FEEDBACK_STATUSES).optional(),
});

const adminPageQuery = pageQuery.extend({
  category: nonEmpty(40).optional(),
  referenceId: nonEmpty(40).optional(),
  appVersion: nonEmpty(40).optional(),
});

const adminFeedbackPatch = z
  .object({
    status: z.enum(FEEDBACK_STATUSES).optional(),
    priority: z.enum(FEEDBACK_PRIORITIES).optional(),
    response: nonEmpty(2000).optional(),
    internalNote: nonEmpty(2000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "empty patch" });

async function myFeedbackHandler(ctx: Ctx) {
  return listMyFeedback(
    ctx.deps.store,
    ctx.identity,
    parse(pageQuery, queryOf(ctx)),
  );
}

async function myFeedbackDetailHandler(ctx: Ctx) {
  return getMyFeedback(
    ctx.deps.store,
    ctx.identity,
    ctx.params["feedbackId"]!,
  );
}

function canReadInternalNotes(ctx: Ctx): boolean {
  return roleHasPermission(
    ctx.membership.roleTemplate,
    "feedback.internal_note.read",
  );
}

/// Internal notes are a separate permission from reading a report: an
/// auditor may triage-read feedback but must never see the team's notes.
function withoutInternalNotes<T extends { internalNotes: unknown[] }>(
  ctx: Ctx,
  record: T,
): T {
  if (canReadInternalNotes(ctx)) return record;
  return { ...record, internalNotes: [] };
}

async function adminFeedbackListHandler(ctx: Ctx) {
  const rows = await listAdminFeedback(
    ctx.deps.store,
    parse(adminPageQuery, queryOf(ctx)),
  );
  return rows.map((row) => withoutInternalNotes(ctx, row));
}

async function adminFeedbackDetailHandler(ctx: Ctx) {
  return withoutInternalNotes(
    ctx,
    await getAdminFeedback(ctx.deps.store, ctx.params["feedbackId"]!),
  );
}

async function adminFeedbackPatchHandler(ctx: Ctx) {
  const body = parse(adminFeedbackPatch, ctx.body);
  const role = ctx.membership.roleTemplate;
  // The route guards feedback.status; each field has its own permission.
  if (body.response && !roleHasPermission(role, "feedback.reply")) {
    throw forbiddenPermission();
  }
  if (body.priority && !roleHasPermission(role, "feedback.priority")) {
    throw forbiddenPermission();
  }
  if (
    body.internalNote &&
    !roleHasPermission(role, "feedback.internal_note.write")
  ) {
    throw forbiddenPermission();
  }
  const updated = await updateAdminFeedback(
    ctx.deps.store,
    ctx.identity,
    ctx.params["feedbackId"]!,
    body,
    ctx.requestId,
  );
  // A developer reply wakes the user up: durable inbox record + FCM push.
  // Best-effort: sendNotification never throws for push failures.
  if (body.response) {
    await sendNotification(ctx.deps.store, ctx.deps.pushSender, {
      title: "رد جديد من المطوّر",
      body: body.response.slice(0, 140),
      kind: "reply",
      route: "chat",
      targetUid: updated.uid,
      feedbackId: updated.feedbackId,
    });
  }
  // The patch response carries the whole record: keep the same note gate as
  // list/detail (a role may change status without reading team notes).
  return withoutInternalNotes(ctx, updated);
}

async function dashboardStatsHandler(ctx: Ctx) {
  // Counts from the newest ≤100 reports per status (MVP scale); `capped`
  // flags when a bucket hit the cap so the UI can say numbers are partial.
  const perStatus = await Promise.all(
    FEEDBACK_STATUSES.map(async (status) => ({
      status,
      rows: await listAdminFeedback(ctx.deps.store, { status, limit: 100 }),
    })),
  );
  const byStatus: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  const seen = new Set<string>();
  let unanswered = 0;
  let capped = false;
  for (const { status, rows } of perStatus) {
    byStatus[status] = rows.length;
    if (rows.length >= 100) capped = true;
    for (const r of rows) {
      if (seen.has(r.feedbackId)) continue;
      seen.add(r.feedbackId);
      byCategory[r.category] = (byCategory[r.category] ?? 0) + 1;
      if ((r.responses ?? []).length === 0 && r.status !== "resolved") {
        unanswered++;
      }
    }
  }
  return { total: seen.size, byStatus, byCategory, unanswered, capped };
}

/**
 * Developer overview for the static dashboard: feedback aggregates,
 * release state, device/invitation/outbox counts, system config health,
 * and deep links into Firebase Console (Crashlytics/Analytics expose no
 * Admin-SDK read API, so the console remains their home — links only).
 */
async function overviewHandler(ctx: Ctx) {
  const feedback = await dashboardStatsHandler(ctx);
  const [adminDevices, userDeviceRows, notificationRows, invitations, emailPending, adminPending] =
    await Promise.all([
      listDevices(ctx.deps.store).catch(() => []),
      ctx.deps.store.query("user_devices", { limit: 500 }).catch(() => []),
      ctx.deps.store
        .query("notifications", { order: ["createdAt", "desc"], limit: 500 })
        .catch(() => []),
      listInvitations(ctx.deps.store, ctx.deps.crypto).catch(() => []),
      ctx.deps.store
        .query("email_outbox", { where: [["status", "==", "pending"]], limit: 500 })
        .catch(() => []),
      ctx.deps.store
        .query("admin_action_outbox", { where: [["status", "==", "pending"]], limit: 500 })
        .catch(() => []),
    ]);
  let release: unknown = null;
  try {
    release = await getRelease(ctx.deps.store, "android");
  } catch {
    release = null;
  }
  const project = ctx.deps.config.FIREBASE_PROJECT_ID;
  const lastNotification = (notificationRows as Array<Record<string, unknown>>)[0];
  return {
    feedback,
    release,
    counts: {
      adminDevices: (adminDevices as unknown[]).length,
      userDevices: {
        count: (userDeviceRows as unknown[]).length,
        capped: (userDeviceRows as unknown[]).length >= 500,
      },
      notificationsSent: {
        count: (notificationRows as unknown[]).length,
        last: lastNotification
          ? {
              title: lastNotification["title"] ?? null,
              kind: lastNotification["kind"] ?? null,
              createdAt: lastNotification["createdAt"] ?? null,
            }
          : null,
      },
      invitations: {
        total: invitations.length,
        pending: invitations.filter((i) => i.status === "pending").length,
      },
      outboxPending: {
        email: (emailPending as unknown[]).length,
        adminAction: (adminPending as unknown[]).length,
      },
    },
    system: {
      missingConfig: configIssuePaths(),
      appCheckMode: ctx.deps.config.APPCHECK_MODE,
    },
    consoleLinks: {
      crashlytics: `https://console.firebase.google.com/project/${project}/crashlytics`,
      analytics: `https://console.firebase.google.com/project/${project}/analytics`,
      performance:
        `https://console.firebase.google.com/project/${project}/performance`,
    },
  };
}

// ── Remote Config: live app feature flags (no release needed) ──────────

const configUpdateBody = z.object({
  // Bounded in the service: key charset/length, value length, per-key type
  // (booleans exactly "true"/"false", min version a non-negative integer).
  parameters: z.record(z.string(), z.string()),
});

async function getConfigHandler(ctx: Ctx) {
  if (!ctx.deps.remoteConfig) throw serviceUnavailable("Remote Config is not configured");
  return readRemoteConfig(ctx.deps.remoteConfig);
}

async function updateConfigHandler(ctx: Ctx) {
  if (!ctx.deps.remoteConfig) throw serviceUnavailable("Remote Config is not configured");
  const body = parse(configUpdateBody, ctx.body);
  return updateRemoteConfig(
    ctx.deps.remoteConfig,
    ctx.deps.store,
    ctx.identity,
    body.parameters,
    ctx.requestId,
  );
}

async function submitFeedbackHandler(ctx: Ctx) {
  const h = ctx.headers["idempotency-key"];
  const key = Array.isArray(h) ? h[0] : h;
  // The key becomes part of a Firestore document path: allow only a safe
  // alphabet so it can never inject path segments.
  if (!key || !/^[A-Za-z0-9_-]{8,64}$/.test(key)) {
    throw badRequest(
      "Idempotency-Key header required (8-64 chars: A-Z a-z 0-9 _ -)",
    );
  }
  // Per-UID daily quota (configurable); 429 on excess, 503 if the store is down.
  await rateConsume(
    ctx.deps.store,
    rateKey(["feedback", ctx.identity.uid]),
    ctx.deps.config.RATE_LIMIT_FEEDBACK_PER_DAY,
    24 * HOUR_MS,
  );
  const result = await submitFeedback(ctx.deps.store, ctx.identity, ctx.body, ctx.requestId, {
    idempotencyKey: key,
    ttlMs: 24 * HOUR_MS,
    onAccepted: async (record, attachments) => {
      const cfg = telegramConfig(ctx.deps.config);
      if (!cfg) return;
      await notifyFeedbackTelegram(cfg, record, attachments);
    },
  });
  // A replayed idempotent request did not change anything: it must not add a
  // second audit entry for the same submission.
  if (result.status !== "replayed") {
    await auditFeedback(
      ctx.deps.store,
      ctx.identity,
      result.feedbackId,
      ctx.requestId,
    );
  }
  return respondWith(202, result);
}


// ── Chat with the developer ────────────────────────────────────────────────
// One conversation per Firebase uid. The app and the site both sign in
// anonymously, so both use these same four routes; the console uses the
// /admin/threads ones. Text only is enforced here, not in the clients.

const threadMessageBody = z.object({
  text: z.string().min(1).max(4000),
  clientId: safeId(64),
  surface: z.enum(["app", "web"]).optional(),
});

const threadQuery = z.object({
  after: nonEmpty(40).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const threadListQuery = z.object({
  cursor: nonEmpty(40).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.enum(["open", "closed", "blocked"]).optional(),
});

const threadStatusBody = z.object({ status: z.enum(["open", "closed", "blocked"]) });

function assertJsonText(ctx: Ctx): void {
  if (isMultipart(ctx.headers["content-type"])) {
    throw new AppError("unsupported_media", "Only JSON text messages are accepted");
  }
}

async function threadSendHandler(ctx: Ctx) {
  assertJsonText(ctx);
  const body = parse(threadMessageBody, ctx.body);
  const text = sanitizeText(body.text);
  assertTextOnly(text);
  const ipHash = createHash("sha256")
    .update(clientIp(ctx.headers))
    .digest("hex")
    .slice(0, 32);
  await rateConsume(
    ctx.deps.store,
    rateKey(["thread", ctx.identity.uid]),
    ctx.deps.config.RATE_LIMIT_THREAD_PER_HOUR,
    HOUR_MS,
  );
  await rateConsume(
    ctx.deps.store,
    rateKey(["thread_day", ctx.identity.uid]),
    ctx.deps.config.RATE_LIMIT_THREAD_PER_DAY,
    24 * HOUR_MS,
  );
  await rateConsume(
    ctx.deps.store,
    rateKey(["thread_ip", ipHash]),
    ctx.deps.config.RATE_LIMIT_THREAD_IP_PER_HOUR,
    HOUR_MS,
  );
  const result = await appendThreadMessage(
    ctx.deps.store,
    ctx.identity.uid,
    "user",
    text,
    body.clientId,
    body.surface ?? "app",
  );
  return { thread: result.thread, message: result.message, created: result.created };
}

async function threadGetHandler(ctx: Ctx) {
  const q = parse(threadQuery, queryOf(ctx));
  const thread = await getThread(ctx.deps.store, ctx.identity.uid);
  const messages = thread
    ? await listThreadMessages(ctx.deps.store, ctx.identity.uid, q.after, q.limit ?? 50)
    : [];
  return {
    thread: thread ?? null,
    messages,
    unread: thread?.unreadForUser ?? 0,
  };
}

async function threadReadHandler(ctx: Ctx) {
  const thread = await getThread(ctx.deps.store, ctx.identity.uid);
  if (!thread) return { thread: null, unread: 0 };
  const next = await markThreadRead(ctx.deps.store, ctx.identity.uid, "user");
  return { thread: next, unread: 0 };
}

async function threadDeleteHandler(ctx: Ctx) {
  await deleteThread(ctx.deps.store, ctx.identity.uid);
  await writeAudit(ctx.deps.store, {
    actorUid: ctx.identity.uid,
    action: "chat.delete",
    targetType: "thread",
    targetId: ctx.identity.uid,
    requestId: ctx.requestId,
    changeSummary: "user deleted their conversation",
  });
  return respondWith(204, undefined);
}

async function adminThreadsHandler(ctx: Ctx) {
  const q = parse(threadListQuery, queryOf(ctx));
  const result = await listThreads(ctx.deps.store, {
    cursor: q.cursor,
    limit: q.limit ?? 50,
    status: q.status,
  });
  return result;
}

async function adminThreadStatsHandler(ctx: Ctx) {
  return threadStats(ctx.deps.store);
}

async function adminThreadHandler(ctx: Ctx) {
  const uid = ctx.params["uid"]!;
  const q = parse(threadQuery, queryOf(ctx));
  const thread = await getThread(ctx.deps.store, uid);
  if (!thread) throw notFound("Thread not found");
  const messages = await listThreadMessages(ctx.deps.store, uid, q.after, q.limit ?? 50);
  return { thread, messages };
}

async function adminThreadReplyHandler(ctx: Ctx) {
  assertJsonText(ctx);
  const uid = ctx.params["uid"]!;
  const body = parse(threadMessageBody, ctx.body);
  const text = sanitizeText(body.text);
  assertTextOnly(text);
  const result = await appendThreadMessage(
    ctx.deps.store,
    uid,
    "dev",
    text,
    body.clientId,
    "app",
  );
  if (result.created) {
    // One push per reply, to that user's devices only. A failed push must not
    // fail the reply: the message is already stored and the app polls.
    await sendNotification(ctx.deps.store, ctx.deps.pushSender, {
      title: "رسالة من مطوّر الفُرقان",
      body: text.replace(/\s+/g, " ").slice(0, 120),
      kind: "chat_reply",
      route: "chat",
      targetUid: uid,
    }).catch(() => undefined);
  }
  return { thread: result.thread, message: result.message, created: result.created };
}

async function adminThreadReadHandler(ctx: Ctx) {
  const uid = ctx.params["uid"]!;
  const next = await markThreadRead(ctx.deps.store, uid, "dev");
  return { thread: next };
}

async function adminThreadStatusHandler(ctx: Ctx) {
  const uid = ctx.params["uid"]!;
  const body = parse(threadStatusBody, ctx.body);
  return setThreadStatus(ctx.deps.store, ctx.identity, uid, body.status, ctx.requestId);
}

export function buildRoutes(): Route[] {
  return [
    { method: "POST", pattern: "/admin/auth/google", policy: "authenticated", handler: googleAuthHandler },
    { method: "GET", pattern: "/admin/me", policy: "active_admin_or_mfa_pending", permission: "admin.profile.read", handler: me },
    { method: "POST", pattern: "/admin/mfa/complete", policy: "mfa_pending", handler: mfaCompleteHandler },
    { method: "POST", pattern: "/admin/step-up/challenges", policy: "active_admin", handler: stepUpIssueHandler },
    { method: "GET", pattern: "/admin/invitations", policy: "active_admin", permission: "admins.manage", handler: listInvitationsHandler },
    { method: "POST", pattern: "/admin/invitations", policy: "active_admin", permission: "admins.manage", handler: createInvitationHandler },
    { method: "POST", pattern: "/admin/invitations/accept", policy: "authenticated_invited", handler: acceptInvitationHandler },
    { method: "POST", pattern: "/admin/invitations/{invitationId}/revoke", policy: "active_admin", permission: "admins.manage", handler: revokeInvitationHandler },
    { method: "POST", pattern: "/admin/invitations/{invitationId}/resend", policy: "active_admin", permission: "admins.manage", handler: resendInvitationHandler },
    { method: "POST", pattern: "/admin/admins/{adminId}/revoke-sessions", policy: "active_admin", permission: "admins.revoke", handler: revokeSessionsHandler },
    { method: "GET", pattern: "/admin/devices", policy: "active_admin", permission: "devices.read", handler: listDevicesHandler },
    { method: "POST", pattern: "/admin/devices", policy: "active_admin", handler: registerDeviceHandler },
    { method: "PATCH", pattern: "/admin/devices/{deviceId}", policy: "active_admin", handler: refreshDeviceHandler },
    { method: "DELETE", pattern: "/admin/devices/{deviceId}", policy: "active_admin", handler: removeDeviceHandler },
    { method: "GET", pattern: "/admin/releases/{platform}", policy: "active_admin", permission: "release.read", handler: adminReleaseHandler },
    // Retraction keeps the record but clears force + minSupportedVersionCode.
    { method: "POST", pattern: "/admin/releases/{platform}/withdraw", policy: "active_admin", permission: "release.write", handler: withdrawReleaseHandler },
    { method: "POST", pattern: "/admin/releases/{platform}/unpublish", policy: "active_admin", permission: "release.write", handler: unpublishReleaseHandler },
    // Chat with the developer: the console side. "stats" is registered before
    // the {uid} route so it is never read as a uid.
    { method: "GET", pattern: "/admin/threads/stats", policy: "active_admin", permission: "chat.read", handler: adminThreadStatsHandler },
    { method: "GET", pattern: "/admin/threads", policy: "active_admin", permission: "chat.read", handler: adminThreadsHandler },
    { method: "GET", pattern: "/admin/threads/{uid}", policy: "active_admin", permission: "chat.read", handler: adminThreadHandler },
    { method: "POST", pattern: "/admin/threads/{uid}/messages", policy: "active_admin", permission: "chat.write", handler: adminThreadReplyHandler },
    { method: "POST", pattern: "/admin/threads/{uid}/read", policy: "active_admin", permission: "chat.read", handler: adminThreadReadHandler },
    { method: "PATCH", pattern: "/admin/threads/{uid}", policy: "active_admin", permission: "chat.write", handler: adminThreadStatusHandler },
    { method: "GET", pattern: "/admin/feedback", policy: "active_admin", permission: "feedback.read", handler: adminFeedbackListHandler },
    { method: "GET", pattern: "/admin/admins", policy: "active_admin", permission: "admins.read", handler: listAdminsHandler },
    { method: "GET", pattern: "/admin/feedback/{feedbackId}", policy: "active_admin", permission: "feedback.read", handler: adminFeedbackDetailHandler },
    { method: "PATCH", pattern: "/admin/feedback/{feedbackId}", policy: "active_admin", permission: "feedback.status", handler: adminFeedbackPatchHandler },
    // Static dashboard (public/admin.html) via developer Bearer session.
    { method: "GET", pattern: "/admin-panel/stats", policy: "dashboard_token", permission: "dashboard.read", handler: dashboardStatsHandler },
    { method: "GET", pattern: "/admin-panel/overview", policy: "dashboard_token", permission: "dashboard.read", handler: overviewHandler },
    // Update lifecycle counts + change history for the updates tab.
    { method: "GET", pattern: "/admin-panel/releases/{platform}/stats", policy: "dashboard_token", permission: "release.read", handler: releaseStatsHandler },
    { method: "GET", pattern: "/admin-panel/releases/{platform}/history", policy: "dashboard_token", permission: "release.read", handler: releaseHistoryHandler },
    // Notification center list (send form stays on notifications/send).
    { method: "GET", pattern: "/admin-panel/notifications", policy: "dashboard_token", permission: "notifications.read", handler: adminNotificationsHandler },
    { method: "GET", pattern: "/admin-panel/config", policy: "dashboard_token", permission: "config.read", handler: getConfigHandler },
    { method: "PUT", pattern: "/admin-panel/config", policy: "dashboard_token", permission: "config.update", handler: updateConfigHandler },
    { method: "GET", pattern: "/admin-panel/feedback", policy: "dashboard_token", permission: "feedback.read", handler: adminFeedbackListHandler },
    { method: "GET", pattern: "/admin-panel/feedback/{feedbackId}", policy: "dashboard_token", permission: "feedback.read", handler: adminFeedbackDetailHandler },
    { method: "PATCH", pattern: "/admin-panel/feedback/{feedbackId}", policy: "dashboard_token", permission: "feedback.status", handler: adminFeedbackPatchHandler },
    { method: "PUT", pattern: "/admin/releases/{platform}", policy: "active_admin", permission: "release.write", handler: updateReleaseHandler },
    { method: "POST", pattern: "/admin/notifications/send", policy: "active_admin", permission: "notifications.send", handler: adminSendNotificationHandler },
    // Static dashboard can also broadcast announcements with its token.
    { method: "POST", pattern: "/admin-panel/notifications/send", policy: "dashboard_token", permission: "notifications.send", handler: adminSendNotificationHandler },
  ];
}

export function makeHandler(deps: Deps) {
  return createRouter(buildRoutes(), deps);
}

// Public/user routes: the update check and health probe need no identity,
// feedback needs a verified user identity.
export function buildFeedbackRoutes(): Route[] {
  return [
    {
      method: "GET",
      pattern: "/health",
      policy: "public",
      handler: async () => ({
        status: "ok",
        service: "alfurkan-backend",
        time: new Date().toISOString(),
      }),
    },
    { method: "POST", pattern: "/feedback", policy: "authenticated", handler: submitFeedbackHandler },
    { method: "GET", pattern: "/feedback/mine", policy: "authenticated", handler: myFeedbackHandler },
    { method: "GET", pattern: "/feedback/mine/{feedbackId}", policy: "authenticated", handler: myFeedbackDetailHandler },
    { method: "GET", pattern: "/releases/{platform}", policy: "public", handler: publicReleaseHandler },
    // Anonymous lifecycle telemetry (shown/tapped/dismissed/installed).
    { method: "POST", pattern: "/releases/{platform}/events", policy: "public", handler: releaseEventHandler },
    { method: "GET", pattern: "/admin-panel/public-config", policy: "public", handler: publicConfigHandler },
    // Notification center + FCM device registration (same verified session
    // as feedback; anonymous accounts are first-class users here).
    { method: "POST", pattern: "/me/thread/messages", policy: "authenticated", handler: threadSendHandler },
    { method: "GET", pattern: "/me/thread", policy: "authenticated", handler: threadGetHandler },
    { method: "POST", pattern: "/me/thread/read", policy: "authenticated", handler: threadReadHandler },
    { method: "DELETE", pattern: "/me/thread", policy: "authenticated", handler: threadDeleteHandler },
    { method: "POST", pattern: "/me/devices", policy: "authenticated", handler: registerMyDeviceHandler },
    { method: "POST", pattern: "/me/devices/unregister", policy: "authenticated", handler: unregisterMyDeviceHandler },
    { method: "GET", pattern: "/me/notifications", policy: "authenticated", handler: myNotificationsHandler },
    { method: "POST", pattern: "/me/notifications/read-all", policy: "authenticated", handler: markAllMineReadHandler },
    { method: "POST", pattern: "/me/notifications/{notificationId}/read", policy: "authenticated", handler: markMineReadHandler },
  ];
}

// Combined router used by the Vercel entry: public + admin routes together.
export function makeAppHandler(deps: Deps) {
  return createRouter([...buildFeedbackRoutes(), ...buildRoutes()], deps);
}