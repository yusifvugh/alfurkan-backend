import type { Store } from "./store.js";

// Per-day counters for things that only exist as documents we would otherwise
// have to scan (messages, notifications, reports). Everything here starts at
// the moment the counter ships: the series is real, and the API says which day
// it starts from so the console can label it instead of implying history.

export const DAILY_PATH = (day: string) => `stats_daily/${day}`;

export type DailyField = "messages" | "threads" | "notifications" | "reports";

export interface DailyCounters {
  day: string;
  messages: number;
  threads: number;
  notifications: number;
  reports: number;
}

/** UTC day key, matching how Firestore timestamps are stored (ISO/UTC). */
export function dayKey(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

export function lastDays(count: number, at: Date = new Date()): string[] {
  const days: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    days.push(dayKey(new Date(at.getTime() - i * 86_400_000)));
  }
  return days;
}

/**
 * Increments one counter. Best-effort on purpose: a stats counter must never
 * fail the message/notification/report that triggered it.
 */
export async function bumpDaily(
  store: Store,
  field: DailyField,
  at: Date = new Date(),
): Promise<void> {
  const day = dayKey(at);
  try {
    await store.runTransaction(async (tx) => {
      const current = await tx.get<Partial<DailyCounters>>(DAILY_PATH(day));
      const next: DailyCounters = {
        day,
        messages: current?.messages ?? 0,
        threads: current?.threads ?? 0,
        notifications: current?.notifications ?? 0,
        reports: current?.reports ?? 0,
      };
      next[field] = (next[field] ?? 0) + 1;
      tx.set(DAILY_PATH(day), next);
    });
  } catch {
    // Swallowed by design (see above).
  }
}

export async function readDaily(store: Store, days: string[]): Promise<Map<string, DailyCounters>> {
  const rows = await Promise.all(
    days.map((day) => store.get<Partial<DailyCounters>>(DAILY_PATH(day)).catch(() => null)),
  );
  const out = new Map<string, DailyCounters>();
  days.forEach((day, i) => {
    const row = rows[i];
    out.set(day, {
      day,
      messages: row?.messages ?? 0,
      threads: row?.threads ?? 0,
      notifications: row?.notifications ?? 0,
      reports: row?.reports ?? 0,
    });
  });
  return out;
}
