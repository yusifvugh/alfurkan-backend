"use strict";

// AL-FURKAN admin dashboard logic. The API is the only source of truth:
// every action goes through a real Firebase Bearer session and the server
// enforces role + permission on each route.
(() => {
  const $ = (id) => document.getElementById(id);
  const STATUS_LABELS = {
    received: "وصل حديثًا", under_review: "قيد المراجعة", investigating: "قيد التحقق",
    in_progress: "قيد التنفيذ", waiting_for_info: "بانتظار معلومة", resolved: "تم الحل",
    cannot_reproduce: "تعذر التكرار", declined: "مرفوض",
  };
  const CATEGORY_LABELS = {
    reader: "القارئ", library: "المكتبة", prayer: "الصلاة", audio: "الصوت",
    design: "التصميم", other: "أخرى", general: "عام", quran_content: "محتوى قرآني",
    performance: "الأداء", offline: "الأوفلاين", sync: "المزامنة",
  };
  const PRIORITY_LABELS = { critical: "حرجة", high: "عالية", medium: "متوسطة", low: "منخفضة" };
  const TYPE_LABELS = { bug: "خطأ", suggestion: "اقتراح", rating: "تقييم", other: "أخرى" };
  const SEVERITY_LABELS = { normal: "عادي", annoying: "مزعج", crash: "انهيار" };
  const ROUTE_LABELS = {
    reader: "القارئ", releases: "التحديثات", prayer: "الصلاة", azkar: "الأذكار",
    khatma: "الختمة", settings: "الإعدادات",
  };
  const ROUTE_ACTIONS = {
    reader: "فتح القارئ", releases: "عرض التحديث", prayer: "مواقيت الصلاة",
    azkar: "فتح الأذكار", khatma: "فتح الختمة", settings: "فتح الإعدادات",
  };
  const KIND_LABELS = {
    announcement: "إعلان", reply: "رد", release: "تحديث", maintenance: "صيانة", custom: "مخصص",
  };
  const HISTORY_LABELS = {
    "release.update": "نشر/تعديل الإصدار",
    "release.announced": "إعلان تحديث",
    "release.withdraw": "سحب التحديث",
  };

  // Constant inline SVG icons (never user content): keep the UI framework-free.
  const svg = (paths) =>
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    paths + "</svg>";
  const ICON_BY_KIND = {
    announcement: svg('<path d="M12 3a5 5 0 0 0-5 5v3l-2 4h14l-2-4V8a5 5 0 0 0-5-5Z"/><path d="M10 18a2 2 0 0 0 4 0"/>'),
    reply: svg('<path d="M4 5h16v11H9l-5 4V5Z"/>'),
    release: svg('<path d="M12 3v10"/><path d="m8 9 4 4 4-4"/><path d="M5 17v2h14v-2"/>'),
    maintenance: svg('<path d="M21 6a5 5 0 0 1-6 6L7 20l-3-3 8-8a5 5 0 0 1 6-6l-3 3 3 3 3-3Z"/>'),
    custom: svg('<path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4L12 2Z"/>'),
  };

  const state = {
    googleUser: null,
    apiBase: localStorage.getItem("alfurkan_admin_api") || (location.origin + "/api/v1"),
    items: [],
    nextCursor: null,
    selectedId: null,
    permissions: null, // null = unknown: show everything, the server enforces
    activeTab: "overview",
    config: null,
    release: null,
    notifications: [],
    pendingConfig: {},
  };

  // ── Small helpers ────────────────────────────────────────
  function toast(msg, isErr) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.toggle("err", !!isErr);
    t.classList.remove("hidden");
    clearTimeout(toast._h);
    toast._h = setTimeout(() => t.classList.add("hidden"), 3200);
  }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }
  function fmtDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "short" }).format(d);
  }
  function fmtNum(n) {
    const v = Number(n);
    return Number.isFinite(v) ? v.toLocaleString("en-US") : "—";
  }
  function kvRow(dl, k, v) {
    if (v == null || v === "") return;
    dl.appendChild(el("dt", null, k));
    dl.appendChild(el("dd", null, v));
  }

  // ── Theme (light/dark, remembered; no framework) ────────
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const btn = $("themeToggle");
    if (btn) {
      btn.textContent = theme === "dark" ? "☀" : "☾";
      btn.setAttribute("aria-label", theme === "dark" ? "التبديل إلى المظهر الفاتح" : "التبديل إلى المظهر الداكن");
    }
    try { localStorage.setItem("alfurkan_theme", theme); } catch (_) {}
  }
  applyTheme(
    (() => {
      try { return localStorage.getItem("alfurkan_theme"); } catch (_) { return null; }
    })() ||
      (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  );
  $("themeToggle").addEventListener("click", () =>
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"),
  );

  // ── API ─────────────────────────────────────────────────
  async function api(path, opts = {}) {
    const headers = {
      "content-type": "application/json",
      ...(opts.headers || {}),
    };
    if (!state.googleUser) {
      showGate("سجّل الدخول بجوجل أولًا.");
      throw new Error("unauthorized");
    }
    headers.authorization = "Bearer " + (await state.googleUser.getIdToken());
    const res = await fetch(state.apiBase.replace(/\/$/, "") + path, {
      ...opts,
      headers,
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (res.status === 401) {
      state.googleUser = null;
      try { if (window.firebase && firebase.apps.length) await firebase.auth().signOut(); } catch (_) {}
      showGate("الجلسة غير صالحة أو منتهية — سجّل الدخول من جديد.");
      throw new Error("unauthorized");
    }
    if (res.status === 403) {
      const msg = body && body.message && body.message !== "Forbidden" ? body.message : "ليست لديك صلاحية لهذا الإجراء.";
      throw new Error(msg);
    }
    if (!res.ok) {
      const msg = (body && body.message) || ("خطأ " + res.status);
      throw new Error(msg);
    }
    return body;
  }

  // ── Gate ────────────────────────────────────────────────
  function showGate(msg) {
    $("app").classList.add("hidden");
    $("gate").classList.remove("hidden");
    $("apiBaseInput").value = state.apiBase;
    if (msg) {
      const e = $("gateError");
      e.textContent = msg;
      e.classList.remove("hidden");
    }
  }
  function showApp() {
    $("gate").classList.add("hidden");
    $("app").classList.remove("hidden");
  }
  $("googleBtn").addEventListener("click", async () => {
    const ge = $("gateError");
    ge.classList.add("hidden");
    try {
      state.apiBase = $("apiBaseInput").value.trim() || (location.origin + "/api/v1");
      localStorage.setItem("alfurkan_admin_api", state.apiBase);
      const cfgRes = await fetch(state.apiBase.replace(/\/$/, "") + "/admin-panel/public-config");
      const cfg = await cfgRes.json();
      if (!cfg.firebaseWeb || !cfg.firebaseWeb.apiKey) {
        throw new Error("إعدادات دخول جوجل غير مهيأة على الخادم (FIREBASE_WEB_API_KEY).");
      }
      if (!window.firebase) throw new Error("مكتبة Firebase لم تُحمّل — تحقق من الاتصال.");
      if (!firebase.apps.length) firebase.initializeApp(cfg.firebaseWeb);
      const provider = new firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({
        login_hint: cfg.developerEmail || undefined,
        prompt: "select_account",
      });
      const result = await firebase.auth().signInWithPopup(provider);
      const idToken = await result.user.getIdToken();
      const res = await fetch(state.apiBase.replace(/\/$/, "") + "/admin/auth/google", {
        method: "POST",
        headers: { authorization: "Bearer " + idToken, "content-type": "application/json" },
        body: "{}",
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        await firebase.auth().signOut();
        throw new Error((body && body.message) || ("خطأ " + res.status));
      }
      state.googleUser = result.user;
      showApp();
      await loadMe();
      await refreshAll();
    } catch (e) {
      if (e && e.code === "auth/popup-closed-by-user") return;
      ge.textContent = "تعذّر الدخول بجوجل: " + ((e && e.message) || e);
      ge.classList.remove("hidden");
    }
  });
  $("logoutBtn").addEventListener("click", async () => {
    state.googleUser = null;
    state.permissions = null;
    state.config = null;
    state.release = null;
    state.notifications = [];
    try { if (window.firebase && firebase.apps.length) await firebase.auth().signOut(); } catch (_) {}
    showGate("تم تسجيل الخروج.");
  });
  $("gateForm").addEventListener("submit", (e) => {
    e.preventDefault();
    $("googleBtn").click();
  });

  // ── Permissions + tabs ──────────────────────────────────
  function can(permission) {
    return !state.permissions || state.permissions.includes(permission);
  }
  function applyPermissions() {
    document.querySelectorAll("[data-permission]").forEach((node) => {
      node.classList.toggle("hidden", !can(node.dataset.permission));
    });
    const active = document.querySelector('.tab[data-tab="' + state.activeTab + '"]');
    if (!active || active.classList.contains("hidden")) {
      const first = [...document.querySelectorAll(".tab")].find((b) => !b.classList.contains("hidden"));
      if (first) activateTab(first.dataset.tab);
    }
  }
  async function loadMe() {
    try {
      const me = await api("/admin/me");
      state.permissions = Array.isArray(me.permissions) ? me.permissions : [];
      $("whoami").textContent = "الدور: " + (me.roleTemplate || "—") + " • " + state.permissions.length + " صلاحية";
    } catch (e) {
      if (e.message === "unauthorized") return; // the gate is already shown
      // Keep the UI usable when /admin/me fails: every route still enforces
      // the real permission server-side, so nothing is weakened.
      state.permissions = null;
    }
    applyPermissions();
  }
  function activateTab(name) {
    const btn = document.querySelector('.tab[data-tab="' + name + '"]');
    if (!btn || btn.classList.contains("hidden")) return;
    state.activeTab = name;
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== "tab-" + name));
    if (name === "config") loadConfig().catch(showLoadError);
    if (name === "updates") {
      loadRelease().catch(showLoadError);
      loadReleaseStats().catch(showLoadError);
      loadReleaseHistory().catch(showLoadError);
    }
    if (name === "notifications") loadNotifications().catch(showLoadError);
  }
  function showLoadError(e) {
    if (e.message !== "unauthorized") toast("تعذّر التحميل: " + e.message, true);
  }
  document.querySelectorAll(".tab").forEach((b) => {
    b.addEventListener("click", () => activateTab(b.dataset.tab));
  });

  // ── Confirmation modal ─────────────────────────────────
  function confirmAction(title, content) {
    return new Promise((resolve) => {
      $("confirmTitle").textContent = title;
      const body = $("confirmBody");
      body.innerHTML = "";
      if (typeof content === "string") body.textContent = content;
      else if (content) body.appendChild(content);
      $("confirmModal").classList.remove("hidden");
      const finish = (ok) => {
        $("confirmModal").classList.add("hidden");
        $("confirmOk").removeEventListener("click", onOk);
        $("confirmCancel").removeEventListener("click", onCancel);
        resolve(ok);
      };
      const onOk = () => finish(true);
      const onCancel = () => finish(false);
      $("confirmOk").addEventListener("click", onOk);
      $("confirmCancel").addEventListener("click", onCancel);
    });
  }

  // ── Filters ────────────────────────────────────────────
  function fillSelect(sel, entries, allLabel) {
    sel.innerHTML = "";
    const all = document.createElement("option");
    all.value = "";
    all.textContent = allLabel;
    sel.appendChild(all);
    for (const [value, label] of entries) {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = label;
      sel.appendChild(o);
    }
  }
  fillSelect($("statusFilter"), Object.entries(STATUS_LABELS), "كل الحالات");
  fillSelect($("categoryFilter"), Object.entries(CATEGORY_LABELS), "كل التصنيفات");
  fillSelect($("dStatus"), Object.entries(STATUS_LABELS), "اختر حالة…");
  for (const id of ["statusFilter", "categoryFilter", "priorityFilter", "unansweredOnly"]) {
    $(id).addEventListener("change", () => loadList(true));
  }
  $("searchInput").addEventListener("input", () => renderList());

  // ── Stats + overview ───────────────────────────────────
  async function loadStats() {
    const s = await api("/admin-panel/stats");
    const row = $("statsRow");
    row.innerHTML = "";
    const cards = [
      ["الكل", s.total, ""],
      ["بدون رد", s.unanswered, "unanswered"],
      ["وصل حديثًا", s.byStatus?.received ?? 0, "received"],
      ["قيد التنفيذ", s.byStatus?.in_progress ?? 0, "in_progress"],
      ["تم الحل", s.byStatus?.resolved ?? 0, "resolved"],
    ];
    for (const [label, num, filter] of cards) {
      const c = el("div", "stat");
      c.appendChild(el("div", "num", fmtNum(num)));
      c.appendChild(el("div", "lab", label + (s.capped ? " (من آخر ١٠٠ لكل حالة)" : "")));
      c.addEventListener("click", () => {
        const f = $("statusFilter");
        if (filter === "unanswered") {
          $("unansweredOnly").value = "1";
          f.value = "";
        } else {
          $("unansweredOnly").value = "";
          f.value = filter;
        }
        activateTab("feedback");
        loadList(true);
      });
      row.appendChild(c);
    }
    $("heroFeedbackChip").textContent = "البلاغات: " + fmtNum(s.total) + " • بدون رد: " + fmtNum(s.unanswered);
    $("connState").textContent = "متصل بـ " + state.apiBase;
  }

  async function loadOverview() {
    const o = await api("/admin-panel/overview");
    const grid = $("overviewGrid");
    grid.innerHTML = "";
    const cards = [
      ["آخر إصدار", o.release ? (o.release.latestVersionName + " (+" + o.release.latestVersionCode + ")") : "غير منشور"],
      ["أجهزة المستخدمين", o.counts.userDevices.count + (o.counts.userDevices.capped ? "+" : "")],
      ["أجهزة الأدمن", o.counts.adminDevices],
      ["إشعارات مرسلة", o.counts.notificationsSent.count],
      ["دعوات معلقة", o.counts.invitations.pending],
      ["مهام معلقة", o.counts.outboxPending.email + o.counts.outboxPending.adminAction],
    ];
    for (const [label, num] of cards) {
      const c = el("div", "stat");
      c.appendChild(el("div", "num", num));
      c.appendChild(el("div", "lab", label));
      grid.appendChild(c);
    }
    if (o.release) {
      $("heroReleaseChip").textContent =
        "التحديث: " + o.release.latestVersionName + (o.release.force ? " • إجباري" : " • اختياري");
    } else {
      $("heroReleaseChip").textContent = "التحديث: لا يوجد إصدار منشور";
    }
    const missing = (o.system && o.system.missingConfig) || [];
    $("overviewSys").textContent =
      "حالة النظام: " + (missing.length ? ("متغيرات ناقصة: " + missing.join(", ")) : "سليم") +
      " • فحص التطبيقات: " + (o.system ? o.system.appCheckMode : "-") +
      (o.counts.notificationsSent.last ? " • آخر إشعار: " + o.counts.notificationsSent.last.title : "");
    if (o.consoleLinks) {
      $("linkCrashlytics").href = o.consoleLinks.crashlytics;
      $("linkAnalytics").href = o.consoleLinks.analytics;
      $("linkPerformance").href = o.consoleLinks.performance;
    }
  }

  // ── Feedback list ──────────────────────────────────────
  function listQuery(cursor) {
    const p = new URLSearchParams();
    p.set("limit", "50");
    const st = $("statusFilter").value;
    const cat = $("categoryFilter").value;
    if (st) p.set("status", st);
    if (cat) p.set("category", cat);
    if (cursor) p.set("cursor", cursor);
    return "/admin-panel/feedback?" + p.toString();
  }
  async function loadList(reset) {
    try {
      const rows = await api(listQuery(reset ? null : state.nextCursor));
      const arr = Array.isArray(rows) ? rows : [];
      if (reset) state.items = arr; else state.items = state.items.concat(arr);
      state.nextCursor = arr.length ? arr[arr.length - 1].createdAt : null;
      $("moreBtn").classList.toggle("hidden", arr.length < 50);
      renderList();
    } catch (e) {
      if (e.message !== "unauthorized") toast("تعذّر تحميل القائمة: " + e.message, true);
    }
  }
  $("moreBtn").addEventListener("click", () => loadList(false));

  function filteredItems() {
    const q = $("searchInput").value.trim();
    const pr = $("priorityFilter").value;
    const unans = $("unansweredOnly").value === "1";
    return state.items.filter((r) => {
      if (pr && r.priority !== pr) return false;
      if (unans && (r.responses?.length || 0) > 0) return false;
      if (q) {
        const hay = [r.message, r.title, r.referenceId, r.category, r.appVersion]
          .filter(Boolean).join(" ");
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }
  function renderList() {
    const box = $("list");
    box.innerHTML = "";
    const items = filteredItems();
    $("listTitle").textContent = "البلاغات (" + items.length + ")";
    if (!items.length) {
      box.appendChild(el("div", "empty", "لا توجد بلاغات مطابقة حاليًا."));
      return;
    }
    for (const r of items) {
      const card = el("article", "row-card" + (r.feedbackId === state.selectedId ? " selected" : "") +
        ((r.responses?.length || 0) === 0 && r.status !== "resolved" ? " unanswered" : ""));
      const top = el("div", "row-top");
      top.appendChild(el("span", "ref", r.referenceId || r.feedbackId));
      top.appendChild(el("span", "chip st-" + r.status, STATUS_LABELS[r.status] || r.status));
      top.appendChild(el("span", "chip pr-" + r.priority, PRIORITY_LABELS[r.priority] || r.priority));
      top.appendChild(el("span", "chip", CATEGORY_LABELS[r.category] || r.category));
      if ((r.responses?.length || 0) > 0) {
        top.appendChild(el("span", "chip badge-count", "ردود: " + r.responses.length));
      }
      card.appendChild(top);
      card.appendChild(el("p", "excerpt", r.title ? r.title + " — " + r.message : r.message));
      const meta = el("div", "meta");
      meta.appendChild(el("span", null, fmtDate(r.createdAt)));
      meta.appendChild(el("span", null, "الإصدار " + (r.appVersion || "—")));
      meta.appendChild(el("span", null, TYPE_LABELS[r.type] || r.type));
      if (r.severity) meta.appendChild(el("span", null, "الخطورة: " + (SEVERITY_LABELS[r.severity] || r.severity)));
      card.appendChild(meta);
      card.addEventListener("click", () => openDetail(r.feedbackId));
      box.appendChild(card);
    }
  }

  // ── Feedback detail ────────────────────────────────────
  async function openDetail(id) {
    state.selectedId = id;
    renderList();
    let r;
    try {
      r = await api("/admin-panel/feedback/" + encodeURIComponent(id));
    } catch (e) {
      if (e.message !== "unauthorized") toast("تعذّر فتح التفاصيل: " + e.message, true);
      return;
    }
    $("detailEmpty").classList.add("hidden");
    $("detailBody").classList.remove("hidden");
    $("dRef").textContent = "بلاغ " + (r.referenceId || r.feedbackId);
    const chips = $("dChips");
    chips.innerHTML = "";
    chips.appendChild(el("span", "chip st-" + r.status, STATUS_LABELS[r.status] || r.status));
    chips.appendChild(el("span", "chip pr-" + r.priority, PRIORITY_LABELS[r.priority] || r.priority));
    chips.appendChild(el("span", "chip", CATEGORY_LABELS[r.category] || r.category));

    const kv = $("dKv");
    kv.innerHTML = "";
    kvRow(kv, "الرسالة", r.message);
    kvRow(kv, "النوع", TYPE_LABELS[r.type] || r.type);
    kvRow(kv, "الخطورة", SEVERITY_LABELS[r.severity] || r.severity);
    kvRow(kv, "الشاشة", r.screen);
    kvRow(kv, "السورة / الآية", r.surah ? (r.surah + (r.ayah ? ":" + r.ayah : "")) : (r.ayah || null));
    kvRow(kv, "التوقع", r.expectedBehavior);
    kvRow(kv, "الفعلي", r.actualBehavior);
    kvRow(kv, "خطوات الوصول", r.steps);
    kvRow(kv, "التكرار", r.frequency);
    kvRow(kv, "الإصدار", r.appVersion + (r.buildNumber ? " (بناء " + r.buildNumber + ")" : ""));
    kvRow(kv, "اللغة", r.locale);
    kvRow(kv, "المنصة", r.platform);
    kvRow(kv, "معرّف المستخدم", r.uid);
    kvRow(kv, "المرجع", r.referenceId);
    kvRow(kv, "أُنشئ", fmtDate(r.createdAt));
    kvRow(kv, "آخر تحديث", fmtDate(r.updatedAt));
    kvRow(kv, "حُلّ في", fmtDate(r.resolvedAt));

    const diagEntries = r.diagnostics ? Object.entries(r.diagnostics) : [];
    $("dDiagWrap").classList.toggle("hidden", diagEntries.length === 0);
    const dg = $("dDiag");
    dg.innerHTML = "";
    for (const [k, v] of diagEntries) kvRow(dg, k, String(v));

    const atts = r.attachmentMeta || [];
    $("dAttachWrap").classList.toggle("hidden", atts.length === 0);
    $("dAttach").textContent = atts.length
      ? atts.map((a) => a.kind + " · " + a.mime + " · " + Math.round((a.bytes || 0) / 1024) + "KB").join(" | ") +
        " — محتوى المرفقات موجود في قناة العمليات فقط، واللوحة تعرض البيانات الوصفية."
      : "";

    const thread = $("dThread");
    thread.innerHTML = "";
    const user = el("div", "thread-msg mine");
    user.appendChild(document.createTextNode(r.message));
    user.appendChild(el("span", "t", "المستخدم · " + fmtDate(r.createdAt)));
    thread.appendChild(user);
    for (const resp of r.responses || []) {
      const m = el("div", "thread-msg theirs");
      m.appendChild(document.createTextNode(resp.message));
      m.appendChild(el("span", "t", "المطوّر · " + fmtDate(resp.createdAt)));
      thread.appendChild(m);
    }
    if (!(r.responses || []).length) {
      thread.appendChild(el("p", "muted", "لا ردود بعد."));
    }

    const notes = $("dNotes");
    notes.innerHTML = "";
    for (const n of r.internalNotes || []) {
      const b = el("div", "note-box");
      b.appendChild(document.createTextNode(n.content));
      b.appendChild(el("span", "t muted", " · " + fmtDate(n.createdAt) + " · " + (n.adminId || "")));
      notes.appendChild(b);
    }
    if (!(r.internalNotes || []).length) notes.appendChild(el("p", "muted", "لا ملاحظات داخلية."));

    const hist = $("dHistory");
    hist.innerHTML = "";
    for (const h of r.statusHistory || []) {
      hist.appendChild(el("div", null,
        fmtDate(h.timestamp) + " — " +
        (h.previousStatus ? (STATUS_LABELS[h.previousStatus] || h.previousStatus) + " ← " : "إنشاء ← ") +
        (STATUS_LABELS[h.newStatus] || h.newStatus) + " (" + (h.changedBy || "") + ")"));
    }

    $("dStatus").value = r.status;
    $("dPriority").value = r.priority;
    $("replyAdvance").checked = false;
    $("replyText").value = "";
    $("noteText").value = "";
  }

  async function patchSelected(patch, okMsg) {
    if (!state.selectedId) return;
    try {
      const updated = await api("/admin-panel/feedback/" + encodeURIComponent(state.selectedId), {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      toast(okMsg);
      await loadStats();
      await loadList(true);
      await openDetail(state.selectedId);
      return updated;
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }
  $("sendReplyBtn").addEventListener("click", () => {
    const text = $("replyText").value.trim();
    if (!text) { toast("اكتب نص الرد أولًا.", true); return; }
    const patch = { response: text };
    if ($("replyAdvance").checked) patch.status = "in_progress";
    patchSelected(patch, "تم إرسال الرد إلى المستخدم.");
  });
  $("saveMetaBtn").addEventListener("click", () => {
    patchSelected(
      { status: $("dStatus").value, priority: $("dPriority").value },
      "تم حفظ الحالة والأولوية."
    );
  });
  $("sendNoteBtn").addEventListener("click", () => {
    const text = $("noteText").value.trim();
    if (!text) { toast("اكتب الملاحظة أولًا.", true); return; }
    patchSelected({ internalNote: text }, "أُضيفت الملاحظة الداخلية.");
  });

  // ── Notifications: compose, preview, confirm ────────────
  function annPayload() {
    const payload = {
      title: $("annTitle").value.trim(),
      body: $("annBody").value.trim(),
      kind: $("annKind").value,
    };
    const route = $("annRoute").value;
    if (route) payload.route = route;
    const targetUid = $("annTarget").value.trim();
    if (targetUid) payload.targetUid = targetUid;
    const expires = parseInt($("annExpiry").value, 10);
    if (Number.isFinite(expires)) payload.expiresInDays = expires;
    return payload;
  }
  function previewCard(payload) {
    const card = el("div", "preview-card");
    const head = el("div", "push-head");
    head.appendChild(el("span", "app-icon", "ف"));
    head.appendChild(el("span", null, "الفرقان"));
    head.appendChild(el("span", "push-time", "الآن"));
    card.appendChild(head);
    card.appendChild(el("div", "pt", payload.title || "عنوان الإعلان"));
    card.appendChild(el("div", "pb", payload.body || "نص الإعلان…"));
    const action = el("div", "push-action", ROUTE_ACTIONS[payload.route] || "فتح");
    card.appendChild(action);
    const bits = [payload.targetUid ? "مستخدم: " + payload.targetUid : "بث لكل المستخدمين"];
    if (payload.route) bits.push("يفتح: " + (ROUTE_LABELS[payload.route] || payload.route));
    if (payload.expiresInDays) bits.push("ينتهي بعد " + payload.expiresInDays + " يوم");
    card.appendChild(el("div", "pm", bits.join(" • ")));
    return card;
  }
  function renderAnnPreview() {
    const box = $("annPreview");
    box.innerHTML = "";
    box.appendChild(previewCard(annPayload()));
  }
  for (const id of ["annTitle", "annBody", "annKind", "annRoute", "annTarget", "annExpiry"]) {
    $(id).addEventListener("input", renderAnnPreview);
    $(id).addEventListener("change", renderAnnPreview);
  }
  $("annSendBtn").addEventListener("click", async () => {
    const payload = annPayload();
    if (!payload.title || !payload.body) {
      toast("اكتب عنوان الإعلان ونصّه أولًا.", true);
      return;
    }
    if (payload.expiresInDays !== undefined && (payload.expiresInDays < 1 || payload.expiresInDays > 365)) {
      toast("مدة الانتهاء يجب أن تكون بين ١ و٣٦٥ يومًا.", true);
      return;
    }
    if (!(await confirmAction("تأكيد إرسال الإعلان", previewCard(payload)))) return;
    const btn = $("annSendBtn");
    const st = $("annState");
    btn.disabled = true;
    st.textContent = "جارٍ الإرسال…";
    try {
      const res = await api("/admin-panel/notifications/send", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      st.textContent = res && res.pushed
        ? "تم الإرسال ووصل الدفع."
        : "تم الحفظ في صندوق التطبيق (الدفع غير مهيأ).";
      toast("تم إرسال الإعلان.");
      $("annTitle").value = "";
      $("annBody").value = "";
      $("annTarget").value = "";
      $("annExpiry").value = "";
      renderAnnPreview();
      await loadNotifications().catch(() => {});
    } catch (e) {
      st.textContent = "";
      if (e.message !== "unauthorized") toast("فشل الإرسال: " + e.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // ── Notification center list + phone preview ────────────
  async function loadNotifications() {
    const data = await api("/admin-panel/notifications?limit=50");
    state.notifications = data && Array.isArray(data.notifications) ? data.notifications : [];
    renderNotifications(data || {});
  }
  function renderNotifications(data) {
    const box = $("notifList");
    box.innerHTML = "";
    if (!state.notifications.length) {
      box.appendChild(el("div", "empty", "لا إشعارات مرسلة بعد."));
    }
    for (const n of state.notifications) {
      const row = el("article", "row-card notif-row");
      const head = el("div", "notif-head");
      const icon = el("span", "notif-kind");
      icon.innerHTML = ICON_BY_KIND[n.kind] || ICON_BY_KIND.custom;
      head.appendChild(icon);
      const grow = el("div", "grow");
      grow.appendChild(el("div", "notif-row-title", n.title || "بدون عنوان"));
      grow.appendChild(el("div", "notif-row-body", n.body || ""));
      head.appendChild(grow);
      row.appendChild(head);
      const top = el("div", "row-top");
      top.style.marginTop = "8px";
      top.appendChild(el("span", "chip", KIND_LABELS[n.kind] || n.kind || "إعلان"));
      if (n.route) top.appendChild(el("span", "chip ok", ROUTE_LABELS[n.route] || n.route));
      top.appendChild(el("span", "chip", n.targetUid ? "لمستخدم محدد" : "بث عام"));
      top.appendChild(el("span", "chip warn", "قراءات: " + fmtNum(n.readCount || 0)));
      row.appendChild(top);
      const meta = el("div", "meta");
      meta.appendChild(el("span", null, "أُنشئ: " + fmtDate(n.createdAt)));
      if (n.expiresAt) meta.appendChild(el("span", null, "ينتهي: " + fmtDate(n.expiresAt)));
      row.appendChild(meta);
      row.addEventListener("click", () => openNotificationPreview(n));
      box.appendChild(row);
    }
    const bits = [];
    if (data.capped) bits.push("القائمة مقتطعة عند الحد الأقصى.");
    if (data.readCountsCapped) bits.push("عدّاد القراءات جزئي.");
    $("notifListState").textContent = bits.join(" ");
  }
  function openNotificationPreview(n) {
    $("notifPhoneTitle").textContent = n.title || "بدون عنوان";
    $("notifPhoneBody").textContent = n.body || "";
    $("notifPhoneAction").textContent = ROUTE_ACTIONS[n.route] || "فتح";
    $("notifPhoneRoute").textContent = n.route
      ? (ROUTE_LABELS[n.route] || n.route) + " (" + n.route + ")"
      : "بدون وجهة محددة";
    const meta = $("notifModalMeta");
    meta.innerHTML = "";
    meta.appendChild(el("span", "chip", KIND_LABELS[n.kind] || n.kind || "إعلان"));
    meta.appendChild(el("span", "chip", n.targetUid ? "مستخدم: " + n.targetUid : "بث لكل المستخدمين"));
    meta.appendChild(el("span", "chip warn", "قراءات: " + fmtNum(n.readCount || 0)));
    meta.appendChild(el("span", "chip", "أُنشئ: " + fmtDate(n.createdAt)));
    if (n.expiresAt) meta.appendChild(el("span", "chip", "ينتهي: " + fmtDate(n.expiresAt)));
    if (n.feedbackId) meta.appendChild(el("span", "chip", "بلاغ: " + n.feedbackId));
    $("notifModal").classList.remove("hidden");
  }
  $("notifRefreshBtn").addEventListener("click", () => loadNotifications().catch(showLoadError));
  $("notifModalClose").addEventListener("click", () => $("notifModal").classList.add("hidden"));
  $("notifModal").addEventListener("click", (e) => {
    if (e.target === $("notifModal")) $("notifModal").classList.add("hidden");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    $("notifModal").classList.add("hidden");
    // Resolve a pending confirmation as "cancelled" instead of only hiding
    // it: a hidden-but-unresolved promise would fire a stale action later.
    if (!$("confirmModal").classList.contains("hidden")) $("confirmCancel").click();
  });

  // ── Updates: release card, stats, history, publish, withdraw ──
  async function loadRelease() {
    const r = await api("/admin/releases/android");
    state.release = r;
    renderRelease();
  }
  function fillReleaseForm(r) {
    $("relName").value = r.latestVersionName ?? "";
    $("relCode").value = r.latestVersionCode ?? "";
    $("relMin").value = r.minSupportedVersionCode ?? 0;
    $("relApk").value = r.apkUrl ?? "";
    $("relStore").value = r.storeUrl ?? "";
    $("relTitle").value = r.titleAr ?? "";
    $("relMsg").value = r.messageAr ?? "";
    $("relModeForced").checked = !!r.force;
    $("relModeOptional").checked = !r.force;
  }
  function renderRelease() {
    const r = state.release;
    const dl = $("relCurrent");
    dl.innerHTML = "";
    const badges = $("relBadges");
    badges.innerHTML = "";
    if (!r) {
      kvRow(dl, "الحالة", "لا يوجد إصدار منشور بعد.");
      badges.appendChild(el("span", "chip", "غير منشور"));
      $("relApkLink").classList.add("hidden");
      $("relStoreLink").classList.add("hidden");
      $("relWithdrawBtn").disabled = true;
      return;
    }
    $("relWithdrawBtn").disabled = false;
    badges.appendChild(el("span", "chip ok", "android"));
    badges.appendChild(el("span", "chip " + (r.force ? "danger" : "warn"), r.force ? "إجباري" : "اختياري"));
    if (r.minSupportedVersionCode > 0) {
      badges.appendChild(el("span", "chip warn", "أدنى مدعوم: " + r.minSupportedVersionCode));
    }
    kvRow(dl, "الإصدار", r.latestVersionName + " (كود " + r.latestVersionCode + ")");
    kvRow(dl, "أدنى إصدار مدعوم", String(r.minSupportedVersionCode));
    kvRow(dl, "النوع", r.force ? "إجباري (لا يمكن تجاهله)" : "اختياري (يمكن التأجيل)");
    kvRow(dl, "نُشر", fmtDate(r.publishedAt));
    kvRow(dl, "آخر تعديل", fmtDate(r.updatedAt));
    kvRow(dl, "بواسطة", r.updatedBy || "—");
    const apk = $("relApkLink");
    if (r.apkUrl) { apk.href = r.apkUrl; apk.classList.remove("hidden"); } else apk.classList.add("hidden");
    const store = $("relStoreLink");
    if (r.storeUrl) { store.href = r.storeUrl; store.classList.remove("hidden"); } else store.classList.add("hidden");
    // Do not clobber unsaved edits when the card refreshes.
    if (!$("relName").value && !$("relCode").value) fillReleaseForm(r);
  }
  async function loadReleaseStats() {
    const s = await api("/admin-panel/releases/android/stats");
    const box = $("relStats");
    box.innerHTML = "";
    if (s.latestVersionCode == null) {
      $("relStatsState").textContent = "لا يوجد إصدار منشور لحساب التفاعل بعد.";
      return;
    }
    const tiles = [
      ["shown", "عُرض"],
      ["tapped", "نقر"],
      ["dismissed", "تجاهل"],
      ["installed", "ثبّت"],
    ];
    for (const [key, label] of tiles) {
      const k = el("div", "kpi");
      k.appendChild(el("div", "n", fmtNum(s.counts ? s.counts[key] : 0)));
      k.appendChild(el("div", "l", label));
      box.appendChild(k);
    }
    const conv = el("div", "kpi highlight");
    conv.appendChild(el("div", "n", s.tapThroughRate == null ? "—" : Math.round(s.tapThroughRate * 1000) / 10 + "%"));
    conv.appendChild(el("div", "l", "نقر/عرض"));
    box.appendChild(conv);
    $("relStatsState").textContent =
      "لكود الإصدار " + s.latestVersionCode +
      (s.partial ? " • أرقام جزئية: بلغ أحد الاستعلامات حده الأقصى (" + s.capPerType + ")." : " • " + fmtDate(s.generatedAt));
  }
  async function loadReleaseHistory() {
    const data = await api("/admin-panel/releases/android/history?limit=50");
    const box = $("relHistory");
    box.innerHTML = "";
    const history = data && Array.isArray(data.history) ? data.history : [];
    if (!history.length) box.appendChild(el("div", "empty", "لا تغييرات مسجلة بعد."));
    for (const h of history) {
      const item = el("div", "timeline-item" + (h.action === "release.withdraw" ? " withdraw" : ""));
      item.appendChild(el("span", "timeline-dot"));
      const grow = el("div", "grow");
      grow.appendChild(el("div", null,
        (HISTORY_LABELS[h.action] || h.action) + (h.changeSummary ? " — " + h.changeSummary : "")));
      grow.appendChild(el("div", "t", fmtDate(h.createdAt) + " • " + (h.actorUid || "—")));
      item.appendChild(grow);
      box.appendChild(item);
    }
    $("relHistoryState").textContent = data && data.capped
      ? "السجل مقتطع عند حد الاستعلام؛ قد توجد إدخالات أقدم."
      : "";
  }
  $("relHistoryBtn").addEventListener("click", () => loadReleaseHistory().catch(showLoadError));
  $("relAnnounce").addEventListener("change", () => {
    $("relAnnounceFields").classList.toggle("hidden", !$("relAnnounce").checked);
  });
  $("relPublishBtn").addEventListener("click", async () => {
    const btn = $("relPublishBtn");
    const st = $("relState");
    const latestVersionCode = parseInt($("relCode").value, 10);
    const minSupportedVersionCode = parseInt($("relMin").value || "0", 10);
    const body = {
      latestVersionCode,
      latestVersionName: $("relName").value.trim(),
      minSupportedVersionCode,
      apkUrl: $("relApk").value.trim(),
      force: $("relModeForced").checked,
    };
    const storeUrl = $("relStore").value.trim();
    if (storeUrl) body.storeUrl = storeUrl;
    const titleAr = $("relTitle").value.trim();
    if (titleAr) body.titleAr = titleAr;
    const messageAr = $("relMsg").value.trim();
    if (messageAr) body.messageAr = messageAr;
    // The announce control is hidden without notifications.send; never send
    // it on behalf of a role that does not hold the permission.
    if ($("relAnnounce").checked && can("notifications.send")) {
      body.announce = true;
      const at = $("relAnnTitle").value.trim();
      if (at) body.announceTitle = at;
      const ab = $("relAnnBody").value.trim();
      if (ab) body.announceBody = ab;
    }
    if (!body.latestVersionName || !body.apkUrl || !Number.isFinite(latestVersionCode)) {
      toast("املأ اسم الإصدار وكوده ورابط الـ APK أولًا.", true);
      return;
    }
    if (!Number.isFinite(minSupportedVersionCode) || minSupportedVersionCode < 0) {
      toast("أدنى إصدار مدعوم يجب أن يكون صفرًا أو أكثر.", true);
      return;
    }
    if (minSupportedVersionCode > latestVersionCode) {
      toast("أدنى إصدار مدعوم لا يمكن أن يتجاوز كود الإصدار الجديد.", true);
      return;
    }
    const summary = el("div");
    summary.appendChild(el("div", null, "الإصدار: " + body.latestVersionName + " (كود " + latestVersionCode + ")"));
    summary.appendChild(el("div", null, "النوع: " + (body.force ? "إجباري" : "اختياري") + " • أدنى مدعوم: " + minSupportedVersionCode));
    if (body.announce) summary.appendChild(el("div", null, "سيُرسل إعلان تحديث لكل المستخدمين."));
    if (!(await confirmAction("تأكيد نشر الإصدار", summary))) return;
    btn.disabled = true;
    st.textContent = "جارٍ النشر…";
    try {
      await api("/admin/releases/android", { method: "PUT", body: JSON.stringify(body) });
      st.textContent = "تم النشر.";
      toast("تم نشر الإصدار.");
      for (const id of ["relName", "relCode", "relMin", "relApk", "relStore", "relTitle", "relMsg", "relAnnTitle", "relAnnBody"]) {
        $(id).value = "";
      }
      state.release = null;
      await loadRelease().catch(() => {});
      await loadReleaseStats().catch(() => {});
      await loadReleaseHistory().catch(() => {});
      await loadOverview().catch(() => {});
    } catch (e) {
      st.textContent = "";
      if (e.message !== "unauthorized") toast("فشل النشر: " + e.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $("relWithdrawBtn").addEventListener("click", async () => {
    const content = el("div");
    content.appendChild(el("p", null,
      "سحب التحديث يُبقي آخر إصدار منشورًا لكنه يزيل «إجباري» ويعيد أدنى إصدار مدعوم إلى 0، فلا يُمنع أحد من الاستخدام أو التحديث."));
    content.appendChild(el("p", null,
      "التطبيق يعيد فحص التحديث عند العودة إلى المقدمة (resume)، لذلك قد يستمر ظهور حوار التحديث — اختياريًا الآن — حتى يفتح المستخدم التطبيق من جديد."));
    content.appendChild(el("p", "muted", "العملية تتطلب صلاحية كتابة الإصدارات وتُسجَّل في سجل التغييرات."));
    if (!(await confirmAction("سحب التحديث", content))) return;
    const btn = $("relWithdrawBtn");
    btn.disabled = true;
    try {
      const updated = await api("/admin/releases/android/withdraw", { method: "POST" });
      state.release = updated;
      renderRelease();
      fillReleaseForm(updated);
      toast("تم سحب التحديث.");
      await loadReleaseStats().catch(() => {});
      await loadReleaseHistory().catch(() => {});
      await loadOverview().catch(() => {});
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل السحب: " + e.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // ── Remote Config ──────────────────────────────────────
  async function loadConfig(force) {
    if (state.config && !force) return;
    state.config = await api("/admin-panel/config");
    renderConfig();
  }
  function renderConfig() {
    const c = state.config;
    if (!c) return;
    const p = c.parameters || {};
    $("cfgUpdateCheck").checked = p.update_check_enabled === "true";
    $("cfgFeedback").checked = p.feedback_enabled === "true";
    $("cfgLiquidGlass").checked = p.liquid_glass_enabled === "true";
    $("cfgMinVersion").value = p.min_supported_version_code ?? "0";
    $("cfgSource").textContent = c.source === "remote_config"
      ? "القيم الحالية من Remote Config المباشر."
      : "تعذّر قراءة Remote Config — تُعرض القيم الافتراضية فقط، والحفظ سيفشل حتى تعود الخدمة.";
    const tbody = $("cfgAllList");
    tbody.innerHTML = "";
    const raw = c.raw || {};
    for (const key of Object.keys(p).sort()) {
      const tr = document.createElement("tr");
      const kd = document.createElement("td");
      kd.appendChild(el("code", null, key));
      tr.appendChild(kd);
      tr.appendChild(el("td", "val", p[key]));
      const sd = document.createElement("td");
      sd.appendChild(el("span", "chip" + (key in raw ? " ok" : ""), key in raw ? "Remote Config" : "افتراضي"));
      tr.appendChild(sd);
      tbody.appendChild(tr);
    }
  }
  $("cfgSaveBtn").addEventListener("click", async () => {
    const min = parseInt($("cfgMinVersion").value, 10);
    if (!Number.isFinite(min) || min < 0) {
      toast("أدنى إصدار مدعوم يجب أن يكون عددًا صحيحًا غير سالب.", true);
      return;
    }
    const parameters = {
      update_check_enabled: $("cfgUpdateCheck").checked ? "true" : "false",
      feedback_enabled: $("cfgFeedback").checked ? "true" : "false",
      liquid_glass_enabled: $("cfgLiquidGlass").checked ? "true" : "false",
      min_supported_version_code: String(min),
    };
    const btn = $("cfgSaveBtn");
    const st = $("cfgState");
    btn.disabled = true;
    st.textContent = "جارٍ الحفظ…";
    try {
      const res = await api("/admin-panel/config", { method: "PUT", body: JSON.stringify({ parameters }) });
      st.textContent = res.changed && res.changed.length ? "تم حفظ " + res.changed.length + " تغيير." : "لا تغييرات.";
      toast("تم حفظ ميزات التطبيق.");
      state.config = null;
      await loadConfig(true);
    } catch (e) {
      st.textContent = "";
      if (e.message !== "unauthorized") toast("فشل الحفظ: " + e.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Generic key/value editor: stage locally, publish all at once.
  function renderPendingConfig() {
    const box = $("cfgGenericList");
    box.innerHTML = "";
    const keys = Object.keys(state.pendingConfig);
    if (!keys.length) box.appendChild(el("p", "muted", "لا مفاتيح مضافة بعد."));
    for (const key of keys) {
      const row = el("div", "pending-row");
      row.appendChild(el("code", null, key));
      row.appendChild(el("span", "val", state.pendingConfig[key]));
      const del = el("button", null, "حذف");
      del.type = "button";
      del.addEventListener("click", () => {
        delete state.pendingConfig[key];
        renderPendingConfig();
      });
      row.appendChild(del);
      box.appendChild(row);
    }
    $("cfgGenericSaveBtn").disabled = keys.length === 0;
  }
  $("cfgGenericAddBtn").addEventListener("click", () => {
    const key = $("cfgGenericKey").value.trim();
    const value = $("cfgGenericValue").value;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(key)) {
      toast("المفتاح: أحرف وأرقام وشرطة سفلية، ويبدأ بحرف.", true);
      return;
    }
    if (!value.length) {
      toast("اكتب قيمة للمفتاح.", true);
      return;
    }
    state.pendingConfig[key] = value;
    $("cfgGenericKey").value = "";
    $("cfgGenericValue").value = "";
    renderPendingConfig();
  });
  $("cfgGenericSaveBtn").addEventListener("click", async () => {
    const parameters = { ...state.pendingConfig };
    if (!Object.keys(parameters).length) return;
    const btn = $("cfgGenericSaveBtn");
    const st = $("cfgGenericState");
    btn.disabled = true;
    st.textContent = "جارٍ الحفظ…";
    try {
      const res = await api("/admin-panel/config", { method: "PUT", body: JSON.stringify({ parameters }) });
      st.textContent = "تم حفظ " + (res.changed ? res.changed.length : 0) + " تغيير.";
      toast("تم حفظ المعاملات.");
      state.pendingConfig = {};
      renderPendingConfig();
      state.config = null;
      await loadConfig(true);
    } catch (e) {
      st.textContent = "";
      if (e.message !== "unauthorized") toast("فشل الحفظ: " + e.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // ── Refresh everything ─────────────────────────────────
  async function refreshAll() {
    try {
      await loadOverview().catch(() => {});
      await loadStats().catch(() => {});
      if (can("feedback.read")) {
        await loadList(true);
        if (state.selectedId) await openDetail(state.selectedId);
      }
      state.config = null;
      state.release = null;
      if (state.activeTab === "config") await loadConfig(true);
      if (state.activeTab === "updates") {
        await loadRelease();
        await loadReleaseStats().catch(() => {});
        await loadReleaseHistory().catch(() => {});
      }
      if (state.activeTab === "notifications") await loadNotifications().catch(() => {});
    } catch (e) {
      if (e.message !== "unauthorized") toast("تعذّر التحديث: " + e.message, true);
    }
  }
  $("refreshBtn").addEventListener("click", refreshAll);

  // Initial static rendering.
  renderAnnPreview();
  renderPendingConfig();

  // Boot: restore a persisted Firebase (Google) session when one exists.
  (async () => {
    try {
      if (window.firebase && !firebase.apps.length) {
        const cfgRes = await fetch(state.apiBase.replace(/\/$/, "") + "/admin-panel/public-config");
        const cfg = await cfgRes.json();
        if (cfg.firebaseWeb && cfg.firebaseWeb.apiKey) {
          firebase.initializeApp(cfg.firebaseWeb);
        }
      }
      if (window.firebase && firebase.apps.length) {
        const user = await new Promise((resolve) => {
          const unsub = firebase.auth().onAuthStateChanged((u) => { unsub(); resolve(u); });
          setTimeout(() => resolve(null), 1500);
        });
        if (user) {
          state.googleUser = user;
          showApp();
          await loadMe();
          await refreshAll();
          return;
        }
      }
    } catch (_) {}
    showGate();
  })();
})();
