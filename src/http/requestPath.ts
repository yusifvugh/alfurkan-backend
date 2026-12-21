// Resolves the logical API path from the raw request URL.
//
// Vercel keeps the original path in `req.url` when it rewrites to the function,
// but some hosts rewrite it instead. `vercel.json` can therefore forward the
// original path as `?originalPath=...`; this helper supports both shapes.
//
// The query string is part of the request (filters, pagination, limits) and is
// preserved: handlers read it from the request URL. Only the internal
// `originalPath` parameter is consumed here.
const PREFIX = "/api/v1";

export function resolveRequestPath(url: string | undefined): string {
  const raw = url ?? "/";
  const q = raw.indexOf("?");
  const path = q >= 0 ? raw.slice(0, q) : raw;
  const params = q >= 0 ? new URLSearchParams(raw.slice(q + 1)) : new URLSearchParams();
  const forwarded = params.get("originalPath");
  params.delete("originalPath");
  const logical = forwarded != null ? `${PREFIX}/${forwarded}` : path;
  const stripped = logical.startsWith(PREFIX)
    ? logical.slice(PREFIX.length) || "/"
    : logical || "/";
  const rest = params.toString();
  return rest ? `${stripped}?${rest}` : stripped;
}
