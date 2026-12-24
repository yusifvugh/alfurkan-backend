import type { Store } from "../src/services/store.js";

type Tx = Parameters<Parameters<Store["runTransaction"]>[0]>[0];

export interface MemoryStore extends Store {
  dump(): Map<string, unknown>;
  rows(collection: string): Array<Record<string, unknown>>;
}

// In-memory Store. Transactions are serialized through a promise queue to model
// Firestore's read-before-write + optimistic-concurrency behaviour closely
// enough to test reservation/atomicity. No network, no production Firebase.
export function makeMemoryStore(): MemoryStore {
  const data = new Map<string, unknown>();
  let queue: Promise<unknown> = Promise.resolve();

  const store: MemoryStore = {
    async get<T>(path: string): Promise<T | null> {
      return (data.get(path) as T) ?? null;
    },
    async set<T>(path: string, d: T): Promise<void> {
      data.set(path, d);
    },
    async delete(path: string): Promise<void> {
      data.delete(path);
    },
    async batchSet(entries): Promise<void> {
      for (const { path, data: value } of entries) data.set(path, value);
    },
    async query(collection, opts): Promise<unknown[]> {
      // Direct children only, like Firestore: a nested document such as
      // threads/{uid}/messages/{id} must not appear in a query on "threads".
      const prefix = `${collection}/`;
      let rows = [...data.entries()]
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map(([, v]) => v as Record<string, unknown>);
      for (const [f, op, val] of opts?.where ?? []) {
        rows = rows.filter((r) => {
          const rv = r[f];
          if (op === "==") return rv === val;
          if (op === "<=") return typeof rv === "string" && rv <= (val as string);
          return false;
        });
      }
      if (opts?.order) {
        const [f, dir] = opts.order;
        rows = rows.sort((a, b) => {
          const av = a[f] as string;
          const bv = b[f] as string;
          const cmp = av < bv ? -1 : av > bv ? 1 : 0;
          return dir === "asc" ? cmp : -cmp;
        });
        // Cursor support mirrors Firestore's startAfter for the common case
        // (one cursor value on the ordered field). Rows sharing the exact
        // cursor value are dropped, which is stricter than Firestore's
        // document-id tie-break but enough to catch "page 1 repeats" bugs.
        const cursor = opts.startAfter?.[0];
        if (cursor !== undefined) {
          rows = rows.filter((r) => {
            const rv = r[f];
            if (typeof rv !== "string" || typeof cursor !== "string") return true;
            return dir === "asc" ? rv > cursor : rv < cursor;
          });
        }
      }
      if (opts?.limit) rows = rows.slice(0, opts.limit);
      return rows;
    },
    async count(collection, opts): Promise<number> {
      const prefix = `${collection}/`;
      let rows = [...data.entries()]
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map(([, v]) => v as Record<string, unknown>);
      for (const [f, op, val] of opts?.where ?? []) {
        rows = rows.filter((r) => {
          const rv = r[f];
          if (op === "==") return rv === val;
          if (op === "<=") return typeof rv === "string" && rv <= (val as string);
          return false;
        });
      }
      return rows.length;
    },
    runTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      const run = async (): Promise<T> => {
        const tx = {
          get: async <R>(path: string): Promise<R | null> => (data.get(path) as R) ?? null,
          set: <R>(path: string, d: R): void => {
            data.set(path, d);
          },
          delete: (path: string): void => {
            data.delete(path);
          },
        };
        return fn(tx);
      };
      const result = queue.then(run, run);
      queue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    dump: () => data,
    rows: (collection: string) =>
      [...data.entries()]
        .filter(([k]) => k.startsWith(`${collection}/`))
        .map(([, v]) => v as Record<string, unknown>),
  };
  return store;
}