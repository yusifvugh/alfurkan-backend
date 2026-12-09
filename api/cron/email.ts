// Vercel Cron entry point (protected by CRON_SECRET).
// يعيد تصدير معالج outbox البريد حتى يكون للمهمة المجدولة دالة حقيقية.
export { cronEmail as default } from "../../src/index.js";
