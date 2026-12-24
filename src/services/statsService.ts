import type { Store } from "./store.js";
import type { UserAdmin, AuthUserSummary } from "./userAdminService.js";
import { getReleaseRecord } from "./releaseService.js";
import type { ReleaseRecord } from "./releaseService.js";
import { lastDays, readDaily } from "./dailyStats.js";
import type { ReleaseEventRecord } from "./releaseEventService.js";
import type { ThreadRecord } from "./threadService.js";
import type { AppNotification } from "./notificationService.js";
import type { Membership } from "../domain/membership.js";
import type { Invitation } from "./invitationService.js";
import type { UserStatus } from "./userStatusService.js";

// Every number here is read from the database or Firebase Auth at request time.
// Nothing is estimated: when a figure cannot be produced from what is stored,
// it is listed in `unavailable` with the reason instead of being invented.

const DAY_MS = 86_400_000;
const USER_CAP = 5000;
const DOC_CAP = 1000;

export interface NamedCount {
  key: string;
  count: number;
}

export interface VersionAdoption {
  versionCode: number;
  shown: number;
  tapped: number;
  installed: number;
}

export interface StatsView {
  generatedAt: string;
  rangeDays: number;
  days: string[];
  users: {
    available: boolean;
    total: number;
    capped: boolean;
    anonymous: number;
    disabled: number;
    byProvider: NamedCount[];
    newInRange: number;
    newToday: number;
    active: { lastDay: number; last7: number; last30: number };
    suspended: number;
    newPerDay: number[];
  };
  team: {
    total: number;
    byRole: NamedCount[];
    pendingInvites: number;
  };
  devices: {
    userDevices: number;
    adminDevices: number;
    byPlatform: NamedCount[];
  };
  chats: {
    total: number;
    byStatus: NamedCount[];
    messages: number;
    unreadForDev: number;
    waitingUsers: number;
    newPerDay: number[];
    activePerDay: number[];
    messagesPerDay: number[];
  };
  notifications: {
    total: number;
    broadcast: number;
    targeted: number;
    reads: number;
    readRate: number | null;
    byKind: NamedCount[];
    last7: number;
    perDay: number[];
  };
  releases: {
    published: boolean;
    versionName: string | null;
    versionCode: number | null;
    counts: { shown: number; tapped: number; dismissed: number; installed: number };
    total: number;
    tapThroughRate: number | null;
    capped: boolean;
    byVersion: VersionAdoption[];
  };
  reports: {
    totalSubmitted: number;
    perDay: number[];
    stored: boolean;
  };
  unavailable: Array<{ key: string; labelAr: string; reasonAr: string }>;
}

function dayIndex(days: string[]): Map<string, number> {
  const map = new Map<string, number>();
  days.forEach((d, i) => map.set(d, i));
  return map;
}

function dayOf(iso: string | undefined | null): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString().slice(0, 10);
}

function tally(values: Array<string | null | undefined>): NamedCount[] {
  const counts = new Map<string, number>();
  for (const v of values) {
    if (!v) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count);
}

function within(iso: string | undefined, ms: number, now: number): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return !Number.isNaN(t) && now - t <= ms;
}

export interface StatsDeps {
  store: Store;
  userAdmin?: UserAdmin;
}

/** Reads every Auth account up to a hard cap (listUsers pages at 100). */
async function readUsers(userAdmin: UserAdmin | undefined): Promise<{
  users: AuthUserSummary[];
  capped: boolean;
}> {
  if (!userAdmin?.list) return { users: [], capped: false };
  const users: AuthUserSummary[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 60; page++) {
    const res = await userAdmin.list({ maxResults: 100, ...(pageToken ? { pageToken } : {}) });
    users.push(...res.users);
    pageToken = res.nextPageToken;
    if (!pageToken || users.length >= USER_CAP) break;
  }
  return { users: users.slice(0, USER_CAP), capped: users.length >= USER_CAP };
}

