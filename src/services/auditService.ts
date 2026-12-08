import { randomUUID } from "node:crypto";
import type { Store } from "./store.js";

export interface AuditEntry {
  logId: string;
  actorUid: string;
  action: string;
  targetType?: string;
  targetId?: string;
  requestId?: string;
  createdAt: string;
  changeSummary?: string; // redacted; never secrets/links/PII
}

// Application-level append-only audit. No update/delete API is exposed.
export async function writeAudit(store: Store, e: Omit<AuditEntry, "logId" | "createdAt">): Promise<AuditEntry> {
  const entry: AuditEntry = { ...e, logId: randomUUID(), createdAt: new Date().toISOString() };
  await store.set(`admin_activity_logs/${entry.logId}`, entry);
  return entry;
}