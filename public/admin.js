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
    users: { items: [], nextPageToken: null },
    release: null,
    notifications: [],
    config: null,
  };

  const TABS = [
    { id: "overview", label: "نظرة عامة", perm: "dashboard.read", group: "الرئيسية" },
    { id: "chats", label: "المحادثات", perm: "chat.read", group: "الرئيسية", badge: "chats" },
    { id: "users", label: "المستخدمون", perm: "users.read", group: "البيانات" },
    { id: "releases", label: "الإصدارات", perm: "release.read", group: "المحتوى" },
    { id: "notifications", label: "الإشعارات", perm: "notifications.read", group: "المحتوى" },
    { id: "reports", label: "البلاغات", perm: "notifications.send", group: "المحتوى" },
    { id: "config", label: "ميزات التطبيق", perm: "config.read", group: "النظام" },
    { id: "team", label: "الفريق والأجهزة", perm: "admins.read", group: "النظام" },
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
    users: "كل الحسابات المسجّلة، مع حذف أي حساب",
    releases: "قناة الإنتاج · أندرويد",
    notifications: "إشعارات داخل التطبيق تصل كإشعار لكل مستخدم",
    reports: "البلاغات بتوصل على تيليجرام — مفيش نسخة مخزّنة",
    config: "مفاتيح Remote Config المقروءة على الجهاز",
    team: "من يستطيع الدخول، وعلى أي جهاز",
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
              u.anonymous ? chip("حساب تجريبي", "warn") : chip(u.providers[0] || "حساب", "mut"),
              canDelete ? h("button", { class: "btn sm danger", text: "حذف", onClick: () => deleteUser(u) }) : null)))
        : h("div", { class: "box empty", text: "مفيش حسابات." }))));

    if (state.users.nextPageToken) {
      root.append(h("div", { class: "row", style: "justify-content:center;margin-top:8px" },
        h("button", { class: "btn", text: "المزيد", onClick: () => renderUsers() })));
    }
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
  async function renderConfig() {
    const root = $("s-config");
    root.innerHTML = "";
    const cfg = await api("/admin-panel/config");
    state.config = cfg;
    const params = cfg.parameters || {};
    const raw = cfg.raw || {};
    const inputs = {};
    const canUpdate = can("config.update");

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

    root.append(section("المفاتيح", h("div", { class: "stack" }, boxes.length ? boxes : h("div", { class: "box empty", text: "مفيش مفاتيح." }))));
    if (canUpdate) {
      root.append(h("button", { class: "btn pri", text: "حفظ التغييرات", onClick: () => saveConfig(inputs, params) }));
    }
  }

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
      await renderConfig();
    } catch (e) {
      if (e.message !== "unauthorized") toast("فشل الحفظ: " + e.message, true);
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
    chats: renderChats,
    users: renderUsers,
    releases: renderReleases,
    notifications: renderNotifications,
    reports: renderReports,
    config: renderConfig,
    team: renderTeam,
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
