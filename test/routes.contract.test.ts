import { describe, it, expect } from "vitest";
import { buildRoutes, buildFeedbackRoutes } from "../src/routes/handlers.js";
import { PERMISSIONS, type AuthPolicy, type Permission } from "../src/domain/roles.js";
import { makeDeps } from "./fakes.js";

const VALID_POLICIES: AuthPolicy[] = [
  "active_admin",
  "authenticated_invited",
  "mfa_pending",
  "active_admin_or_mfa_pending",
  "authenticated",
  "public",
  "dashboard_token",
];

// Expected route manifest (method + pattern + policy + optional permission).
// This is the automated contract check: the router must match this exactly.
const EXPECTED: Array<{ method: string; pattern: string; policy: AuthPolicy; permission?: Permission }> = [
  { method: "GET", pattern: "/admin-panel/stats", policy: "dashboard_token", permission: "analytics.read" },
  { method: "GET", pattern: "/admin-panel/audit", policy: "dashboard_token", permission: "audit.read" },
  { method: "GET", pattern: "/admin-panel/settings", policy: "dashboard_token", permission: "settings.read" },
  { method: "PUT", pattern: "/admin-panel/settings", policy: "dashboard_token", permission: "config.update" },
  { method: "GET", pattern: "/admin-panel/diagnostics", policy: "dashboard_token", permission: "monitoring.read" },
  { method: "GET", pattern: "/admin-panel/devices", policy: "dashboard_token", permission: "devices.read" },
  { method: "DELETE", pattern: "/admin-panel/devices/{deviceId}", policy: "dashboard_token", permission: "data.delete" },
  { method: "GET", pattern: "/admin/users/{uid}", policy: "dashboard_token", permission: "users.read" },
  { method: "POST", pattern: "/admin/users/{uid}/suspend", policy: "dashboard_token", permission: "users.suspend" },
  { method: "DELETE", pattern: "/admin/users/{uid}/devices", policy: "dashboard_token", permission: "users.privacy" },
  { method: "DELETE", pattern: "/admin/threads/{uid}", policy: "dashboard_token", permission: "chat.write" },
  { method: "GET", pattern: "/health", policy: "public" },
  { method: "POST", pattern: "/feedback", policy: "authenticated" },
  { method: "GET", pattern: "/feedback/mine", policy: "authenticated" },
  { method: "GET", pattern: "/releases/{platform}", policy: "public" },
  { method: "POST", pattern: "/releases/{platform}/events", policy: "public" },
  { method: "GET", pattern: "/admin-panel/public-config", policy: "public" },
  { method: "POST", pattern: "/me/thread/messages", policy: "authenticated" },
  { method: "GET", pattern: "/me/thread", policy: "authenticated" },
  { method: "POST", pattern: "/me/thread/read", policy: "authenticated" },
  { method: "DELETE", pattern: "/me/thread", policy: "authenticated" },
  { method: "POST", pattern: "/me/devices", policy: "authenticated" },
  { method: "POST", pattern: "/me/devices/unregister", policy: "authenticated" },
  { method: "GET", pattern: "/me/notifications", policy: "authenticated" },
  { method: "POST", pattern: "/me/notifications/read-all", policy: "authenticated" },
  { method: "POST", pattern: "/me/notifications/{notificationId}/read", policy: "authenticated" },
  { method: "POST", pattern: "/admin/auth/google", policy: "authenticated" },
  { method: "GET", pattern: "/admin/me", policy: "active_admin_or_mfa_pending", permission: "admin.profile.read" },
  { method: "POST", pattern: "/admin/mfa/complete", policy: "mfa_pending" },
  { method: "POST", pattern: "/admin/step-up/challenges", policy: "active_admin" },
  { method: "GET", pattern: "/admin/invitations", policy: "active_admin", permission: "admins.manage" },
  { method: "POST", pattern: "/admin/invitations", policy: "active_admin", permission: "admins.manage" },
  { method: "POST", pattern: "/admin/invitations/accept", policy: "authenticated_invited" },
  { method: "POST", pattern: "/admin/invitations/{invitationId}/revoke", policy: "active_admin", permission: "admins.manage" },
  { method: "POST", pattern: "/admin/invitations/{invitationId}/resend", policy: "active_admin", permission: "admins.manage" },
  { method: "POST", pattern: "/admin/admins/{adminId}/revoke-sessions", policy: "active_admin", permission: "admins.revoke" },
  { method: "GET", pattern: "/admin/devices", policy: "active_admin", permission: "devices.read" },
  { method: "POST", pattern: "/admin/devices", policy: "active_admin" },
  { method: "PATCH", pattern: "/admin/devices/{deviceId}", policy: "active_admin" },
  { method: "DELETE", pattern: "/admin/devices/{deviceId}", policy: "active_admin" },
  { method: "GET", pattern: "/admin/releases/{platform}", policy: "active_admin", permission: "release.read" },
  { method: "POST", pattern: "/admin/releases/{platform}/withdraw", policy: "active_admin", permission: "release.write" },
  { method: "POST", pattern: "/admin/releases/{platform}/unpublish", policy: "active_admin", permission: "release.write" },
  { method: "GET", pattern: "/admin/users", policy: "dashboard_token", permission: "users.read" },
  { method: "DELETE", pattern: "/admin/users/{uid}", policy: "dashboard_token", permission: "users.privacy" },
  { method: "DELETE", pattern: "/admin/admins/{adminId}", policy: "dashboard_token", permission: "admins.manage" },
  { method: "DELETE", pattern: "/admin-panel/notifications/{notificationId}", policy: "dashboard_token", permission: "data.delete" },
  { method: "DELETE", pattern: "/admin-panel/notifications", policy: "dashboard_token", permission: "data.delete" },
  { method: "POST", pattern: "/admin-panel/feedback/purge", policy: "dashboard_token", permission: "data.delete" },
  { method: "GET", pattern: "/admin-panel/telegram", policy: "dashboard_token", permission: "notifications.send" },
  { method: "POST", pattern: "/admin-panel/telegram/test", policy: "dashboard_token", permission: "notifications.send" },
  { method: "GET", pattern: "/admin/threads/stats", policy: "dashboard_token", permission: "chat.read" },
  { method: "GET", pattern: "/admin/threads", policy: "dashboard_token", permission: "chat.read" },
  { method: "GET", pattern: "/admin/threads/{uid}", policy: "dashboard_token", permission: "chat.read" },
  { method: "POST", pattern: "/admin/threads/{uid}/messages", policy: "dashboard_token", permission: "chat.write" },
  { method: "POST", pattern: "/admin/threads/{uid}/read", policy: "dashboard_token", permission: "chat.read" },
  { method: "PATCH", pattern: "/admin/threads/{uid}", policy: "dashboard_token", permission: "chat.write" },
  { method: "GET", pattern: "/admin/admins", policy: "active_admin", permission: "admins.read" },
  { method: "GET", pattern: "/admin-panel/overview", policy: "dashboard_token", permission: "dashboard.read" },
  { method: "GET", pattern: "/admin-panel/releases/{platform}/stats", policy: "dashboard_token", permission: "release.read" },
  { method: "GET", pattern: "/admin-panel/releases/{platform}/history", policy: "dashboard_token", permission: "release.read" },
  { method: "GET", pattern: "/admin-panel/notifications", policy: "dashboard_token", permission: "notifications.read" },
  { method: "GET", pattern: "/admin-panel/config", policy: "dashboard_token", permission: "config.read" },
  { method: "PUT", pattern: "/admin-panel/config", policy: "dashboard_token", permission: "config.update" },
  { method: "PUT", pattern: "/admin/releases/{platform}", policy: "active_admin", permission: "release.write" },
  { method: "POST", pattern: "/admin/notifications/send", policy: "active_admin", permission: "notifications.send" },
  { method: "POST", pattern: "/admin-panel/notifications/send", policy: "dashboard_token", permission: "notifications.send" },
];

