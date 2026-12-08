export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden_appcheck"
  | "forbidden_permission"
  | "not_found"
  | "conflict"
  | "gone"
  | "payload_too_large"
  | "unsupported_media"
  | "rate_limited"
  | "service_unavailable"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden_appcheck: 403,
  forbidden_permission: 403,
  not_found: 404,
  conflict: 409,
  gone: 410,
  payload_too_large: 413,
  unsupported_media: 415,
  rate_limited: 429,
  service_unavailable: 503,
  internal: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export const badRequest = (m: string, d?: unknown) => new AppError("bad_request", m, d);
export const unauthorized = (m = "Unauthorized") => new AppError("unauthorized", m);
export const forbiddenAppCheck = (m = "Invalid App Check") => new AppError("forbidden_appcheck", m);
export const forbiddenPermission = (m = "Forbidden") => new AppError("forbidden_permission", m);
export const notFound = (m = "Not found") => new AppError("not_found", m);
export const conflict = (m: string, d?: unknown) => new AppError("conflict", m, d);
export const gone = (m = "Gone") => new AppError("gone", m);
export const rateLimited = (m = "Rate limited", d?: unknown) => new AppError("rate_limited", m, d);
export const serviceUnavailable = (m = "Service unavailable", d?: unknown) => new AppError("service_unavailable", m, d);
export const internal = (m = "Internal error") => new AppError("internal", m);

export function toErrorResponse(err: unknown, requestId: string): {
  status: number;
  body: { code: ErrorCode; message: string; requestId: string; details?: unknown };
} {
  if (err instanceof AppError) {
    return {
      status: err.status,
      body: { code: err.code, message: err.message, requestId, ...(err.details ? { details: err.details } : {}) },
    };
  }
  return {
    status: 500,
    body: { code: "internal", message: "Internal error", requestId },
  };
}