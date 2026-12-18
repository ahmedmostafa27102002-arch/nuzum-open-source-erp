# دليل رفع وتشغيل منصة نُظُم السحابية (Nuzum Cloud ERP v4.0) على الإنترنت
## الوصول إلى النظام من أي جهاز (موبايل، تابلت، كمبيوتر) خارج الشبكة المحلية

تم تجهيز المشروع بالكامل بملفات الإطلاق السحابي الفوري (`render.yaml`, `Dockerfile`, `package.json`, `.env.production.example`).

---

## 🚀 الطريقة الأولى (الموصى بها): الاستضافة السحابية عبر Render.com

توفر منصة **Render** سيرفر سحابي وقاعدة بيانات **PostgreSQL** وشهادة أمان **HTTPS** مجاناً مع تحديث تلقائي عند كل تعديل.

### الخطوة 1: رفع الكود على GitHub
1. افتح حسابك على [GitHub](https://github.com) وأنشئ مستودعاً جديداً (New Repository) وليكن باسم: `nuzum-cloud-erp` (اجعله **Private** لحماية بياناتك).
2. في مجلد المشروع، نفذ الأوامر التالية لرفع الكود:
   ```bash
   git init
   git add .
   git commit -m "feat: آماده للإطلاق السحابي مع render.yaml"
   git branch -M main
   git remote add origin https://github.com/USERNAME/nuzum-cloud-erp.git
   git push -u origin main
   ```

### الخطوة 2: إطلاق النظام بنقرة واحدة (One-Click Blueprint)
1. ادخل على [Render.com](https://render.com) وسجل دخولك عبر حساب GitHub.
2. اضغط على الزر الأزرق **New +** في أعلى الصفحة.
3. اختر **Blueprint**.
4. اختر مستودع `nuzum-cloud-erp` الذي رفعته للتو ثم اضغط **Connect**.
5. سيقرأ Render ملف `render.yaml` تلقائياً ويقوم بالآتي:
   - إنشاء قاعدة بيانات PostgreSQL سحابية آمنة (`nuzum-postgres`).
   - إنشاء تطبيق الويب وتثبيت الحزم وبناء الواجهة (`nuzum-cloud-erp`).
   - توليد المفاتيح المشفرة وتفعيل الترحيل التلقائي لقاعدة البيانات (`AUTO_RUN_MIGRATIONS=true`).
6. اضغط **Apply**.
7. خلال 2-3 دقائق، سيعطيك Render رابطاً عاماً بصيغة:
   👉 **`https://nuzum-cloud-erp.onrender.com`**
8. يمكنك الآن فتح هذا الرابط من هاتفك المحمول أو أي لابتوب في أي مكان بالعالم وتسجيل الدخول مباشرة!

---

## ⚡ الطريقة الفورية (خلال 30 ثانية): فتح الموقع فوراً على جوالك عبر Cloudflare Tunnel

إذا أردت تجربة فتح الموقع من هاتفك الذكي فوراً أثناء وجودك في أي مكان وبدون الحاجة لرفع الكود على GitHub أولاً:

1. تأكد أن السيرفر المحلي يعمل على المنفذ `4000`.
2. افتح نافذة تيرمينال جديدة ونفّذ الأمر التالي:
   ```bash
   npx cloudflared tunnel --url http://localhost:4000
   ```
3. سيظهر لك في الشاشة رابط فوري مشفر ينتهي بـ `.trycloudflare.com` (مثال: `https://random-words.trycloudflare.com`).
4. انسخ الرابط وافتحه من متصفح هاتفك المحمول لتجد النظام يعمل بكامل طاقته ومتاحاً للجميع فوراً!

---

## 🏢 الطريقة الثالثة: الاستضافة على Railway.app

إذا كنت تفضل منصة Railway:
1. ادخل على [Railway.app](https://railway.app) وسجل بحساب GitHub.
2. اضغط **New Project** -> **Deploy from GitHub repo** واختَر مستودع نُظُم.
3. اضغط **New Service** -> **Database** -> **Add PostgreSQL**.
4. في إعدادات خدمة الويب (Variables)، أضف:
   - `DATABASE_URL`: `${{Postgres.DATABASE_URL}}`
   - `AUTO_RUN_MIGRATIONS`: `true`
   - `NODE_ENV`: `production`
5. اضغط **Generate Domain** لتحصل على رابط HTTPS فوري خاص بك.

---

## 🔐 بيانات الدخول الجاهزة للتجربة

عند الدخول على الرابط من أي جهاز، يمكنك تسجيل الدخول بالحسابات الأساسية:
- **الشركة الأولى (شركة نُظُم المتقدمة للحلول البرمجية - رقم الشركة 1):**
  - المدير العام: `admin@nuzum.sa`
  - المحاسب الأول: `accountant@nuzum.sa`
  - مدير المخزون: `inventory@nuzum.sa`
  - الكاشير: `pos@nuzum.sa`
  - مسؤول الموارد البشرية: `hr@nuzum.sa`
  *(كلمة المرور الخاصة بكل حساب تم ضبطها أثناء إعداد النظام)*

- **تسجيل شركة جديدة:**
  - يمكنك الضغط على **تسجيل شركة جديدة** من شاشة الدخول في أي وقت لإنشاء حساب تجريبي كامل لشركتك من أي متصفح.
