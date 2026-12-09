import { createHash } from "node:crypto";
import { conflict } from "../lib/errors.js";
import type { Store } from "./store.js";

export function hashRequest(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function idemPath(key: string): string {
  return `idempotency/${key}`;
}

interface IdemRecord {
  requestHash: string;
  response: unknown;
  status: number;
  createdAt: string;
  expiresAt: string;
  /// Timestamp حقيقي (Date → Firestore Timestamp) لسياسة TTL؛
  /// expiresAt النصي لا تفهمه Firestore TTL.
  expireAt?: Date;
}

// Runs fn inside a transaction with idempotency. Read-before-write; deterministic.
// Same key+same hash -> replay stored response; same key+diff hash -> 409.
export async function runIdempotent<T>(
  store: Store,
  key: string,
  requestHash: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  return store.runTransaction(async (tx) => {
    const existing = await tx.get<IdemRecord>(idemPath(key));
    const now = Date.now();
    if (existing && new Date(existing.expiresAt).getTime() > now) {
      if (existing.requestHash === requestHash) return existing.response as T;
      throw conflict("Idempotency key reused with a different request");
    }
    const result = await fn();
    const rec: IdemRecord = {
      requestHash,
      response: result,
      status: 200,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      expireAt: new Date(now + ttlMs),
    };
    tx.set(idemPath(key), rec);
    return result;
  });
}