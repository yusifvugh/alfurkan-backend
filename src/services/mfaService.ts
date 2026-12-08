import { badRequest, conflict } from "../lib/errors.js";
import type { Membership } from "../domain/membership.js";
import { roleRequiresTotp } from "../domain/roles.js";
import type { Identity } from "./authService.js";
import type { Store } from "./store.js";
import { membershipPath } from "./membershipService.js";
import { writeAudit } from "./auditService.js";

export interface AdminUserReader {
  get(uid: string): Promise<{ enrolledFactors: Array<{ factorId: string }> } | null>;
}

export interface MfaDeps {
  userReader: AdminUserReader;
  windowMs: number;
}

// POST /admin/mfa/complete backend logic. Requires an MFA-authenticated session,
// a real TOTP factor in the authoritative UserRecord, and fresh auth_time.
export async function completeMfa(
  store: Store,
  identity: Identity,
  deps: MfaDeps,
  requestId: string,
): Promise<Membership> {
  const now = Date.now();
  return store.runTransaction(async (tx) => {
    const m = await tx.get<Membership>(membershipPath(identity.uid));
    if (!m) throw badRequest("Membership not found");
    if (m.status !== "mfa_pending") throw conflict("Membership is not mfa_pending");
    if (!roleRequiresTotp(m.roleTemplate)) throw conflict("Role does not require TOTP");
    if (identity.signInSecondFactor !== "totp") throw badRequest("Session is not MFA-authenticated");
    if (now - identity.authTime * 1000 > deps.windowMs) throw badRequest("Re-authentication required");
    const user = await deps.userReader.get(identity.uid);
    const hasTotp = !!user?.enrolledFactors.some((f) => f.factorId === "totp");
    if (!hasTotp) throw badRequest("TOTP factor not enrolled");
    const active: Membership = { ...m, status: "active", updatedAt: new Date(now).toISOString() };
    tx.set(membershipPath(identity.uid), active);
    return active;
  });
}