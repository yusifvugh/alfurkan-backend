#!/usr/bin/env node
// Firestore TTL alternative: deletes expired coordination documents when
// Firestore TTL policies cannot be enabled (e.g. billing disabled).
//
// Covers the same collection groups the TTL policy would:
//   idempotency, rate_limits, admin_step_up_challenges, release_events
//
// Safe by default: without --apply it only counts and prints what would be
// deleted. Credentials come from FIREBASE_SERVICE_ACCOUNT_JSON (same variable
// the backend uses) or GOOGLE_APPLICATION_CREDENTIALS / ADC.
//
// Usage:
//   node tools/ttl_cleanup.mjs                 # dry run
//   node tools/ttl_cleanup.mjs --apply         # delete expired docs
//   node tools/ttl_cleanup.mjs --apply --legacy # also delete by string expiresAt
//
// Schedule it (cron / GitHub Actions / Vercel cron) for automatic cleanup.

import { readFileSync } from "node:fs";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

const COLLECTIONS = ["idempotency", "rate_limits", "admin_step_up_challenges", "release_events"];
const BATCH_LIMIT = 400; // Firestore hard limit is 500 writes per batch.

const args = new Set(process.argv.slice(2));
const APPLY = args.has("--apply");
const LEGACY = args.has("--legacy");

function initApp() {
  if (getApps().length) return getApps()[0];
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw) {
    const sa = JSON.parse(raw);
    if (typeof sa.private_key === "string") {
      sa.private_key = sa.private_key.replace(/\\n/g, "\n");
    }
    return initializeApp({ credential: cert(sa), projectId: sa.project_id });
  }
  const projectId = process.env.FIREBASE_PROJECT_ID;
  return initializeApp(projectId ? { projectId } : undefined);
}

async function expiredDocs(db, collection, field, value) {
  const snap = await db
    .collection(collection)
    .where(field, "<=", value)
    .limit(2000)
    .get();
  return snap.docs;
}

async function cleanupCollection(db, name) {
  const seen = new Map();
  // Preferred: the real Timestamp field written by the backend.
  for (const d of await expiredDocs(db, name, "expireAt", Timestamp.now())) {
    seen.set(d.id, d.ref);
  }
  // Legacy documents written before expireAt existed only carry the ISO
  // string expiresAt; ISO-8601 strings sort chronologically.
  if (LEGACY) {
    for (const d of await expiredDocs(
      db,
      name,
      "expiresAt",
      new Date().toISOString(),
    )) {
      seen.set(d.id, d.ref);
    }
  }
  const refs = [...seen.values()];
  if (!APPLY) {
    console.log(`[dry-run] ${name}: ${refs.length} expired document(s)`);
    return 0;
  }
  let deleted = 0;
  for (let i = 0; i < refs.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + BATCH_LIMIT)) batch.delete(ref);
    await batch.commit();
    deleted += Math.min(BATCH_LIMIT, refs.length - i);
  }
  console.log(`${name}: deleted ${deleted} document(s)`);
  return deleted;
}

async function main() {
  const db = getFirestore(initApp());
  console.log(
    `project=${db.projectId ?? "unknown"} mode=${APPLY ? "APPLY" : "dry-run"} legacy=${LEGACY}`,
  );
  let total = 0;
  for (const name of COLLECTIONS) total += await cleanupCollection(db, name);
  console.log(`done: ${total} document(s) ${APPLY ? "deleted" : "would be deleted"}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
