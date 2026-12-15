import { forbiddenPermission, notFound } from "../lib/errors.js";
import type { Membership } from "../domain/membership.js";
import { isActive } from "../domain/membership.js";
import { roleHasPermission, type AuthPolicy, type Permission } from "../domain/roles.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";

export function membershipPath(uid: string): string {
  return `admin_memberships/${uid}`;
}

// Authoritative, per-request membership read (no stale cache for MVP).
export async function authorize(
  store: Store,
  identity: Identity,
  policy: AuthPolicy,
  permission?: Permission,
): Promise<Membership> {
  if (policy === "dashboard_token") {
    // The shared dashboard token acts as the owner operator (single-admin
    // product); the token check itself happened in the router auth step.
    return { uid: identity.uid, status: "active", roleTemplate: "owner", createdAt: "", updatedAt: "" };
  }
  if (policy === "public") {
    // App Check already passed; no user identity or membership is involved.
    return { uid: identity.uid, status: "active", roleTemplate: "support_agent", createdAt: "", updatedAt: "" };
  }
  if (policy === "authenticated_invited") {
    // Invitation acceptance: no active membership required; token/App Check already verified.
    return { uid: identity.uid, status: "active", roleTemplate: "support_agent", createdAt: "", updatedAt: "" };
  }
  if (policy === "authenticated") {
    // User-facing endpoints: any verified identity (token + App Check) is allowed;
    // no admin membership is required or consulted.
    return { uid: identity.uid, status: "active", roleTemplate: "support_agent", createdAt: "", updatedAt: "" };
  }
  const m = await store.get<Membership>(membershipPath(identity.uid));
  if (!m) throw notFound("Membership not found");

  if (policy === "mfa_pending") {
    if (m.status !== "mfa_pending") throw forbiddenPermission("MFA completion requires mfa_pending");
    return m;
  }
  if (policy === "active_admin_or_mfa_pending") {
    if (m.status !== "active" && m.status !== "mfa_pending") throw forbiddenPermission();
    if (permission && m.status === "active" && !roleHasPermission(m.roleTemplate, permission)) {
      throw forbiddenPermission();
    }
    return m;
  }
  // active_admin
  if (!isActive(m)) throw forbiddenPermission("Membership not active");
  if (permission && !roleHasPermission(m.roleTemplate, permission)) throw forbiddenPermission();
  return m;
}
export async function listAdmins(store: Store, limit = 100): Promise<Membership[]> {
  return (await store.query("admin_memberships", {
    order: ["createdAt", "desc"],
    limit: Math.min(Math.max(limit, 1), 100),
  })) as Membership[];
}
