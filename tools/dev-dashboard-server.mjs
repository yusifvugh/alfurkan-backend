// Local-only dev server for the admin API: runs the real router (built dist)
// against the in-memory store so endpoints can be exercised without Firebase.
//
// Usage: npm run build && node tools/dev-dashboard-server.mjs [port]
//
// Then call the API with the printed Bearer token, e.g.:
//   curl -H 'Authorization: Bearer dev-user-token' \
//        'http://localhost:8799/api/v1/admin/feedback?status=received'
//
// The static dashboard (public/admin.html) is NOT usable here: it signs in
// with a real Google/Firebase session, which this offline server cannot mint.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { makeAppHandler } from "../dist/src/routes/handlers.js";
import { submitFeedback } from "../dist/src/services/feedbackService.js";
import { makeMemoryStore } from "../dist/test/memoryStore.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || process.argv[2] || 8799);

const config = {
  NODE_ENV: "development",
  FIREBASE_PROJECT_ID: "dev",
  EXPECTED_FIREBASE_PROJECT_ID: "dev",
  FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
  TELEGRAM_BOT_TOKEN: undefined,
  TELEGRAM_CHAT_ID: undefined,
  STEP_UP_WINDOW_MINUTES: 5,
  APPCHECK_MODE: "off",
  RATE_LIMIT_FEEDBACK_PER_DAY: 1000,
  RATE_LIMIT_SENSITIVE_PER_HOUR: 1000,
  CRON_SECRET: "dev-cron-secret-0123456789",
  EMAIL_PROVIDER: "noop",
  RESEND_API_KEY: undefined,
  RESEND_FROM_EMAIL: undefined,
  INVITE_ACTION_URL: "https://admin.example/accept",
  INVITE_LINK_DOMAIN: undefined,
  ALLOWED_ORIGIN: "",
  DEVELOPER_GOOGLE_EMAIL: "",
  FIREBASE_WEB_API_KEY: "",
  FIREBASE_WEB_AUTH_DOMAIN: "",
  FIREBASE_WEB_APP_ID: "",
  INVITATION_HMAC_PEPPER: "dev-pepper",
  INVITATION_AES_KEY: Buffer.alloc(32, 7).toString("base64"),
};

const DEV_UID = "user-1";

const deps = {
  store: makeMemoryStore(),
  config,
  tokenVerifier: {
    async verify(token) {
      if (token === "dev-user-token") {
        return {
          uid: DEV_UID,
          email: "user@example.com",
          emailVerified: true,
          authTime: Math.floor(Date.now() / 1000),
          projectId: "dev",
        };
      }
      throw new Error("bad token");
    },
  },
  userReader: { async get() { return { enrolledFactors: [] }; } },
  crypto: {
    pepper: "dev-pepper",
    aesKey: config.INVITATION_AES_KEY,
    keyVersion: 1,
    retainedKeyVersions: [1],
  },
  emailProvider: {
    name: "noop",
    delivers: false,
    async send() { return { providerMessageId: "dev" }; },
  },
  adminActions: {
    async revokeRefreshTokens() {},
    async generateEmailActionLink() { return "https://example.com/link"; },
  },
  // In-memory Remote Config so the dashboard's feature-flag tab works offline.
  remoteConfig: (() => {
    let parameters = {
      update_check_enabled: "true",
      feedback_enabled: "true",
      liquid_glass_enabled: "false",
      min_supported_version_code: "0",
    };
    return {
      async getParameters() { return { ...parameters }; },
      async publishParameters(updates) {
        parameters = { ...parameters, ...updates };
        return { ...parameters };
      },
    };
  })(),
};

// The dev token belongs to an active owner so every admin route is reachable.
await deps.store.set(`admin_memberships/${DEV_UID}`, {
  uid: DEV_UID,
  status: "active",
  roleTemplate: "owner",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const handler = makeAppHandler(deps);

// Seed sample feedback so list endpoints show real data on first open.
const user = { uid: DEV_UID, email: "user@example.com", emailVerified: true, authTime: 0 };
const samples = [
  {
    type: "suggestion",
    category: "general",
    title: "محادثة مع المطور",
    message: "أتمنى إضافة ملخص أسبوعي لورد القراءة في صفحة الختمة",
    appVersion: "1.0.0+1",
    locale: "ar",
    severity: "normal",
    screen: "chat",
  },
  {
    type: "bug",
    category: "reader",
    title: "مشكلة في التمرير",
    message: "عند التمرير السريع بين الصفحات يختفي شريط التحكم أحيانًا",
    appVersion: "1.0.0+1",
    locale: "ar",
    severity: "annoying",
    screen: "reader",
    steps: "فتح المصحف ثم التمرير السريع يمينًا ويسارًا",
    diagnostics: { os: "android", theme: "dark", fontScale: "1.12" },
  },
  {
    type: "bug",
    category: "prayer",
    title: "تأخير تنبيه الأذان",
    message: "تنبيه أذان الفجر وصل متأخرًا دقيقتين عن الموعد المعروض",
    appVersion: "1.0.0+1",
    locale: "ar",
    severity: "crash",
    screen: "prayer",
  },
];
for (let i = 0; i < samples.length; i++) {
  await submitFeedback(deps.store, user, samples[i], "dev-seed", {
    idempotencyKey: "dev-seed-" + i,
    ttlMs: 60_000,
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      try { resolve(JSON.parse(raw)); } catch { resolve(raw); }
    });
    req.on("error", () => resolve(undefined));
  });
}

const server = createServer(async (req, res) => {
  const url = req.url || "/";
  const pathOnly = url.split("?")[0];
  try {
    if (pathOnly === "/admin.html" || pathOnly === "/") {
      const file = pathOnly === "/admin.html" ? "admin.html" : "index.html";
      const html = await readFile(path.join(root, "public", file));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (pathOnly === "/admin.js") {
      const js = await readFile(path.join(root, "public", "admin.js"));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      return res.end(js);
    }
    if (pathOnly.startsWith("/api/v1")) {
      const body = req.method === "GET" ? undefined : await readBody(req);
      const vres = {
        statusCode: 0,
        headers: {},
        status(code) { this.statusCode = code; return this; },
        json(b) {
          res.writeHead(this.statusCode || 200, {
            "content-type": "application/json",
            ...this.headers,
          });
          return res.end(JSON.stringify(b));
        },
        setHeader(n, v) { this.headers[n.toLowerCase()] = v; return this; },
        end(b) {
          res.writeHead(this.statusCode || 204, this.headers);
          return res.end(b);
        },
      };
      const logicalUrl = url.replace(/^\/api\/v1/, "") || "/";
      await handler({ method: req.method, url: logicalUrl, headers: req.headers, body }, vres);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  } catch (e) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(e?.stack || e));
  }
});

server.listen(PORT, () => {
  console.log("admin API dev server on http://localhost:" + PORT + "/api/v1");
  console.log("Bearer token: dev-user-token  (active owner, uid " + DEV_UID + ")");
});
