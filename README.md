# نُظُم ERP (Nuzum Open-Source ERP v4.0)

[![Quality and Security Gate](https://github.com/ahmedmostafa27102002-arch/nuzum-open-source-erp/actions/workflows/quality-security.yml/badge.svg)](https://github.com/ahmedmostafa27102002-arch/nuzum-open-source-erp/actions/workflows/quality-security.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Vercel-black.svg)](https://nuzum-cloud-erp.vercel.app)

نظام **ERP مفتوح المصدر بالكامل** (برخصة **MIT**) لإدارة الشركات والمحاسبة العامة والمخازن ونقاط البيع والموارد البشرية والتصنيع والفاتورة الإلكترونية — مبني بـ **Node.js + TypeScript + PostgreSQL** بواجهة عربية كاملة (**RTL**) ومتاح للجميع للاستخدام والتعديل والاستضافة الذاتية مجانًا وبلا أي قيود.

> **Open-Source Full-Stack ERP (MIT License):** Multi-company Accounting, Inventory/WMS, POS (Offline-First PWA), HR & Payroll, Manufacturing, Fleet/Van Sales, and Egypt ETA / Saudi ZATCA Phase 2 E-Invoicing — built with Node.js, TypeScript, and PostgreSQL with native Arabic RTL support.

---

## أبرز الوحدات المتاحة مجانًا بالكامل

- **المحاسبة العامة والمالية:** شجرة حسابات، قيود يومية مزدوجة، ميزان المراجعة، قائمة الدخل، الميزانية العمومية، مراكز التكلفة، التسويات البنكية، وإقفال الفترات المالية.
- **المبيعات والمشتريات والضرائب:** فواتير المبيعات والمشتريات، المرتجعات والإشعارات الدائنة/المدينة، ضريبة القيمة المضافة، وضريبة الخصم والتحصيل.
- **الفاتورة الإلكترونية:** دعم التكامل مع منظومة الفاتورة الإلكترونية المصرية (**Egypt ETA v1.0**) وهيئة الزكاة والضريبة والجمارك السعودية (**Saudi ZATCA Phase 2**).
- **المخازن والمستودعات (WMS):** تعدد المستودعات والأرفف، الجرد، التحويلات المخزنية، تتبع التشغيلة وتاريخ الصلاحية، وإشعارات الحد الأدنى.
- **نقاط البيع (POS):** واجهة بيع سريعة مع دعم العمل دون اتصال (**Offline-First PWA**) ومزامنة تلقائية للورديات.
- **الموارد البشرية والرواتب:** شؤون الموظفين، الحضور والانصراف، مسيرات الرواتب، والسلف والاستقطاعات.
- **وحدات متقدمة مفتوحة بالكامل:** التصنيع (BOM & Work Orders)، الأصول الثابتة والصيانة، المبيعات المتنقلة والأسطول (Van Sales)، إدارة علاقات العملاء (CRM)، وتعدد الشركات مع عزل كامل للبيانات عبر **PostgreSQL RLS**.

---

## التقنيات المستخدمة (Tech Stack)

- **Backend:** Node.js 20+, Express, TypeScript
- **Database:** PostgreSQL 16+ (Row-Level Security + SQL Migrations)
- **Frontend:** HTML5, Tailwind CSS, Vanilla JS (RTL Arabic UI + Offline PWA)
- **Security:** `httpOnly` Cookies + Refresh Token Rotation, CSRF Protection, RBAC, AES-256-GCM encryption for tax credentials, Helmet & Rate Limiting.

---

## التشغيل السريع (Quick Start)

### 1. المتطلبات
- **Node.js** `>= 20`
- **PostgreSQL** `>= 16` (أو **Docker & Docker Compose**)

### 2. إعداد البيئة
انسخ ملف الإعدادات النموذجي وعدّل بيانات قاعدة البيانات والمفاتيح العشوائية:
```bash
cp .env.example .env
```

### 3. تثبيت الحزم وتشغيل الهجرات (Migrations)
```bash
npm run install:all
npm run migrate
```

### 4. البناء والتشغيل
```bash
npm run build
npm start
```
ثم افتح المتصفح على: `http://localhost:4000`

### التشغيل عبر Docker
```bash
docker compose up --build
```

### النشر السحابي بضغطة زر (1-Click Cloud Deploy)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fahmedmostafa27102002-arch%2Fnuzum-open-source-erp&env=DATABASE_URL,MIGRATION_DATABASE_URL,APP_DB_PASSWORD,JWT_SECRET,CSRF_SECRET,TAX_CREDENTIALS_ENCRYPTION_KEY,FRONTEND_ORIGIN)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/ahmedmostafa27102002-arch/nuzum-open-source-erp)

---

## هيكل المشروع

```text
├── backend/       # خادم API المكتوب بـ TypeScript (Controllers, Services, Middleware)
├── frontend/      # الواجهة العربية (index.html, app.js, Tailwind CSS, PWA)
├── database/      # ملفات هجرات SQL وترتيب بناء قاعدة البيانات (PostgreSQL)
├── scripts/       # سكريبتات البناء والهجرات والنسخ الاحتياطي والتحقق الأمني
├── docs/          # الأدلة التقنية ودليل النشر السحابي والاستضافة الذاتية
├── deploy/        # ملفات Docker والنشر
├── k8s/ & nginx/  # إعدادات Kubernetes و Nginx
└── tests/         # اختبارات التكامل والضرائب والوظائف الأساسية
```

---

## التوثيق التقني الإضافي
- [دليل النشر والاستضافة الذاتية](docs/CLOUD_DEPLOYMENT_GUIDE_AR.md)
- [دليل دورة المشتريات والرقابة الداخلية](docs/NUZUM_PROCUREMENT_CYCLE_AND_SOD_PLAYBOOK_AR.md)
- [دليل التشغيل والتجربة المحلية](docs/NUZUM_LIVE_DEMO_PLAYBOOK_AR.md)
- [دليل المساهمة في المشروع](CONTRIBUTING.md)

---

## صاحب المشروع والتواصل (Author & Contact)

- **المطور وصاحب المشروع:** م / أحمد مصطفى (Ahmed Mostafa)
- **الهاتف / واتساب:** `01143861773` ([تواصل عبر واتساب](https://wa.me/201143861773))
- **GitHub:** https://github.com/ahmedmostafa27102002-arch

---

## الرخصة (License)

هذا المشروع مرخص بالكامل تحت رخصة **[MIT License](LICENSE)** — متاح للاستخدام والتعديل والاستضافة الذاتية والتطوير المجتمعي والتجاري بحرية تامة.
