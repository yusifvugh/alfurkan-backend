import { describe, it, expect } from "vitest";
import { registerDevice, refreshDevice, removeDevice } from "../src/services/deviceService.js";
import { makeMemoryStore } from "./memoryStore.js";
import { identity } from "./fakes.js";

describe("device ownership", () => {
  it("registers a device owned by the verified uid", async () => {
    const store = makeMemoryStore();
    const dev = await registerDevice(store, identity({ uid: "admin-1" }), "device-1", "fcm-token");
    expect(dev.ownerUid).toBe("admin-1");
    expect(dev.platform).toBe("android");
  });

  it("rejects refresh by a non-owner (403)", async () => {
    const store = makeMemoryStore();
    await registerDevice(store, identity({ uid: "admin-1" }), "device-1", "fcm-token");
    await expect(refreshDevice(store, identity({ uid: "admin-2" }), "device-1", "new")).rejects.toThrow(/not owned/i);
  });

  it("rejects removal by a non-owner (403)", async () => {
    const store = makeMemoryStore();
    await registerDevice(store, identity({ uid: "admin-1" }), "device-1", "fcm-token");
    await expect(removeDevice(store, identity({ uid: "admin-2" }), "device-1")).rejects.toThrow(/not owned/i);
  });

  it("allows the owner to refresh and remove", async () => {
    const store = makeMemoryStore();
    await registerDevice(store, identity({ uid: "admin-1" }), "device-1", "fcm-token");
    await refreshDevice(store, identity({ uid: "admin-1" }), "device-1", "new");
    await removeDevice(store, identity({ uid: "admin-1" }), "device-1");
    expect(await store.get("admin_devices/device-1")).toBeNull();
  });

  it("returns 404 for an unknown device", async () => {
    const store = makeMemoryStore();
    await expect(removeDevice(store, identity({ uid: "admin-1" }), "missing")).rejects.toThrow(/not found/i);
  });
});