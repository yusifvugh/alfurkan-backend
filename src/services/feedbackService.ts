import { randomUUID } from "node:crypto";
import { z } from "zod";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { hashRequest, idemPath } from "./idempotencyService.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { writeAudit } from "./auditService.js";

export const FEEDBACK_STATUSES = [
  "received",
  "under_review",
  "investigating",
  "in_progress",
  "waiting_for_info",
  "resolved",
  "cannot_reproduce",
  "declined",
] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export const FEEDBACK_PRIORITIES = ["critical", "high", "medium", "low"] as const;
export type FeedbackPriority = (typeof FEEDBACK_PRIORITIES)[number];

export const FEEDBACK_CATEGORIES = [
  "reader",
  "library",
  "prayer",
  "audio",
  "design",
  "other",
  "general",
  "quran_content",
  "performance",
  "offline",
  "sync",
] as const;

const feedbackInputSchema = z.object({
  type: z.enum(["bug", "suggestion", "rating", "other"]),
  category: z.enum(FEEDBACK_CATEGORIES).default("general"),
  title: z.string().trim().max(120).optional(),
  message: z.string().trim().min(6).max(4000),
  expectedBehavior: z.string().trim().max(1000).optional(),
  actualBehavior: z.string().trim().max(1000).optional(),
  frequency: z
    .enum(["always", "frequent", "sometimes", "once", "unknown"])
    .optional(),
  screen: z.string().trim().max(120).optional(),
  surah: z.number().int().min(1).max(114).optional(),
  ayah: z.number().int().min(1).max(286).optional(),
  appVersion: z.string().trim().min(1).max(40),
  buildNumber: z.string().trim().max(20).optional(),
  locale: z.enum(["ar", "en"]),
  severity: z.enum(["normal", "annoying", "crash"]).default("normal"),
  rating: z.number().int().min(1).max(5).optional(),
  steps: z.string().trim().max(1500).optional(),
  // Bounded: the client may attach diagnostics, but a record with no limits
  // would let a single request grow unbounded in Firestore.
  diagnostics: z
    .record(z.union([z.string().max(500), z.number(), z.boolean()]))
    .refine((m) => Object.keys(m).length <= 20, {
      message: "diagnostics: at most 20 entries",
    })
    .optional(),
  // Small, compressed media only: the JSON body must stay under the host's
  // request limit. The bot token lives on the server, never in the app.
  attachments: z
    .array(
      z.object({
        kind: z.enum(["image", "video"]),
        mime: z.string().trim().min(3).max(60),
        name: z.string().trim().min(1).max(120),
        dataBase64: z.string().min(1).max(1_000_000),
      }),
    )
    .max(3)
    .refine(
      (list) => list.reduce((n, a) => n + a.dataBase64.length, 0) <= 2_200_000,
      { message: "attachments: total payload too large" },
    )
    .optional(),
});
export type FeedbackInput = z.infer<typeof feedbackInputSchema>;

export interface FeedbackResult {
  feedbackId: string;
  referenceId: string;
  status: "accepted" | "replayed";
}

export interface StatusHistoryEntry {
  previousStatus: FeedbackStatus | null;
  newStatus: FeedbackStatus;
  changedBy: string;
  timestamp: string;
  note?: string;
}

export interface AdminResponse {
  responseId: string;
  senderType: "admin";
  message: string;
  adminId: string;
  createdAt: string;
}

export interface InternalNote {
  noteId: string;
  adminId: string;
  content: string;
  createdAt: string;
}

export interface AttachmentMeta {
  kind: "image" | "video";
  mime: string;
  name: string;
  bytes: number;
}

export interface FeedbackRecord extends Omit<FeedbackInput, "attachments"> {
  attachmentMeta?: AttachmentMeta[];
  feedbackId: string;
  referenceId: string;
  uid: string;
  platform: "android";
  status: FeedbackStatus;
  priority: FeedbackPriority;
  requestId: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  statusHistory: StatusHistoryEntry[];
  responses: AdminResponse[];
  internalNotes: InternalNote[];
}

/** What the submitting user (and only them) can read back. */
export interface UserFeedbackView
  extends Omit<FeedbackRecord, "internalNotes" | "uid" | "requestId"> {}

export interface AdminFeedbackPatch {
  status?: FeedbackStatus;
  priority?: FeedbackPriority;
  response?: string;
  internalNote?: string;
}

interface IdemRecord {
  requestHash: string;
  response: FeedbackResult;
  expiresAt: string;
  /// Timestamp حقيقي لسياسة TTL (انظر idempotencyService).
  expireAt?: Date;
}

