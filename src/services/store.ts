// Minimal Firestore-like contract so services are testable with in-memory fakes
// and deployable with a real Firestore adapter. Transactions must read-before-write
// and may run more than once (callers must be deterministic/idempotent).

export interface Store {
  get<T = unknown>(path: string): Promise<T | null>;
  set<T = unknown>(path: string, data: T): Promise<void>;
  delete(path: string): Promise<void>;
  /** Writes many documents in one round trip (Firestore batch). */
  batchSet(entries: Array<{ path: string; data: unknown }>): Promise<void>;
  query(
    collection: string,
    opts?: {
      where?: Array<[field: string, op: "==" | "<=", value: unknown]>;
      order?: [field: string, dir: "asc" | "desc"];
      startAfter?: unknown[];
      limit?: number;
    },
  ): Promise<unknown[]>;
  /**
   * Number of documents matching the filter (Firestore count aggregation:
   * billed as one read per 1000 documents, never the documents themselves).
   */
  count(
    collection: string,
    opts?: { where?: Array<[field: string, op: "==" | "<=", value: unknown]> },
  ): Promise<number>;
  runTransaction<T>(fn: (tx: {
    get: <R = unknown>(path: string) => Promise<R | null>;
    set: <R = unknown>(path: string, data: R) => void;
    delete: (path: string) => void;
  }) => Promise<T>): Promise<T>;
}