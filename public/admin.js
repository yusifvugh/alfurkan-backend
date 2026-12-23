"use strict";
// AL-FURKAN admin console.
//
// The API is the only source of truth: every action goes through a real
// Firebase Bearer session and the server enforces role + permission on each
// route. This file renders; it never decides what is allowed.
//
// Security note: every piece of user content (feedback text, chat messages,
// emails) is written with textContent through h(), never with innerHTML.
(() => {
  const $ = (id) => document.getElementById(id);
  const sideEl = () => document.querySelector(".side");
  function closeMenu() {
    const side = sideEl();
    if (side) side.classList.remove("open");
    const scrim = $("scrim");
    if (scrim) scrim.classList.remove("on");
    const btn = $("menuBtn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  const STATUS_LABELS = {
    received: "وصل حديثًا", under_review: "قيد المراجعة", investigating: "قيد التحقق",
    in_progress: "قيد التنفيذ", waiting_for_info: "بانتظار معلومة", resolved: "تم الحل",
    cannot_reproduce: "تعذر التكرار", declined: "مرفوض",
  };
  const PRIORITY_LABELS = { critical: "حرجة", high: "عالية", medium: "متوسطة", low: "منخفضة" };
  const PRIORITY_TONE = { critical: "bad", high: "warn", medium: "mut", low: "mut" };
  const CATEGORY_LABELS = {
    reader: "القارئ", library: "المكتبة", prayer: "الصلاة", audio: "الصوت",
    design: "التصميم", other: "أخرى", general: "عام", quran_content: "محتوى قرآني",
    performance: "الأداء", offline: "الأوفلاين", sync: "المزامنة",
  };
  const TYPE_LABELS = { bug: "خطأ", suggestion: "اقتراح", rating: "تقييم", other: "أخرى" };
  const KIND_LABELS = {
    announcement: "إعلان", reply: "رد", release: "تحديث", maintenance: "صيانة",
    custom: "مخصص", chat_reply: "رد محادثة",
  };
  const ROUTE_LABELS = {
    reader: "القارئ", releases: "التحديثات", prayer: "الصلاة", azkar: "الأذكار",
    khatma: "الختمة", settings: "الإعدادات", chat: "المحادثة",
  };
  const HISTORY_LABELS = {
    "release.update": "نشر/تعديل الإصدار",
    "release.announced": "إعلان تحديث",
    "release.withdraw": "إرخاء الإجبار",
    "release.unpublish": "سحب من النشر",
    "chat.status": "تغيير حالة محادثة",
  };
  const THREAD_STATUS = { open: "مفتوحة", closed: "مغلقة", blocked: "محظورة" };
  const SURFACE = { app: "التطبيق", web: "الموقع" };

  const TABS = [
    { id: "overview", label: "نظرة عامة", perm: "dashboard.read", group: "الرئيسية" },
    { id: "feedback", label: "البلاغات", perm: "feedback.read", group: "الرئيسية", badge: "feedback" },
    { id: "chats", label: "المحادثات", perm: "chat.read", group: "الرئيسية", badge: "chats" },
    { id: "releases", label: "الإصدارات", perm: "release.read", group: "المحتوى والتواصل" },
    { id: "notifications", label: "الإشعارات", perm: "notifications.read", group: "المحتوى والتواصل" },
    { id: "config", label: "ميزات التطبيق", perm: "config.read", group: "النظام" },
    { id: "team", label: "الفريق والأجهزة", perm: "admins.read", group: "النظام" },
  ];

  const state = {
    user: null,
    me: null,
    perms: null,
    tab: null,
    apiBase: localStorage.getItem("alfurkan_api_base") || location.origin + "/api/v1",
    feedback: { items: [], selected: null, status: "", cursor: null, more: false },
    chats: { items: [], selected: null, messages: [], thread: null, cursor: null },
    release: null,
    notifications: [],
    config: null,
    badges: { feedback: null, chats: null },
  };

  // ── tiny DOM helpers ────────────────────────────────────────────────
  function h(tag, props, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = String(v);
      else if (k === "html") node.innerHTML = v; // static markup only, never user data
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === "style") node.setAttribute("style", v);
      else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }
  const chip = (label, tone) => h("span", { class: "chip" + (tone ? " " + tone : ""), text: label });
  const fmtDate = (iso) => {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("ar-EG", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  };
  const fmtNum = (n) => (typeof n === "number" ? n.toLocaleString("ar-EG") : "—");

  function toast(msg, isErr) {
    const t = h("div", { class: "toast" + (isErr ? " err" : ""), text: msg });
    document.body.append(t);
    setTimeout(() => t.remove(), 4200);
  }

  function confirmAction(title, bodyText) {
    return new Promise((resolve) => {
      const close = (v) => { box.remove(); resolve(v); };
      const box = h("div", { class: "modal" },
        h("div", { class: "box" },
          h("h3", { text: title }),
          h("div", { class: "body", text: bodyText }),
          h("div", { class: "foot" },
            h("button", { class: "btn pri", text: "تأكيد", onClick: () => close(true) }),
            h("button", { class: "btn ghost", text: "إلغاء", onClick: () => close(false) }))));
      document.body.append(box);
    });
  }

  // ── API ─────────────────────────────────────────────────────────────
  async function api(path, opts = {}) {
    if (!state.user) throw new Error("unauthorized");
    const headers = { "content-type": "application/json", ...(opts.headers || {}) };
    headers.authorization = "Bearer " + (await state.user.getIdToken());
    const res = await fetch(state.apiBase.replace(/\/$/, "") + path, { ...opts, headers });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (res.status === 401) {
      state.user = null;
      showGate("الجلسة انتهت — سجّل الدخول من جديد.");
      throw new Error("unauthorized");
    }
    if (!res.ok) {
      const msg = (body && body.message) || "خطأ " + res.status;
      const err = new Error(res.status === 403 ? "ليست لديك صلاحية لهذا الإجراء." : msg);
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }

  // ── theme ───────────────────────────────────────────────────────────
  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("alfurkan_theme", theme);
    $("themeBtn").textContent = theme === "dark" ? "الوضع النهاري" : "الوضع الليلي";
  }

  // ── gate + auth ─────────────────────────────────────────────────────
  function showGate(msg) {
    $("app").classList.add("hidden");
    $("gate").classList.remove("hidden");
    $("apiBase").value = state.apiBase;
    const e = $("gateErr");
    if (msg) { e.textContent = msg; e.classList.remove("hidden"); }
    else e.classList.add("hidden");
  }

  async function loadPublicConfig() {
    const res = await fetch(state.apiBase.replace(/\/$/, "") + "/admin-panel/public-config");
    if (!res.ok) throw new Error("تعذّر قراءة إعدادات الدخول من الخادم (" + res.status + ").");
    return res.json();
  }

  async function signIn() {
    const err = $("gateErr");
    err.classList.add("hidden");
    try {
      state.apiBase = $("apiBase").value.trim() || location.origin + "/api/v1";
      localStorage.setItem("alfurkan_api_base", state.apiBase);
      const cfg = await loadPublicConfig();
      if (!cfg.firebaseWeb || !cfg.firebaseWeb.apiKey) {
        throw new Error("إعدادات Firebase غير مهيّأة على الخادم (FIREBASE_WEB_API_KEY).");
      }
      if (!window.firebase) throw new Error("مكتبة Firebase لم تُحمّل — تحقّق من الاتصال.");
      if (!firebase.apps.length) firebase.initializeApp(cfg.firebaseWeb);
      const provider = new firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ login_hint: cfg.developerEmail || undefined, prompt: "select_account" });
      const result = await firebase.auth().signInWithPopup(provider);
      const token = await result.user.getIdToken();
      const res = await fetch(state.apiBase.replace(/\/$/, "") + "/admin/auth/google", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: "{}",
      });
      if (!res.ok) {
        const b = await res.json().catch(() => null);
        await firebase.auth().signOut();
        throw new Error((b && b.message) || "خطأ " + res.status);
      }
      state.user = result.user;
      await enterApp();
    } catch (e) {
      if (e && e.code === "auth/popup-closed-by-user") return;
      err.textContent = "تعذّر الدخول: " + ((e && e.message) || e);
      err.classList.remove("hidden");
    }
  }

  async function enterApp() {
    $("gate").classList.add("hidden");
    $("app").classList.remove("hidden");
    await loadMe();
    buildNav();
    const first = TABS.find((t) => can(t.perm));
    await activate(first ? first.id : "overview");
  }

  function can(perm) {
    if (!state.perms) return false;
    return state.perms.includes(perm);
  }

  async function loadMe() {
    try {
      const me = await api("/admin/me");
      state.me = me;
      state.perms = Array.isArray(me.permissions) ? me.permissions : [];
    } catch (e) {
      if (e.message === "unauthorized") return;
      state.perms = [];
      toast("تعذّر قراءة الصلاحيات: " + e.message, true);
    }
    const email = state.user && state.user.email ? state.user.email : "—";
    $("meName").textContent = email;
    $("meRole").textContent = (state.me && state.me.roleTemplate) || "—";
    $("meAvatar").textContent = (email[0] || "?").toUpperCase();
    $("connState").textContent = state.apiBase.replace(/^https?:\/\//, "");
  }

  // ── nav ─────────────────────────────────────────────────────────────
  function buildNav() {
    const nav = $("nav");
    nav.innerHTML = "";
    let group = null;
    for (const tab of TABS) {
      if (!can(tab.perm)) continue;
      if (tab.group !== group) {
        group = tab.group;
        nav.append(h("div", { class: "grp", text: group }));
      }
      const badge = tab.badge ? h("span", { class: "badge hidden", id: "badge-" + tab.badge }) : null;
      nav.append(h("button", {
        type: "button", "data-tab": tab.id, onClick: () => activate(tab.id),
      }, tab.label, badge));
    }
  }

  function setBadge(key, value) {
    state.badges[key] = value;
    const el = $("badge-" + key);
    if (!el) return;
    if (!value) { el.classList.add("hidden"); return; }
    el.textContent = typeof value === "number" ? fmtNum(value) : String(value);
    el.classList.remove("hidden");
  }

  async function activate(id) {
    const tab = TABS.find((t) => t.id === id);
    if (!tab || !can(tab.perm)) return;
    state.tab = id;
    document.querySelectorAll(".nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === id));
    document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("on", s.id === "s-" + id));
    $("crumbNow").textContent = tab.label;
    closeMenu();
    try {
      await RENDER[id]();
    } catch (e) {
      if (e.message !== "unauthorized") toast("تعذّر التحميل: " + e.message, true);
    }
  }

  // ── overview ────────────────────────────────────────────────────────
  async function renderOverview() {
    const root = $("s-overview");
    root.innerHTML = "";
    root.append(h("div", { class: "head" },
      h("div", {}, h("div", { class: "h1", text: "نظرة عامة" }),
        h("div", { class: "sub", text: "حالة التطبيق الآن" }))));
    const o = await api("/admin-panel/overview");
    const f = o.feedback || {};
    const counts = o.counts || {};
    const missing = (o.system && o.system.missingConfig) || [];

    const kpis = [
      ["أجهزة المستخدمين", counts.userDevices ? fmtNum(counts.userDevices.count) + (counts.userDevices.capped ? "+" : "") : "—"],
      ["أجهزة الأدمن", fmtNum(counts.adminDevices || 0)],
      ["إشعارات مرسلة", counts.notificationsSent ? fmtNum(counts.notificationsSent.count) : "—"],
      ["دعوات معلقة", counts.invitations ? fmtNum(counts.invitations.pending) : "—"],
    ];
    root.append(h("div", { class: "grid k4", style: "margin-bottom:14px" },
      kpis.map(([lab, n]) => h("div", { class: "card kpi" },
        h("div", { class: "lab", text: lab }),
        h("div", { class: "n", text: n, dir: n.endsWith("+") ? "ltr" : null })))));

    const outbox = counts.outboxPending || {};
    const attention = [];
    if (f.unanswered) attention.push(["bad", "بلاغات بلا رد", fmtNum(f.unanswered) + " بلاغًا لم يُرد عليه", () => activate("feedback")]);
    if (outbox.email || outbox.adminAction) attention.push(["warn", "مهام عالقة في صندوق الصادر", fmtNum((outbox.email || 0) + (outbox.adminAction || 0)) + " مهمة تنتظر الإرسال", null]);
    if (missing.length) attention.push(["warn", "متغيرات بيئة ناقصة", missing.join(", "), null]);
    if (o.release && /google\.com/.test(o.release.apkUrl || "")) attention.push(["bad", "الإصدار المنشور يشير إلى رابط غير صالح", "apkUrl: " + o.release.apkUrl, () => activate("releases")]);
    if (!attention.length) attention.push(["acc", "لا شيء يحتاج انتباهك", "كل شيء يعمل كما هو متوقع", null]);

    root.append(h("div", { class: "card", style: "margin-bottom:14px" },
      h("div", { class: "card-h" }, h("h3", { text: "يحتاج انتباهك" })),
      h("div", {}, attention.map(([tone, title, detail, go]) =>
        h("div", { class: "row", style: "padding:11px 16px;border-bottom:1px solid var(--line)" },
          chip(tone === "acc" ? "سليم" : tone === "bad" ? "حرج" : "تحذير", tone),
          h("div", {}, h("b", { style: "font-size:13px", text: title }), h("div", { class: "tiny", text: detail })),
          h("div", { style: "margin-right:auto" }, go ? h("button", { class: "btn sm", text: "فتح", onClick: go }) : null))))));

    const rel = o.release;
    root.append(h("div", { class: "grid k2" },
      h("div", { class: "card" },
        h("div", { class: "card-h" }, h("h3", { text: "الإصدار الحالي" }),
          h("div", { class: "r" }, chip(rel ? "منشور" : "لا يوجد", rel ? "acc" : "mut"))),
        h("div", { class: "pad col" },
          rel ? h("div", {},
            h("div", { style: "font-size:17px;font-weight:600", text: rel.latestVersionName + " (" + rel.latestVersionCode + ")" }),
            h("div", { class: "tiny", text: "أدنى مدعوم: " + rel.minSupportedVersionCode + " · " + (rel.force ? "إجباري" : "اختياري") }),
            h("div", { class: "mono", style: "margin-top:8px;word-break:break-all", text: rel.apkUrl }),
            h("div", { class: "tiny", style: "margin-top:6px", text: "نُشر " + fmtDate(rel.publishedAt) }))
            : h("div", { class: "tiny", text: "لا يوجد إصدار منشور — التطبيق لا يطلب أي تحديث." }),
          h("button", { class: "btn sm", text: "إدارة الإصدارات", onClick: () => activate("releases") }))),
      h("div", { class: "card" },
        h("div", { class: "card-h" }, h("h3", { text: "البلاغات" }),
          h("div", { class: "r" }, f.capped ? chip("أرقام جزئية", "warn") : chip("دقيق", "acc"))),
        h("div", { class: "pad col" },
          h("div", { class: "row", style: "justify-content:space-between" }, h("span", { class: "tiny", text: "الإجمالي" }), h("b", { text: fmtNum(f.total || 0) })),
          h("div", { class: "row", style: "justify-content:space-between" }, h("span", { class: "tiny", text: "بلا رد" }), h("b", { text: fmtNum(f.unanswered || 0) })),
          Object.entries(f.byStatus || {}).slice(0, 4).map(([k, v]) =>
            h("div", { class: "row", style: "justify-content:space-between" },
              h("span", { class: "tiny", text: STATUS_LABELS[k] || k }), h("span", { class: "mono", text: fmtNum(v) })))))));
  }

  // ── feedback ────────────────────────────────────────────────────────
  async function renderFeedback() {
    const root = $("s-feedback");
    root.innerHTML = "";
    root.append(h("div", { class: "head" },
      h("div", {}, h("div", { class: "h1", text: "البلاغات" }),
        h("div", { class: "sub", text: "آخر ٥٠ بلاغًا في كل تحميل" })),
      h("div", { class: "acts" },
        h("select", { class: "btn", onChange: (e) => { state.feedback.status = e.target.value; loadFeedback(true); } },
          h("option", { value: "", text: "كل الحالات" }),
          Object.entries(STATUS_LABELS).map(([v, l]) => h("option", { value: v, text: l }))))));

    const wrap = h("div", { class: "two" });
    const listCard = h("div", { class: "card" }, h("div", { class: "card-h" }, h("h3", { text: "القائمة" })));
    const list = h("div", { class: "list-scroll", id: "fbList" });
    listCard.append(list);
    const detailCard = h("div", { class: "card", id: "fbDetail" },
      h("div", { class: "empty mid", text: "اختر بلاغًا من القائمة." }));
    wrap.append(listCard, detailCard);
    root.append(wrap);
    await loadFeedback(true);
  }

  async function loadFeedback(reset) {
    const q = new URLSearchParams({ limit: "50" });
    if (state.feedback.status) q.set("status", state.feedback.status);
    if (!reset && state.feedback.cursor) q.set("cursor", state.feedback.cursor);
    const rows = await api("/admin/feedback?" + q.toString());
    const items = Array.isArray(rows) ? rows : [];
    state.feedback.items = reset ? items : state.feedback.items.concat(items);
    state.feedback.cursor = items.length ? items[items.length - 1].createdAt : null;
    const list = $("fbList");
    if (!list) return;
    list.innerHTML = "";
    if (!state.feedback.items.length) {
      list.append(h("div", { class: "empty", text: "لا توجد بلاغات مطابقة." }));
      return;
    }
    for (const r of state.feedback.items) {
      list.append(h("div", {
        class: "list-item" + (state.feedback.selected === r.feedbackId ? " sel" : ""),
        onClick: () => openFeedback(r.feedbackId),
      },
        h("div", { class: "row" },
          h("span", { class: "mono", text: r.referenceId || r.feedbackId }),
          h("span", { style: "margin-right:auto" },
            chip(PRIORITY_LABELS[r.priority] || r.priority || "—", PRIORITY_TONE[r.priority] || "mut"))),
        h("div", { style: "font-size:12.5px;margin-top:6px", text: (r.title ? r.title + " — " : "") + (r.message || "").slice(0, 120) }),
        h("div", { class: "tiny", style: "margin-top:4px",
          text: [STATUS_LABELS[r.status] || r.status, r.appVersion, fmtDate(r.createdAt)].filter(Boolean).join(" · ") })));
    }
    if (state.feedback.items.length >= 50) {
      list.append(h("div", { style: "padding:12px" },
        h("button", { class: "btn sm", text: "تحميل المزيد", onClick: () => loadFeedback(false) })));
    }
  }

  async function openFeedback(id) {
    state.feedback.selected = id;
    document.querySelectorAll("#fbList .list-item").forEach((el, i) => {
      el.classList.toggle("sel", state.feedback.items[i] && state.feedback.items[i].feedbackId === id);
    });
    const r = await api("/admin/feedback/" + encodeURIComponent(id));
    const card = $("fbDetail");
    card.innerHTML = "";
    const canWrite = can("feedback.status");

    const reply = h("textarea", { placeholder: "اكتب ردًا للمستخدم…" });
    const note = h("textarea", { placeholder: "ملاحظة داخلية (لا تظهر للمستخدم)…" });

    card.append(
      h("div", { class: "card-h" },
        h("span", { class: "mono", text: r.referenceId || r.feedbackId }),
        chip(STATUS_LABELS[r.status] || r.status, "mut"),
        chip(PRIORITY_LABELS[r.priority] || r.priority || "—", PRIORITY_TONE[r.priority] || "mut"),
        chip(CATEGORY_LABELS[r.category] || r.category || "—", "mut")),
      h("div", { style: "display:grid;grid-template-columns:1fr 240px" },
        h("div", { style: "padding:16px 18px;border-left:1px solid var(--line)" },
          h("div", { style: "font-size:15px;font-weight:600", text: r.title || "بلاغ" }),
          h("div", { class: "tiny", style: "margin-top:4px", text: fmtDate(r.createdAt) }),
          h("div", { class: "col", style: "gap:10px;margin-top:14px" },
            h("div", { class: "bubble user", text: r.message || "" }),
            (r.responses || []).map((resp) => h("div", { class: "bubble dev", text: resp.message })),
            (r.responses || []).length ? null : h("div", { class: "tiny", text: "لا ردود بعد." })),
          canWrite ? h("div", { style: "margin-top:16px" },
            reply,
            h("div", { class: "row", style: "margin-top:8px" },
              h("button", { class: "btn pri sm", text: "إرسال الرد", onClick: async () => {
                const text = reply.value.trim();
                if (!text) { toast("اكتب نص الرد أولًا.", true); return; }
                await patchFeedback(id, { response: text }, "تم إرسال الرد.");
              } }))) : null,
          canWrite ? h("div", { style: "margin-top:18px" },
            h("div", { class: "tiny", style: "margin-bottom:6px", text: "ملاحظات داخلية" }),
            (r.internalNotes || []).map((n) => h("div", { class: "tiny", style: "padding:6px 0", text: n.content + " · " + fmtDate(n.createdAt) })),
            note,
            h("div", { class: "row", style: "margin-top:8px" },
              h("button", { class: "btn sm", text: "إضافة ملاحظة", onClick: async () => {
                const text = note.value.trim();
                if (!text) { toast("اكتب الملاحظة أولًا.", true); return; }
                await patchFeedback(id, { internalNote: text }, "أُضيفت الملاحظة.");
              } }))) : null),
        h("div", { style: "padding:16px" },
          h("div", { class: "tiny", style: "margin-bottom:8px", text: "بيانات البلاغ" }),
          h("div", { class: "col", style: "gap:7px;font-size:12px" },
            [["الإصدار", r.appVersion], ["المنصة", r.platform], ["اللغة", r.locale],
             ["الشاشة", r.screen], ["النوع", TYPE_LABELS[r.type] || r.type], ["المستخدم", r.uid]]
              .map(([k, v]) => h("div", { class: "row", style: "justify-content:space-between" },
                h("span", { class: "tiny", text: k }), h("span", { class: "mono", text: v || "—" })))),
          canWrite ? h("div", { style: "margin-top:14px" },
            h("label", { class: "field" }, h("span", { text: "الحالة" }),
              h("select", { id: "fbStatus" }, Object.entries(STATUS_LABELS).map(([v, l]) =>
                h("option", { value: v, text: l, selected: v === r.status })))),
            h("label", { class: "field" }, h("span", { text: "الأولوية" }),
              h("select", { id: "fbPriority" }, Object.entries(PRIORITY_LABELS).map(([v, l]) =>
                h("option", { value: v, text: l, selected: v === r.priority })))),
            h("button", { class: "btn sm", text: "حفظ", onClick: () =>
              patchFeedback(id, { status: $("fbStatus").value, priority: $("fbPriority").value }, "تم الحفظ.") })) : null)));
  }

  async function patchFeedback(id, patch, okMsg) {
    try {
      await api("/admin/feedback/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(patch) });
      toast(okMsg);
      await loadFeedback(true);
      await openFeedback(id);
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  // ── chats ───────────────────────────────────────────────────────────
  async function renderChats() {
    const root = $("s-chats");
    root.innerHTML = "";
    root.append(h("div", { class: "head" },
      h("div", {}, h("div", { class: "h1", text: "المحادثات" }),
        h("div", { class: "sub", text: "محادثات المستخدمين مع المطوّر — نصوص فقط" }))));
    const stats = await api("/admin/threads/stats").catch(() => null);
    if (stats) setBadge("chats", stats.waiting);
    root.append(h("div", { class: "three" },
      h("div", { class: "card" },
        h("div", { class: "card-h" }, h("h3", { text: "القائمة" }),
          h("div", { class: "r" }, stats ? chip("تنتظر " + fmtNum(stats.waiting), stats.waiting ? "warn" : "acc") : null)),
        h("div", { class: "list-scroll", id: "chatList" })),
      h("div", { class: "card", id: "chatDetail" }, h("div", { class: "empty mid", text: "اختر محادثة." })),
      h("div", { class: "col", id: "chatMeta" })));
    await loadChats();
  }

  async function loadChats() {
    const data = await api("/admin/threads?limit=50");
    state.chats.items = (data && data.threads) || [];
    const list = $("chatList");
    if (!list) return;
    list.innerHTML = "";
    if (!state.chats.items.length) {
      list.append(h("div", { class: "empty", text: "لا محادثات بعد." }));
      return;
    }
    for (const t of state.chats.items) {
      list.append(h("div", {
        class: "list-item" + (state.chats.selected === t.uid ? " sel" : ""),
        onClick: () => openChat(t.uid),
      },
        h("div", { class: "row" },
          h("span", { class: "mono", text: t.uid.slice(0, 12) }),
          h("span", { style: "margin-right:auto" }, chip(SURFACE[t.surface] || t.surface || "—", "mut"))),
        h("div", { style: "font-size:12.5px;margin-top:6px", text: t.lastMessagePreview || "—" }),
        h("div", { class: "row", style: "margin-top:4px" },
          h("span", { class: "tiny", text: fmtDate(t.lastMessageAt) }),
          t.unreadForDev ? h("span", { class: "chip bad", style: "margin-right:auto", text: String(t.unreadForDev) }) : null)));
    }
  }

  async function openChat(uid) {
    state.chats.selected = uid;
    document.querySelectorAll("#chatList .list-item").forEach((el, i) => {
      el.classList.toggle("sel", state.chats.items[i] && state.chats.items[i].uid === uid);
    });
    const data = await api("/admin/threads/" + encodeURIComponent(uid));
    state.chats.thread = data.thread;
    state.chats.messages = data.messages || [];
    if (data.thread && data.thread.unreadForDev) {
      await api("/admin/threads/" + encodeURIComponent(uid) + "/read", { method: "POST", body: "{}" }).catch(() => null);
      state.chats.thread.unreadForDev = 0;
      loadChats().catch(() => null);
    }
    const card = $("chatDetail");
    card.innerHTML = "";
    const input = h("textarea", { placeholder: "اكتب ردًا… (نصوص فقط)" });
    card.append(
      h("div", { class: "card-h" },
        h("span", { class: "mono", text: uid }),
        chip(THREAD_STATUS[state.chats.thread.status] || state.chats.thread.status, "mut"),
        h("div", { class: "r" },
          can("chat.write") ? h("button", { class: "btn sm", text: "إغلاق", onClick: () => setChatStatus(uid, "closed") }) : null,
          can("chat.write") ? h("button", { class: "btn sm danger", text: "حظر", onClick: () => setChatStatus(uid, "blocked") }) : null)),
      h("div", { class: "thread-scroll" },
        state.chats.messages.length
          ? state.chats.messages.map((m) => h("div", { class: "bubble " + (m.from === "dev" ? "dev" : "user") },
              m.text,
              h("span", { class: "t", text: fmtDate(m.createdAt) + (m.from === "dev" ? (m.readByUser ? " · قُرئت" : " · لم تُقرأ") : "") })))
          : h("div", { class: "empty", text: "لا رسائل." })),
      can("chat.write") ? h("div", { style: "border-top:1px solid var(--line);padding:12px 14px" },
        input,
        h("div", { class: "row", style: "margin-top:8px" },
          h("button", { class: "btn pri sm", text: "إرسال", onClick: () => sendChatReply(uid, input) }),
          h("span", { class: "tiny", text: "يُرسل معه إشعار واحد لجهاز المستخدم" }))) : null);

    const meta = $("chatMeta");
    meta.innerHTML = "";
    const t = state.chats.thread;
    meta.append(h("div", { class: "card pad" },
      h("div", { class: "tiny", style: "margin-bottom:10px", text: "بيانات المحادثة" }),
      h("div", { class: "col", style: "gap:8px;font-size:12px" },
        [["المصدر", SURFACE[t.surface] || t.surface || "—"],
         ["الرسائل", String(t.messageCount || 0)],
         ["بدأت", fmtDate(t.createdAt)],
         ["آخر رسالة", fmtDate(t.lastMessageAt)],
         ["آخر زيارة لك", t.lastSeenDev ? fmtDate(t.lastSeenDev) : "—"]]
          .map(([k, v]) => h("div", { class: "row", style: "justify-content:space-between" },
            h("span", { class: "tiny", text: k }), h("span", { class: "mono", text: v }))))));
  }

  async function sendChatReply(uid, input) {
    const text = input.value.trim();
    if (!text) { toast("اكتب رسالة أولًا.", true); return; }
    try {
      await api("/admin/threads/" + encodeURIComponent(uid) + "/messages", {
        method: "POST",
        body: JSON.stringify({ text, clientId: crypto.randomUUID() }),
      });
      input.value = "";
      await openChat(uid);
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الإرسال: " + e.message, true);
    }
  }

  async function setChatStatus(uid, status) {
    const ok = await confirmAction(
      status === "blocked" ? "حظر المحادثة" : "إغلاق المحادثة",
      status === "blocked" ? "لن يستطيع المستخدم إرسال رسائل جديدة." : "تُغلق المحادثة لكن المستخدم يستطيع فتحها برسالة جديدة.",
    );
    if (!ok) return;
    try {
      await api("/admin/threads/" + encodeURIComponent(uid), { method: "PATCH", body: JSON.stringify({ status }) });
      toast("تم التحديث.");
      await openChat(uid);
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  // ── releases ────────────────────────────────────────────────────────
  async function renderReleases() {
    const root = $("s-releases");
    root.innerHTML = "";
    root.append(h("div", { class: "head" },
      h("div", {}, h("div", { class: "h1", text: "الإصدارات" }),
        h("div", { class: "sub", text: "أندرويد · قناة الإنتاج" }))));
    const rel = await api("/admin/releases/android");
    state.release = rel;
    const canWrite = can("release.write");

    root.append(h("div", { class: "card", style: "margin-bottom:14px" },
      h("div", { class: "card-h" }, h("h3", { text: "المنشور الآن" }),
        h("div", { class: "r" }, chip(rel ? "منشور" : "لا يوجد إصدار", rel ? "acc" : "warn"))),
      h("div", { class: "pad" },
        rel
          ? h("div", {},
              h("div", { class: "grid k3", style: "margin-bottom:12px" },
                [["الإصدار", rel.latestVersionName + " (" + rel.latestVersionCode + ")"],
                 ["أدنى مدعوم", String(rel.minSupportedVersionCode)],
                 ["النوع", rel.force ? "إجباري" : "اختياري"]].map(([k, v]) =>
                  h("div", {}, h("div", { class: "tiny", text: k }), h("div", { class: "mono", text: v })))),
              h("div", { class: "tiny", text: "الرابط" }),
              h("div", { class: "mono", style: "word-break:break-all", text: rel.apkUrl }),
              h("div", { class: "tiny", style: "margin-top:8px", text: "نُشر " + fmtDate(rel.publishedAt) + " · آخر تعديل " + fmtDate(rel.updatedAt) }),
              canWrite ? h("div", { class: "row", style: "margin-top:14px" },
                h("button", { class: "btn sm danger", text: "سحب من النشر", onClick: unpublishRelease }),
                h("button", { class: "btn sm", text: "إيقاف الإجبار", onClick: withdrawRelease })) : null)
          : h("div", { class: "tiny", text: "لا يوجد إصدار منشور. التطبيق لا يطلب أي تحديث." }))));

    if (canWrite) {
      const f = {
        name: h("input", { placeholder: "1.2.0" }),
        code: h("input", { placeholder: "12", type: "number" }),
        min: h("input", { value: "0", type: "number" }),
        apk: h("input", { placeholder: "https://…/app-release.apk" }),
        store: h("input", { placeholder: "رابط المتجر (اختياري)" }),
        title: h("input", { placeholder: "عنوان التحديث داخل التطبيق" }),
        message: h("textarea", { placeholder: "رسالة التحديث" }),
        force: h("input", { type: "checkbox" }),
      };
      root.append(h("div", { class: "card" },
        h("div", { class: "card-h" }, h("h3", { text: "نشر إصدار" }),
          h("div", { class: "r" }, chip("يجب أن ينتهي الرابط بـ .apk", "mut"))),
        h("div", { class: "pad" },
          h("div", { class: "grid k2" },
            h("label", { class: "field" }, h("span", { text: "اسم الإصدار" }), f.name),
            h("label", { class: "field" }, h("span", { text: "كود الإصدار" }), f.code)),
          h("label", { class: "field" }, h("span", { text: "رابط الـAPK" }), f.apk),
          h("div", { class: "grid k2" },
            h("label", { class: "field" }, h("span", { text: "أدنى إصدار مدعوم" }), f.min),
            h("label", { class: "field" }, h("span", { text: "رابط المتجر" }), f.store)),
          h("label", { class: "field" }, h("span", { text: "عنوان التحديث" }), f.title),
          h("label", { class: "field" }, h("span", { text: "رسالة التحديث" }), f.message),
          h("label", { class: "row", style: "margin-bottom:12px" }, f.force, h("span", { class: "tiny", text: "تحديث إجباري" })),
          h("button", { class: "btn pri", text: "نشر", onClick: async () => {
            const body = {
              latestVersionName: f.name.value.trim(),
              latestVersionCode: Number(f.code.value),
              minSupportedVersionCode: Number(f.min.value || 0),
              apkUrl: f.apk.value.trim(),
              force: f.force.checked,
            };
            if (f.store.value.trim()) body.storeUrl = f.store.value.trim();
            if (f.title.value.trim()) body.titleAr = f.title.value.trim();
            if (f.message.value.trim()) body.messageAr = f.message.value.trim();
            if (!body.latestVersionName || !Number.isFinite(body.latestVersionCode) || !body.apkUrl) {
              toast("املأ الاسم والكود والرابط.", true); return;
            }
            const ok = await confirmAction("تأكيد النشر", body.latestVersionName + " (" + body.latestVersionCode + ")\n" + body.apkUrl);
            if (!ok) return;
            try {
              await api("/admin/releases/android", { method: "PUT", body: JSON.stringify(body) });
              toast("تم النشر.");
              await renderReleases();
            } catch (e) {
              if (e.message !== "unauthorized") toast("فشل النشر: " + e.message, true);
            }
          } }))));
    }

    const [stats, history] = await Promise.all([
      api("/admin-panel/releases/android/stats").catch(() => null),
      api("/admin-panel/releases/android/history?limit=20").catch(() => null),
    ]);
    const cards = h("div", { class: "grid k2", style: "margin-top:14px" });
    if (stats) {
      cards.append(h("div", { class: "card" },
        h("div", { class: "card-h" }, h("h3", { text: "تفاعل الإصدار" }),
          h("div", { class: "r" }, stats.partial ? chip("أرقام جزئية", "warn") : null)),
        h("div", { class: "pad" },
          h("div", { class: "grid k4" },
            ["shown", "tapped", "dismissed", "installed"].map((k) =>
              h("div", {}, h("div", { class: "tiny", text: { shown: "عُرض", tapped: "نقر", dismissed: "تجاهل", installed: "ثبّت" }[k] }),
                h("div", { class: "mono", style: "font-size:18px", text: fmtNum((stats.counts || {})[k] || 0) })))),
          h("div", { class: "tiny", style: "margin-top:10px",
            text: stats.tapThroughRate == null ? "لا بيانات بعد." : "نسبة النقر للعرض: " + Math.round(stats.tapThroughRate * 1000) / 10 + "%" }))));
    }
    if (history) {
      cards.append(h("div", { class: "card" },
        h("div", { class: "card-h" }, h("h3", { text: "سجل التغييرات" })),
        h("div", { class: "pad col" },
          (history.history || []).length
            ? history.history.map((x) => h("div", { class: "row", style: "align-items:flex-start" },
                chip(HISTORY_LABELS[x.action] || x.action, "mut"),
                h("div", {}, h("div", { style: "font-size:12.5px", text: x.changeSummary || "" }),
                  h("div", { class: "tiny", text: fmtDate(x.createdAt) }))))
            : h("div", { class: "tiny", text: "لا تغييرات مسجلة." }))));
    }
    root.append(cards);
  }

  async function unpublishRelease() {
    const ok = await confirmAction("سحب الإصدار من النشر",
      "سيُحذف الإصدار المنشور، ولن يرى التطبيق أي تحديث حتى تنشر إصدارًا جديدًا. السجل يبقى في سجل التغييرات.");
    if (!ok) return;
    try {
      await api("/admin/releases/android/unpublish", { method: "POST", body: "{}" });
      toast("تم سحب الإصدار.");
      await renderReleases();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  async function withdrawRelease() {
    const ok = await confirmAction("إيقاف الإجبار",
      "يبقى الإصدار منشورًا لكن يتوقف إجباره على التحديث. استخدم «سحب من النشر» لإزالته بالكامل.");
    if (!ok) return;
    try {
      await api("/admin/releases/android/withdraw", { method: "POST", body: "{}" });
      toast("تم إيقاف الإجبار.");
      await renderReleases();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  // ── notifications ───────────────────────────────────────────────────
  async function renderNotifications() {
    const root = $("s-notifications");
    root.innerHTML = "";
    root.append(h("div", { class: "head" },
      h("div", {}, h("div", { class: "h1", text: "الإشعارات" }),
        h("div", { class: "sub", text: "إشعار داخل التطبيق يوصل لكل مستخدمي التطبيق" }))));
    const title = h("input", { placeholder: "عنوان الإشعار" });
    const body = h("textarea", { placeholder: "نص الإشعار" });
    const kind = h("select", {}, Object.entries(KIND_LABELS).filter(([k]) => k !== "chat_reply")
      .map(([v, l]) => h("option", { value: v, text: l })));
    const route = h("select", {}, h("option", { value: "", text: "بدون وجهة" }),
      Object.entries(ROUTE_LABELS).map(([v, l]) => h("option", { value: v, text: l })));
    const target = h("input", { placeholder: "uid مستخدم محدد (اختياري)" });
    const expiry = h("input", { type: "number", placeholder: "أيام", min: "1" });

    root.append(h("div", { class: "card", style: "margin-bottom:14px" },
      h("div", { class: "card-h" }, h("h3", { text: "إشعار جديد" }),
        h("div", { class: "r" }, chip(can("notifications.send") ? "جاهز للإرسال" : "قراءة فقط", can("notifications.send") ? "acc" : "mut"))),
      h("div", { class: "pad" },
        h("label", { class: "field" }, h("span", { text: "العنوان" }), title),
        h("label", { class: "field" }, h("span", { text: "النص" }), body),
        h("div", { class: "grid k3" },
          h("label", { class: "field" }, h("span", { text: "النوع" }), kind),
          h("label", { class: "field" }, h("span", { text: "الوجهة" }), route),
          h("label", { class: "field" }, h("span", { text: "ينتهي بعد (أيام)" }), expiry)),
        h("label", { class: "field" }, h("span", { text: "مستخدم واحد فقط (اختياري)" }), target),
        h("button", { class: "btn pri", text: "إرسال", disabled: !can("notifications.send"), onClick: async () => {
          const payload = { title: title.value.trim(), body: body.value.trim(), kind: kind.value };
          if (route.value) payload.route = route.value;
          if (target.value.trim()) payload.targetUid = target.value.trim();
          if (expiry.value) payload.expiresInDays = Number(expiry.value);
          if (!payload.title || !payload.body) { toast("العنوان والنص مطلوبان.", true); return; }
          const ok = await confirmAction("تأكيد الإرسال", payload.title + "\n" + (payload.targetUid ? "إلى مستخدم واحد" : "إلى كل المستخدمين"));
          if (!ok) return;
          try {
            await api("/admin/notifications/send", { method: "POST", body: JSON.stringify(payload) });
            toast("تم الإرسال.");
            await renderNotifications();
          } catch (e) {
            if (e.message !== "unauthorized") toast("فشل الإرسال: " + e.message, true);
          }
        } }))));

    const data = await api("/admin-panel/notifications?limit=50").catch(() => null);
    const rows = (data && data.notifications) || [];
    const card = h("div", { class: "card" },
      h("div", { class: "card-h" }, h("h3", { text: "المُرسَل" }),
        h("div", { class: "r" }, data && data.capped ? chip("مقتطعة", "warn") : null)));
    if (!rows.length) card.append(h("div", { class: "empty", text: "لا إشعارات مرسلة." }));
    else {
      card.append(h("table", {},
        h("thead", {}, h("tr", {}, ["العنوان", "النوع", "الوجهة", "أُرسل", "قراءات"].map((t) => h("th", { text: t })))),
        h("tbody", {}, rows.map((n) => h("tr", {},
          h("td", {}, h("div", { style: "font-size:12.5px", text: n.title || "—" }), h("div", { class: "tiny", text: (n.body || "").slice(0, 70) })),
          h("td", {}, chip(KIND_LABELS[n.kind] || n.kind || "—", "mut")),
          h("td", { class: "tiny", text: n.targetUid ? "مستخدم واحد" : (ROUTE_LABELS[n.route] || "الكل") }),
          h("td", { class: "tiny", text: fmtDate(n.createdAt) }),
          h("td", { class: "mono", text: fmtNum(n.readCount || 0) }))))));
    }
    root.append(card);
  }

  // ── config ──────────────────────────────────────────────────────────
  async function renderConfig() {
    const root = $("s-config");
    root.innerHTML = "";
    root.append(h("div", { class: "head" },
      h("div", {}, h("div", { class: "h1", text: "ميزات التطبيق" }),
        h("div", { class: "sub", text: "تُقرأ من Remote Config على الجهاز" }))));
    const cfg = await api("/admin-panel/config");
    state.config = cfg;
    const params = cfg.parameters || {};
    const raw = cfg.raw || {};
    const inputs = {};

    const rows = Object.keys(params).sort().map((key) => {
      const value = String(params[key]);
      const isBool = value === "true" || value === "false";
      const input = isBool
        ? h("input", { type: "checkbox", checked: value === "true" })
        : h("input", { value, style: "width:100%;max-width:280px" });
      inputs[key] = { input, isBool };
      return h("tr", {},
        h("td", {}, h("span", { class: "mono", text: key })),
        h("td", {}, input),
        h("td", {}, chip(key in raw ? "Remote Config" : "افتراضي", key in raw ? "acc" : "mut")));
    });

    root.append(h("div", { class: "card" },
      h("div", { class: "card-h" }, h("h3", { text: "المفاتيح" }),
        h("div", { class: "r" }, chip(cfg.source === "remote_config" ? "متصل" : "قيم افتراضية فقط", cfg.source === "remote_config" ? "acc" : "warn"))),
      h("table", { class: "cfg" },
        h("thead", {}, h("tr", {}, ["المفتاح", "القيمة", "المصدر"].map((t) => h("th", { text: t })))),
        h("tbody", {}, rows)),
      h("div", { class: "pad" },
        h("button", { class: "btn pri", text: "حفظ التغييرات", disabled: !can("config.update"), onClick: async () => {
          const next = {};
          for (const [key, { input, isBool }] of Object.entries(inputs)) {
            next[key] = isBool ? (input.checked ? "true" : "false") : input.value;
          }
          const changed = Object.keys(next).filter((k) => next[k] !== String(params[k]));
          if (!changed.length) { toast("لا تغييرات."); return; }
          const ok = await confirmAction("حفظ الميزات", "سيتغير: " + changed.join(", "));
          if (!ok) return;
          try {
            const res = await api("/admin-panel/config", { method: "PUT", body: JSON.stringify({ parameters: next }) });
            toast("تم الحفظ (" + ((res && res.changed && res.changed.length) || changed.length) + " تغيير).");
            await renderConfig();
          } catch (e) {
            if (e.message !== "unauthorized") toast("فشل الحفظ: " + e.message, true);
          }
        } }))));
  }

  // ── team + devices ──────────────────────────────────────────────────
  async function renderTeam() {
    const root = $("s-team");
    root.innerHTML = "";
    root.append(h("div", { class: "head" },
      h("div", {}, h("div", { class: "h1", text: "الفريق والأجهزة" }),
        h("div", { class: "sub", text: "من يستطيع الدخول، وعلى أي جهاز" }))));
    const [admins, devices, invitations] = await Promise.all([
      api("/admin/admins").catch(() => []),
      api("/admin/devices").catch(() => []),
      api("/admin/invitations").catch(() => []),
    ]);
    const adminList = Array.isArray(admins) ? admins : [];
    const deviceList = Array.isArray(devices) ? devices : [];
    const invList = Array.isArray(invitations) ? invitations : [];

    const adminCard = h("div", { class: "card" },
      h("div", { class: "card-h" }, h("h3", { text: "الأعضاء" }), h("div", { class: "r" }, chip(String(adminList.length), "mut"))));
    if (!adminList.length) adminCard.append(h("div", { class: "empty", text: "لا أعضاء." }));
    else adminCard.append(h("table", {},
      h("thead", {}, h("tr", {}, ["العضو", "الدور", "الحالة"].map((t) => h("th", { text: t })))),
      h("tbody", {}, adminList.map((a) => h("tr", {},
        h("td", { class: "mono", text: a.uid || a.email || "—" }),
        h("td", { class: "tiny", text: a.roleTemplate || "—" }),
        h("td", {}, chip(a.status === "active" ? "نشط" : (a.status || "—"), a.status === "active" ? "acc" : "mut")))))));

    const devCard = h("div", { class: "card" },
      h("div", { class: "card-h" }, h("h3", { text: "أجهزة الأدمن" }), h("div", { class: "r" }, chip(String(deviceList.length), "mut"))));
    if (!deviceList.length) devCard.append(h("div", { class: "empty", text: "لا أجهزة مسجلة." }));
    else devCard.append(h("table", {},
      h("thead", {}, h("tr", {}, ["الجهاز", "المستخدم", "آخر تحديث"].map((t) => h("th", { text: t })))),
      h("tbody", {}, deviceList.map((d) => h("tr", {},
        h("td", { class: "mono", text: (d.deviceId || "—").slice(0, 16) }),
        h("td", { class: "mono", text: d.uid || "—" }),
        h("td", { class: "tiny", text: fmtDate(d.updatedAt || d.createdAt) }))))));

    const invCard = h("div", { class: "card" },
      h("div", { class: "card-h" }, h("h3", { text: "الدعوات" }), h("div", { class: "r" }, chip(String(invList.length), "mut"))));
    if (!invList.length) invCard.append(h("div", { class: "empty", text: "لا دعوات." }));
    else invCard.append(h("table", {},
      h("thead", {}, h("tr", {}, ["البريد", "الدور", "الحالة", "تنتهي"].map((t) => h("th", { text: t })))),
      h("tbody", {}, invList.map((i) => h("tr", {},
        h("td", { class: "mono", text: i.email || "—" }),
        h("td", { class: "tiny", text: i.roleTemplate || "—" }),
        h("td", {}, chip(i.status || "—", "mut")),
        h("td", { class: "tiny", text: fmtDate(i.expiresAt) }))))));

    root.append(h("div", { class: "grid k2" }, adminCard, devCard), h("div", { style: "margin-top:14px" }, invCard));
  }

  // ── render map + boot ───────────────────────────────────────────────
  const RENDER = {
    overview: renderOverview,
    feedback: renderFeedback,
    chats: renderChats,
    releases: renderReleases,
    notifications: renderNotifications,
    config: renderConfig,
    team: renderTeam,
  };

  $("googleBtn").addEventListener("click", signIn);
  $("refreshBtn").addEventListener("click", () => { if (state.tab) activate(state.tab); });
  $("menuBtn").addEventListener("click", () => {
    const side = sideEl();
    if (!side) return;
    const open = side.classList.toggle("open");
    $("scrim").classList.toggle("on", open);
    $("menuBtn").setAttribute("aria-expanded", open ? "true" : "false");
  });
  $("scrim").addEventListener("click", closeMenu);
  $("logoutBtn").addEventListener("click", async () => {
    state.user = null;
    state.perms = null;
    try { if (window.firebase && firebase.apps.length) await firebase.auth().signOut(); } catch (_) {}
    showGate("تم تسجيل الخروج.");
  });
  $("themeBtn").addEventListener("click", () => {
    applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });

  applyTheme(localStorage.getItem("alfurkan_theme") || "dark");
  $("apiBase").value = state.apiBase;

  (async () => {
    try {
      if (window.firebase && !firebase.apps.length) {
        const cfg = await loadPublicConfig();
        if (cfg.firebaseWeb && cfg.firebaseWeb.apiKey) firebase.initializeApp(cfg.firebaseWeb);
      }
      if (window.firebase && firebase.apps.length) {
        const user = await new Promise((resolve) => {
          const unsub = firebase.auth().onAuthStateChanged((u) => { unsub(); resolve(u); });
          setTimeout(() => resolve(null), 1500);
        });
        if (user) { state.user = user; await enterApp(); return; }
      }
    } catch (_) { /* fall through to the gate */ }
    showGate();
  })();
})();
