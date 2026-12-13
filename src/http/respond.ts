import type { VercelResponseLike } from "./types.js";

export interface StatusResult {
  __alfurkanStatus: number;
  body: unknown;
}

// Lets a handler specify a non-200 success status (e.g. 202 Accepted).
export function respondWith(status: number, body: unknown): StatusResult {
  return { __alfurkanStatus: status, body };
}

export function isStatusResult(v: unknown): v is StatusResult {
  return typeof v === "object" && v !== null && "__alfurkanStatus" in v && typeof (v as StatusResult).__alfurkanStatus === "number";
}

export function sendJson(res: VercelResponseLike, status: number, body: unknown): unknown {
  res.setHeader("content-type", "application/json");
  // API responses are never shared/cached by browsers or intermediaries.
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("cache-control", "no-store");
  return res.status(status).json(body);
}