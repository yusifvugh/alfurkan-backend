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
| `TELEGRAM_CHAT_ID` | اختياري | معرّف محادثة المطوّر التي تستقبل البلاغات |
| App Check | — | **غير مُنفَّذ بقرار منتج**: الهيدر `X-Firebase-AppCheck` مقبول لكنه يُتجاهل؛ لا تعتمد عليه في الأمان (لا يوجد متغير `REQUIRE_APP_CHECK`) |
| `EMAIL_PROVIDER` + `RESEND_API_KEY` / `RESEND_FROM_EMAIL` | اختياري | `noop` افتراضيًا |
| `INVITE_ACTION_URL` / `INVITE_LINK_DOMAIN` | اختياري | روابط الدعوات |

> `FIREBASE_SERVICE_ACCOUNT_JSON`: من Firebase Console → Project settings →
> Service accounts → Generate new private key. لا ترفعه إلى Git.

## 2) إعداد Firebase

1. Firestore مفعّل، والقواعد `firestore.rules` (رفض كل وصول من العميل).
2. Authentication: Google مفعّل (لتطبيق الإدارة).
3. App Check: غير مُنفَّذ حاليًا بقرار منتج (الهيدر يُتجاهل). تسجيل التطبيق
   في كونسول App Check اختياري تمامًا ولا يؤثر في أي شيء.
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
5. Vercel Cron: `api/cron/email.ts` و`api/cron/admin_action.ts` يعيدان تصدير
   `cronEmail`/`cronAdminAction`. خطة Hobby تسمح بالجداول اليومية فقط — أي
   تعبير أكثر تكرارًا من يومي (مثل `*/5 * * * *`) **يُفشل تحقق النشر كله** —
   لذا `vercel.json` يجدولهما يوميًا (`0 0 * * *`) كشبكة أمان مع
   `CRON_SECRET` (Vercel يبعثه تلقائيًا في `Authorization`). للإرسال كل 5 دقائق:
   أضف سر `CRON_SECRET` في إعدادات GitHub (Settings ← Secrets ← Actions)
   ودَع GitHub Actions (`cron-dispatch.yml`) يوزّع المهام؛ بدونه تبقى الجدولة
   اليومية وحدها العاملة.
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
curl -s https://<project>.vercel.app/api/v1/releases/android   # 200 مع JSON null لو لم يُنشر إصدار بعد
npm run test:emulator                                          # محليًا
```
