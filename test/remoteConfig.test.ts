import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import {
  CONFIG_DEFAULTS,
  readRemoteConfig,
  updateRemoteConfig,
  validateConfigParameter,
  type RemoteConfigClient,
} from "../src/services/remoteConfigService.js";
import {
  FakeTokenVerifier,
  authHeaders,
  call,
  identity,
  makeDeps,
  verifiedToken,
  type TestDeps,
} from "./fakes.js";

class FakeRemoteConfig implements RemoteConfigClient {
  parameters: Record<string, string>;
  published: Array<Record<string, string>> = [];
  failRead = false;
  failPublish = false;
  constructor(initial: Record<string, string> = {}) {
    this.parameters = { ...initial };
  }
  async getParameters(): Promise<Record<string, string>> {
    if (this.failRead) throw new Error("remote config down");
    return { ...this.parameters };
  }
  async publishParameters(updates: Record<string, string>): Promise<Record<string, string>> {
    if (this.failPublish) throw new Error("etag mismatch");
    this.published.push({ ...updates });
    this.parameters = { ...this.parameters, ...updates };
    return { ...this.parameters };
  }
}

describe("remoteConfigService validation", () => {
  it("accepts only strict booleans for known boolean flags", () => {
    for (const key of ["update_check_enabled", "feedback_enabled", "liquid_glass_enabled"]) {
      expect(validateConfigParameter(key, "true")).toBe("true");
      expect(validateConfigParameter(key, "false")).toBe("false");
      for (const bad of ["1", "0", "yes", "TRUE", " true", ""]) {
        expect(() => validateConfigParameter(key, bad)).toThrow();
      }
    }
  });

  it("accepts only a non-negative integer for min_supported_version_code", () => {
    expect(validateConfigParameter("min_supported_version_code", "0")).toBe("0");
    expect(validateConfigParameter("min_supported_version_code", "42")).toBe("42");
    for (const bad of ["-1", "1.5", "abc", "01", "1e3", " 3", "99999999"]) {
      expect(() => validateConfigParameter("min_supported_version_code", bad)).toThrow();
    }
  });

  it("bounds generic keys and values but does not type-check unknown keys", () => {
    expect(validateConfigParameter("new_banner_text", "مرحبًا")).toBe("مرحبًا");
    expect(() => validateConfigParameter("bad-key", "x")).toThrow();
    expect(() => validateConfigParameter("9starts_with_digit", "x")).toThrow();
    expect(() => validateConfigParameter("ok_key", "")).toThrow();
    expect(() => validateConfigParameter("ok_key", "x".repeat(2001))).toThrow();
  });
});

describe("remoteConfigService read/update", () => {
  it("reads the live template merged over the defaults", async () => {
    const rc = new FakeRemoteConfig({ feedback_enabled: "false", extra_flag: "on" });
    const view = await readRemoteConfig(rc);
    expect(view.source).toBe("remote_config");
    expect(view.parameters.feedback_enabled).toBe("false");
    expect(view.parameters.update_check_enabled).toBe(CONFIG_DEFAULTS.update_check_enabled);
    expect(view.parameters.extra_flag).toBe("on");
    expect(view.specs.map((s) => s.key)).toContain("liquid_glass_enabled");
  });

  it("degrades to the defaults when Remote Config cannot be read", async () => {
    const rc = new FakeRemoteConfig();
    rc.failRead = true;
    const view = await readRemoteConfig(rc);
    expect(view.source).toBe("defaults");
    expect(view.parameters).toEqual(CONFIG_DEFAULTS);
  });

  it("publishes many parameters in one operation and audits every change", async () => {
    const store = makeDeps().store;
    const rc = new FakeRemoteConfig({ feedback_enabled: "true" });
    const result = await updateRemoteConfig(
      rc,
      store,
      identity({ uid: "owner-1" }),
      { feedback_enabled: "false", min_supported_version_code: "7", custom_note: "hello" },
      "req-1",
    );
    expect(rc.published).toHaveLength(1);
    expect(rc.published[0]).toEqual({
      feedback_enabled: "false",
      min_supported_version_code: "7",
      custom_note: "hello",
    });
    expect(result.changed.sort()).toEqual(["custom_note", "feedback_enabled", "min_supported_version_code"]);
    const audits = store.rows("admin_activity_logs") as Array<{ action: string; targetId: string; changeSummary: string }>;
    expect(audits.filter((a) => a.action === "config.update")).toHaveLength(3);
    // Unknown keys never leak their value into the audit log.
    expect(audits.find((a) => a.targetId === "custom_note")?.changeSummary).toBe("custom_note: changed");
    expect(audits.find((a) => a.targetId === "feedback_enabled")?.changeSummary).toBe(
      "feedback_enabled: true -> false",
    );
  });

  it("rejects the whole update when one value is invalid (nothing published)", async () => {
    const rc = new FakeRemoteConfig();
    await expect(
      updateRemoteConfig(
        rc,
        makeDeps().store,
        identity({ uid: "owner-1" }),
        { feedback_enabled: "false", min_supported_version_code: "-1" },
        "req-1",
      ),
    ).rejects.toThrow();
    expect(rc.published).toHaveLength(0);
  });

  it("does not publish or audit when nothing actually changed", async () => {
    const store = makeDeps().store;
    const rc = new FakeRemoteConfig({ feedback_enabled: "true" });
    const result = await updateRemoteConfig(
      rc,
      store,
      identity({ uid: "owner-1" }),
      { feedback_enabled: "true" },
      "req-1",
    );
    expect(result.changed).toEqual([]);
    expect(rc.published).toHaveLength(0);
    expect(store.rows("admin_activity_logs")).toHaveLength(0);
  });

  it("maps a publish failure to a generic 503 (no SDK details leak)", async () => {
    const rc = new FakeRemoteConfig();
    rc.failPublish = true;
    await expect(
      updateRemoteConfig(
        rc,
        makeDeps().store,
        identity({ uid: "owner-1" }),
        { feedback_enabled: "false" },
        "req-1",
      ),
    ).rejects.toMatchObject({ code: "service_unavailable" });
  });
});

