import type { Role } from "./roles.js";

export type MembershipStatus = "active" | "suspended" | "mfa_pending";

export interface Membership {
  uid: string;
  status: MembershipStatus;
  roleTemplate: Role;
  createdAt: string;
  updatedAt: string;
}

export function isActive(m: Membership | null): m is Membership {
  return !!m && m.status === "active";
}