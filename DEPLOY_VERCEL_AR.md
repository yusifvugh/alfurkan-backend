# نشر الباك إند على Vercel

## 1) متغيرات البيئة المطلوبة

من `src/config/env.ts`:

| المتغير | إلزامي | ملاحظات |
|---|---|---|
| `FIREBASE_PROJECT_ID` | نعم | مشروع Firebase |
| `EXPECTED_FIREBASE_PROJECT_ID` | نعم | نفس القيمة (تحقق مزدوج) |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | نعم على Vercel | **جديد**: Vercel لا يوفر Application Default Credentials، فالصق JSON حساب الخدمة كاملًا (سطر واحد) |
| `CRON_SECRET` | نعم في الإنتاج | ≥16 حرفًا. Vercel Cron يرسله `Authorization: Bearer ...` والـhandler يقبله الآن |
| `INVITATION_HMAC_PEPPER` | نعم في الإنتاج | ≥16 حرفًا |
| `INVITATION_AES_KEY` | نعم في الإنتاج | مفتاح 32 بايت base64 |
| `ALLOWED_ORIGIN` | للعملاء الويب فقط | تطبيق الإدارة Flutter لا يحتاج CORS |
| `TELEGRAM_BOT_TOKEN` | اختياري | توكن بوت البلاغات — لا تضعه في التطبيق أو Git |
| `TELEGRAM_CHAT_ID` | اختياري | محادثة المطوّر التي تستقبل البلاغات (8206402839) |
| `REQUIRE_APP_CHECK` | اختياري | `false` لتعطيل App Check في البيتا |
| `EMAIL_PROVIDER` + `RESEND_API_KEY` / `RESEND_FROM_EMAIL` | اختياري | `noop` افتراضيًا |
| `INVITE_ACTION_URL` / `INVITE_LINK_DOMAIN` | اختياري | روابط الدعوات |

> `FIREBASE_SERVICE_ACCOUNT_JSON`: من Firebase Console → Project settings →
> Service accounts → Generate new private key. لا ترفعه إلى Git.

## 2) إعداد Firebase

1. Firestore مفعّل، والقواعد `firestore.rules` (رفض كل وصول من العميل).
2. Authentication: Google مفعّل (لتطبيق الإدارة).
3. App Check: تطبيق Android لتطبيق الإدارة مسجَّل بـPlay Integrity (تحتاج
   SHA-1/SHA-256 في إعدادات التطبيق) + أي عميل ويب عند الحاجة.
4. الحساب الأول: وثيقة `admin_memberships/{uid}` بدور `owner`.

## 3) إعداد Vercel

1. ارفع المجلد `alfurkan-backend` كمشروع (Root Directory = `alfurkan-backend`).
2. Framework Preset = Other، وNode 20+.
3. أضف كل متغيرات البيئة أعلاه في Settings → Environment Variables.
4. الدالة الرئيسية: `src/index.ts` يصدّر handler افتراضيًا
   `(req, res)` متوافقًا مع `@vercel/node`. أنشئ نقطة دخول إن لم تكن موجودة:
   ```ts
   // api/index.ts
   import handler from "../src/index.js";
   export default handler;
   ```
   وأضف `vercel.json` (تحقق بعد أول نشر):
   ```json
   { "rewrites": [{ "source": "/(.*)", "destination": "/api/index" }] }
   ```
   > سبب الحذر: `normalizePath` يعتمد على `req.url` الأصلي. لو الـrewrite
   > غيّر المسار، اجعل الدالة catch-all (`api/[...path].ts`) بدلًا منها.
5. Vercel Cron (اختياري): `api/cron/email.ts` و`api/cron/admin_action.ts`
   يعيدان تصدير `cronEmail`/`cronAdminAction`، وجدولهم في `vercel.json`،
   مع `CRON_SECRET` (Vercel يبعثه تلقائيًا في `Authorization`).
6. بعد النشر: `https://<project>.vercel.app/api/v1/...`.

## 4) ربط التطبيق

- ابنِ التطبيق بـ:
  ```sh
  flutter build apk --release --dart-define=ALFURKAN_API_BASE_URL=https://<project>.vercel.app/api/v1
  ```
- نافذة التحديث تقرأ `GET /releases/android`، فلا تعمل إلا بعد نشر الإصدار عبر
  `PUT /admin/releases/android` من تطبيق الإدارة.

## 5) اختبار سريع بعد النشر

```sh
curl -s https://<project>.vercel.app/api/v1/releases/android   # يفشل 403 بدون App Check (متوقع)
npm run test:emulator                                          # محليًا
```
