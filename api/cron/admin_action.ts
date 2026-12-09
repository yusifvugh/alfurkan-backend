// Vercel Cron entry point (protected by CRON_SECRET).
// يعيد تصدير معالج مهام الإدارة (مثل إلغاء الجلسات) كمهمة مجدولة.
export { cronAdminAction as default } from "../../src/index.js";