describe("config routes", () => {
  async function dashboardDeps(
    role: "owner" | "technical_admin" | "auditor" | "support_agent",
    rc?: FakeRemoteConfig,
  ): Promise<TestDeps> {
    const deps = makeDeps({
      tokenVerifier: new FakeTokenVerifier(
        new Map([["t", verifiedToken({ uid: "admin-1", email: "dev@example.com" })]]),
      ),
      ...(rc ? { remoteConfig: rc } : {}),
    });
    await deps.store.set("admin_memberships/admin-1", {
      uid: "admin-1",
      status: "active",
      roleTemplate: role,
      createdAt: "",
      updatedAt: "",
    });
    return deps;
  }

  it("requires authentication and a dashboard membership", async () => {
    const rc = new FakeRemoteConfig();
    const handler = makeAppHandler(await dashboardDeps("owner", rc));
    expect((await call(handler, { method: "GET", url: "/admin-panel/config" })).statusCode).toBe(401);
    const other = makeAppHandler(
      makeDeps({
        tokenVerifier: new FakeTokenVerifier(new Map([["x", verifiedToken({ uid: "stranger" })]])),
        remoteConfig: rc,
      }),
    );
    const denied = await call(other, { method: "GET", url: "/admin-panel/config", headers: authHeaders("x") });
    expect(denied.statusCode).toBe(403);
  });

  it("reads for config.read roles and rejects others", async () => {
    const rc = new FakeRemoteConfig({ feedback_enabled: "false" });
    for (const [role, expected] of [
      ["owner", 200],
      ["technical_admin", 200],
      ["auditor", 200],
      ["support_agent", 403],
    ] as const) {
      const handler = makeAppHandler(await dashboardDeps(role, rc));
      const res = await call(handler, { method: "GET", url: "/admin-panel/config", headers: authHeaders("t") });
      expect(res.statusCode, role).toBe(expected);
      if (expected === 200) {
        expect((res.body as { parameters: Record<string, string> }).parameters.feedback_enabled).toBe("false");
      }
    }
  });

  it("updates for config.update roles only, with audit", async () => {
    for (const [role, expected] of [
      ["owner", 200],
      ["technical_admin", 200],
      ["auditor", 403],
    ] as const) {
      const rc = new FakeRemoteConfig();
      const deps = await dashboardDeps(role, rc);
      const res = await call(makeAppHandler(deps), {
        method: "PUT",
        url: "/admin-panel/config",
        headers: authHeaders("t"),
        body: { parameters: { update_check_enabled: "false" } },
      });
      expect(res.statusCode, role).toBe(expected);
      if (expected === 200) {
        expect(rc.published).toHaveLength(1);
        expect(deps.store.rows("admin_activity_logs").some((a) => a["action"] === "config.update")).toBe(true);
      } else {
        expect(rc.published).toHaveLength(0);
      }
    }
  });

  it("rejects invalid values over HTTP with 400", async () => {
    const handler = makeAppHandler(await dashboardDeps("owner", new FakeRemoteConfig()));
    const res = await call(handler, {
      method: "PUT",
      url: "/admin-panel/config",
      headers: authHeaders("t"),
      body: { parameters: { liquid_glass_enabled: "yes" } },
    });
    expect(res.statusCode).toBe(400);
  });

  it("answers 503 when the Remote Config transport is not configured", async () => {
    const handler = makeAppHandler(await dashboardDeps("owner"));
    const get = await call(handler, { method: "GET", url: "/admin-panel/config", headers: authHeaders("t") });
    expect(get.statusCode).toBe(503);
    const put = await call(handler, {
      method: "PUT",
      url: "/admin-panel/config",
      headers: authHeaders("t"),
      body: { parameters: { feedback_enabled: "false" } },
    });
    expect(put.statusCode).toBe(503);
  });
});
