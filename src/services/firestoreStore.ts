import type { Firestore } from "firebase-admin/firestore";
import type { Store } from "./store.js";

type Tx = Parameters<Parameters<Store["runTransaction"]>[0]>[0];

// Real Firestore adapter. Transactions use run() with read-before-write.
export function makeFirestoreStore(db: Firestore): Store {
  return {
    async get<T>(path: string): Promise<T | null> {
      const snap = await db.doc(path).get();
      return snap.exists ? (snap.data() as T) : null;
    },
    async set<T>(path: string, data: T): Promise<void> {
      await db.doc(path).set(data as Record<string, unknown>);
    },
    async delete(path: string): Promise<void> {
      await db.doc(path).delete();
    },
    async batchSet(entries): Promise<void> {
      if (entries.length === 0) return;
      const batch = db.batch();
      for (const { path, data } of entries) {
        batch.set(db.doc(path), data as Record<string, unknown>);
      }
      await batch.commit();
    },
    async query(collection, opts) {
      let q: FirebaseFirestore.Query = db.collection(collection);
      for (const [f, op, v] of opts?.where ?? []) q = q.where(f, op, v as never);
      if (opts?.order) q = q.orderBy(opts.order[0], opts.order[1]);
      // Cursors were part of the Store contract but silently ignored here, so
      // every paginated query (feedback lists, invitations) repeated page 1.
      if (opts?.startAfter) q = q.startAfter(...opts.startAfter);
      if (opts?.limit) q = q.limit(opts.limit);
      const snap = await q.get();
      return snap.docs.map((d) => d.data());
    },
    async count(collection, opts) {
      let q: FirebaseFirestore.Query = db.collection(collection);
      for (const [f, op, v] of opts?.where ?? []) q = q.where(f, op, v as never);
      const snap = await q.count().get();
      return snap.data().count;
    },
    async runTransaction<T>(fn: (tx: Tx) => Promise<T>) {
      return db.runTransaction(async (t) => {
        const cache = new Map<string, unknown>();
        const tx = {
          get: async <R>(path: string): Promise<R | null> => {
            if (cache.has(path)) return cache.get(path) as R;
            const s = await t.get(db.doc(path));
            const v = s.exists ? (s.data() as R) : null;
            cache.set(path, v);
            return v;
          },
          set: <R>(path: string, data: R) => {
            cache.set(path, data);
            t.set(db.doc(path), data as Record<string, unknown>);
          },
          delete: (path: string) => {
            cache.set(path, null);
            t.delete(db.doc(path));
          },
        };
        return fn(tx);
      });
    },
  };
}