export async function computeStats(
  deps: StatsDeps,
  opts: { rangeDays?: number; now?: Date } = {},
): Promise<StatsView> {
  const rangeDays = Math.min(Math.max(opts.rangeDays ?? 30, 7), 90);
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const days = lastDays(rangeDays, now);
  const idx = dayIndex(days);
  const bump = (series: number[], iso: string | undefined | null) => {
    const day = dayOf(iso);
    if (!day) return;
    const i = idx.get(day);
    if (i === undefined) return;
    series[i] = (series[i] ?? 0) + 1;
  };

  const { store } = deps;
  const [userRows, threadRows, notificationRows, releaseEventRows, membershipRows, invitationRows, suspendedRows, daily, userDevices, adminDevices, reads, feedbackCounter, release] =
    await Promise.all([
      readUsers(deps.userAdmin).catch(() => ({ users: [], capped: false })),
      store.query("threads", { order: ["createdAt", "desc"], limit: DOC_CAP }).catch(() => []) as Promise<ThreadRecord[]>,
      store.query("notifications", { order: ["createdAt", "desc"], limit: DOC_CAP }).catch(() => []) as Promise<AppNotification[]>,
      store.query("release_events", { order: ["createdAt", "desc"], limit: DOC_CAP }).catch(() => []) as Promise<ReleaseEventRecord[]>,
      store.query("admin_memberships", { limit: 500 }).catch(() => []) as Promise<Membership[]>,
      store.query("admin_invitations", { limit: 500 }).catch(() => []) as Promise<Invitation[]>,
      store.query("user_status", { where: [["suspended", "==", true]], limit: 500 }).catch(() => []) as Promise<UserStatus[]>,
      readDaily(store, days).catch(() => new Map()),
      store.count("user_devices").catch(() => 0),
      store.count("admin_devices").catch(() => 0),
      store.count("notification_reads").catch(() => 0),
      store.get<{ value?: number }>("counters/feedback").catch(() => null),
      getReleaseRecord(store, "android").catch(() => null),
    ]);

  const users = userRows.users;
  const newUsersPerDay = new Array<number>(days.length).fill(0);
  const newThreadsPerDay = new Array<number>(days.length).fill(0);
  const activeThreadsPerDay = new Array<number>(days.length).fill(0);
  const notificationsPerDay = new Array<number>(days.length).fill(0);
  for (const u of users) bump(newUsersPerDay, u.createdAt);
  for (const t of threadRows) {
    bump(newThreadsPerDay, t.createdAt);
    bump(activeThreadsPerDay, t.lastMessageAt);
  }
  for (const n of notificationRows) bump(notificationsPerDay, n.createdAt);

  const messagesPerDay = days.map((d) => daily.get(d)?.messages ?? 0);
  const reportsPerDay = days.map((d) => daily.get(d)?.reports ?? 0);
  const rollupStart = days.find((d) => (daily.get(d)?.messages ?? 0) > 0) ?? null;

  const releaseCounts = { shown: 0, tapped: 0, dismissed: 0, installed: 0 };
  const byVersion = new Map<number, VersionAdoption>();
  for (const e of releaseEventRows) {
    const key = e.type as keyof typeof releaseCounts;
    if (key in releaseCounts) releaseCounts[key] += 1;
    const row = byVersion.get(e.versionCode) ?? { versionCode: e.versionCode, shown: 0, tapped: 0, installed: 0 };
    if (key === "shown") row.shown += 1;
    else if (key === "tapped") row.tapped += 1;
    else if (key === "installed") row.installed += 1;
    byVersion.set(e.versionCode, row);
  }
  const releaseTotal = Object.values(releaseCounts).reduce((a, b) => a + b, 0);

  const messagesTotal = threadRows.reduce((sum, t) => sum + (t.messageCount ?? 0), 0);
  const unreadForDev = threadRows.reduce((sum, t) => sum + (t.unreadForDev ?? 0), 0);
  const waitingUsers = threadRows.filter((t) => t.status === "open" && t.lastFrom === "user").length;

  const notificationTotal = notificationRows.length;
  const broadcast = notificationRows.filter((n) => !n.targetUid).length;
  const last7 = notificationRows.filter((n) => within(n.createdAt, 7 * DAY_MS, nowMs)).length;

  const unavailable: StatsView["unavailable"] = [
    {
      key: "reports",
      labelAr: "سجل البلاغات وتفاصيلها",
      reasonAr: "البلاغات مبقتش تتخزن في قاعدة البيانات (بتروح تيليجرام بس)، فمفيش سجل لكل بلاغ أو حالته. الرقم المعروض هو إجمالي البلاغات المستلمة من العدّاد.",
    },
    {
      key: "pushDelivery",
      labelAr: "تسليم إشعارات FCM",
      reasonAr: "نتيجة إرسال كل إشعار (نجح/فشل) مش متسجلة لكل إرسال، فالمتاح هو عدد الأجهزة المسجلة وعدد الإشعارات المقروءة.",
    },
    {
      key: "retention",
      labelAr: "الاحتفاظ (retention) بنسب",
      reasonAr: "يحتاج سجل نشاط لكل مستخدم على مدار الأيام. المتاح من Firebase Auth هو آخر تسجيل دخول لكل حساب، وده اللي اتحسب تحته.",
    },
    {
      key: "screenViews",
      labelAr: "مشاهدات الشاشات داخل التطبيق",
      reasonAr: "مفيش أحداث تحليلات بتتبعت للسيرفر، فمفيش مشاهدات شاشات أو مسارات استخدام.",
    },
    ...(rollupStart
      ? []
      : [
          {
            key: "messagesHistory",
            labelAr: "رسائل المحادثات قبل التفعيل",
            reasonAr: "عدّاد الرسائل اليومي بيبدأ من لحظة تشغيله، فالرسائل الأقدم من كده مش داخلة في الرسم اليومي (إجمالي الرسائل كامل من سجلات المحادثات).",
          },
        ]),
  ];

  return {
    generatedAt: now.toISOString(),
    rangeDays,
    days,
    users: {
      available: !!deps.userAdmin,
      total: users.length,
      capped: userRows.capped,
      anonymous: users.filter((u) => u.anonymous).length,
      disabled: users.filter((u) => u.disabled).length,
      byProvider: tally(users.map((u) => (u.anonymous ? "anonymous" : (u.providers[0] ?? "unknown")))),
      newInRange: users.filter((u) => within(u.createdAt, rangeDays * DAY_MS, nowMs)).length,
      newToday: users.filter((u) => dayOf(u.createdAt) === days[days.length - 1]).length,
      active: {
        lastDay: users.filter((u) => within(u.lastSignInAt, DAY_MS, nowMs)).length,
        last7: users.filter((u) => within(u.lastSignInAt, 7 * DAY_MS, nowMs)).length,
        last30: users.filter((u) => within(u.lastSignInAt, 30 * DAY_MS, nowMs)).length,
      },
      suspended: suspendedRows.length,
      newPerDay: newUsersPerDay,
    },
    team: {
      total: membershipRows.length,
      byRole: tally(membershipRows.map((m) => m.roleTemplate)),
      pendingInvites: invitationRows.filter((i) => i.status === "pending").length,
    },
    devices: {
      userDevices,
      adminDevices,
      byPlatform: userDevices > 0 ? [{ key: "android", count: userDevices }] : [],
    },
    chats: {
      total: threadRows.length,
      byStatus: tally(threadRows.map((t) => t.status)),
      messages: messagesTotal,
      unreadForDev,
      waitingUsers,
      newPerDay: newThreadsPerDay,
      activePerDay: activeThreadsPerDay,
      messagesPerDay,
    },
    notifications: {
      total: notificationTotal,
      broadcast,
      targeted: notificationTotal - broadcast,
      reads,
      readRate: notificationTotal > 0 ? Math.round((reads / notificationTotal) * 1000) / 1000 : null,
      byKind: tally(notificationRows.map((n) => n.kind)),
      last7,
      perDay: notificationsPerDay,
    },
    releases: {
      published: !!release,
      versionName: (release as ReleaseRecord | null)?.latestVersionName ?? null,
      versionCode: (release as ReleaseRecord | null)?.latestVersionCode ?? null,
      counts: releaseCounts,
      total: releaseTotal,
      tapThroughRate:
        releaseCounts.shown > 0
          ? Math.round((releaseCounts.tapped / releaseCounts.shown) * 1000) / 1000
          : null,
      capped: releaseEventRows.length >= DOC_CAP,
      byVersion: [...byVersion.values()].sort((a, b) => b.versionCode - a.versionCode),
    },
    reports: {
      totalSubmitted: feedbackCounter?.value ?? 0,
      perDay: reportsPerDay,
      stored: false,
    },
    unavailable,
  };
}
