import { AppError, badRequest, forbiddenPermission, notFound } from "../lib/errors.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { bumpDaily } from "./dailyStats.js";
import { writeAudit } from "./auditService.js";

/**
 * One conversation between a person and the developer.
 *
 * The thread is keyed by the caller's Firebase uid, so the app (anonymous auth)
 * and the site (anonymous auth) both work with the same four /me/thread routes
 * and no second identity concept exists. Storage mirrors the agreed contract:
 * `threads/{uid}` for the summary the console lists, and
 * `threads/{uid}/messages/{clientId}` for the messages themselves.
 *
 * The client id is the document id on purpose: a retried send (offline queue,
 * double tap, network replay) overwrites the same document instead of
 * duplicating the message and inflating the unread counter.
 */

export const THREAD_STATUSES = ["open", "closed", "blocked"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];
export type ThreadAuthor = "user" | "dev";
export type ThreadSurface = "app" | "web";

export interface ThreadRecord {
  uid: string;
  createdAt: string;
  lastMessageAt: string;
  lastFrom: ThreadAuthor;
  lastMessagePreview: string;
  messageCount: number;
  unreadForUser: number;
  unreadForDev: number;
  status: ThreadStatus;
  surface: ThreadSurface;
  /** Written whenever the developer opens the thread in the console. */
  lastSeenDev?: string;
}

export interface ThreadMessage {
  messageId: string;
  uid: string;
  from: ThreadAuthor;
  text: string;
  createdAt: string;
  clientId: string;
  readByUser: boolean;
  readByDev: boolean;
}

export const MAX_MESSAGE_CHARS = 2000;
/** 512+ base64 characters is how an image or file hides inside a "text" field. */
const BASE64_BLOB = /[A-Za-z0-9+/]{512,}={0,2}/;

const threadPath = (uid: string) => `threads/${uid}`;
const messagesPath = (uid: string) => `threads/${uid}/messages`;
const messagePath = (uid: string, messageId: string) => `threads/${uid}/messages/${messageId}`;

export function isThreadStatus(value: unknown): value is ThreadStatus {
  return typeof value === "string" && (THREAD_STATUSES as readonly string[]).includes(value);
}

/**
 * Text only, enforced here rather than in the clients. Control characters and
 * zero-width joiners are stripped (they are how invisible payloads and layout
 * tricks travel), newlines are normalised, and the length window is 1..2000.
 */
export function sanitizeText(raw: unknown): string {
  if (typeof raw !== "string") throw badRequest("text must be a string");
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  if (cleaned.length === 0) throw badRequest("text is empty");
  if (cleaned.length > MAX_MESSAGE_CHARS) {
    throw badRequest(`text is longer than ${MAX_MESSAGE_CHARS} characters`);
  }
  return cleaned;
}

/**
 * Rejects anything that carries a file as text. The clients have no attach
 * control at all; this is the server-side half, so a crafted request cannot
 * smuggle an image in through the message field.
 */
export function assertTextOnly(text: string): void {
  if (/data:[a-z0-9.+-]+\/[a-z0-9.+-]+/i.test(text) || BASE64_BLOB.test(text)) {
    throw new AppError("unsupported_media", "Attachments are not allowed in this conversation");
  }
}

export function isMultipart(contentType: string | string[] | undefined): boolean {
  const value = Array.isArray(contentType) ? contentType[0] : contentType;
  return (value ?? "").toLowerCase().includes("multipart/form-data");
}

function previewOf(text: string): string {
  return text.replace(/\s+/g, " ").slice(0, 140);
}

export async function getThread(store: Store, uid: string): Promise<ThreadRecord | null> {
  return store.get<ThreadRecord>(threadPath(uid));
}

export async function listMessages(
  store: Store,
  uid: string,
  after?: string,
  limit = 50,
): Promise<ThreadMessage[]> {
  const rows = (await store.query(messagesPath(uid), {
    order: ["createdAt", "asc"],
    ...(after ? { startAfter: [after] } : {}),
    limit: Math.min(Math.max(limit, 1), 100),
  })) as ThreadMessage[];
  return rows;
}

export interface AppendResult {
  thread: ThreadRecord;
  message: ThreadMessage;
  created: boolean;
}

/**
 * Appends one message and updates the thread summary in the same transaction.
 * Idempotent on `clientId`: a replay returns the stored message and touches
 * nothing, so counters cannot drift and the user cannot double-send by
 * retrying.
 */
