export const ROLES = ["owner", "technical_admin", "support_agent", "content_reviewer", "auditor"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "admin.profile.read",
  "dashboard.read",
  "feedback.read",
  "feedback.assign",
  "feedback.priority",
  "feedback.status",
  "feedback.resolution.write",
  "feedback.reply",
  "feedback.internal_note.read",
  "feedback.internal_note.write",
  "chat.read",
  "chat.write",
  "users.read",
  "users.suspend",
  "users.privacy",
  "data.delete",
  "admins.read",
  "admins.manage",
  "admins.revoke",
  "devices.read",
  "notifications.read",
  "notifications.send", // reserved/deferred (no MVP send op)
  "monitoring.read",
  "config.read",
  "config.update",
  "content.read",
  "content.write",
  "content.publish",
  "analytics.read",
  "release.read",
  "release.write",
  "audit.read",
  "settings.read",
  "settings.security",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const MVP = new Set<Permission>([
  "admin.profile.read",
  "dashboard.read",
  "feedback.read",
  "feedback.assign",
  "feedback.priority",
  "feedback.status",
  "feedback.resolution.write",
  "feedback.reply",
  "feedback.internal_note.read",
  "feedback.internal_note.write",
  "chat.read",
  "chat.write",
  "admins.read",
  "admins.manage",
  "admins.revoke",
  "devices.read",
  "notifications.read",
  "notifications.send",
  "monitoring.read",
  "config.read",
  "config.update",
  "release.read",
  "release.write",
  "audit.read",
  "users.read",
  "users.privacy",
  "users.suspend",
  "settings.read",
  "analytics.read",
  "data.delete",
]);

export function isMvpPermission(p: Permission): boolean {
  return MVP.has(p);
}

// Server-controlled role -> permission template. Clients never send permissions.
export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set(PERMISSIONS),
  technical_admin: new Set<Permission>([
    "admin.profile.read",
    "dashboard.read",
    "feedback.read",
    "feedback.assign",
    "feedback.priority",
    "feedback.status",
    "feedback.resolution.write",
    "feedback.reply",
    "feedback.internal_note.read",
    "feedback.internal_note.write",
    "chat.read",
    "chat.write",
    "users.read",
    "users.privacy",
    "users.suspend",
    "data.delete",
    "notifications.read",
    "monitoring.read",
    "config.read",
    "config.update",
    "content.read",
    "analytics.read",
    "release.read",
    "release.write",
    "audit.read",
    "devices.read",
    "settings.read",
  ]),
  support_agent: new Set<Permission>([
    "admin.profile.read",
    "dashboard.read",
    "feedback.read",
    "feedback.assign",
    "feedback.priority",
    "feedback.status",
    "feedback.resolution.write",
    "feedback.reply",
    "feedback.internal_note.read",
    "feedback.internal_note.write",
    "chat.read",
    "chat.write",
    "users.read",
    "notifications.read",
    "content.read",
  ]),
  content_reviewer: new Set<Permission>([
    "admin.profile.read",
    "dashboard.read",
    "notifications.read",
    "notifications.send",
    "content.read",
    "content.write",
    "content.publish",
  ]),
  auditor: new Set<Permission>([
    "admin.profile.read",
    "dashboard.read",
    "feedback.read",
    "chat.read",
    "users.read",
    "notifications.read",
    "monitoring.read",
    "config.read",
    "content.read",
    "analytics.read",
    "release.read",
    "audit.read",
  ]),
};

export function permissionsForRole(role: Role): Permission[] {
  return [...ROLE_PERMISSIONS[role]].filter(isMvpPermission);
}

export function roleHasPermission(role: Role, p: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(p) && isMvpPermission(p);
}

// x-auth policies from v0.5.3 (plus "authenticated" for user-facing endpoints).
export type AuthPolicy =
  | "active_admin"
  | "authenticated_invited"
  | "mfa_pending"
  | "active_admin_or_mfa_pending"
  | "authenticated"
  | "public"
  // Static admin dashboard (public/admin.html) via a real Firebase Bearer
  // session (developer Google login); membership is checked for real.
  | "dashboard_token";

// Roles that always require TOTP.
export function roleRequiresTotp(role: Role): boolean {
  return role === "owner" || role === "technical_admin";
}