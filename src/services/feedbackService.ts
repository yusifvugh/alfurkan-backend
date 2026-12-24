import { randomUUID } from "node:crypto";
import { z } from "zod";
import { badRequest, conflict } from "../lib/errors.js";
import { hashRequest, idemPath } from "./idempotencyService.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { bumpDaily } from "./dailyStats.js";
import { writeAudit } from "./auditService.js";

// Reports are NOT stored. A submission is validated, given a reference, and
// delivered to the developer's Telegram; nothing about it is written to
// Firestore. The only documents this path touches are the idempotency marker
// (so a retried request does not send twice) and the reference counter.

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

export interface AttachmentMeta {
  kind: "image" | "video";
  mime: string;
  name: string;
  bytes: number;
}

/**
 * The report as it exists for delivery: built in memory, handed to Telegram,
 * never persisted. `uid` is what lets the developer find the reporter in the
 * console and answer through the developer chat.
 */
export interface FeedbackRecord extends Omit<FeedbackInput, "attachments"> {
  attachmentMeta?: AttachmentMeta[];
  feedbackId: string;
  referenceId: string;
  uid: string;
  platform: "android";
  requestId: string;
  createdAt: string;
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
  /// Called after a NEW submission is accepted (never on replay), e.g. to
  /// notify Telegram. A failure here must not fail the submission.
  onAccepted?: (
    record: FeedbackRecord,
    attachments: NonNullable<FeedbackInput["attachments"]>,
  ) => Promise<void>;
}

const COUNTER_PATH = "counters/feedback";

// Human-readable, unique reference: AFQ-FB-2026-000124.
function formatReference(sequence: number, year: number): string {
  return `AFQ-FB-${year}-${String(sequence).padStart(6, "0")}`;
}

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
    tx.set(key, {
      requestHash,
      response: result,
      expiresAt: new Date(now.getTime() + opts.ttlMs).toISOString(),
      expireAt: new Date(now.getTime() + opts.ttlMs),
    } satisfies IdemRecord);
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
      requestId,
      createdAt: now.toISOString(),
    };
    return { result, record };
  });

  // Daily rollup for the console's reports series. Only a new submission
  // reaches this point (a replay returns before the transaction).
  if (outcome.record) await bumpDaily(store, "reports");

  if (outcome.record && opts.onAccepted) {
    try {
      await opts.onAccepted(outcome.record, attachments ?? []);
    } catch {
      // Delivery is best effort: the reference was issued either way.
    }
  }
  return outcome.result;
}

// Audit is written after the transaction commits (never inside it).
export async function auditFeedback(
  store: Store,
  identity: Identity,
  referenceId: string,
  requestId: string,
): Promise<void> {
  await writeAudit(store, {
    actorUid: identity.uid,
    action: "feedback.submit",
    targetType: "feedback",
    targetId: referenceId,
    requestId,
  });
}

/**
 * Legacy cleanup: reports used to be stored in a `feedback` collection. They
 * are not written any more, so this only removes what is already there.
 */
export async function purgeStoredFeedback(
  store: Store,
  limit = 200,
): Promise<{ deleted: number; remaining: boolean }> {
  const rows = (await store.query("feedback", { limit })) as Array<{ feedbackId?: string }>;
  let deleted = 0;
  for (const row of rows) {
    const id = row.feedbackId;
    if (!id) continue;
    await store.delete(`feedback/${id}`);
    deleted++;
  }
  return { deleted, remaining: rows.length >= limit };
}
