// Vercel entry point: the whole backend is one Node function and
// `vercel.json` rewrites /api/v1/* here. Vercel keeps the original request
// path in `req.url` (unless a request.path transform overrides it), which is
// exactly what src/index.ts routes on.
import handler from "../src/index.js";

export default handler;