export interface SubmitOptions {
  idempotencyKey: string;
  ttlMs: number;
  /// Called after a NEW submission commits (never on replay), e.g. to notify
  /// Telegram. Failures here must not fail the submission.
  onAccepted?: (
    record: FeedbackRecord,
    attachments: NonNullable<FeedbackInput["attachments"]>,
  ) => Promise<void>;
}

const feedbackPath = (id: string) => `feedback/${id}`;
const COUNTER_PATH = "counters/feedback";

// Human-readable, unique reference: AFQ-FB-2026-000124.
function formatReference(sequence: number, year: number): string {
  return `AFQ-FB-${year}-${String(sequence).padStart(6, "0")}`;
}

export function toUserView(r: FeedbackRecord): UserFeedbackView {
  const { internalNotes: _notes, uid: _uid, requestId: _req, ...rest } = r;
  return rest;
}

// Validates + persists a user feedback report. Idempotent by (uid, key): a replay
// returns the original feedbackId without creating a duplicate. All reads happen
// before writes (Firestore transaction requirement). No secrets/tokens are stored.
export async function submitFeedback(
  store: Store,
  identity: Identity,
  raw: unknown,
  requestId: string,
  opts: SubmitOptions,
): Promise<FeedbackResult> {
  // safeParse instead of parse: a raw ZodError is not an AppError, so the
  // router mapped invalid user input to 500 Internal instead of 400.
  const validation = feedbackInputSchema.safeParse(raw);
  if (!validation.success) {
    throw badRequest(
      `Invalid feedback: ${validation.error.issues
        .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
        .join("; ")}`,
    );
  }
  const parsed = validation.data;
  const { attachments, ...input } = parsed;
  const key = idemPath(`feedback:${identity.uid}:${opts.idempotencyKey}`);
  const requestHash = hashRequest(parsed);
  const now = new Date();

  const outcome = await store.runTransaction(async (tx) => {
    // ---- READ PHASE ----
    const existing = await tx.get<IdemRecord>(key);
    if (existing && new Date(existing.expiresAt).getTime() > now.getTime()) {
      if (existing.requestHash === requestHash) {
        return {
          result: {
            feedbackId: existing.response.feedbackId,
            referenceId: existing.response.referenceId,
            status: "replayed" as const,
          },
          record: null,
        };
      }
      throw conflict("Idempotency key reused with a different request");
    }
    const counter = await tx.get<{ value: number }>(COUNTER_PATH);

    // ---- WRITE PHASE ----
    const feedbackId = randomUUID();
    const sequence = (counter?.value ?? 0) + 1;
    const referenceId = formatReference(sequence, now.getUTCFullYear());
    tx.set(COUNTER_PATH, { value: sequence });
    const result: FeedbackResult = {
      feedbackId,
      referenceId,
      status: "accepted",
    };
    const record: FeedbackRecord = {
      ...input,
      ...(attachments && attachments.length > 0
        ? {
            attachmentMeta: attachments.map((a) => ({
              kind: a.kind,
              mime: a.mime,
              name: a.name,
              bytes: Buffer.byteLength(a.dataBase64, "base64"),
            })),
          }
        : {}),
      feedbackId,
      referenceId,
      uid: identity.uid,
      platform: "android",
      status: "received",
      priority: "medium",
      requestId,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      statusHistory: [
        {
          previousStatus: null,
          newStatus: "received",
          changedBy: "system",
          timestamp: now.toISOString(),
        },
      ],
      responses: [],
      internalNotes: [],
    };
    tx.set(feedbackPath(feedbackId), record);
    tx.set(key, {
      requestHash,
      response: result,
      expiresAt: new Date(now.getTime() + opts.ttlMs).toISOString(),
      expireAt: new Date(now.getTime() + opts.ttlMs),
    } satisfies IdemRecord);
    return { result, record };
  });

  if (outcome.record && opts.onAccepted) {
    try {
      await opts.onAccepted(outcome.record, attachments ?? []);
    } catch {
      // Notification is best effort: the report is already persisted.
    }
  }
  return outcome.result;
}

// Audit is written after the transaction commits (never inside it).
export async function auditFeedback(
  store: Store,
  identity: Identity,
  feedbackId: string,
  requestId: string,
): Promise<void> {
  await writeAudit(store, {
    actorUid: identity.uid,
    action: "feedback.submit",
    targetType: "feedback",
    targetId: feedbackId,
    requestId,
  });
}

export interface PageOptions {
  limit?: number;
  cursor?: string;
  status?: FeedbackStatus;
}

const clampLimit = (n: number | undefined, max: number) =>
  Math.min(Math.max(n ?? 20, 1), max);

