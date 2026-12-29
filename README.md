# وصلني الخارجة — السيرفر

## الملفات
- server.js — كل الـ API
- package.json — المكتبات
- .env.example — المتغيرات المطلوبة

## النشر على Render
1. اعمل ريبو جديد على GitHub وارفع فيه server.js و package.json (مش محتاج ترفع .env).
2. على Render: New + → PostgreSQL، خطة Free، وبعد ما يخلص انسخ Internal Database URL.
3. New + → Web Service، اربطه بالريبو:
   - Build Command: npm install
   - Start Command: npm start
   - Health Check Path: /v1/health
4. Environment Variables:
   - DATABASE_URL = الـ Internal Database URL
   - JWT_SECRET = نص طويل عشوائي (40 حرف على الأقل)
   - ADMIN_PHONE = رقم الإدارة
   - ADMIN_PASSWORD = كلمة مرور قوية
   - APP_COMMISSION_PCT = 20
5. بعد الـ Deploy، الرابط هيبقى شكله:
   https://<name>.onrender.com/v1
   جرب https://<name>.onrender.com/v1/health — لازم يرجع {"ok":true}

## ملاحظات مهمة
- الخطة المجانية بتنام بعد 15 دقيقة بدون طلبات، وأول طلب بعدها بياخد حوالي دقيقة تصحى. للتجربة تمام، للإطلاق لأ.
- متسيبش JWT_SECRET بالافتراضي، أي حد يعرفها يعمل توكن ويدخل.
