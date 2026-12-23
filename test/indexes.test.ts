import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Guards firestore.indexes.json against the query shapes the services issue.
// Firestore fails such queries at runtime with FAILED_PRECONDITION, which the
// emulator (and therefore the whole test suite) does not reproduce.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const indexes = (
  JSON.parse(readFileSync(join(root, "firestore.indexes.json"), "utf8")) as {
    indexes: Array<{
      collectionGroup: string;
      fields: Array<{ fieldPath: string; order: string }>;
    }>;
  }
).indexes;

function covered(collectionGroup: string, equalityFields: string[]): boolean {
  return indexes.some((idx) => {
    if (idx.collectionGroup !== collectionGroup) return false;
    const paths = idx.fields.map((f) => f.fieldPath);
    const last = idx.fields[idx.fields.length - 1];
    if (last?.fieldPath !== "createdAt" || last.order !== "DESCENDING") {
      return false;
    }
    const equalityPart = paths.slice(0, -1);
    return equalityFields.every((f) => equalityPart.includes(f));
  });
}

function subsets<T>(items: T[]): T[][] {
  return items.reduce<T[][]>(
    (acc, item) => [...acc, ...acc.map((s) => [...s, item])],
    [[]],
  );
}

describe("firestore.indexes.json covers the service queries", () => {
  it("notification inbox (targetUid + createdAt desc)", () => {
    expect(covered("notifications", ["targetUid"])).toBe(true);
  });

  it("my feedback (uid + createdAt desc, optionally status)", () => {
    expect(covered("feedback", ["uid"])).toBe(true);
    expect(covered("feedback", ["uid", "status"])).toBe(true);
  });

  it("admin feedback for every filter combination", () => {
    const filters = ["status", "category", "appVersion", "referenceId"];
    for (const subset of subsets(filters)) {
      if (subset.length === 0) continue; // plain createdAt order is automatic
      expect(
        covered("feedback", subset),
        `missing composite index for feedback [${subset.join(", ")}] + createdAt desc`,
      ).toBe(true);
    }
  });

  it("invitation list (status + createdAt desc)", () => {
    expect(covered("admin_invitations", ["status"])).toBe(true);
  });

  it("release event aggregation (platform + versionCode + type)", () => {
    const idx = indexes.find((i) => i.collectionGroup === "release_events");
    expect(idx, "missing release_events composite index").toBeTruthy();
    const paths = idx!.fields.map((f) => f.fieldPath);
    for (const field of ["platform", "versionCode", "type"]) {
      expect(paths, `release_events missing ${field}`).toContain(field);
    }
  });

  it("outbox dispatchers (status + nextAttemptAt / leaseUntil asc)", () => {
    for (const collection of ["email_outbox", "admin_action_outbox"]) {
      for (const second of ["nextAttemptAt", "leaseUntil"]) {
        const found = indexes.some(
          (idx) =>
            idx.collectionGroup === collection &&
            idx.fields[0]?.fieldPath === "status" &&
            idx.fields[1]?.fieldPath === second,
        );
        expect(found, `missing ${collection}[status, ${second}]`).toBe(true);
      }
    }
  });
});