export async function listMyFeedback(
  store: Store,
  identity: Identity,
  opts: PageOptions = {},
): Promise<UserFeedbackView[]> {
  const where: Array<[string, "==", unknown]> = [["uid", "==", identity.uid]];
  if (opts.status) where.push(["status", "==", opts.status]);
  // No orderBy/cursor in the query: uid + createdAt needs a composite index,
  // and a missing index made the chat/feedback list return HTTP 500. Sort
  // and page in memory instead; the cap bounds the scan.
  const rows = (await store.query("feedback", {
    where,
    limit: 500,
  })) as FeedbackRecord[];
  const sorted = rows
    .filter((r) => !opts.cursor || r.createdAt <= opts.cursor)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return sorted
    .slice(0, clampLimit(opts.limit, 50))
    .map(toUserView);
}

export async function getMyFeedback(
  store: Store,
  identity: Identity,
  feedbackId: string,
): Promise<UserFeedbackView> {
  const r = await store.get<FeedbackRecord>(feedbackPath(feedbackId));
  if (!r || r.uid !== identity.uid) throw notFound();
  return toUserView(r);
}

export interface AdminListOptions extends PageOptions {
  category?: string;
  referenceId?: string;
  appVersion?: string;
}

export async function listAdminFeedback(
  store: Store,
  opts: AdminListOptions = {},
): Promise<FeedbackRecord[]> {
  const where: Array<[string, "==" | "<=", unknown]> = [];
  if (opts.referenceId) where.push(["referenceId", "==", opts.referenceId]);
  if (opts.status) where.push(["status", "==", opts.status]);
  if (opts.category) where.push(["category", "==", opts.category]);
  if (opts.appVersion) where.push(["appVersion", "==", opts.appVersion]);
  if (opts.cursor) where.push(["createdAt", "<=", opts.cursor]);
  return (await store.query("feedback", {
    ...(where.length ? { where } : {}),
    order: ["createdAt", "desc"],
    ...(opts.cursor ? { startAfter: [opts.cursor] } : {}),
    limit: clampLimit(opts.limit, 100),
  })) as FeedbackRecord[];
}

export async function getAdminFeedback(
  store: Store,
  feedbackId: string,
): Promise<FeedbackRecord> {
  const r = await store.get<FeedbackRecord>(feedbackPath(feedbackId));
  if (!r) throw notFound();
  return r;
}

export async function updateAdminFeedback(
  store: Store,
  identity: Identity,
  feedbackId: string,
  patch: AdminFeedbackPatch,
  requestId: string,
): Promise<FeedbackRecord> {
  // Precompute the non-deterministic values outside the transaction: the
  // store contract allows the callback to run more than once.
  const now = new Date().toISOString();
  const responseId = randomUUID();
  const noteId = randomUUID();
  // Read-modify-write used to be non-transactional: two admins editing the
  // same report concurrently silently lost one update.
  const next = await store.runTransaction(async (tx) => {
    const current = await tx.get<FeedbackRecord>(feedbackPath(feedbackId));
    if (!current) throw notFound();
    const updated: FeedbackRecord = {
      ...current,
      updatedAt: now,
      statusHistory: [...(current.statusHistory ?? [])],
      responses: [...(current.responses ?? [])],
      internalNotes: [...(current.internalNotes ?? [])],
    };
    if (patch.status && patch.status !== current.status) {
      updated.status = patch.status;
      updated.statusHistory = [
        ...updated.statusHistory,
        {
          previousStatus: current.status,
          newStatus: patch.status,
          changedBy: identity.uid,
          timestamp: now,
        },
      ].slice(-50);
      if (patch.status === "resolved") updated.resolvedAt = now;
    }
    if (patch.priority) updated.priority = patch.priority;
    if (patch.response) {
      const response: AdminResponse = {
        responseId,
        senderType: "admin",
        message: patch.response,
        adminId: identity.uid,
        createdAt: now,
      };
      updated.responses = [...updated.responses, response].slice(-50);
    }
    if (patch.internalNote) {
      const note: InternalNote = {
        noteId,
        adminId: identity.uid,
        content: patch.internalNote,
        createdAt: now,
      };
      updated.internalNotes = [...updated.internalNotes, note].slice(-50);
    }
    tx.set(feedbackPath(feedbackId), updated);
    return updated;
  });
  await writeAudit(store, {
    actorUid: identity.uid,
    action: "feedback.update",
    targetType: "feedback",
    targetId: feedbackId,
    requestId,
    changeSummary: Object.keys(patch).join(","),
  });
  return next;
}