export async function appendMessage(
  store: Store,
  uid: string,
  from: ThreadAuthor,
  text: string,
  clientId: string,
  surface: ThreadSurface = "app",
): Promise<AppendResult> {
  const now = new Date().toISOString();
  const result = await store.runTransaction(async (tx) => {
    const existing = await tx.get<ThreadMessage>(messagePath(uid, clientId));
    const current = await tx.get<ThreadRecord>(threadPath(uid));
    if (existing) {
      if (!current) throw notFound("Thread not found");
      return { thread: current, message: existing, created: false };
    }
    if (from === "user" && current?.status === "blocked") {
      throw forbiddenPermission("This conversation is blocked");
    }
    const message: ThreadMessage = {
      messageId: clientId,
      uid,
      from,
      text,
      createdAt: now,
      clientId,
      readByUser: from === "user",
      readByDev: from === "dev",
    };
    const thread: ThreadRecord = current
      ? {
          ...current,
          lastMessageAt: now,
          lastFrom: from,
          lastMessagePreview: previewOf(text),
          messageCount: (current.messageCount ?? 0) + 1,
          unreadForUser: from === "dev" ? (current.unreadForUser ?? 0) + 1 : current.unreadForUser ?? 0,
          unreadForDev: from === "user" ? (current.unreadForDev ?? 0) + 1 : current.unreadForDev ?? 0,
        }
      : {
          uid,
          createdAt: now,
          lastMessageAt: now,
          lastFrom: from,
          lastMessagePreview: previewOf(text),
          messageCount: 1,
          unreadForUser: from === "dev" ? 1 : 0,
          unreadForDev: from === "user" ? 1 : 0,
          status: "open",
          surface,
        };
    tx.set(messagePath(uid, clientId), message);
    tx.set(threadPath(uid), thread);
    return { thread, message, created: true };
  });
  // Daily counters for the console. Outside the transaction and best-effort:
  // a stats counter must never fail a message the user already sent.
  if (result.created) {
    await bumpDaily(store, "messages");
    if (result.thread.messageCount === 1) await bumpDaily(store, "threads");
  }
  return result;
}

/**
 * Clears one side's unread counter and marks the messages that side has now
 * seen. The per-message flags are what the other side renders as read
 * receipts, so they are updated in one batch rather than one write per message.
 */
export async function markRead(
  store: Store,
  uid: string,
  who: ThreadAuthor,
): Promise<ThreadRecord> {
  const thread = await store.get<ThreadRecord>(threadPath(uid));
  if (!thread) throw notFound("Thread not found");
  const rows = (await store.query(messagesPath(uid), {
    order: ["createdAt", "desc"],
    limit: 100,
  })) as ThreadMessage[];
  const flag = who === "user" ? "readByUser" : "readByDev";
  const pending = rows.filter((m) => m[flag] === false);
  if (pending.length > 0) {
    await store.batchSet(
      pending.map((m) => ({
        path: messagePath(uid, m.messageId),
        data: { ...m, [flag]: true },
      })),
    );
  }
  const next: ThreadRecord = {
    ...thread,
    unreadForUser: who === "user" ? 0 : thread.unreadForUser ?? 0,
    unreadForDev: who === "dev" ? 0 : thread.unreadForDev ?? 0,
    ...(who === "dev" ? { lastSeenDev: new Date().toISOString() } : {}),
  };
  await store.set(threadPath(uid), next);
  return next;
}

/** Deletes the conversation and its messages. The audit entry is the record. */
export async function deleteThread(store: Store, uid: string): Promise<void> {
  const thread = await store.get<ThreadRecord>(threadPath(uid));
  if (!thread) throw notFound("Thread not found");
  let rows = (await store.query(messagesPath(uid), { limit: 200 })) as ThreadMessage[];
  while (rows.length > 0) {
    for (const m of rows) await store.delete(messagePath(uid, m.messageId));
    if (rows.length < 200) break;
    rows = (await store.query(messagesPath(uid), { limit: 200 })) as ThreadMessage[];
  }
  await store.delete(threadPath(uid));
}

export interface ThreadListOptions {
  cursor?: string;
  limit?: number;
  status?: ThreadStatus;
}

export async function listThreads(
  store: Store,
  opts: ThreadListOptions = {},
): Promise<{ threads: ThreadRecord[]; capped: boolean }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const threads = (await store.query("threads", {
    ...(opts.status ? { where: [["status", "==", opts.status]] as Array<[string, "==", string]> } : {}),
    order: ["lastMessageAt", "desc"],
    ...(opts.cursor ? { startAfter: [opts.cursor] } : {}),
    limit,
  })) as ThreadRecord[];
  return { threads, capped: threads.length >= limit };
}

/**
 * Badge numbers for the console. Summed over the most recent threads, which is
 * exact at this volume and never silently claims to be complete: `capped` says
 * when the scan hit its ceiling.
 */
export async function threadStats(
  store: Store,
): Promise<{ waiting: number; unreadMessages: number; capped: boolean }> {
  const scanCap = 200;
  const threads = (await store.query("threads", {
    order: ["lastMessageAt", "desc"],
    limit: scanCap,
  })) as ThreadRecord[];
  let waiting = 0;
  let unreadMessages = 0;
  for (const t of threads) {
    const unread = t.unreadForDev ?? 0;
    if (unread > 0) waiting++;
    unreadMessages += unread;
  }
  return { waiting, unreadMessages, capped: threads.length >= scanCap };
}

export async function setThreadStatus(
  store: Store,
  identity: Identity,
  uid: string,
  status: ThreadStatus,
  requestId: string,
): Promise<ThreadRecord> {
  const thread = await store.get<ThreadRecord>(threadPath(uid));
  if (!thread) throw notFound("Thread not found");
  const next: ThreadRecord = { ...thread, status };
  await store.set(threadPath(uid), next);
  await writeAudit(store, {
    actorUid: identity.uid,
    action: "chat.status",
    targetType: "thread",
    targetId: uid,
    requestId,
    changeSummary: `${thread.status} -> ${status}`,
  });
  return next;
}
