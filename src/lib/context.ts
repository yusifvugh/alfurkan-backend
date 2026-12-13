import { randomUUID } from "node:crypto";

export interface RequestContext {
  requestId: string;
}

const HEADERS = ["x-request-id", "x-vercel-id"];

export function newRequestId(): string {
  return randomUUID();
}

export function resolveRequestId(headers: Record<string, string | string[] | undefined>): string {
  if (!headers) return newRequestId();
  for (const h of HEADERS) {
    const v = headers[h];
    const first = Array.isArray(v) ? v[0] : v;
    if (first && /^[A-Za-z0-9._-]{8,64}$/.test(first)) return first;
  }
  return newRequestId();
}