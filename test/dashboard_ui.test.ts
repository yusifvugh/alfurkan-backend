import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Static contract for the admin dashboard: the HTML ids the script reaches
// for must exist, every control-panel section must be present, and the page
// must talk to the real API routes (no dead endpoints after a refactor).
const html = readFileSync("public/admin.html", "utf8");
const js = readFileSync("public/admin.js", "utf8");

describe("admin dashboard UI contract", () => {
  it("admin.js parses as classic JavaScript", () => {
    expect(() => new Function(js)).not.toThrow();
  });

  it("only references element ids that exist in admin.html", () => {
    const ids = [...js.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(20);
    const missing = [...new Set(ids)].filter((id) => !html.includes(`id="${id}"`));
    expect(missing).toEqual([]);
  });

  it("has the full control-panel sections, overview first", () => {
    for (const label of ["نظرة عامة", "البلاغات", "الإشعارات", "التحديثات", "ميزات التطبيق"]) {
      expect(html).toContain(label);
    }
    expect(html.indexOf("نظرة عامة")).toBeLessThan(html.indexOf("البلاغات"));
    expect(html).toContain("تأثير فوري بدون إصدار");
  });

  it("wires every section to the real admin endpoints", () => {
    for (const endpoint of [
      "/admin-panel/stats",
      "/admin-panel/overview",
      "/admin-panel/config",
      "/admin-panel/notifications/send",
      "/admin-panel/notifications",
      "/admin-panel/releases/android/stats",
      "/admin-panel/releases/android/history",
      "/admin/releases/android",
      "/admin/releases/android/withdraw",
      "/admin/me",
    ]) {
      expect(js, endpoint).toContain(endpoint);
    }
  });

  it("makes forced vs optional, min version, APK/store URL and announce explicit", () => {
    for (const id of ["relModeForced", "relModeOptional", "relMin", "relApk", "relStore", "relAnnounce"]) {
      expect(html, id).toContain(`id="${id}"`);
    }
  });

  it("previews and confirms notifications before sending", () => {
    expect(html).toContain('id="annPreview"');
    expect(js).toContain("function previewCard");
    expect(js).toContain("function confirmAction");
  });

  it("configures the known feature flags and a generic editor", () => {
    for (const id of ["cfgUpdateCheck", "cfgFeedback", "cfgLiquidGlass", "cfgMinVersion", "cfgGenericKey", "cfgGenericValue"]) {
      expect(html, id).toContain(`id="${id}"`);
    }
  });

  it("no longer offers the developer chat destination", () => {
    expect(html).not.toContain('value="chat"');
    expect(js).not.toMatch(/\bchat\b/);
  });

  it("is Arabic-first RTL with a light/dark theme toggle", () => {
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('html[data-theme="dark"]');
    expect(html).toContain('id="themeToggle"');
    expect(js).toContain("prefers-color-scheme");
    expect(js).toContain("alfurkan_theme");
  });

  it("has the update lifecycle card: stats, edit form, withdraw and history", () => {
    for (const id of ["relStats", "relStatsState", "relBadges", "relWithdrawBtn", "relHistory", "relHistoryState"]) {
      expect(html, id).toContain(`id="${id}"`);
    }
    // The withdraw confirmation must explain the resume re-check.
    expect(js).toContain("resume");
    expect(js).toContain("سحب التحديث");
    // Counts model labels shown next to the numbers.
    for (const label of ["عُرض", "نقر", "تجاهل", "ثبّت", "نقر/عرض"]) {
      expect(js, label).toContain(label);
    }
  });

  it("renders a notification-center list whose rows open a phone-frame preview", () => {
    for (const id of ["notifList", "notifListState", "notifRefreshBtn", "notifModal", "notifModalClose", "notifPhoneTitle", "notifPhoneBody", "notifPhoneAction", "notifPhoneRoute", "notifModalMeta"]) {
      expect(html, id).toContain(`id="${id}"`);
    }
    expect(html).toContain('class="phone"');
    expect(js).toContain("function openNotificationPreview");
    expect(js).toContain("function renderNotifications");
    expect(js).toContain("row.addEventListener(\"click\"");
  });
});
