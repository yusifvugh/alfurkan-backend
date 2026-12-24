"use strict";
// AL-FURKAN admin console.
//
// The API is the only source of truth: every action goes through a real
// Firebase Bearer session and the server enforces role + permission on each
// route. This file renders; it never decides what is allowed.
//
// Security note: every piece of outside content (chat messages, emails, report
// text) is written with textContent through h(), never with innerHTML.
(() => {
  const $ = (id) => document.getElementById(id);

  const state = {
    apiBase: localStorage.getItem("alfurkan_api_base") || location.origin + "/api/v1",
    user: null,
    me: null,
    perms: null,
    tab: null,
    badges: { chats: null },
    chats: { items: [], selected: null, messages: [], thread: null, cursor: null },
    users: { items: [], nextPageToken: null, open: null },
    release: null,
    notifications: [],
    config: null,
    stats: null,
    audit: { entries: [], before: null },
  };

  const TABS = [
    { id: "overview", label: "نظرة عامة", perm: "dashboard.read", group: "الرئيسية" },
    { id: "stats", label: "الإحصائيات", perm: "analytics.read", group: "الرئيسية" },
    { id: "chats", label: "المحادثات", perm: "chat.read", group: "الرئيسية", badge: "chats" },
    { id: "users", label: "المستخدمون", perm: "users.read", group: "البيانات" },
    { id: "devices", label: "الأجهزة", perm: "devices.read", group: "البيانات" },
    { id: "releases", label: "الإصدارات", perm: "release.read", group: "المحتوى" },
    { id: "notifications", label: "الإشعارات", perm: "notifications.read", group: "المحتوى" },
    { id: "reports", label: "البلاغات", perm: "notifications.send", group: "المحتوى" },
    { id: "settings", label: "الإعدادات", perm: "settings.read", group: "النظام" },
    { id: "team", label: "الفريق والدعوات", perm: "admins.read", group: "النظام" },
    { id: "audit", label: "سجل النشاط", perm: "audit.read", group: "النظام" },
  ];

  // ── DOM helpers ─────────────────────────────────────────────────────
  function h(tag, props, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = String(v);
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
  const label = (text) => h("div", { class: "sec-label", text });
  const section = (text, ...kids) => h("div", { class: "sec" }, text ? label(text) : null, ...kids);
  const stack = (...kids) => h("div", { class: "stack" }, ...kids);

  function toast(msg, isErr) {
    const t = h("div", { class: "toast" + (isErr ? " err" : ""), text: msg });
    document.body.append(t);
    setTimeout(() => t.remove(), 4200);
  }

  function confirmAction(title, bodyText, okLabel) {
    return new Promise((resolve) => {
      const close = (v) => { box.remove(); resolve(v); };
      const box = h("div", { class: "modal" },
        h("div", { class: "box" },
          h("h3", { text: title }),
          h("div", { class: "body", text: bodyText }),
          h("div", { class: "foot" },
            h("button", { class: "btn pri", text: okLabel || "تأكيد", onClick: () => close(true) }),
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

  function can(perm) {
    if (!perm) return true;
    return Array.isArray(state.perms) && state.perms.includes(perm);
  }

  async function loadMe() {
    const me = await api("/admin/me");
    state.me = me;
    state.perms = me.permissions || [];
    const email = me.email || (state.user && state.user.email) || "—";
    $("meName").textContent = email;
    $("meRole").textContent = me.roleTemplate || "—";
    $("meAvatar").textContent = (email[0] || "?").toUpperCase();
    $("connState").textContent = state.apiBase.replace(/^https?:\/\//, "");
  }

  async function enterApp() {
    $("gate").classList.add("hidden");
    $("app").classList.remove("hidden");
    await loadMe();
    buildNav();
    const first = TABS.find((t) => can(t.perm));
    await activate(first ? first.id : "overview");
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
      nav.append(h("button", { type: "button", "data-tab": tab.id, onClick: () => activate(tab.id) }, tab.label, badge));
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

  const SUBS = {
    overview: "حالة التطبيق الآن",
    chats: "محادثات المستخدمين مع المطوّر — نصوص فقط",
    stats: "أرقام حقيقية من قاعدة البيانات، وآخر ٣٠ يوم",
    users: "كل الحسابات: تفاصيل، إيقاف، أجهزة، حذف",
    devices: "أجهزة التطبيق المسجّلة لتوصيل الإشعارات",
    settings: "الصيانة، حدود الاستخدام، ميزات التطبيق، والتشخيص",
    audit: "كل عملية حساسة اتعملت من اللوحة",
    releases: "قناة الإنتاج · أندرويد",
    notifications: "إشعارات داخل التطبيق تصل كإشعار لكل مستخدم",
    reports: "البلاغات بتوصل على تيليجرام — مفيش نسخة مخزّنة",
    team: "من يستطيع الدخول، والدعوات المعلقة",
  };

  async function activate(id) {
    const tab = TABS.find((t) => t.id === id);
    if (!tab || !can(tab.perm)) return;
    state.tab = id;
    document.querySelectorAll(".nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === id));
    document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("on", s.id === "s-" + id));
    $("crumbNow").textContent = tab.label;
    $("crumbSub").textContent = SUBS[id] || "";
    closeMenu();
    try {
      await RENDER[id]();
    } catch (e) {
      if (e.message !== "unauthorized") toast("تعذّر التحميل: " + e.message, true);
    }
  }

  function closeMenu() {
    const side = document.querySelector(".side");
    if (side) side.classList.remove("open");
    $("scrim").classList.remove("on");
    $("menuBtn").setAttribute("aria-expanded", "false");
  }

  // ── overview ────────────────────────────────────────────────────────
  async function renderOverview() {
    const root = $("s-overview");
    root.innerHTML = "";
    const o = await api("/admin-panel/overview");
    const counts = o.counts || {};
    const missing = (o.system && o.system.missingConfig) || [];

    const kpis = [
      ["أجهزة المستخدمين", counts.userDevices ? fmtNum(counts.userDevices.count) + (counts.userDevices.capped ? "+" : "") : "—"],
      ["أجهزة الأدمن", fmtNum(counts.adminDevices || 0)],
      ["إشعارات مرسلة", counts.notificationsSent ? fmtNum(counts.notificationsSent.count) : "—"],
      ["دعوات معلقة", counts.invitations ? fmtNum(counts.invitations.pending) : "—"],
    ];
    root.append(section(null, h("div", { class: "grid-4" },
      kpis.map(([lab, n]) => h("div", { class: "box kpi" },
        h("div", { class: "lab", text: lab }),
        h("div", { class: "n", text: n, dir: n.endsWith("+") ? "ltr" : null }))))));

    const attention = [];
    const outbox = counts.outboxPending || {};
    if (o.release && /google\.com/.test(o.release.apkUrl || "")) {
      attention.push(["bad", "الإصدار المنشور بيشير على رابط غير صالح", "apkUrl: " + o.release.apkUrl, () => activate("releases")]);
    }
    if (outbox.email || outbox.adminAction) {
      attention.push(["warn", "مهام عالقة في صندوق الصادر", fmtNum((outbox.email || 0) + (outbox.adminAction || 0)) + " مهمة تنتظر الإرسال", null]);
    }
    if (missing.length) attention.push(["warn", "متغيرات بيئة ناقصة", missing.join(", "), null]);
    if (!attention.length) attention.push(["acc", "مفيش حاجة محتاجة انتباهك", "كل حاجة شغالة زي المتوقع", null]);

    root.append(section("يحتاج انتباهك", stack(attention.map(([tone, title, detail, go]) =>
      h(go ? "button" : "div", { class: "item" + (go ? "" : " hover"), onClick: go || null },
        chip(tone === "bad" ? "حرج" : tone === "warn" ? "تحذير" : "تمام", tone),
        h("div", { class: "body" }, h("div", { class: "t", text: title }), h("div", { class: "d", text: detail })),
        go ? h("div", { class: "end" }, h("span", { class: "btn sm", text: "فتح" })) : null)))));

    const [chatStats, tg] = await Promise.all([
      api("/admin/threads/stats").catch(() => null),
      api("/admin-panel/telegram").catch(() => null),
    ]);
    root.append(section("المتابعة", h("div", { class: "grid-2" },
      h("div", { class: "box" },
        h("div", { class: "row", style: "justify-content:space-between" },
          h("div", { class: "t", text: "محادثات مستنية رد" }),
          chip(chatStats ? fmtNum(chatStats.waiting || 0) : "—", chatStats && chatStats.waiting ? "bad" : "acc")),
        h("div", { class: "d", style: "margin-top:8px", text: chatStats ? fmtNum(chatStats.unreadMessages || 0) + " رسالة مش مقروءة" : "—" }),
        h("button", { class: "btn block", text: "افتح المحادثات", onClick: () => activate("chats") })),
      h("div", { class: "box" },
        h("div", { class: "row", style: "justify-content:space-between" },
          h("div", { class: "t", text: "البلاغات على تيليجرام" }),
          chip(tg ? (tg.configured ? "مربوط" : "مش مربوط") : "—", tg && tg.configured ? "acc" : "bad")),
        h("div", { class: "d", style: "margin-top:8px", text: "مفيش بلاغات متخزّنة — كل بلاغ بيوصل تيليجرام برقمه ومعرّف صاحبه." }),
        h("button", { class: "btn block", text: "افتح البلاغات", onClick: () => activate("reports") })))));

    const rel = o.release;
    root.append(section("الإصدار الحالي", h("div", { class: "box" },
      rel
        ? h("div", {},
            h("div", { class: "row" },
              h("div", { class: "t", style: "font-size:15px;font-weight:600", text: rel.latestVersionName + " (" + rel.latestVersionCode + ")" }),
              chip(rel.force ? "إجباري" : "اختياري", rel.force ? "bad" : "mut")),
            h("div", { class: "tiny", style: "margin-top:8px", text: "أدنى مدعوم " + rel.minSupportedVersionCode + " · " + fmtDate(rel.publishedAt) }),
            h("div", { class: "mono", style: "margin-top:8px;word-break:break-all", text: rel.apkUrl || "—" }),
            h("button", { class: "btn block", text: "إدارة الإصدارات", onClick: () => activate("releases") }))
        : h("div", { class: "tiny", text: "مفيش إصدار منشور. التطبيق مش بيطلب أي تحديث." }))));
  }

  // ── chats ───────────────────────────────────────────────────────────
  async function renderChats() {
    const root = $("s-chats");
    root.innerHTML = "";
    const [stats, list] = await Promise.all([
      api("/admin/threads/stats").catch(() => null),
      api("/admin/threads?limit=50"),
    ]);
    if (stats) setBadge("chats", stats.waiting || null);
    state.chats.items = list.threads || [];
    state.chats.cursor = list.capped ? (state.chats.items.at(-1) || {}).lastMessageAt || null : null;

    const listCol = h("div", { class: "list-scroll", id: "chatList" },
      state.chats.items.length
        ? state.chats.items.map(threadRow)
        : h("div", { class: "box empty", text: "مفيش محادثات لسه." }));
    const detail = h("div", { class: "box", id: "chatDetail" }, h("div", { class: "empty mid", text: "اختار محادثة." }));
    root.append(h("div", { class: "split" }, listCol, detail));

    if (state.chats.selected) await openThread(state.chats.selected);
  }

  function threadRow(t) {
    const sel = state.chats.selected === t.uid;
    return h("button", { class: "item" + (sel ? " sel" : ""), onClick: () => openThread(t.uid) },
      h("div", { class: "body" },
        h("div", { class: "t", text: t.lastMessagePreview || "—" }),
        h("div", { class: "d", text: t.uid + " · " + fmtDate(t.lastMessageAt) + " · " + surfaceLabel(t.surface) })),
      h("div", { class: "end" },
        t.unreadForDev ? chip(fmtNum(t.unreadForDev), "bad") : null,
        chip(statusLabel(t.status), t.status === "open" ? "acc" : t.status === "blocked" ? "bad" : "mut")));
  }

  const statusLabel = (s) => (s === "open" ? "مفتوحة" : s === "closed" ? "مقفولة" : s === "blocked" ? "محظورة" : s || "—");
  const surfaceLabel = (s) => (s === "web" ? "الموقع" : s === "app" ? "التطبيق" : s || "—");

  async function openThread(uid) {
    state.chats.selected = uid;
    document.querySelectorAll("#chatList .item").forEach((el) => el.classList.remove("sel"));
    const data = await api("/admin/threads/" + encodeURIComponent(uid));
    state.chats.thread = data.thread;
    state.chats.messages = data.messages || [];
    const detail = $("chatDetail");
    if (!detail) return;
    detail.innerHTML = "";
    const t = data.thread;
    const canWrite = can("chat.write");

    const head = h("div", { class: "row", style: "justify-content:space-between;padding:16px;border-bottom:1px solid var(--hair)" },
      h("div", {},
        h("div", { class: "t", text: uid }),
        h("div", { class: "tiny", text: surfaceLabel(t.surface) + " · " + fmtNum(t.messageCount) + " رسالة · " + statusLabel(t.status) })),
      h("div", { class: "end" },
        canWrite && t.status !== "closed" ? h("button", { class: "btn sm", text: "إغلاق", onClick: () => setStatus(uid, "closed") }) : null,
        canWrite && t.status !== "open" ? h("button", { class: "btn sm", text: "إعادة فتح", onClick: () => setStatus(uid, "open") }) : null,
        canWrite && t.status !== "blocked" ? h("button", { class: "btn sm danger", text: "حظر", onClick: () => setStatus(uid, "blocked") }) : null));

    const msgs = h("div", { class: "thread-scroll" },
      state.chats.messages.length
        ? state.chats.messages.map((m) => h("div", { class: "bubble " + (m.from === "dev" ? "dev" : "user") },
            m.text,
            h("span", { class: "t", text: (m.from === "dev" ? "أنت" : "المستخدم") + " · " + fmtDate(m.createdAt) })))
        : h("div", { class: "empty", text: "مفيش رسائل." }));

    const composer = canWrite
      ? h("div", { style: "padding:16px;border-top:1px solid var(--hair)" },
          h("textarea", { id: "replyText", placeholder: "اكتب ردك… (نص فقط)", style: "min-height:72px" }),
          h("button", { class: "btn pri block", text: "إرسال", onClick: () => sendReply(uid) }))
      : h("div", { class: "tiny", style: "padding:16px;border-top:1px solid var(--hair)", text: "عندك صلاحية قراءة بس." });

    detail.append(head, msgs, composer);
    await api("/admin/threads/" + encodeURIComponent(uid) + "/read", { method: "POST", body: "{}" }).catch(() => null);
    if (t.unreadForDev) {
      t.unreadForDev = 0;
      const row = state.chats.items.find((x) => x.uid === uid);
      if (row) row.unreadForDev = 0;
      const stats = await api("/admin/threads/stats").catch(() => null);
      if (stats) setBadge("chats", stats.waiting || null);
    }
  }

  async function sendReply(uid) {
    const box = $("replyText");
    const text = (box.value || "").trim();
    if (!text) return;
    try {
      await api("/admin/threads/" + encodeURIComponent(uid) + "/messages", {
        method: "POST",
        body: JSON.stringify({ text, clientId: "console-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) }),
      });
      box.value = "";
      await openThread(uid);
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الإرسال: " + e.message, true);
    }
  }

  async function setStatus(uid, status) {
    try {
      await api("/admin/threads/" + encodeURIComponent(uid), { method: "PATCH", body: JSON.stringify({ status }) });
      toast("تم تحديث حالة المحادثة.");
      await openThread(uid);
      await renderChats();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  // ── users ───────────────────────────────────────────────────────────
  async function renderUsers() {
    const root = $("s-users");
    root.innerHTML = "";
    const data = await api("/admin/users?limit=50" + (state.users.nextPageToken ? "&pageToken=" + encodeURIComponent(state.users.nextPageToken) : ""));
    state.users.items = state.users.items.concat(data.users || []);
    state.users.nextPageToken = data.nextPageToken || null;
    paintUsers();
  }

  function paintUsers() {
    const root = $("s-users");
    root.innerHTML = "";
    const canDelete = can("users.privacy");
    root.append(section("الحسابات", h("div", { class: "stack" },
      state.users.items.length
        ? state.users.items.map((u) => h("div", { class: "item" },
            h("div", { class: "body" },
              h("div", { class: "t", text: u.email || u.phone || u.displayName || u.uid }),
              h("div", { class: "d", text: "أُنشئ " + fmtDate(u.createdAt) + " · آخر دخول " + fmtDate(u.lastSignInAt) })),
            h("div", { class: "end" },
              u.disabled ? chip("موقوف", "bad") : (u.anonymous ? chip("حساب تجريبي", "warn") : chip(u.providers[0] || "حساب", "mut")),
              h("button", { class: "btn sm ghost", text: "تفاصيل", onClick: () => { state.users.open = u.uid; paintUsers(); } }),
              canDelete ? h("button", { class: "btn sm danger", text: "حذف", onClick: () => deleteUser(u) }) : null)))
        : h("div", { class: "box empty", text: "مفيش حسابات." }))));

    if (state.users.nextPageToken) {
      root.append(h("div", { class: "row", style: "justify-content:center;margin-top:8px" },
        h("button", { class: "btn", text: "المزيد", onClick: () => renderUsers() })));
    }
    if (state.users.open) root.append(userDetail(state.users.open));
  }

  async function deleteUser(u) {
    const who = u.email || u.phone || u.uid;
    const ok = await confirmAction(
      "حذف الحساب",
      "هيتحذف حساب " + who + " نهائيًا مع محادثته وأجهزته وقراءات إشعاراته. الخطوة دي مفيش رجوع فيها.",
      "احذف الحساب");
    if (!ok) return;
    try {
      await api("/admin/users/" + encodeURIComponent(u.uid), { method: "DELETE" });
      state.users.items = state.users.items.filter((x) => x.uid !== u.uid);
      paintUsers();
      toast("تم حذف الحساب.");
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الحذف: " + e.message, true);
    }
  }

  // ── releases ────────────────────────────────────────────────────────
  async function renderReleases() {
    const root = $("s-releases");
    root.innerHTML = "";
    const [rel, stats, history] = await Promise.all([
      api("/admin/releases/android").catch(() => null),
      api("/admin-panel/releases/android/stats").catch(() => null),
      api("/admin-panel/releases/android/history?limit=20").catch(() => null),
    ]);
    state.release = rel;
    const canWrite = can("release.write");

    root.append(section("المنشور الآن", h("div", { class: "box" },
      rel
        ? h("div", {},
            h("div", { class: "row" },
              h("div", { class: "t", style: "font-size:15px;font-weight:600", text: rel.latestVersionName + " (" + rel.latestVersionCode + ")" }),
              chip(rel.force ? "إجباري" : "اختياري", rel.force ? "bad" : "mut")),
            h("div", { class: "tiny", style: "margin-top:8px", text: "أدنى مدعوم " + rel.minSupportedVersionCode + " · نُشر " + fmtDate(rel.publishedAt) }),
            h("div", { class: "mono", style: "margin-top:8px;word-break:break-all", text: rel.apkUrl || "—" }),
            canWrite
              ? h("div", { class: "row", style: "margin-top:16px" },
                  h("button", { class: "btn sm danger", text: "حذف الإصدار", onClick: unpublishRelease }),
                  h("button", { class: "btn sm", text: "إيقاف الإجبار", onClick: withdrawRelease }))
              : null)
        : h("div", { class: "tiny", text: "مفيش إصدار منشور. التطبيق مش بيطلب أي تحديث." }))));

    if (canWrite) {
      const f = {
        name: h("input", { placeholder: "1.2.0" }),
        code: h("input", { placeholder: "12", type: "number" }),
        min: h("input", { value: "0", type: "number" }),
        apk: h("input", { placeholder: "https://…/app-release.apk" }),
        store: h("input", { placeholder: "https://play.google.com/…" }),
        title: h("input", { placeholder: "عنوان التحديث داخل التطبيق" }),
        message: h("textarea", { placeholder: "رسالة التحديث", style: "min-height:72px" }),
        force: h("input", { type: "checkbox" }),
      };
      root.append(section("نشر إصدار", h("div", { class: "box" },
        h("div", { class: "grid-2" },
          h("label", { class: "field" }, h("span", { text: "اسم الإصدار" }), f.name),
          h("label", { class: "field" }, h("span", { text: "كود الإصدار" }), f.code)),
        h("label", { class: "field" }, h("span", { text: "رابط الـAPK" }), f.apk),
        h("div", { class: "grid-2" },
          h("label", { class: "field" }, h("span", { text: "أدنى إصدار مدعوم" }), f.min),
          h("label", { class: "field" }, h("span", { text: "رابط المتجر" }), f.store)),
        h("label", { class: "field" }, h("span", { text: "عنوان التحديث" }), f.title),
        h("label", { class: "field" }, h("span", { text: "رسالة التحديث" }), f.message),
        h("label", { class: "row", style: "margin-bottom:16px" }, f.force, h("span", { class: "tiny", text: "تحديث إجباري" })),
        h("button", { class: "btn pri", text: "نشر", onClick: () => publishRelease(f) }))));
    }

    if (stats) {
      const c = stats.counts || {};
      const rows = [["عُرض", c.shown], ["نقر", c.tapped], ["تجاهل", c.dismissed], ["ثبّت", c.installed]];
      root.append(section("تفاعل الإصدار", h("div", { class: "grid-4" },
        rows.map(([lab, n]) => h("div", { class: "box kpi" },
          h("div", { class: "lab", text: lab }), h("div", { class: "n", text: fmtNum(n || 0) }))))));
    }

    const hist = (history && history.history) || [];
    root.append(section("سجل التغييرات", stack(hist.length
      ? hist.map((x) => h("div", { class: "item" },
          h("div", { class: "body" },
            h("div", { class: "t", text: x.changeSummary || "—" }),
            h("div", { class: "d", text: fmtDate(x.createdAt) })),
          h("div", { class: "end" }, chip(HISTORY_LABELS[x.action] || x.action, "mut"))))
      : h("div", { class: "box empty", text: "مفيش تغييرات مسجّلة." }))));
  }

  const HISTORY_LABELS = {
    "release.update": "نشر/تعديل",
    "release.withdraw": "إيقاف الإجبار",
    "release.unpublish": "حذف من النشر",
  };

  async function publishRelease(f) {
    const body = {
      latestVersionName: f.name.value.trim(),
      latestVersionCode: Number(f.code.value),
      minSupportedVersionCode: Number(f.min.value || 0),
      apkUrl: f.apk.value.trim(),
      storeUrl: f.store.value.trim() || undefined,
      titleAr: f.title.value.trim() || undefined,
      messageAr: f.message.value.trim() || undefined,
      force: f.force.checked,
    };
    const ok = await confirmAction("نشر إصدار",
      body.latestVersionName + " (" + body.latestVersionCode + ")\n" +
      (body.force ? "تحديث إجباري: كل النسخ الأقدم هتتوقف لحد ما تحدّث." : "تحديث اختياري."),
      "انشر");
    if (!ok) return;
    try {
      await api("/admin/releases/android", { method: "PUT", body: JSON.stringify(body) });
      toast("تم النشر.");
      await renderReleases();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل النشر: " + e.message, true);
    }
  }

  async function unpublishRelease() {
    const ok = await confirmAction("حذف الإصدار المنشور",
      "هيتشال الإصدار خالص، والتطبيق مش هيشوف أي تحديث لحد ما تنشر إصدار جديد. السجل بيفضل في سجل التغييرات.",
      "احذف");
    if (!ok) return;
    try {
      await api("/admin/releases/android/unpublish", { method: "POST", body: "{}" });
      toast("تم حذف الإصدار.");
      await renderReleases();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  async function withdrawRelease() {
    const ok = await confirmAction("إيقاف الإجبار",
      "الإصدار بيفضل منشور لكن بيتوقف إجباره على التحديث. استخدم «حذف الإصدار» لإزالته بالكامل.",
      "أوقف الإجبار");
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
    const data = await api("/admin-panel/notifications?limit=50");
    state.notifications = data.notifications || [];
    const canSend = can("notifications.send");
    const canDelete = can("data.delete");

    if (canSend) {
      const t = h("input", { placeholder: "عنوان الإشعار" });
      const b = h("textarea", { placeholder: "نص الإشعار" });
      const kind = h("select", {}, ["announcement", "release", "maintenance", "custom"].map((k) =>
        h("option", { value: k, text: KIND_LABELS[k] })));
      const days = h("input", { type: "number", placeholder: "أيام", min: "1" });
      const route = h("select", {}, [["", "بدون وجهة"], ["reader", "المصحف"], ["chat", "المحادثة"], ["releases", "الإصدارات"], ["settings", "الإعدادات"]].map(([v, t]) => h("option", { value: v, text: t })));
      const uid = h("input", { placeholder: "uid مستخدم معيّن (اختياري)" });
      root.append(section("إشعار جديد", h("div", { class: "box" },
        h("label", { class: "field" }, h("span", { text: "العنوان" }), t),
        h("label", { class: "field" }, h("span", { text: "النص" }), b),
        h("div", { class: "grid-2" },
          h("label", { class: "field" }, h("span", { text: "النوع" }), kind),
          h("label", { class: "field" }, h("span", { text: "الوجهة" }), route)),
        h("label", { class: "field" }, h("span", { text: "ينتهي بعد (أيام)" }), days),
        h("label", { class: "field" }, h("span", { text: "مستلم واحد فقط (اختياري)" }), uid),
        h("button", { class: "btn pri", text: "إرسال", onClick: () => sendNotification({ t, b, kind, days, uid, route }) }))));
    }

    const rows = state.notifications.map((n) => h("div", { class: "item" },
      h("div", { class: "body" },
        h("div", { class: "t", text: n.title }),
        h("div", { class: "d", text: n.body })),
      h("div", { class: "end" },
        chip(KIND_LABELS[n.kind] || n.kind, "mut"),
        chip(fmtNum(n.readCount || 0) + " قراءة", "mut"),
        h("span", { class: "tiny", text: fmtDate(n.createdAt) }),
        canDelete ? h("button", { class: "btn sm danger", text: "حذف", onClick: () => deleteNotification(n) }) : null)));

    root.append(section("المُرسَل", h("div", {},
      canDelete && state.notifications.length
        ? h("div", { class: "row", style: "justify-content:flex-start;margin-bottom:8px" },
            h("button", { class: "btn sm danger", text: "مسح كل الإشعارات", onClick: deleteAllNotifications }))
        : null,
      stack(rows.length ? rows : h("div", { class: "box empty", text: "مفيش إشعارات." })))));
  }

  const KIND_LABELS = {
    announcement: "إعلان",
    release: "تحديث",
    maintenance: "صيانة",
    custom: "مخصّص",
    reply: "رد",
    chat_reply: "رد مطوّر",
  };

  async function sendNotification({ t, b, kind, days, uid, route }) {
    const title = t.value.trim();
    const body = b.value.trim();
    if (!title || !body) { toast("العنوان والنص مطلوبين.", true); return; }
    const ok = await confirmAction("إرسال إشعار",
      title + "\n\n" + body + "\n\n" + (uid.value.trim() ? "لمستخدم واحد: " + uid.value.trim() : "لكل مستخدمي التطبيق"),
      "أرسل");
    if (!ok) return;
    try {
      await api("/admin/notifications/send", {
        method: "POST",
        body: JSON.stringify({
          title,
          body,
          kind: kind.value,
          ...(route && route.value ? { route: route.value } : {}),
          ...(uid.value.trim() ? { targetUid: uid.value.trim() } : {}),
          ...(days.value ? { expiresInDays: Number(days.value) } : {}),
        }),
      });
      toast("تم الإرسال.");
      await renderNotifications();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الإرسال: " + e.message, true);
    }
  }

  async function deleteNotification(n) {
    const ok = await confirmAction("حذف الإشعار", "هيتحذف «" + n.title + "» من صندوق كل المستخدمين.", "احذف");
    if (!ok) return;
    try {
      await api("/admin-panel/notifications/" + encodeURIComponent(n.notificationId), { method: "DELETE" });
      state.notifications = state.notifications.filter((x) => x.notificationId !== n.notificationId);
      await renderNotifications();
      toast("تم الحذف.");
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الحذف: " + e.message, true);
    }
  }

  async function deleteAllNotifications() {
    const ok = await confirmAction("مسح كل الإشعارات", "هيتحذف كل صندوق الإشعارات لكل المستخدمين. مفيش رجوع.", "امسح الكل");
    if (!ok) return;
    try {
      const res = await api("/admin-panel/notifications", { method: "DELETE" });
      toast("اتحذف " + fmtNum((res && res.deleted) || 0) + " إشعار.");
      await renderNotifications();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  // ── reports (Telegram) ──────────────────────────────────────────────
  async function renderReports() {
    const root = $("s-reports");
    root.innerHTML = "";
    const tg = await api("/admin-panel/telegram").catch(() => ({ configured: false, chatId: false }));
    const canPurge = can("data.delete");

    root.append(section("البلاغات", h("div", { class: "box" },
      h("div", { class: "row", style: "justify-content:space-between" },
        h("div", { class: "t", text: "البلاغات بتوصل على تيليجرام" }),
        chip(tg.configured ? "مربوط" : "مش مربوط", tg.configured ? "acc" : "bad")),
      h("div", { class: "tiny", style: "margin-top:8px", text: "مفيش بلاغات متخزّنة في قاعدة البيانات. كل بلاغ بيوصل على تيليجرام برقم بلاغ ومعرّف المستخدم، والرسالة فيها لينك يفتح محادثته هنا على طول." }),
      h("div", { class: "row", style: "margin-top:16px" },
        h("button", { class: "btn", text: "ابعت رسالة تجريبية", onClick: testTelegram, disabled: !tg.configured })))));

    root.append(section("شرح سريع", stack([
      ["١", "المستخدم يبعت البلاغ من التطبيق."],
      ["٢", "يوصل على تيليجرام برقم البلاغ ومعرّف المستخدم."],
      ["٣", "تفتح المحادثة من اللينك، وتقوله إن المشكلة اتحلّت."],
    ].map(([n, text]) => h("div", { class: "item" },
      chip(n, "mut"),
      h("div", { class: "body" }, h("div", { class: "t", text })))))));

    if (canPurge) {
      root.append(section("تنظيف", h("div", { class: "box" },
        h("div", { class: "t", text: "حذف البلاغات القديمة" }),
        h("div", { class: "tiny", style: "margin-top:8px", text: "قبل ما البلاغات تتحوّل لتيليجرام كانت بتتخزن في قاعدة البيانات. الزرار ده بيمسح اللي فاضل منها." }),
        h("button", { class: "btn danger", style: "margin-top:16px", text: "امسح البلاغات المخزّنة", onClick: purgeFeedback }))));
    }
  }

  async function testTelegram() {
    try {
      await api("/admin-panel/telegram/test", { method: "POST", body: "{}" });
      toast("اتبعتت — بص على تيليجرام.");
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  async function purgeFeedback() {
    const ok = await confirmAction("حذف البلاغات المخزّنة", "هيتحذف أي بلاغ قديم متخزّن في قاعدة البيانات. البلاغات الجديدة مش بتتخزن أصلاً.", "امسح");
    if (!ok) return;
    try {
      const res = await api("/admin-panel/feedback/purge", { method: "POST", body: "{}" });
      toast("اتحذف " + fmtNum((res && res.deleted) || 0) + " بلاغ.");
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  // ── config ──────────────────────────────────────────────────────────
  async function saveConfig(inputs, params) {
    const next = {};
    for (const [key, { input, isBool }] of Object.entries(inputs)) {
      next[key] = isBool ? (input.checked ? "true" : "false") : input.value;
    }
    const changed = Object.keys(next).filter((k) => next[k] !== String(params[k]));
    if (!changed.length) { toast("مفيش تغييرات."); return; }
    const ok = await confirmAction("حفظ الميزات", "هيتغيّر: " + changed.join(", "), "احفظ");
    if (!ok) return;
    try {
      const res = await api("/admin-panel/config", { method: "PUT", body: JSON.stringify({ parameters: next }) });
      toast("تم الحفظ (" + fmtNum((res && res.changed && res.changed.length) || changed.length) + " تغيير).");
      await renderSettings();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الحفظ: " + e.message, true);
    }
  }

  // ── stats ───────────────────────────────────────────────────────────
  const SVG_NS = "http://www.w3.org/2000/svg";
  const fmtDay = (day) => {
    if (!day) return "—";
    const d = new Date(day + "T00:00:00Z");
    if (Number.isNaN(d.getTime())) return day;
    return d.toLocaleDateString("ar-EG", { day: "numeric", month: "short" });
  };

  // Plain SVG bars: oldest on the right, because the whole console is RTL.
  function bars(values, days) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 100 40");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("class", "chart");
    const list = values || [];
    const max = Math.max(1, ...list);
    const w = 100 / Math.max(list.length, 1);
    list.forEach((v, i) => {
      const h2 = (v / max) * 36;
      const rect = document.createElementNS(SVG_NS, "rect");
      const x = (list.length - 1 - i) * w + w * 0.15;
      rect.setAttribute("x", String(x));
      rect.setAttribute("y", String(38 - h2));
      rect.setAttribute("width", String(w * 0.7));
      rect.setAttribute("height", String(Math.max(h2, v > 0 ? 0.8 : 0)));
      rect.setAttribute("rx", "0.5");
      rect.setAttribute("class", "bar" + (v > 0 ? "" : " zero"));
      svg.append(rect);
    });
    const wrap = h("div", {}, svg);
    if (days && days.length) {
      wrap.append(h("div", { class: "chart-axis" },
        h("span", { text: fmtDay(days[0]) }),
        h("span", { text: fmtDay(days[days.length - 1]) })));
    }
    return wrap;
  }

  function chartBox(title, values, days, note) {
    const total = (values || []).reduce((a, b) => a + b, 0);
    return h("div", { class: "box" },
      h("div", { class: "row", style: "justify-content:space-between" },
        h("div", { class: "t", text: title }),
        h("div", { class: "mono split-num", text: fmtNum(total) })),
      bars(values, days),
      note ? h("div", { class: "tiny", style: "margin-top:6px", text: note }) : null);
  }

  function distBox(title, rows, emptyText) {
    return h("div", { class: "box" },
      h("div", { class: "t", text: title }),
      rows && rows.length
        ? h("div", { class: "stack", style: "margin-top:8px" },
            rows.map((r) => h("div", { class: "row", style: "justify-content:space-between" },
              h("span", { class: "mono", text: r.key }),
              h("span", { class: "mono split-num", text: fmtNum(r.count) }))))
        : h("div", { class: "tiny", style: "margin-top:8px", text: emptyText || "مفيش بيانات." }));
  }

  async function renderStats() {
    const root = $("s-stats");
    root.innerHTML = "";
    const s = await api("/admin-panel/stats?days=30");
    state.stats = s;
    const u = s.users || {};
    const d = s.devices || {};
    const c = s.chats || {};
    const n = s.notifications || {};
    const r = s.releases || {};
    const rep = s.reports || {};

    const kpi = (lab, n, sub) => h("div", { class: "box kpi" },
      h("div", { class: "lab", text: lab }),
      h("div", { class: "n", text: n }),
      sub ? h("div", { class: "d", text: sub }) : null);
    const grid = h("div", { class: "grid-4" },
      kpi("المستخدمون", u.available ? fmtNum(u.total) + (u.capped ? "+" : "") : "—",
        u.available ? fmtNum(u.newInRange) + " جديد في ٣٠ يوم" : "Auth admin مش متاح"),
      kpi("أجهزة مسجّلة", fmtNum(d.userDevices), fmtNum(d.adminDevices) + " جهاز أدمن"),
      kpi("محادثات", fmtNum(c.total), fmtNum(c.waitingUsers) + " مستنية رد · " + fmtNum(c.messages) + " رسالة"),
      kpi("إشعارات", fmtNum(n.total),
        n.readRate === null || n.readRate === undefined ? "مفيش قراءات" : "نسبة القراءة " + Math.round(n.readRate * 100) + "%"));
    root.append(section(null, grid));

    root.append(section("آخر ٣٠ يوم", h("div", { class: "grid-2" },
      chartBox("مستخدمون جدد", u.newPerDay, s.days, "من تواريخ إنشاء الحسابات في Firebase Auth"),
      chartBox("محادثات جديدة", c.newPerDay, s.days, "من تاريخ فتح كل محادثة"),
      chartBox("رسائل", c.messagesPerDay, s.days, "عدّاد يومي — الرسائل الأقدم من تشغيله مش داخلة"),
      chartBox("إشعارات مرسلة", n.perDay, s.days, "من تاريخ إنشاء كل إشعار"))));

    root.append(section("نشاط المستخدمين", h("div", { class: "grid-4" },
      h("div", { class: "box kpi" }, h("div", { class: "lab", text: "آخر ٢٤ ساعة" }), h("div", { class: "n", text: fmtNum((u.active || {}).lastDay) })),
      h("div", { class: "box kpi" }, h("div", { class: "lab", text: "آخر ٧ أيام" }), h("div", { class: "n", text: fmtNum((u.active || {}).last7) })),
      h("div", { class: "box kpi" }, h("div", { class: "lab", text: "آخر ٣٠ يوم" }), h("div", { class: "n", text: fmtNum((u.active || {}).last30) })),
      h("div", { class: "box kpi" }, h("div", { class: "lab", text: "موقوفة" }), h("div", { class: "n", text: fmtNum(u.suspended) })))));

    root.append(section("توزيعات", h("div", { class: "grid-2" },
      distBox("طريقة الدخول", u.byProvider, "مفيش حسابات."),
      distBox("حالة المحادثات", c.byStatus, "مفيش محادثات."),
      distBox("أنواع الإشعارات", n.byKind, "مفيش إشعارات."),
      distBox("أدوار الفريق", (s.team || {}).byRole, "مفيش فريق."))));

    const rel = h("div", { class: "box" },
      h("div", { class: "row", style: "justify-content:space-between" },
        h("div", { class: "t", text: r.published ? "الإصدار " + r.versionName + " (" + r.versionCode + ")" : "مفيش إصدار منشور" }),
        chip(r.capped ? "أرقام جزئية" : "كامل", r.capped ? "warn" : "acc")),
      h("div", { class: "metric" },
        h("span", { class: "big", text: fmtNum((r.counts || {}).installed) }),
        h("span", { class: "unit", text: "تثبيت · " + fmtNum((r.counts || {}).shown) + " ظهور · " + fmtNum((r.counts || {}).tapped) + " ضغط" })),
      h("div", { class: "tiny", style: "margin-top:8px", text: "من أحداث دورة حياة التحديث المجهولة (بدون معرّف مستخدم)." }));
    if ((r.byVersion || []).length) {
      rel.append(h("div", { class: "stack", style: "margin-top:12px" },
        r.byVersion.map((v) => h("div", { class: "row", style: "justify-content:space-between" },
          h("span", { class: "mono", text: "v" + v.versionCode }),
          h("span", { class: "mono split-num", text: fmtNum(v.shown) + " ظهور · " + fmtNum(v.installed) + " تثبيت" })))));
    }
    root.append(section("تبنّي الإصدارات", rel));

    root.append(section("البلاغات", h("div", { class: "grid-2" },
      h("div", { class: "box" },
        h("div", { class: "lab", text: "إجمالي البلاغات المستلمة" }),
        h("div", { class: "n", style: "font-size:24px;font-weight:600;margin-top:8px", text: fmtNum(rep.totalSubmitted) }),
        h("div", { class: "tiny", style: "margin-top:8px", text: "من عدّاد البلاغات — كل بلاغ بياخد رقم AFQ-FB-YYYY-NNNNNN ويروح تيليجرام." })),
      chartBox("بلاغات يومية", rep.perDay, s.days, "من عدّاد يومي — بيبدأ من تشغيله"))));

    const missing = s.unavailable || [];
    root.append(section("أرقام مش متاحة (وليه)", stack(
      missing.map((m) => h("div", { class: "item" },
        h("div", { class: "body" },
          h("div", { class: "t", text: m.labelAr }),
          h("div", { class: "d", text: m.reasonAr })),
        h("div", { class: "end" }, chip("مش متاح", "mut")))))));
  }

  // ── devices ─────────────────────────────────────────────────────────
  async function renderDevices() {
    const root = $("s-devices");
    root.innerHTML = "";
    const data = await api("/admin-panel/devices");
    const rows = data.devices || [];
    root.append(section("أجهزة التطبيق", stack(
      rows.length
        ? rows.map((d) => h("div", { class: "item" },
            h("div", { class: "body" },
              h("div", { class: "t mono", text: d.uid }),
              h("div", { class: "d", text: d.platform + " · توكن " + d.token + " · آخر تحديث " + fmtDate(d.updatedAt) })),
            h("div", { class: "end" },
              d.active ? chip("نشط", "acc") : chip("متوقف", "mut"),
              can("data.delete")
                ? h("button", { class: "btn sm danger", text: "حذف", onClick: () => deleteDevice(d) })
                : null)))
        : h("div", { class: "box empty", text: "مفيش أجهزة مسجّلة." }))));
    if (data.capped) root.append(h("div", { class: "tiny", style: "margin-top:8px", text: "معروض أول ٢٠٠ جهاز." }));
  }

  async function deleteDevice(d) {
    const ok = await confirmAction("حذف الجهاز", "هيتشال توكن الإشعارات بتاع " + d.uid + " من السيرفر، فمش هيوصله إشعار لحد ما يفتح التطبيق تاني.", "احذف");
    if (!ok) return;
    try {
      await api("/admin-panel/devices/" + encodeURIComponent(d.deviceId), { method: "DELETE" });
      toast("تم حذف الجهاز.");
      await renderDevices();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الحذف: " + e.message, true);
    }
  }

  // ── audit ───────────────────────────────────────────────────────────
  async function renderAudit(more) {
    const root = $("s-audit");
    if (!more) {
      root.innerHTML = "";
      state.audit = { entries: [], before: null };
    }
    const q = "/admin-panel/audit?limit=60" + (state.audit.before ? "&before=" + encodeURIComponent(state.audit.before) : "");
    const data = await api(q);
    const entries = data.entries || [];
    state.audit.entries = state.audit.entries.concat(entries);
    state.audit.before = entries.length ? entries[entries.length - 1].createdAt : null;

    root.innerHTML = "";
    root.append(section("سجل النشاط", stack(
      state.audit.entries.length
        ? state.audit.entries.map((e) => h("div", { class: "item" },
            h("div", { class: "body" },
              h("div", { class: "t mono", text: e.action }),
              h("div", { class: "d", text: (e.changeSummary || "—") + " · " + fmtDate(e.createdAt) }),
              h("div", { class: "tiny mono", text: "actor " + (e.actorUid || "—") + (e.targetId ? " · target " + e.targetId : "") })),
            h("div", { class: "end" }, chip(e.targetType || "—", "mut"))))
        : h("div", { class: "box empty", text: "مفيش نشاط مسجّل." }))));
    if (entries.length >= 60) {
      root.append(h("div", { class: "row", style: "justify-content:center;margin-top:8px" },
        h("button", { class: "btn", text: "المزيد", onClick: () => renderAudit(true) })));
    }
    if (data.capped) root.append(h("div", { class: "tiny", style: "margin-top:8px", text: "السجل بيقرأ أحدث ٢٠٠ عملية في كل تحميل." }));
  }

  // ── settings: maintenance, limits, flags, diagnostics ───────────────
  async function renderSettings() {
    const root = $("s-settings");
    root.innerHTML = "";
    const canUpdate = can("config.update");
    const [settingsRes, diag, cfg] = await Promise.all([
      api("/admin-panel/settings").catch(() => null),
      api("/admin-panel/diagnostics").catch(() => null),
      api("/admin-panel/config").catch(() => null),
    ]);

    if (settingsRes) {
      const st = settingsRes.settings || {};
      const maint = st.maintenance || {};
      const toggle = h("input", { type: "checkbox", checked: !!maint.enabled, disabled: !canUpdate });
      const msg = h("input", { value: maint.messageAr || "", disabled: !canUpdate, maxlength: "300" });
      root.append(section("وضع الصيانة", stack(
        h("div", { class: "item" },
          h("div", { class: "body" },
            h("div", { class: "t", text: "إيقاف التطبيق مؤقتًا" }),
            h("div", { class: "d", text: "كل مسارات التطبيق بترجع 503 بالرسالة اللي تحت. لوحة التحكم نفسها بتفضل شغالة عشان تقدر ترجّع كل حاجة." })),
          h("div", { class: "end" }, toggle)),
        h("div", { class: "item" },
          h("div", { class: "body" }, h("div", { class: "t", text: "رسالة الصيانة اللي يشوفها المستخدم" })),
          h("div", { class: "end" }, msg)))));
      if (canUpdate) {
        root.append(h("div", { class: "row", style: "margin:8px 0 16px;flex-wrap:wrap;gap:8px;align-items:center" },
          h("button", { class: "btn pri", text: "حفظ وضع الصيانة", onClick: () => saveMaintenance(toggle, msg) }),
          h("span", { class: "tiny", text: st.updatedAt ? "آخر تعديل " + fmtDate(st.updatedAt) : "لسه ماتعدّلش" })));
      }

      const specs = settingsRes.rateLimitSpecs || [];
      const limitInputs = {};
      const rows = specs.map((spec) => {
        const cur = (st.rateLimits || {})[spec.key] || { limit: 0, windowMs: 60000 };
        const lim = h("input", { type: "number", min: "1", value: String(cur.limit), disabled: !canUpdate });
        const win = h("input", { type: "number", min: "1", value: String(Math.round(cur.windowMs / 60000)), disabled: !canUpdate });
        limitInputs[spec.key] = { lim, win };
        return h("div", { class: "item" },
          h("div", { class: "body" },
            h("div", { class: "t", text: spec.labelAr }),
            h("div", { class: "d", text: spec.descriptionAr })),
          h("div", { class: "end", style: "gap:8px" },
            h("label", { class: "fields f" }, h("span", { text: "الحد" }), lim),
            h("label", { class: "fields f" }, h("span", { text: "كل (دقيقة)" }), win)));
      });
      root.append(section("حدود الاستخدام", stack(rows)));
      if (canUpdate) {
        root.append(h("div", { class: "row", style: "margin:8px 0 16px" },
          h("button", { class: "btn pri", text: "حفظ الحدود", onClick: () => saveLimits(limitInputs) })));
      }
    }

    if (cfg) {
      const params = cfg.parameters || {};
      const raw = cfg.raw || {};
      const inputs = {};
      const boxes = Object.keys(params).sort().map((key) => {
        const value = String(params[key]);
        const isBool = value === "true" || value === "false";
        const input = isBool
          ? h("input", { type: "checkbox", checked: value === "true", disabled: !canUpdate })
          : h("input", { value, disabled: !canUpdate });
        inputs[key] = { input, isBool };
        return h("div", { class: "item" },
          h("div", { class: "body" },
            h("div", { class: "t mono", text: key }),
            h("div", { class: "d", text: key in raw ? "قيمة من Remote Config" : "القيمة الافتراضية" })),
          h("div", { class: "end" }, input));
      });
      root.append(section("ميزات التطبيق (Remote Config)", stack(
        boxes.length ? boxes : h("div", { class: "box empty", text: "مفيش مفاتيح." }))));
      if (canUpdate) {
        root.append(h("div", { class: "row", style: "margin:8px 0 16px" },
          h("button", { class: "btn pri", text: "حفظ الميزات", onClick: () => saveConfig(inputs, params) })));
      }
    }

    if (diag) {
      const env = diag.environment || {};
      const integ = diag.integrations || {};
      const rows = [
        ["Firestore", integ.firestore],
        ["Auth admin (حذف/إيقاف الحسابات)", integ.authAdmin],
        ["Remote Config", integ.remoteConfig],
        ["إشعارات FCM", integ.push],
        ["تيليجرام (البلاغات)", integ.telegram],
      ].map(([lab, on]) => h("div", { class: "row", style: "justify-content:space-between" },
        h("span", { class: "t", text: lab }), chip(on ? "مربوط" : "مش مربوط", on ? "acc" : "bad")));
      const missing = env.missingConfig || [];
      root.append(section("تشخيص", h("div", { class: "grid-2" },
        h("div", { class: "box" }, h("div", { class: "t", text: "التكاملات" }), h("div", { class: "stack", style: "margin-top:8px" }, rows)),
        h("div", { class: "box" },
          h("div", { class: "t", text: "البيئة" }),
          h("div", { class: "stack", style: "margin-top:8px" },
            h("div", { class: "row", style: "justify-content:space-between" }, h("span", { class: "t", text: "المشروع" }), h("span", { class: "mono", text: env.projectId || "—" })),
            h("div", { class: "row", style: "justify-content:space-between" }, h("span", { class: "t", text: "App Check" }), h("span", { class: "mono", text: env.appCheckMode || "—" })),
            h("div", { class: "row", style: "justify-content:space-between" }, h("span", { class: "t", text: "المنطقة" }), h("span", { class: "mono", text: env.region || "—" })),
            h("div", { class: "row", style: "justify-content:space-between" }, h("span", { class: "t", text: "مزوّد الإيميل" }), h("span", { class: "mono", text: integ.emailProvider || "—" })),
            missing.length
              ? h("div", { class: "d", style: "margin-top:8px", text: "متغيرات ناقصة: " + missing.join(", ") })
              : h("div", { class: "d", style: "margin-top:8px", text: "كل متغيرات البيئة موجودة." }))))));
    }
  }

  async function saveMaintenance(toggle, msg) {
    const body = { maintenance: { enabled: !!toggle.checked, messageAr: msg.value.trim() || "التطبيق تحت صيانة سريعة. جرّب تاني بعد شوية." } };
    const ok = await confirmAction(
      toggle.checked ? "تفعيل وضع الصيانة" : "إيقاف وضع الصيانة",
      toggle.checked ? "التطبيق كله هيرجع 503 بالرسالة دي لحد ما توقفها." : "التطبيق هيرجع شغال للمستخدمين.",
      toggle.checked ? "فعّل الصيانة" : "أوقفها");
    if (!ok) return;
    try {
      await api("/admin-panel/settings", { method: "PUT", body: JSON.stringify(body) });
      toast("تم حفظ وضع الصيانة.");
      await renderSettings();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الحفظ: " + e.message, true);
    }
  }

  async function saveLimits(inputs) {
    const rateLimits = {};
    for (const [key, { lim, win }] of Object.entries(inputs)) {
      rateLimits[key] = { limit: Number(lim.value), windowMs: Math.round(Number(win.value) * 60000) };
    }
    const ok = await confirmAction("حفظ حدود الاستخدام", "الحدود الجديدة بتطبق على الطلبات الجديدة على طول.", "احفظ");
    if (!ok) return;
    try {
      await api("/admin-panel/settings", { method: "PUT", body: JSON.stringify({ rateLimits }) });
      toast("تم حفظ الحدود.");
      await renderSettings();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الحفظ: " + e.message, true);
    }
  }

  // ── user detail: suspension, devices, conversation ──────────────────
  function userDetail(uid) {
    const box = h("div", { class: "box" }, h("div", { class: "empty", text: "بحمّل التفاصيل…" }));
    const wrap = section("تفاصيل الحساب", box);
    (async () => {
      let d;
      try {
        d = await api("/admin/users/" + encodeURIComponent(uid));
      } catch (e) {
        box.innerHTML = "";
        box.append(h("div", { class: "empty", text: "تعذّر تحميل التفاصيل." }));
        return;
      }
      box.innerHTML = "";
      const u = d.user || {};
      const suspended = !!(d.status && d.status.suspended);
      box.append(
        h("div", { class: "row", style: "justify-content:space-between" },
          h("div", {},
            h("div", { class: "t", text: u.email || u.phone || uid }),
            h("div", { class: "d", text: "أُنشئ " + fmtDate(u.createdAt) + " · آخر دخول " + fmtDate(u.lastSignInAt) })),
          suspended ? chip("موقوف", "bad") : chip("نشط", "acc")),
        h("div", { class: "fields", style: "margin-top:12px" },
          h("div", { class: "f" }, h("span", { text: "UID" }), h("div", { class: "mono", text: uid })),
          h("div", { class: "f" }, h("span", { text: "طريقة الدخول" }), h("div", { class: "mono", text: (u.providers || []).join(", ") || (u.anonymous ? "anonymous" : "—") })),
          h("div", { class: "f" }, h("span", { text: "محادثة" }), h("div", { class: "mono", text: d.thread ? d.thread.messageCount + " رسالة · " + d.thread.status : "مفيش" })),
          h("div", { class: "f" }, h("span", { text: "أجهزة" }), h("div", { class: "mono", text: fmtNum((d.devices || []).length) }))),
        h("div", { class: "row", style: "margin-top:12px;flex-wrap:wrap" },
          can("users.suspend")
            ? h("button", { class: "btn " + (suspended ? "" : "danger"), text: suspended ? "إرجاع الحساب" : "إيقاف الحساب", onClick: () => suspendUser(uid, suspended, u) })
            : null,
          d.thread ? h("button", { class: "btn ghost", text: "افتح المحادثة", onClick: () => { state.chats.selected = uid; activate("chats"); } }) : null,
          d.thread && can("chat.write") ? h("button", { class: "btn ghost", text: "امسح المحادثة", onClick: () => deleteThread(uid) }) : null,
          can("users.privacy") ? h("button", { class: "btn ghost", text: "امسح أجهزته", onClick: () => clearDevices(uid) }) : null,
          can("users.privacy") ? h("button", { class: "btn danger", text: "احذف الحساب", onClick: () => deleteUser(u) }) : null),
        (d.devices || []).length
          ? h("div", { class: "stack", style: "margin-top:12px" },
              d.devices.map((dev) => h("div", { class: "row", style: "justify-content:space-between" },
                h("span", { class: "mono", text: dev.platform + " · " + dev.token }),
                h("span", { class: "tiny", text: fmtDate(dev.updatedAt) }))))
          : h("div", { class: "tiny", style: "margin-top:12px", text: "مفيش أجهزة مسجّلة للحساب ده." }));
    })();
    return wrap;
  }

  async function suspendUser(uid, currentlySuspended, u) {
    const next = !currentlySuspended;
    const ok = await confirmAction(
      next ? "إيقاف الحساب" : "إرجاع الحساب",
      next
        ? "هيتقفل دخول " + (u.email || uid) + " فورًا (تسجيل الدخول + الطلبات الحالية). تقدر ترجّعه في أي وقت."
        : "الحساب هيرجع يدخل عادي.",
      next ? "أوقف" : "أرجع");
    if (!ok) return;
    try {
      await api("/admin/users/" + encodeURIComponent(uid) + "/suspend", {
        method: "POST",
        body: JSON.stringify({ suspended: next }),
      });
      toast(next ? "تم إيقاف الحساب." : "تم إرجاع الحساب.");
      state.users.items = state.users.items.map((x) => (x.uid === uid ? { ...x, disabled: next } : x));
      paintUsers();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الإجراء: " + e.message, true);
    }
  }

  async function clearDevices(uid) {
    const ok = await confirmAction("مسح أجهزة الحساب", "هتتشال كل توكنات الإشعارات بتاعة " + uid + ".", "امسح");
    if (!ok) return;
    try {
      const res = await api("/admin/users/" + encodeURIComponent(uid) + "/devices", { method: "DELETE" });
      toast("تم مسح " + fmtNum((res && res.removed) || 0) + " جهاز.");
      paintUsers();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل المسح: " + e.message, true);
    }
  }

  async function deleteThread(uid) {
    const ok = await confirmAction("مسح المحادثة", "هتتحذف محادثة " + uid + " وكل رسائلها نهائيًا.", "امسح المحادثة");
    if (!ok) return;
    try {
      await api("/admin/threads/" + encodeURIComponent(uid), { method: "DELETE" });
      toast("تم مسح المحادثة.");
      paintUsers();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل المسح: " + e.message, true);
    }
  }

  // ── team ────────────────────────────────────────────────────────────
  async function renderTeam() {
    const root = $("s-team");
    root.innerHTML = "";
    const [admins, devices, invitations] = await Promise.all([
      api("/admin/admins").catch(() => []),
      api("/admin/devices").catch(() => []),
      api("/admin/invitations").catch(() => []),
    ]);
    const adminList = Array.isArray(admins) ? admins : [];
    const deviceList = Array.isArray(devices) ? devices : [];
    const invList = Array.isArray(invitations) ? invitations : [];
    const canDelete = can("data.delete");

    const adminRows = adminList.map((a) => h("div", { class: "item" },
      h("div", { class: "body" },
        h("div", { class: "t mono", text: a.uid }),
        h("div", { class: "d", text: "أُضيف " + fmtDate(a.createdAt) })),
      h("div", { class: "end" },
        chip(a.roleTemplate || "—", "mut"),
        chip(a.status === "active" ? "نشط" : (a.status || "—"), a.status === "active" ? "acc" : "warn"),
        canDelete && a.uid !== (state.me && state.me.uid)
          ? h("button", { class: "btn sm danger", text: "إزالة", onClick: () => removeAdmin(a) })
          : null)));

    const deviceRows = deviceList.map((d) => h("div", { class: "item" },
      h("div", { class: "body" },
        h("div", { class: "t mono", text: (d.deviceId || "—").slice(0, 16) }),
        h("div", { class: "d", text: (d.uid || "—") + " · " + fmtDate(d.updatedAt || d.createdAt) }))));

    const inviteRows = invList.map((i) => h("div", { class: "item" },
      h("div", { class: "body" },
        h("div", { class: "t", text: i.email || "—" }),
        h("div", { class: "d", text: "تنتهي " + fmtDate(i.expiresAt) })),
      h("div", { class: "end" }, chip(i.status || "—", "mut"))));

    root.append(section("الأعضاء", stack(adminRows.length ? adminRows : h("div", { class: "box empty", text: "مفيش أعضاء." }))));
    root.append(section("أجهزة الأدمن", stack(deviceRows.length ? deviceRows : h("div", { class: "box empty", text: "مفيش أجهزة مسجّلة." }))));
    root.append(section("الدعوات", stack(inviteRows.length ? inviteRows : h("div", { class: "box empty", text: "مفيش دعوات." }))));
  }

  async function removeAdmin(a) {
    const ok = await confirmAction("إزالة إداري",
      "هتتشال صلاحية " + a.uid + " على اللوحة. حسابه على التطبيق بيفضل زي ما هو.", "أزل الصلاحية");
    if (!ok) return;
    try {
      await api("/admin/admins/" + encodeURIComponent(a.uid), { method: "DELETE" });
      toast("تمت الإزالة.");
      await renderTeam();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل: " + e.message, true);
    }
  }

  // ── boot ────────────────────────────────────────────────────────────
  const RENDER = {
    overview: renderOverview,
    stats: renderStats,
    chats: renderChats,
    users: renderUsers,
    devices: renderDevices,
    releases: renderReleases,
    notifications: renderNotifications,
    reports: renderReports,
    settings: renderSettings,
    team: renderTeam,
    audit: renderAudit,
  };

  $("googleBtn").addEventListener("click", signIn);
  $("refreshBtn").addEventListener("click", () => { if (state.tab) activate(state.tab); });
  $("logoutBtn").addEventListener("click", async () => {
    state.user = null;
    state.perms = null;
    try { if (window.firebase && firebase.apps.length) await firebase.auth().signOut(); } catch (_) {}
    showGate("تم تسجيل الخروج.");
  });
  $("menuBtn").addEventListener("click", () => {
    const side = document.querySelector(".side");
    const open = side.classList.toggle("open");
    $("scrim").classList.toggle("on", open);
    $("menuBtn").setAttribute("aria-expanded", open ? "true" : "false");
  });
  $("scrim").addEventListener("click", closeMenu);
  $("themeBtn").addEventListener("click", () => {
    applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });

  applyTheme(localStorage.getItem("alfurkan_theme") || "dark");
  $("apiBase").value = state.apiBase;

  // A Telegram report carries a link back here: #chat=<uid> opens that
  // conversation directly, so answering a report is one tap.
  function deepLinkTarget() {
    const m = /^#chat=(.+)$/.exec(location.hash || "");
    return m ? decodeURIComponent(m[1]) : null;
  }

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
        if (user) {
          state.user = user;
          await enterApp();
          const target = deepLinkTarget();
          if (target) {
            state.chats.selected = target;
            await activate("chats");
          }
          return;
        }
      }
    } catch (_) { /* fall through to the gate */ }
    showGate();
  })();
})();
