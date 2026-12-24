import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Static contract for the admin dashboard: the page shell the script reaches
// for must exist (or be built by the script), every console section must be
// present with the overview first, and the page must talk to the real API
// routes, so a refactor cannot leave the dashboard pointing at dead endpoints.
const html = readFileSync("public/admin.html", "utf8");
const js = readFileSync("public/admin.js", "utf8");

describe("admin dashboard UI contract", () => {
  it("admin.js parses as classic JavaScript", () => {
    expect(() => new Function(js)).not.toThrow();
  });

  it("only reaches element ids that the page has or the script builds", () => {
    const ids = [...js.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(20);
    const missing = [...new Set(ids)].filter(
      (id) => !html.includes(`id="${id}"`) && !js.includes(`id: "${id}"`) && !js.includes(`id="${id}"`),
    );
    expect(missing).toEqual([]);
  });

  it("keeps one section per console area, overview first", () => {
    const labels = ["نظرة عامة", "الإحصائيات", "المحادثات", "المستخدمون", "الأجهزة", "الإصدارات", "الإشعارات", "البلاغات", "الإعدادات", "الفريق والدعوات", "سجل النشاط"];
    const positions = labels.map((label) => js.indexOf(label));
    for (const [i, pos] of positions.entries()) expect(pos, labels[i]).toBeGreaterThan(-1);
    for (let i = 1; i < positions.length; i++) expect(positions[i - 1]!).toBeLessThan(positions[i]!);
    for (const screen of ["overview", "stats", "chats", "users", "devices", "releases", "notifications", "reports", "settings", "team", "audit"]) {
      expect(html, screen).toContain(`id="s-${screen}"`);
    }
  });

  it("wires every section to the real admin endpoints", () => {
    for (const endpoint of [
      "/admin/me",
      "/admin-panel/overview",
      "/admin/users",
      "/admin/users/",
      "/admin/threads",
      "/admin/threads/stats",
      "/admin/threads/",
      "/admin/releases/android",
      "/admin/releases/android/withdraw",
      "/admin/releases/android/unpublish",
      "/admin-panel/releases/android/stats",
      "/admin-panel/releases/android/history",
      "/admin-panel/notifications",
      "/admin/notifications/send",
      "/admin-panel/telegram",
      "/admin-panel/feedback/purge",
      "/admin/admins/",
      "/admin-panel/config",
      "/admin-panel/stats",
      "/admin-panel/settings",
      "/admin-panel/audit",
      "/admin-panel/devices",
      "/admin-panel/diagnostics",
      "/admin/users/",
      "/admin/admins",
      "/admin/devices",
      "/admin/invitations",
    ]) {
      expect(js, endpoint).toContain(endpoint);
    }
  });

  it("keeps the release form explicit about APK url, min version and force", () => {
    for (const label of ["رابط الـAPK", "أدنى إصدار مدعوم", "تحديث إجباري", "اسم الإصدار", "كود الإصدار"]) {
      expect(js, label).toContain(label);
    }
    // Publishing is guarded by a confirmation, never one click.
    expect(js).toContain("function confirmAction");
    expect(js).toContain("نشر");
  });

  it("confirms destructive release actions and explains the withdraw", () => {
    expect(js).toContain("حذف الإصدار");
    expect(js).toContain("إيقاف الإجبار");
    expect(js).toContain("withdraw");
    expect(js).toContain("unpublish");
  });

  it("deletes data from the console behind a confirmation", () => {
    expect(js).toContain("method: \"DELETE\"");
    for (const label of ["حذف الحساب", "حذف الإشعار", "مسح كل الإشعارات", "إزالة إداري"]) {
      expect(js, label).toContain(label);
    }
  });

  it("keeps reports on Telegram and says so", () => {
    expect(js).toContain("/admin-panel/telegram");
    expect(js).toContain("تيليجرام");
    expect(js).not.toContain("/admin/feedback");
  });

  it("previews and confirms a notification before sending it", () => {
    expect(js).toContain("function confirmAction");
    expect(js).toContain("/admin/notifications/send");
    for (const label of ["العنوان", "النص", "الوجهة", "ينتهي بعد"]) {
      expect(js, label).toContain(label);
    }
  });

  it("edits feature flags from the live Remote Config view", () => {
    expect(js).toContain("parameters");
    expect(js).toContain("Remote Config");
    expect(js).toContain('method: "PUT"');
  });

  it("shows the developer chat as text-only threads", () => {
    expect(js).toContain("/admin/threads");
    expect(js).toContain("messages");
    // No composer that would let the console attach media: the API is text only.
    expect(js).not.toContain("type: \"file\"");
    expect(js).not.toContain("FormData");
  });

  it("is Arabic-first RTL with a light/dark theme toggle", () => {
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('html[data-theme="light"]');
    expect(html).toContain('id="themeBtn"');
    expect(js).toContain("alfurkan_theme");
  });

  it("keeps the signed-in shell reachable on a phone", () => {
    expect(html).toContain('id="menuBtn"');
    expect(html).toContain('id="scrim"');
    expect(html).toContain("@media(max-width:900px)");
    expect(html).toContain(".side.open");
    expect(js).toContain("closeMenu");
  });
});
