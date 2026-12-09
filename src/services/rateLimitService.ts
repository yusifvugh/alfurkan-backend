import { AppError, rateLimited, serviceUnavailable } from "../lib/errors.js";
import type { Store } from "./store.js";

export function rateKey(parts: Array<string | number>): string {
  return `rate_limits/${parts.join("|")}`;
}

interface RateRec {
  count: number;
  limit: number;
  windowStart: string;
  expiresAt: string;
  /// Timestamp حقيقي لسياسة TTL (انظر idempotencyService).
  expireAt?: Date;
}

// Per-key fixed-window counter. Read-before-write; atomic via transaction.
// Throws 429 when the limit is exceeded (distinct from infra 503 handled by callers).
export async function consume(
  store: Store,
  key: string,
  limit: number,
  windowMs: number,
): Promise<void> {
  try {
    await store.runTransaction(async (tx) => {
      const rec = await tx.get<RateRec>(key);
      const now = Date.now();
      if (!rec || new Date(rec.expiresAt).getTime() <= now) {
        const start = new Date(now);
        tx.set(key, {
          count: 1,
          limit,
          windowStart: start.toISOString(),
          expiresAt: new Date(now + windowMs).toISOString(),
          expireAt: new Date(now + windowMs),
        } satisfies RateRec);
        return;
      }
      if (rec.count >= limit) {
        throw rateLimited("Rate limit exceeded", { limit });
      }
      tx.set(key, { ...rec, count: rec.count + 1, limit } satisfies RateRec);
    });
  } catch (err) {
    // A quota rejection (429) must surface as-is; an infrastructure failure
    // (Firestore unavailable) is a 503, never a false 429 or a bare 500.
    if (err instanceof AppError) throw err;
    throw serviceUnavailable("Rate limit store unavailable");
  }
}