// Resolves the logical API path from the raw request URL.
//
// Vercel keeps the original path in `req.url` when it rewrites to the function,
// but some hosts rewrite it instead. `vercel.json` can therefore forward the
// original path as `?originalPath=...`; this helper supports both shapes.
const PREFIX = "/api/v1";

export function resolveRequestPath(url: string | undefined): string {
  const raw = url ?? "/";
  const q = raw.indexOf("?");
  const path = q >= 0 ? raw.slice(0, q) : raw;
  const forwarded =
    q >= 0 ? new URLSearchParams(raw.slice(q + 1)).get("originalPath") : null;
  const logical = forwarded != null ? `${PREFIX}/${forwarded}` : path;
  if (!logical.startsWith(PREFIX)) return logical || "/";
  return logical.slice(PREFIX.length) || "/";
}