describe("router contract consistency", () => {
  const routes = [...buildFeedbackRoutes(), ...buildRoutes()];

  it("matches the expected route manifest exactly", () => {
    const actual = routes
      .map((r) => ({ method: r.method, pattern: r.pattern, policy: r.policy, permission: r.permission }))
      .sort((a, b) => (a.method + a.pattern).localeCompare(b.method + b.pattern));
    const expected = [...EXPECTED].sort((a, b) => (a.method + a.pattern).localeCompare(b.method + b.pattern));
    expect(actual).toEqual(expected);
  });

  it("declares a valid policy on every route", () => {
    for (const r of routes) expect(VALID_POLICIES).toContain(r.policy);
  });

  it("has no duplicate method+pattern", () => {
    const keys = routes.map((r) => `${r.method} ${r.pattern}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("restricts mfa_pending to /admin/me and mfa/complete only", () => {
    const mfaPendingRoutes = routes.filter((r) => r.policy === "mfa_pending").map((r) => r.pattern);
    expect(mfaPendingRoutes.sort()).toEqual(["/admin/mfa/complete"].sort());
    const me = routes.find((r) => r.pattern === "/admin/me");
    expect(me?.policy).toBe("active_admin_or_mfa_pending");
  });

  it("uses only declared permission identifiers", () => {
    const valid = new Set<string>(PERMISSIONS);
    for (const r of routes) {
      if (r.permission) expect(valid.has(r.permission)).toBe(true);
    }
  });

  it("gates notification sends on notifications.send (MVP since FCM launch)", () => {
    const sends = routes.filter((r) => r.pattern.endsWith("/notifications/send"));
    expect(sends.length).toBe(2);
    for (const r of sends) expect(r.permission).toBe("notifications.send");
  });

  it("separates Remote Config read from update", () => {
    const get = routes.find((r) => r.method === "GET" && r.pattern === "/admin-panel/config");
    const put = routes.find((r) => r.method === "PUT" && r.pattern === "/admin-panel/config");
    expect(get?.permission).toBe("config.read");
    expect(put?.permission).toBe("config.update");
    for (const r of [get, put]) expect(r?.policy).toBe("dashboard_token");
  });

  it("keeps admin routes under /admin/** and the public feedback route at /feedback", () => {
    for (const r of routes) {
      const ok =
        r.pattern.startsWith("/admin/") ||
        (r.policy === "dashboard_token" && r.pattern.startsWith("/admin-panel/")) ||
        (r.pattern === "/feedback" || r.pattern.startsWith("/feedback/")) ||
        r.pattern.startsWith("/releases/") ||
        r.pattern.startsWith("/me/") ||
        r.pattern === "/admin-panel/public-config" ||
        r.pattern === "/health";
      expect(ok).toBe(true);
    }
  });
});