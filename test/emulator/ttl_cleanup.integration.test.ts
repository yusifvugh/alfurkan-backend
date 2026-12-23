import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, it, expect } from "vitest";
import { makeConfig } from "../fakes.js";
import { makeFirestore } from "../../src/firebase/admin.js";

// Runs ONLY against the local Firebase Emulator Suite (same gate as the other
// emulator tests) so a normal `npm test` never touches the network.
const RUN = !!process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = "alfurkan-emulator-test";
const d = RUN ? describe : describe.skip;
const exec = promisify(execFile);

d("ttl cleanup script (emulator)", () => {
  it("deletes expired documents only, and respects dry-run", async () => {
    const config = makeConfig({
      FIREBASE_PROJECT_ID: PROJECT,
      EXPECTED_FIREBASE_PROJECT_ID: PROJECT,
    });
    const db = makeFirestore(config);
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 3_600_000);

    await db.collection("idempotency").doc("old").set({ expireAt: past });
    await db.collection("idempotency").doc("new").set({ expireAt: future });
    await db.collection("rate_limits").doc("old").set({ expireAt: past });
    await db
      .collection("admin_step_up_challenges")
      .doc("old")
      .set({ expireAt: past });
    await db
      .collection("admin_step_up_challenges")
      .doc("new")
      .set({ expireAt: future });
    await db
      .collection("release_events")
      .doc("old")
      .set({ type: "shown", expireAt: past });
    await db
      .collection("release_events")
      .doc("new")
      .set({ type: "shown", expireAt: future });
    // Legacy document written before expireAt existed.
    await db
      .collection("rate_limits")
      .doc("legacy")
      .set({ expiresAt: past.toISOString() });

    const env = { ...process.env, FIREBASE_PROJECT_ID: PROJECT };

    // Dry run: counts but never deletes.
    const dry = await exec(process.execPath, ["tools/ttl_cleanup.mjs"], { env });
    expect(dry.stdout).toContain("[dry-run] idempotency: 1");
    expect(dry.stdout).toContain("[dry-run] release_events: 1");
    expect((await db.collection("idempotency").doc("old").get()).exists).toBe(
      true,
    );

    // Apply (with legacy): expired docs go, live docs stay.
    const run = await exec(
      process.execPath,
      ["tools/ttl_cleanup.mjs", "--apply", "--legacy"],
      { env },
    );
    expect(run.stdout).toContain("idempotency: deleted 1");
    expect(run.stdout).toContain("release_events: deleted 1");
    expect((await db.collection("idempotency").doc("old").get()).exists).toBe(
      false,
    );
    expect((await db.collection("idempotency").doc("new").get()).exists).toBe(
      true,
    );
    expect((await db.collection("rate_limits").doc("legacy").get()).exists).toBe(
      false,
    );
    expect(
      (await db.collection("admin_step_up_challenges").doc("new").get()).exists,
    ).toBe(true);
    expect((await db.collection("release_events").doc("old").get()).exists).toBe(
      false,
    );
    expect((await db.collection("release_events").doc("new").get()).exists).toBe(
      true,
    );
  });
});
