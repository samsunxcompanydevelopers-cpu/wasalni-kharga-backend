require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');
// قسم الإدارة: مسارات ومخطط خاص بتطبيق الإدارة
const adminApi = require('./admin');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
// صور المتاجر والمنيو من الريبو نفسه، عشان بيانات المتاجر تفضل نصوص بس.
// بقتصر على امتدادات الصور، ومفيش أي وصول لأي ملف تاني في الريبو.
function imagesOnly(req, res, next) {
  if (!/\.(jpe?g|png|webp)$/i.test(req.path)) return res.status(404).json({ error: 'غير موجود' });
  next();
}
app.use('/v1/media', imagesOnly, express.static(path.join(__dirname, 'media'), { maxAge: '7d' }));
app.use('/v1/media', imagesOnly, express.static(__dirname, { maxAge: '7d', index: false, dotfiles: 'deny' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false }
});

const JWT_SECRET = process.env.JWT_SECRET || 'change_this_secret_in_render';
const DEFAULT_COMMISSION = Number(process.env.APP_COMMISSION_PCT || 20);
const MIN_DELIVERY_FEE = Number(process.env.MIN_DELIVERY_FEE || 25);
// v4: الكابتن هو اللي بيحدد رسم التوصيل وقت القبول، والسيرفر بيرفض أي رقم برّه المدى ده.
// الحد الأدنى بقى 30، والسقف إعداد (مش محبوس على رقم في الكود).
const MIN_CAPTAIN_FEE = Number(process.env.MIN_CAPTAIN_FEE || 30);
const MAX_CAPTAIN_FEE = Number(process.env.MAX_CAPTAIN_FEE || 30);
// نصيب التطبيق من رسم التوصيل. الرقم إعداد للإدارة، والتطبيق بيعرضه كتنبيه بس.
const CAPTAIN_CUT_NOTE = process.env.CAPTAIN_CUT_NOTE || '';
// مدة صلاحية عرض الطلب للكابتن (بالدقايق). بعدها العرض بيتلغي والطلب يرجع "بانتظار كابتن".
const OFFER_TTL_MINUTES = Number(process.env.OFFER_TTL_MINUTES || 10);
const MAX_OFFERS_PER_ORDER = Number(process.env.MAX_OFFERS_PER_ORDER || 10);

/* =========================================================================
   تهيئة قاعدة البيانات
   ========================================================================= */
async function initDB() {
  await pool.query(`
 CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer', 'driver', 'admin')),
  name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  district_id TEXT,
  address_details TEXT,
  wallet_type TEXT,
  wallet_number TEXT,
  always_available TEXT,
  vehicle TEXT,
  preferred_district TEXT,
  availability_status TEXT DEFAULT 'available' CHECK (availability_status IN ('available','busy','offline')),
  completed_trips INT DEFAULT 0,
  earned_fees NUMERIC DEFAULT 0,
  settled_amount NUMERIC DEFAULT 0,
  created_at TIMESTAMP DEFAULT NOW()
 );

 CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('store','errand')),
  customer_id INT REFERENCES users(id),
  driver_id INT REFERENCES users(id),
  store_name TEXT NOT NULL,
  from_district_id TEXT NOT NULL,
  to_district_id TEXT NOT NULL,
  items_json JSONB DEFAULT '[]'::jsonb,
  subtotal NUMERIC DEFAULT 0,
  delivery_fee NUMERIC NOT NULL,
  discount NUMERIC DEFAULT 0,
  total NUMERIC NOT NULL,
  payment_method TEXT DEFAULT 'cash',
  receiver_phone TEXT,
  notes TEXT,
  status_step INT DEFAULT 0,
  settled_to_ledger BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT NOW()
 );

 ALTER TABLE orders ADD COLUMN IF NOT EXISTS dropoff_lat DOUBLE PRECISION;
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS dropoff_lng DOUBLE PRECISION;
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_lat DOUBLE PRECISION;
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_lng DOUBLE PRECISION;
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_location_at TIMESTAMP;
 -- v3: إسناد الطلبات للكابتن (عرض / قبول / رفض) + الإلغاء
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS store_id TEXT;
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatch_status TEXT DEFAULT 'waiting';
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_state TEXT DEFAULT 'active';
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP;
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_address TEXT;

 CREATE TABLE IF NOT EXISTS admin_reports (
  id SERIAL PRIMARY KEY,
  order_id TEXT REFERENCES orders(id),
  driver_id INT REFERENCES users(id),
  driver_name TEXT NOT NULL,
  wallet_type TEXT,
  wallet_number TEXT,
  delivery_fee NUMERIC NOT NULL,
  driver_cut NUMERIC NOT NULL,
  total_trips_after INT NOT NULL,
  total_due_after NUMERIC NOT NULL,
  is_read BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT NOW()
 );

 CREATE TABLE IF NOT EXISTS settlements (
  id SERIAL PRIMARY KEY,
  driver_id INT REFERENCES users(id),
  driver_name TEXT NOT NULL,
  wallet_type TEXT,
  wallet_number TEXT,
  amount NUMERIC NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
 );

 CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT
 );

 CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'food',
  district_id TEXT NOT NULL DEFAULT 'gamel',
  image_url TEXT,
  maps_url TEXT,
  address_text TEXT,
  phones JSONB DEFAULT '[]'::jsonb,
  menu_sheets JSONB DEFAULT '[]'::jsonb,
  rating NUMERIC DEFAULT 0,
  reviews INT DEFAULT 0,
  eta TEXT,
  eta_min INT DEFAULT 0,
  base_fee NUMERIC DEFAULT 15,
  fee_min NUMERIC,
  fee_max NUMERIC,
  is_open BOOLEAN DEFAULT TRUE,
  is_featured BOOLEAN DEFAULT FALSE,
  badge TEXT,
  tags JSONB DEFAULT '[]'::jsonb,
  is_placeholder BOOLEAN DEFAULT TRUE,
  sort_order INT DEFAULT 0,
  updated_at TIMESTAMP DEFAULT NOW()
 );
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS address_text TEXT;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS phones JSONB DEFAULT '[]'::jsonb;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS menu_sheets JSONB DEFAULT '[]'::jsonb;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS fee_min NUMERIC;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS fee_max NUMERIC;
 -- v3: رسم التوصيل بقى رقم على المتجر نفسه (مفيش مناطق ولا أحياء)
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS fee NUMERIC;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS reviews_json JSONB DEFAULT '[]'::jsonb;
 ALTER TABLE stores ADD COLUMN IF NOT EXISTS gallery_json JSONB DEFAULT '[]'::jsonb;

 CREATE TABLE IF NOT EXISTS store_items (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  section TEXT NOT NULL DEFAULT 'عام',
  name TEXT NOT NULL,
  description TEXT,
  price NUMERIC NOT NULL CHECK (price >= 0),
  is_popular BOOLEAN DEFAULT FALSE,
  is_available BOOLEAN DEFAULT TRUE,
  sort_order INT DEFAULT 0
 );
 CREATE INDEX IF NOT EXISTS store_items_store_idx ON store_items(store_id);
 ALTER TABLE store_items ALTER COLUMN price DROP NOT NULL;

 CREATE TABLE IF NOT EXISTS order_offers (
  id SERIAL PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  driver_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'offered' CHECK (status IN ('offered','accepted','rejected','expired','cancelled')),
  created_at TIMESTAMP DEFAULT NOW(),
  responded_at TIMESTAMP,
  UNIQUE (order_id, driver_id)
 );
 CREATE INDEX IF NOT EXISTS order_offers_driver_idx ON order_offers(driver_id, status);

 -- v4: تقييم المتاجر من جوه التطبيق. التقييم مربوط بطلب مستلم فعلاً من نفس المتجر.
 CREATE TABLE IF NOT EXISTS store_ratings (
  id SERIAL PRIMARY KEY,
  store_id TEXT NOT NULL,
  order_id TEXT NOT NULL UNIQUE,
  customer_id INT REFERENCES users(id),
  customer_name TEXT,
  stars INT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment TEXT,
  created_at TIMESTAMP DEFAULT NOW()
 );
 CREATE INDEX IF NOT EXISTS store_ratings_store_idx ON store_ratings(store_id);
 CREATE INDEX IF NOT EXISTS store_ratings_customer_idx ON store_ratings(customer_id);
 -- v4: الرسم اللي الكابتن اختاره وقت القبول
 ALTER TABLE orders ADD COLUMN IF NOT EXISTS fee_set_at TIMESTAMP;
  `);

  // حساب الإدارة ممكن يكون بنفس رقم حساب العميل: القيد بقى على (الرقم + النوع)
  try {
    await pool.query('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_phone_key');
    await pool.query('ALTER TABLE users ADD CONSTRAINT users_phone_role_key UNIQUE (phone, role)');
  } catch (e) {
    if (e.code !== '42710' && e.code !== '42P07') console.error('phone/role constraint:', e.message);
  }

  if (process.env.ADMIN_PHONE && process.env.ADMIN_PASSWORD) {
    const exists = await pool.query("SELECT id, password_hash FROM users WHERE phone=$1 AND role='admin'", [process.env.ADMIN_PHONE]);
    if (!exists.rows.length) {
      const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
      await pool.query(
        'INSERT INTO users (role, name, phone, password_hash) VALUES ($1,$2,$3,$4)',
        ['admin', 'إدارة وصلني الخارجة', process.env.ADMIN_PHONE, hash]
      );
    } else {
      // كلمة مرور الإدارة في البيئة هي المصدر: لو اتغيّرت، الحساب بيتحدّث معاها
      const row = exists.rows[0];
      const same = await bcrypt.compare(process.env.ADMIN_PASSWORD, row.password_hash || '');
      if (!same) {
        const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
        await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, row.id]);
        console.log('admin password synced from ADMIN_PASSWORD');
      }
    }
  }

  await syncStoresFromFile();
  // مخطط الإدارة مبيوقفش السيرفر لو فشل: التطبيق الأساسي بيفضل شغال
  try { await adminApi.initSchema(pool); } catch (e) { console.error('admin schema init failed:', e.message); }
}

/* =========================================================================
   بيانات الأحياء والمتاجر — تُقرأ من data/ وتُزرع مرة واحدة فقط.
   تحميل بيانات المتاجر الحقيقية = تغيير بيانات (data/stores.json أو
   POST /v1/admin/stores/import) وليس تغيير كود.
   ========================================================================= */
function readDataFile(name) {
  try {
    const p = path.join(__dirname, name);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    console.error('Failed to read data/' + name + ':', e.message);
    return null;
  }
}

/* بيانات المتاجر مصدرها ملف stores.json في الريبو.
   الملف بيتزامن مع قاعدة البيانات عند أي تشغيل: لو بصمة الملف اتغيرت (يعني حد عدّل
   بيانات المتاجر) بيتحمّل الجديد مكان القديم. لو الملف زي ما هو مفيش أي تغيير،
   فأي بيانات اتحملت من مسار الإدارة مش بتتمسح مع إعادة التشغيل.
   كده تحميل بيانات المتاجر الحقيقية = تعديل ملف بيانات + نشر، من غير أي كود جديد. */
function storesFileHash(list) {
  return crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex');
}

async function syncStoresFromFile() {
  const list = readDataFile('stores.json');
  if (!Array.isArray(list) || !list.length) return;
  const hash = storesFileHash(list);
  const meta = await pool.query("SELECT value FROM app_meta WHERE key='stores_seed_hash'");
  const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM stores');
  const existing = countRes.rows[0].cnt;

  if (!meta.rows.length) {
    if (existing > 0) {
      // الجدول متحمّل قبل كده: بنسجل بصمة الملف الحالي من غير ما نغيّر أي بيانات
      await pool.query("INSERT INTO app_meta (key, value) VALUES ('stores_seed_hash', $1) ON CONFLICT (key) DO UPDATE SET value=$1", [hash]);
      return;
    }
    const counts = await importStores(list);
    await pool.query("INSERT INTO app_meta (key, value) VALUES ('stores_seed_hash', $1) ON CONFLICT (key) DO UPDATE SET value=$1", [hash]);
    console.log('Seeded ' + counts.stores + ' stores from stores.json');
    return;
  }

  if (meta.rows[0].value === hash) return;

  const counts = await importStores(list);
  await pool.query("UPDATE app_meta SET value=$1 WHERE key='stores_seed_hash'", [hash]);
  console.log('Stores data changed in stores.json — reloaded ' + counts.stores + ' stores / ' + counts.items + ' items');
}

/* استبدال كامل لبيانات المتاجر. المدخل بنفس شكل اللي التطبيق بيرسمه. */
async function importStores(stores) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM store_items');
    await client.query('DELETE FROM stores');
    let storeCount = 0;
    let itemCount = 0;
    for (let s = 0; s < stores.length; s++) {
      const st = stores[s];
      if (!st || !st.id || !st.name) continue;
      await client.query(
        `INSERT INTO stores (id, name, category, district_id, image_url, maps_url, address_text, phones, menu_sheets,
          rating, reviews, eta, eta_min, base_fee, fee_min, fee_max, fee, lat, lng, reviews_json, gallery_json,
          is_open, is_featured, badge, tags, is_placeholder, sort_order, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,NOW())`,
        [
          String(st.id), String(st.name), st.category || 'food', '',
          st.image || null, st.mapsUrl || null,
          st.addressText || null,
          JSON.stringify(Array.isArray(st.phones) ? st.phones.filter(Boolean).map(String) : []),
          JSON.stringify(Array.isArray(st.menuSheets) ? st.menuSheets.filter(Boolean).map(String) : []),
          Number(st.rating) || 0, Number(st.reviews) || 0,
          st.eta || '', Number(st.etaMin) || 0, Number(st.baseFee) || 0,
          (st.feeMin === 0 || Number(st.feeMin)) ? Number(st.feeMin) : null,
          (st.feeMax === 0 || Number(st.feeMax)) ? Number(st.feeMax) : null,
          (st.fee === 0 || Number(st.fee)) ? Number(st.fee) : null,
          Number.isFinite(Number(st.lat)) && st.lat !== null && st.lat !== '' ? Number(st.lat) : null,
          Number.isFinite(Number(st.lng)) && st.lng !== null && st.lng !== '' ? Number(st.lng) : null,
          JSON.stringify(Array.isArray(st.reviewsList) ? st.reviewsList : []),
          JSON.stringify(Array.isArray(st.gallery) ? st.gallery : []),
          st.isOpen !== false, st.isFeatured === true, st.badge || null,
          JSON.stringify(Array.isArray(st.tags) ? st.tags : []),
          st.placeholder === true, s
        ]
      );
      storeCount++;
      const items = Array.isArray(st.items) ? st.items : [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || !it.id || !it.name) continue;
        // صنف من غير سعر: بيتخزن بـ price = NULL ويظهر في المنيو «السعر عند الطلب»
        const rawPrice = it.price;
        const priceless = rawPrice === null || rawPrice === undefined || rawPrice === '';
        const price = priceless ? null : Number(rawPrice);
        if (!priceless && (!Number.isFinite(price) || price < 0)) continue;
        await client.query(
          `INSERT INTO store_items (id, store_id, section, name, description, price, is_popular, is_available, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [String(it.id), String(st.id), it.cat || it.section || 'عام', String(it.name),
            it.desc || it.description || null, price, it.popular === true, it.isAvailable !== false, i]
        );
        itemCount++;
      }
    }
    await client.query('COMMIT');
    return { stores: storeCount, items: itemCount };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/* =========================================================================
   أدوات مساعدة
   ========================================================================= */
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'يجب تسجيل الدخول أولاً' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    res.status(401).json({ error: 'انتهت صلاحية الجلسة' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'غير مصرح لك بالوصول' });
    next();
  };
}

function signUser(u) {
  return jwt.sign({ id: u.id, role: u.role, name: u.name, phone: u.phone }, JWT_SECRET, { expiresIn: '30d' });
}

function parseMoney(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

const COUPONS = {
  KHARGA15: { code: 'KHARGA15', type: 'delivery_pct', value: 100, label: 'توصيل مجاني لأول طلب في الخارجة' },
  WAHA20: { code: 'WAHA20', type: 'flat', value: 20, minSubtotal: 100, label: 'خصم 20 ج.م للطلبات فوق 100 ج.م' }
};

// حدود رسم التوصيل لمتجر معيّن. المتجر يقدر يحدد أدنى وأقصى للرسم،
// والحساب هنا هو المصدر الوحيد للرقم اللي بيتحفظ في الطلب وبيتعرض للعميل.
function clampStoreFee(fee, feeMin, feeMax) {
  let f = Number(fee) || 0;
  const lo = (feeMin === null || feeMin === undefined || feeMin === '') ? null : Number(feeMin);
  const hi = (feeMax === null || feeMax === undefined || feeMax === '') ? null : Number(feeMax);
  if (lo !== null && Number.isFinite(lo)) f = Math.max(f, lo);
  if (hi !== null && Number.isFinite(hi)) f = Math.min(f, hi);
  return Math.round(f * 100) / 100;
}

// متوسط تقييمات التطبيق لمجموعة متاجر. منفصل تماماً عن rating/reviews المستوردين من
// صور التقييمات، عشان الرقمين مش بيتخلطوا في متوسط واحد.
async function ratingsByStore(storeIds) {
  const out = {};
  const ids = (Array.isArray(storeIds) ? storeIds : []).filter(Boolean);
  if (!ids.length) return out;
  const { rows } = await pool.query(
    `SELECT store_id, COUNT(*)::int AS cnt, ROUND(AVG(stars)::numeric, 1) AS avg
     FROM store_ratings WHERE store_id = ANY($1) GROUP BY store_id`,
    [ids]
  );
  rows.forEach(r => { out[r.store_id] = { count: Number(r.cnt || 0), avg: Number(r.avg || 0) }; });
  return out;
}

function computeDiscount(coupon, deliveryFee, subtotal) {
  if (!coupon) return 0;
  if (coupon.type === 'delivery_pct') return Math.round(deliveryFee * (coupon.value / 100));
  if (coupon.type === 'flat' && subtotal >= (coupon.minSubtotal || 0)) return coupon.value;
  return 0;
}

/* شكل المتجر كما يستهلكه التطبيق (نفس شكل بيانات العرض القديمة) */
function shapeStore(storeRow, items) {
  const sections = [];
  const mapped = items.map(it => {
    const cat = it.section || 'عام';
    if (!sections.includes(cat)) sections.push(cat);
    return {
      id: it.id,
      cat: cat,
      name: it.name,
      desc: it.description || '',
      price: (it.price === null || it.price === undefined) ? null : Number(it.price),
      popular: it.is_popular === true
    };
  });
  let tags = storeRow.tags;
  if (typeof tags === 'string') { try { tags = JSON.parse(tags); } catch (e) { tags = []; } }
  return {
    id: storeRow.id,
    name: storeRow.name,
    category: storeRow.category,
    image: storeRow.image_url || '',
    mapsUrl: storeRow.maps_url || '',
    addressText: storeRow.address_text || '',
    menuSheets: (function () {
      let ms = storeRow.menu_sheets;
      if (typeof ms === 'string') { try { ms = JSON.parse(ms); } catch (e) { ms = []; } }
      return Array.isArray(ms) ? ms.map(String) : [];
    })(),
    phones: (function () {
      let ph = storeRow.phones;
      if (typeof ph === 'string') { try { ph = JSON.parse(ph); } catch (e) { ph = []; } }
      return Array.isArray(ph) ? ph.map(String) : [];
    })(),
    rating: Number(storeRow.rating || 0),
    reviews: Number(storeRow.reviews || 0),
    eta: storeRow.eta || '',
    etaMin: Number(storeRow.eta_min || 0),
    baseFee: Number(storeRow.base_fee || 0),
    fee: storeRow.fee === null || storeRow.fee === undefined ? null : Number(storeRow.fee),
    lat: storeRow.lat === null || storeRow.lat === undefined ? null : Number(storeRow.lat),
    lng: storeRow.lng === null || storeRow.lng === undefined ? null : Number(storeRow.lng),
    gallery: (function () {
      let gl = storeRow.gallery_json;
      if (typeof gl === 'string') { try { gl = JSON.parse(gl); } catch (e) { gl = []; } }
      return Array.isArray(gl) ? gl.map(String) : [];
    })(),
    reviewsList: (function () {
      let rv = storeRow.reviews_json;
      if (typeof rv === 'string') { try { rv = JSON.parse(rv); } catch (e) { rv = []; } }
      return Array.isArray(rv) ? rv : [];
    })(),
    feeMin: storeRow.fee_min === null || storeRow.fee_min === undefined ? null : Number(storeRow.fee_min),
    feeMax: storeRow.fee_max === null || storeRow.fee_max === undefined ? null : Number(storeRow.fee_max),
    isOpen: storeRow.is_open === true,
    isFeatured: storeRow.is_featured === true,
    badge: storeRow.badge || '',
    tags: Array.isArray(tags) ? tags : [],
    menuCategories: sections,
    items: mapped,
    placeholder: storeRow.is_placeholder === true
  };
}

/* =========================================================================
   الصحة والتسجيل
   ========================================================================= */
app.get('/v1/health', (req, res) => res.json({ ok: true, service: 'wasalni-kharga-api', version: 4 }));

// إعدادات عامة للتطبيق: مدى رسم التوصيل اللي الكابتن بيختاره جواه.
// التطبيق بيقراها بدل ما يحبس الأرقام في الكود، فأي تغيير هنا بيوصل للتطبيق من غير نسخة جديدة.
app.get('/v1/config', async (req, res) => {
  let feeMin = MIN_CAPTAIN_FEE;
  let feeMax = MAX_CAPTAIN_FEE;
  try {
    const lim = await adminApi.getLimits(pool);
    if (lim && Number.isFinite(lim.min) && Number.isFinite(lim.max) && lim.max >= lim.min) {
      feeMin = lim.min;
      feeMax = lim.max;
    }
  } catch (e) { /* fallback to env defaults */ }
  // العمولة الحقيقية بتيجي من إعدادات الإدارة: 5 لكل 30 من رسم التوصيل افتراضياً
  let commission = { mode: 'per_amount', value: 5, base: 30, label: '5 ج.م لكل 30 ج.م من رسم التوصيل' };
  try {
    const r = await adminApi.getRate(pool);
    if (r && Number.isFinite(r.value)) commission = r;
  } catch (e) { /* fallback to the default above */ }
  const derivedPct = commission.mode === 'percent'
    ? commission.value
    : Math.round((commission.value / (commission.base || 1)) * 10000) / 100;
  res.json({
    deliveryFeeMin: feeMin,
    deliveryFeeMax: feeMax,
    commission: commission,
    commissionPct: derivedPct,
    captainCutNote: CAPTAIN_CUT_NOTE || null
  });
});

app.post('/v1/auth/register', async (req, res) => {
  try {
    const {
      role, name, phone, password,
      districtId, addressDetails,
      walletType, walletNumber, alwaysAvailable, vehicle, preferredDistrict
    } = req.body;

    if (!['customer', 'driver'].includes(role) || !name || !phone || !password) {
      return res.status(400).json({ error: 'البيانات الأساسية مطلوبة (النوع، الاسم، الهاتف، كلمة المرور)' });
    }
    if (role === 'driver' && (!walletType || !walletNumber || !alwaysAvailable)) {
      return res.status(400).json({ error: 'بيانات المحفظة والتفرغ مطلوبة للكابتن' });
    }

    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (
   role, name, phone, password_hash, district_id, address_details,
   wallet_type, wallet_number, always_available, vehicle, preferred_district, availability_status
  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
  RETURNING id, role, name, phone, district_id, address_details, wallet_type, wallet_number,
  always_available, vehicle, preferred_district, availability_status, completed_trips, earned_fees, settled_amount`,
      [
        role, name, phone.trim(), hash,
        districtId || null, addressDetails || null,
        walletType || null, walletNumber || null, alwaysAvailable || null,
        vehicle || null, preferredDistrict || null,
        role === 'driver' ? 'available' : null
      ]
    );

    const user = rows[0];
    res.status(201).json({ token: signUser(user), user });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'رقم الهاتف مسجل بالفعل' });
    res.status(500).json({ error: 'خطأ في إنشاء الحساب' });
  }
});

app.post('/v1/auth/login', async (req, res) => {
  const { phone, password, role } = req.body;
  if (!phone || !password) return res.status(400).json({ error: 'أدخل رقم الهاتف وكلمة المرور' });
  if (role && !['customer', 'driver', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'نوع الحساب غير صحيح' });
  }

  // نفس الرقم ممكن يكون عليه حساب عميل وحساب إدارة: بنجرب كلمة المرور على كل حساب
  // ولو التطبيق حدد النوع بنقصر البحث عليه
  const params = [phone.trim()];
  let sql = 'SELECT * FROM users WHERE phone=$1';
  if (role) { sql += ' AND role=$2'; params.push(role); }
  const { rows } = await pool.query(sql, params);
  if (!rows.length) return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });

  let user = null;
  for (const row of rows) {
    if (await bcrypt.compare(password, row.password_hash)) { user = row; break; }
  }
  if (!user) return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });

  delete user.password_hash;
  res.json({ token: signUser(user), user });
});

/* =========================================================================
   المتاجر والمنيو — القراءة عامة (من غير تسجيل دخول)
   ========================================================================= */
app.get('/v1/stores', async (req, res) => {
  try {
    const storesRes = await pool.query('SELECT * FROM stores ORDER BY sort_order ASC, name ASC');
    const itemsRes = await pool.query('SELECT * FROM store_items WHERE is_available = TRUE ORDER BY sort_order ASC, name ASC');
    const byStore = {};
    itemsRes.rows.forEach(it => {
      if (!byStore[it.store_id]) byStore[it.store_id] = [];
      byStore[it.store_id].push(it);
    });
    const out = storesRes.rows.map(s => shapeStore(s, byStore[s.id] || []));
    const inApp = await ratingsByStore(out.map(s => s.id));
    out.forEach(s => { s.ratingInApp = inApp[s.id] || { count: 0, avg: 0 }; });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: 'تعذر تحميل المتاجر' });
  }
});

app.get('/v1/stores/:id/items', async (req, res) => {
  try {
    const sRes = await pool.query('SELECT * FROM stores WHERE id=$1', [req.params.id]);
    if (!sRes.rows.length) return res.status(404).json({ error: 'المتجر غير موجود' });
    const itemsRes = await pool.query(
      'SELECT * FROM store_items WHERE store_id=$1 AND is_available = TRUE ORDER BY sort_order ASC, name ASC',
      [req.params.id]
    );
    const shaped = shapeStore(sRes.rows[0], itemsRes.rows);
    const inApp = await ratingsByStore([shaped.id]);
    shaped.ratingInApp = inApp[shaped.id] || { count: 0, avg: 0 };
    res.json(shaped);
  } catch (e) {
    res.status(500).json({ error: 'تعذر تحميل المنيو' });
  }
});

/* =========================================================================
   تقييمات المتاجر من جوه التطبيق (v4)
   الشرط الأساسي: العميل يكون استلم طلب فعلاً من المتجر ده من التطبيق.
   الشرط ده بيتفرض هنا على السيرفر، مش في الواجهة.
   ========================================================================= */
app.get('/v1/stores/:id/ratings', async (req, res) => {
  try {
    const sRes = await pool.query('SELECT id FROM stores WHERE id=$1', [req.params.id]);
    if (!sRes.rows.length) return res.status(404).json({ error: 'المتجر غير موجود' });
    const agg = await pool.query(
      'SELECT COUNT(*)::int AS cnt, ROUND(AVG(stars)::numeric, 1) AS avg FROM store_ratings WHERE store_id=$1',
      [req.params.id]
    );
    const list = await pool.query(
      `SELECT customer_name, stars, comment, created_at FROM store_ratings
       WHERE store_id=$1 ORDER BY created_at DESC LIMIT 30`,
      [req.params.id]
    );
    res.json({
      storeId: req.params.id,
      count: Number(agg.rows[0].cnt || 0),
      avg: Number(agg.rows[0].avg || 0),
      list: list.rows.map(r => ({
        name: r.customer_name || 'عميل',
        stars: Number(r.stars),
        text: r.comment || '',
        at: r.created_at
      }))
    });
  } catch (e) {
    res.status(500).json({ error: 'تعذر تحميل التقييمات' });
  }
});

// هل العميل ده عنده طلب مستلم من المتجر ومش قيّمه لسه؟
app.get('/v1/stores/:id/rating-eligibility', auth, async (req, res) => {
  try {
    if (req.user.role !== 'customer') return res.status(403).json({ error: 'التقييم متاح لحساب عميل فقط' });
    const delivered = await pool.query(
      `SELECT id FROM orders
       WHERE customer_id=$1 AND store_id=$2 AND type='store'
         AND status_step=3 AND order_state <> 'cancelled'
       ORDER BY created_at DESC`,
      [req.user.id, req.params.id]
    );
    const mine = await pool.query(
      'SELECT order_id, stars, comment FROM store_ratings WHERE customer_id=$1 AND store_id=$2',
      [req.user.id, req.params.id]
    );
    const rated = new Set(mine.rows.map(r => r.order_id));
    const pending = delivered.rows.find(r => !rated.has(r.id));
    res.json({
      storeId: req.params.id,
      eligible: !!pending,
      orderId: pending ? pending.id : null,
      deliveredCount: delivered.rows.length,
      ratedCount: mine.rows.length,
      myRatings: mine.rows
    });
  } catch (e) {
    res.status(500).json({ error: 'تعذر التحقق من التقييم' });
  }
});

app.post('/v1/stores/:id/ratings', auth, async (req, res) => {
  try {
    if (req.user.role !== 'customer') return res.status(403).json({ error: 'التقييم متاح لحساب عميل فقط' });
    const stars = Math.round(Number(req.body && req.body.stars));
    if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
      return res.status(400).json({ error: 'اختار تقييم من نجمة لخمس نجوم' });
    }
    const comment = String((req.body && req.body.comment) || '').trim().slice(0, 500);
    const wantedOrder = String((req.body && req.body.orderId) || '').trim();

    const sRes = await pool.query('SELECT id FROM stores WHERE id=$1', [req.params.id]);
    if (!sRes.rows.length) return res.status(404).json({ error: 'المتجر غير موجود' });

    // الطلب لازم يكون بتاع العميل ده، من المتجر ده، ومستلم فعلاً
    const params = [req.user.id, req.params.id];
    let q = `SELECT id FROM orders
             WHERE customer_id=$1 AND store_id=$2 AND type='store'
               AND status_step=3 AND order_state <> 'cancelled'`;
    if (wantedOrder) { params.push(wantedOrder); q += ' AND id=$3'; }
    q += ' ORDER BY created_at DESC LIMIT 1';
    const ordRes = await pool.query(q, params);
    if (!ordRes.rows.length) {
      return res.status(403).json({ error: 'التقييم متاح بس بعد ما تستلم طلب من المتجر ده' });
    }
    const orderId = ordRes.rows[0].id;

    const ins = await pool.query(
      `INSERT INTO store_ratings (store_id, order_id, customer_id, customer_name, stars, comment)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (order_id) DO UPDATE
         SET stars=EXCLUDED.stars, comment=EXCLUDED.comment, created_at=NOW()
       RETURNING id, stars, comment`,
      [req.params.id, orderId, req.user.id, req.user.name || 'عميل', stars, comment || null]
    );
    const agg = await pool.query(
      'SELECT COUNT(*)::int AS cnt, ROUND(AVG(stars)::numeric, 1) AS avg FROM store_ratings WHERE store_id=$1',
      [req.params.id]
    );
    res.status(201).json({
      ok: true,
      ratingId: ins.rows[0].id,
      orderId: orderId,
      stars: Number(ins.rows[0].stars),
      count: Number(agg.rows[0].cnt || 0),
      avg: Number(agg.rows[0].avg || 0)
    });
  } catch (e) {
    res.status(500).json({ error: 'تعذر حفظ التقييم' });
  }
});

/* =========================================================================
   عرض السعر — السيرفر هو اللي بيحسب كل الأرقام من أسعار قاعدة البيانات
   ========================================================================= */
async function buildQuote({ storeId, items, couponCode }) {
  const sRes = await pool.query('SELECT * FROM stores WHERE id=$1', [storeId]);
  if (!sRes.rows.length) {
    const err = new Error('المتجر غير موجود');
    err.status = 404;
    throw err;
  }
  const store = sRes.rows[0];
  if (store.is_open !== true) {
    const err = new Error('المتجر مغلق حالياً — جرّب متجر تاني');
    err.status = 409;
    throw err;
  }
  const wanted = (Array.isArray(items) ? items : [])
    .map(i => ({ id: String(i.id || ''), qty: Math.floor(Number(i.qty) || 0) }))
    .filter(i => i.id && i.qty > 0);
  if (!wanted.length) {
    const err = new Error('السلة فاضية');
    err.status = 400;
    throw err;
  }
  const ids = wanted.map(i => i.id);
  const itemsRes = await pool.query(
    'SELECT * FROM store_items WHERE store_id=$1 AND is_available = TRUE AND id = ANY($2)',
    [storeId, ids]
  );
  const dbItems = {};
  itemsRes.rows.forEach(r => { dbItems[r.id] = r; });

  const lines = [];
  let subtotal = 0;
  for (const w of wanted) {
    const dbIt = dbItems[w.id];
    if (!dbIt) {
      const err = new Error('صنف غير متاح في هذا المتجر');
      err.status = 400;
      throw err;
    }
    if (dbIt.price === null || dbIt.price === undefined) {
      const err = new Error('الصنف ده سعره عند الطلب — مش متاح للطلب حالياً');
      err.status = 400;
      throw err;
    }
    const price = Number(dbIt.price);
    const qty = Math.min(99, w.qty);
    subtotal += price * qty;
    lines.push({ id: dbIt.id, name: dbIt.name, cat: dbIt.section, price: price, qty: qty });
  }
  subtotal = Math.round(subtotal * 100) / 100;
  // رسم التوصيل رقم على المتجر نفسه. لو المتجر ملوش رقم بنستخدم الحد الأدنى العام.
  const storeFee = (store.fee === null || store.fee === undefined) ? 0 : Number(store.fee);
  const deliveryFee = clampStoreFee(storeFee > 0 ? storeFee : MIN_DELIVERY_FEE, store.fee_min, store.fee_max);
  const code = String(couponCode || '').trim().toUpperCase();
  const coupon = COUPONS[code] || null;
  const discount = computeDiscount(coupon, deliveryFee, subtotal);
  const total = Math.max(0, Math.round((subtotal + deliveryFee - discount) * 100) / 100);
  return {
    storeId: store.id,
    storeName: store.name,
    storeAddress: store.address_text || '',
    items: lines,
    subtotal: subtotal,
    deliveryFee: deliveryFee,
    discount: discount,
    total: total,
    coupon: coupon ? { code: coupon.code, label: coupon.label } : null
  };
}

app.post('/v1/orders/quote', auth, async (req, res) => {
  try {
    const q = await buildQuote({
      storeId: req.body.storeId,
      items: req.body.items,
      couponCode: req.body.couponCode
    });
    res.json(q);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'تعذر حساب الطلب' });
  }
});

app.post('/v1/coupons/validate', auth, (req, res) => {
  const code = String(req.body.code || '').toUpperCase();
  const subtotal = Number(req.body.subtotal || 0);
  const found = COUPONS[code];
  if (found && (!found.minSubtotal || subtotal >= found.minSubtotal)) {
    return res.json({ valid: true, type: found.type, value: found.value, label: found.label });
  }
  res.status(400).json({ valid: false, error: 'كود الخصم غير صالح' });
});

/* =========================================================================
   إرسال الطلب للكباتن (عرض / قبول / رفض)
   ========================================================================= */
async function offerOrderToDrivers(client, orderId, fromDistrictId, excludeDriverIds) {
  const exclude = Array.isArray(excludeDriverIds) ? excludeDriverIds : [];
  const { rows } = await client.query(
    `SELECT id FROM users
     WHERE role='driver' AND availability_status='available' AND NOT (id = ANY($2::int[]))
     ORDER BY (CASE WHEN preferred_district = $1 THEN 0 ELSE 1 END) ASC,
              completed_trips DESC, id ASC
     LIMIT $3`,
    [fromDistrictId || '', exclude, MAX_OFFERS_PER_ORDER]
  );
  let offered = 0;
  for (const r of rows) {
    const ins = await client.query(
      `INSERT INTO order_offers (order_id, driver_id, status) VALUES ($1,$2,'offered')
       ON CONFLICT (order_id, driver_id) DO UPDATE SET status='offered', created_at=NOW(), responded_at=NULL
       WHERE order_offers.status IN ('expired','rejected')
       RETURNING id`,
      [orderId, r.id]
    );
    if (ins.rows.length) offered++;
  }
  await client.query('UPDATE orders SET dispatch_status=$1 WHERE id=$2', [offered > 0 ? 'offered' : 'waiting', orderId]);
  return offered;
}

async function attachDispatch(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const ids = rows.map(r => r.id);
  const oRes = await pool.query(
    `SELECT order_id, COUNT(*)::int AS live FROM order_offers
     WHERE order_id = ANY($1) AND status='offered' AND created_at > NOW() - ($2::int * INTERVAL '1 minute')
     GROUP BY order_id`,
    [ids, OFFER_TTL_MINUTES]
  );
  const live = {};
  oRes.rows.forEach(r => { live[r.order_id] = r.live; });
  return rows.map(r => {
    const o = Object.assign({}, r);
    if (r.order_state === 'cancelled') o.dispatch_status = 'cancelled';
    else if (r.driver_id) o.dispatch_status = 'accepted';
    else o.dispatch_status = (live[r.id] > 0) ? 'offered' : 'waiting';
    o.live_offers = live[r.id] || 0;
    return o;
  });
}

async function nextOrderId(client, prefix) {
  for (let i = 0; i < 12; i++) {
    const id = prefix + Math.floor(10000 + Math.random() * 89999);
    const exists = await client.query('SELECT 1 FROM orders WHERE id=$1', [id]);
    if (!exists.rows.length) return id;
  }
  return prefix + Date.now().toString().slice(-6);
}

async function createOrder(req, res, type) {
  const b = req.body || {};
  const dropLatNum = b.dropoff && Number.isFinite(Number(b.dropoff.lat)) ? Number(b.dropoff.lat) : null;
  const dropLngNum = b.dropoff && Number.isFinite(Number(b.dropoff.lng)) ? Number(b.dropoff.lng) : null;
  const dropLat = (dropLatNum !== null && Math.abs(dropLatNum) <= 90) ? dropLatNum : null;
  const dropLng = (dropLngNum !== null && Math.abs(dropLngNum) <= 180) ? dropLngNum : null;

  let storeName, storeAddress, deliveryAddress, itemsJson, subtotal, deliveryFee, discount, total, storeId;

  try {
    if (type === 'store') {
      // كل الأرقام من قاعدة البيانات، ولا حاجة لأي مبلغ قادم من التطبيق
      const quote = await buildQuote({
        storeId: b.storeId,
        items: b.items,
        couponCode: b.couponCode
      });
      storeName = quote.storeName;
      storeId = quote.storeId;
      storeAddress = quote.storeAddress || '';
      deliveryAddress = String(b.addressText || '').slice(0, 400);
      itemsJson = quote.items;
      subtotal = quote.subtotal;
      deliveryFee = quote.deliveryFee;
      discount = quote.discount;
      total = quote.total;
    } else {
      storeAddress = String(b.fromAddress || '').slice(0, 400);
      deliveryAddress = String(b.toAddress || '').slice(0, 400);
      const budget = parseMoney(b.budget !== undefined ? b.budget : b.subtotal);
      if (!Number.isFinite(budget) || budget < 0) return res.status(400).json({ error: 'قيمة المشتريات غير صحيحة' });
      storeName = 'مشوار خاص / طرد سريع';
      storeId = null;
      itemsJson = [{ id: 'errand', name: String(b.description || 'مشوار خاص').slice(0, 300), qty: 1, price: budget }];
      subtotal = Math.round(budget * 100) / 100;
      deliveryFee = clampStoreFee(MIN_DELIVERY_FEE, null, null);
      discount = 0;
      total = Math.max(0, Math.round((subtotal + deliveryFee) * 100) / 100);
    }
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message || 'تعذر تجهيز الطلب' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderId = await nextOrderId(client, type === 'errand' ? 'ER-' : 'KH-');
    const ins = await client.query(
      `INSERT INTO orders (
   id, type, customer_id, driver_id, store_id, store_name, from_district_id, to_district_id, delivery_address,
   items_json, subtotal, delivery_fee, discount, total, payment_method, receiver_phone, notes,
   dropoff_lat, dropoff_lng, status_step, dispatch_status, order_state
  ) VALUES ($1,$2,$3,NULL,$4,$5,'','',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,0,'waiting','active')
  RETURNING *`,
      [
        orderId, type, req.user.id, storeId, storeName, deliveryAddress,
        JSON.stringify(itemsJson || []), subtotal, deliveryFee, discount, total,
        b.paymentMethod || 'cash', b.receiverPhone || null, b.notes || null,
        dropLat, dropLng
      ]
    );
    // الطلب بيوصل للكباتن المتاحين، ومحدش بياخده من غير ما يقبله
    const offered = await offerOrderToDrivers(client, orderId, '', []);
    await client.query('COMMIT');
    const presented = (await attachDispatch([ins.rows[0]]))[0];
    res.status(201).json({ order: presented, dispatch: { status: presented.dispatch_status, offeredTo: offered } });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'تعذر تسجيل الطلب' });
  } finally {
    client.release();
  }
}

app.post('/v1/orders', auth, (req, res) => {
  if (req.user.role !== 'customer') return res.status(403).json({ error: 'الطلب متاح لحساب عميل فقط' });
  return createOrder(req, res, 'store');
});

app.post('/v1/errands', auth, (req, res) => {
  if (req.user.role !== 'customer') return res.status(403).json({ error: 'الطلب متاح لحساب عميل فقط' });
  return createOrder(req, res, 'errand');
});

/* =========================================================================
   الطلبات: قراءة، تتبع، إلغاء
   ========================================================================= */
app.get('/v1/orders', auth, async (req, res) => {
  try {
    if (req.user.role === 'admin') {
      const { rows } = await pool.query(
        `SELECT o.*, d.name AS driver_name, d.phone AS driver_phone, d.vehicle AS driver_vehicle
         FROM orders o LEFT JOIN users d ON o.driver_id = d.id ORDER BY o.created_at DESC LIMIT 200`
      );
      return res.json(await attachDispatch(rows));
    }
    const col = req.user.role === 'driver' ? 'driver_id' : 'customer_id';
    const { rows } = await pool.query(
      `SELECT o.*, d.name AS driver_name, d.phone AS driver_phone, d.vehicle AS driver_vehicle
       FROM orders o LEFT JOIN users d ON o.driver_id = d.id
       WHERE o.${col}=$1 ORDER BY o.created_at DESC LIMIT 100`,
      [req.user.id]
    );
    res.json(await attachDispatch(rows));
  } catch (e) {
    res.status(500).json({ error: 'تعذر تحميل الطلبات' });
  }
});

app.get('/v1/orders/:id/track', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.*, d.name AS driver_name, d.phone AS driver_phone, d.vehicle AS driver_vehicle
     FROM orders o LEFT JOIN users d ON o.driver_id = d.id WHERE o.id=$1`,
    [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'الطلب غير موجود' });
  const order = rows[0];
  const allowed = req.user.role === 'admin'
    || order.customer_id === req.user.id
    || order.driver_id === req.user.id;
  if (!allowed) return res.status(403).json({ error: 'غير مصرح لك' });
  const presented = (await attachDispatch([order]))[0];
  // رقم الكابتن بيوصل لصاحب الطلب فقط، وبعد ما كابتن فعلاً يقبل الطلب
  if (!presented.driver_id) {
    delete presented.driver_phone;
    delete presented.driver_name;
    delete presented.driver_vehicle;
  }
  res.json(presented);
});

app.post('/v1/orders/:id/cancel', auth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const oRes = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!oRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }
    const order = oRes.rows[0];
    if (req.user.role !== 'admin' && order.customer_id !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'غير مصرح لك بإلغاء هذا الطلب' });
    }
    if (order.order_state === 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'الطلب ملغي بالفعل' });
    }
    if (Number(order.status_step) >= 2) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'الكابتن في الطريق — مش هينفع تلغي الطلب دلوقتي' });
    }
    await client.query(
      `UPDATE orders SET order_state='cancelled', cancelled_at=NOW(), dispatch_status='cancelled' WHERE id=$1`,
      [order.id]
    );
    await client.query(
      `UPDATE order_offers SET status='cancelled', responded_at=NOW() WHERE order_id=$1 AND status='offered'`,
      [order.id]
    );
    if (order.driver_id) {
      const left = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM orders WHERE driver_id=$1 AND id<>$2 AND status_step<3 AND order_state='active'`,
        [order.driver_id, order.id]
      );
      if (left.rows[0].cnt === 0) {
        await client.query("UPDATE users SET availability_status='available' WHERE id=$1", [order.driver_id]);
      }
    }
    await client.query('COMMIT');
    const fresh = await pool.query(
      `SELECT o.*, d.name AS driver_name, d.phone AS driver_phone, d.vehicle AS driver_vehicle
       FROM orders o LEFT JOIN users d ON o.driver_id = d.id WHERE o.id=$1`,
      [order.id]
    );
    res.json({ ok: true, order: (await attachDispatch(fresh.rows))[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'تعذر إلغاء الطلب' });
  } finally {
    client.release();
  }
});

/* =========================================================================
   الكابتن: العروض الجديدة، القبول، الرفض
   ========================================================================= */
app.get('/v1/driver/offers', auth, requireRole('driver'), async (req, res) => {
  try {
    // العروض اللي عدّت مدتها بتتقفل، والطلب بيرجع "بانتظار كابتن"
    await pool.query(
      `UPDATE order_offers SET status='expired', responded_at=NOW()
       WHERE driver_id=$1 AND status='offered' AND created_at <= NOW() - ($2::int * INTERVAL '1 minute')`,
      [req.user.id, OFFER_TTL_MINUTES]
    );
    const { rows } = await pool.query(
      `SELECT o.*, s.name AS store_display_name
       FROM order_offers f
       JOIN orders o ON o.id = f.order_id
       LEFT JOIN stores s ON s.id = o.store_id
       WHERE f.driver_id=$1 AND f.status='offered' AND o.driver_id IS NULL AND o.order_state='active'
       ORDER BY f.created_at DESC`,
      [req.user.id]
    );
    const offers = await attachDispatch(rows);
    res.json(offers);
  } catch (e) {
    res.status(500).json({ error: 'تعذر تحميل الطلبات الجديدة' });
  }
});

app.post('/v1/orders/:id/accept', auth, requireRole('driver'), async (req, res) => {
  // الكابتن بيحدد رسم التوصيل وقت القبول. الحدود بتيجي من إعدادات الإدارة
  // (أقل 30 وأعلى 30 افتراضياً)، ولو الإعدادات مش متاحة بنرجع لقيم البيئة.
  let feeMin = MIN_CAPTAIN_FEE;
  let feeMax = MAX_CAPTAIN_FEE;
  try {
    const lim = await adminApi.getLimits(pool);
    if (lim && Number.isFinite(lim.min) && Number.isFinite(lim.max) && lim.max >= lim.min) {
      feeMin = lim.min;
      feeMax = lim.max;
    }
  } catch (e) {
    console.error('fee limits read failed:', e.message);
  }
  const rawFee = (req.body && req.body.fee !== undefined && req.body.fee !== null && req.body.fee !== '')
    ? Number(req.body.fee) : NaN;
  if (!Number.isFinite(rawFee)) {
    return res.status(400).json({ error: 'حدد رسم التوصيل اللي هتاخده الأول (من ' + feeMin + ' لـ ' + feeMax + ' جنيه)' });
  }
  if (rawFee < feeMin || rawFee > feeMax) {
    return res.status(400).json({ error: 'رسم التوصيل لازم يكون بين ' + feeMin + ' و ' + feeMax + ' جنيه' });
  }
  const chosenFee = Math.round(rawFee * 100) / 100;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const oRes = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!oRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }
    const order = oRes.rows[0];
    if (order.order_state === 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'الطلب اتلغى من العميل' });
    }
    if (order.driver_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'الطلب اتقبل من كابتن تاني' });
    }
    const fRes = await client.query(
      'SELECT * FROM order_offers WHERE order_id=$1 AND driver_id=$2 FOR UPDATE',
      [order.id, req.user.id]
    );
    if (!fRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'العرض ده مش متاح ليك' });
    }
    const offer = fRes.rows[0];
    const ageMin = (Date.now() - new Date(offer.created_at).getTime()) / 60000;
    if (offer.status !== 'offered' || ageMin > OFFER_TTL_MINUTES) {
      await client.query("UPDATE order_offers SET status='expired', responded_at=NOW() WHERE id=$1", [offer.id]);
      await client.query('COMMIT');
      return res.status(409).json({ error: 'انتهت صلاحية العرض — استنى الطلب الجاي' });
    }
    // الرسم اللي الكابتن اختاره هو اللي بيتحفظ، والإجمالي بيتحسب تاني على أساسه
    const newTotal = Math.max(0, Math.round((Number(order.subtotal || 0) + chosenFee - Number(order.discount || 0)) * 100) / 100);
    await client.query(
      `UPDATE orders SET driver_id=$1, dispatch_status='accepted', accepted_at=NOW(),
         delivery_fee=$2, total=$3, fee_set_at=NOW() WHERE id=$4`,
      [req.user.id, chosenFee, newTotal, order.id]
    );
    await client.query("UPDATE order_offers SET status='accepted', responded_at=NOW() WHERE id=$1", [offer.id]);
    await client.query(
      `UPDATE order_offers SET status='expired', responded_at=NOW()
       WHERE order_id=$1 AND status='offered' AND driver_id<>$2`,
      [order.id, req.user.id]
    );
    await client.query("UPDATE users SET availability_status='busy' WHERE id=$1 AND role='driver'", [req.user.id]);
    await client.query('COMMIT');

    const fresh = await pool.query(
      `SELECT o.*, d.name AS driver_name, d.phone AS driver_phone, d.vehicle AS driver_vehicle
       FROM orders o LEFT JOIN users d ON o.driver_id = d.id WHERE o.id=$1`,
      [order.id]
    );
    res.json({ ok: true, order: (await attachDispatch(fresh.rows))[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'تعذر قبول الطلب' });
  } finally {
    client.release();
  }
});

app.post('/v1/orders/:id/reject', auth, requireRole('driver'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const oRes = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!oRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }
    const order = oRes.rows[0];
    const fRes = await client.query(
      'SELECT * FROM order_offers WHERE order_id=$1 AND driver_id=$2 FOR UPDATE',
      [order.id, req.user.id]
    );
    if (!fRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'العرض ده مش متاح ليك' });
    }
    await client.query(
      "UPDATE order_offers SET status='rejected', responded_at=NOW() WHERE id=$1 AND status='offered'",
      [fRes.rows[0].id]
    );

    let dispatchStatus = order.dispatch_status;
    if (!order.driver_id && order.order_state === 'active') {
      const liveRes = await client.query(
        `SELECT COUNT(*)::int AS live FROM order_offers
         WHERE order_id=$1 AND status='offered' AND created_at > NOW() - ($2::int * INTERVAL '1 minute')`,
        [order.id, OFFER_TTL_MINUTES]
      );
      if (liveRes.rows[0].live === 0) {
        // مفيش كابتن تاني شايف الطلب — بنعرضه على الباقيين، ولو مفيش حد بيرجع "بانتظار كابتن"
        const rejRes = await client.query(
          "SELECT driver_id FROM order_offers WHERE order_id=$1 AND status IN ('rejected','accepted','expired','cancelled')",
          [order.id]
        );
        const exclude = rejRes.rows.map(r => r.driver_id);
        const offered = await offerOrderToDrivers(client, order.id, '', exclude);
        dispatchStatus = offered > 0 ? 'offered' : 'waiting';
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, orderId: order.id, dispatchStatus: dispatchStatus });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'تعذر رفض الطلب' });
  } finally {
    client.release();
  }
});

/* =========================================================================
   موقع الكابتن وحالة الطلب
   ========================================================================= */
app.post('/v1/drivers/location', auth, async (req, res) => {
  const { orderId, lat, lng } = req.body || {};
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!orderId) return res.status(400).json({ error: 'رقم الطلب مطلوب' });
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum) || Math.abs(latNum) > 90 || Math.abs(lngNum) > 180) {
    return res.status(400).json({ error: 'إحداثيات غير صحيحة' });
  }
  const { rows } = await pool.query('SELECT id, driver_id, status_step FROM orders WHERE id=$1', [orderId]);
  if (!rows.length) return res.status(404).json({ error: 'الطلب غير موجود' });
  const order = rows[0];
  if (req.user.role !== 'admin' && order.driver_id !== req.user.id) {
    return res.status(403).json({ error: 'غير مصرح لك' });
  }
  if (Number(order.status_step) >= 3) return res.status(409).json({ error: 'الطلب مكتمل بالفعل' });
  await pool.query(
    'UPDATE orders SET driver_lat=$1, driver_lng=$2, driver_location_at=NOW() WHERE id=$3',
    [latNum, lngNum, orderId]
  );
  res.json({ ok: true, orderId, lat: latNum, lng: lngNum });
});

app.patch('/v1/orders/:id/status', auth, async (req, res) => {
  const nextStep = Number(req.body.statusStep);
  if (isNaN(nextStep) || nextStep < 0 || nextStep > 3) return res.status(400).json({ error: 'حالة غير صالحة' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const oRes = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!oRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }
    const order = oRes.rows[0];
    if (req.user.role === 'customer') {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'فقط الكابتن أو الإدارة يمكنهم تغيير حالة الطلب' });
    }
    if (req.user.role === 'driver' && order.driver_id !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'الطلب ده مش مسند ليك' });
    }
    if (order.order_state === 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'الطلب ملغي' });
    }

    await client.query('UPDATE orders SET status_step=$1 WHERE id=$2', [nextStep, order.id]);

    let report = null;
    if (nextStep === 3) {
      await client.query("UPDATE orders SET order_state='completed' WHERE id=$1", [order.id]);
    }
    if (nextStep === 3 && !order.settled_to_ledger && order.driver_id) {
      const fee = Number(order.delivery_fee || 0);
      const drvRes = await client.query(
        `UPDATE users
         SET completed_trips = completed_trips + 1,
         earned_fees = earned_fees + $1
         WHERE id=$2
         RETURNING *`,
        [fee, order.driver_id]
      );
      const drv = drvRes.rows[0];

      const activeLeft = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM orders
         WHERE driver_id=$1 AND id<>$2 AND status_step<3 AND order_state='active'`,
        [drv.id, order.id]
      );
      if (activeLeft.rows[0].cnt === 0) {
        await client.query("UPDATE users SET availability_status='available' WHERE id=$1", [drv.id]);
      }

      const netTotal = Math.round(Number(drv.earned_fees) * (1 - DEFAULT_COMMISSION / 100));
      const totalDue = Math.max(0, netTotal - Number(drv.settled_amount));
      const driverCut = Math.round(fee * (1 - DEFAULT_COMMISSION / 100));

      const rptRes = await client.query(
        `INSERT INTO admin_reports (
   order_id, driver_id, driver_name, wallet_type, wallet_number,
   delivery_fee, driver_cut, total_trips_after, total_due_after
  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [
          order.id, drv.id, drv.name, drv.wallet_type, drv.wallet_number,
          fee, driverCut, drv.completed_trips, totalDue
        ]
      );
      report = rptRes.rows[0];

      await client.query('UPDATE orders SET settled_to_ledger=TRUE WHERE id=$1', [order.id]);
    }

    await client.query('COMMIT');
    res.json({ ok: true, orderId: order.id, statusStep: nextStep, report });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'فشل تحديث الحالة' });
  } finally {
    client.release();
  }
});

/* =========================================================================
   الكباتن
   ========================================================================= */
app.get('/v1/drivers', auth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, phone, wallet_type, wallet_number, always_available, vehicle,
 preferred_district, availability_status, completed_trips, earned_fees, settled_amount
 FROM users WHERE role='driver' ORDER BY availability_status='available' DESC, id DESC`
  );
  res.json(rows);
});

// من غير أرقام هواتف — الرقم بيظهر للعميل بس بعد ما الكابتن يقبل طلبه
app.get('/v1/drivers/available', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, vehicle, completed_trips
 FROM users WHERE role='driver' AND availability_status='available'
 ORDER BY completed_trips DESC, id ASC`
  );
  res.json(rows);
});

app.patch('/v1/drivers/:id/status', auth, async (req, res) => {
  const { status } = req.body;
  if (!['available', 'busy', 'offline'].includes(status)) return res.status(400).json({ error: 'حالة غير صحيحة' });
  if (req.user.role !== 'admin' && req.user.id !== Number(req.params.id)) {
    return res.status(403).json({ error: 'غير مصرح لك' });
  }
  await pool.query('UPDATE users SET availability_status=$1 WHERE id=$2 AND role=$3', [status, req.params.id, 'driver']);
  res.json({ ok: true, status });
});

/* =========================================================================
   الإدارة
   ========================================================================= */
app.post('/v1/admin/dispatch', auth, requireRole('admin'), async (req, res) => {
  const { orderId, driverId } = req.body;
  if (!orderId) return res.status(400).json({ error: 'رقم الطلب مطلوب' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const oRes = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!oRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }
    const order = oRes.rows[0];
    if (driverId) {
      await client.query(
        `UPDATE orders SET driver_id=$1, dispatch_status='accepted', accepted_at=NOW() WHERE id=$2`,
        [driverId, orderId]
      );
      await client.query(
        `UPDATE order_offers SET status='expired', responded_at=NOW() WHERE order_id=$1 AND status='offered'`,
        [orderId]
      );
      await client.query("UPDATE users SET availability_status='busy' WHERE id=$1 AND role='driver'", [driverId]);
      await client.query('COMMIT');
      return res.json({ ok: true, assigned: true });
    }
    await client.query(
      "UPDATE orders SET driver_id=NULL, dispatch_status='waiting' WHERE id=$1",
      [orderId]
    );
    const offered = await offerOrderToDrivers(client, orderId, '', []);
    await client.query('COMMIT');
    res.json({ ok: true, assigned: false, offeredTo: offered });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'تعذر تنفيذ الإسناد' });
  } finally {
    client.release();
  }
});

app.get('/v1/admin/reports/delivered', auth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM admin_reports ORDER BY created_at DESC LIMIT 100');
  res.json(rows);
});

app.patch('/v1/admin/reports/read', auth, requireRole('admin'), async (req, res) => {
  await pool.query('UPDATE admin_reports SET is_read=TRUE WHERE is_read=FALSE');
  res.json({ ok: true });
});

app.get('/v1/admin/finance/ledger', auth, requireRole('admin'), async (req, res) => {
  const drivers = await pool.query(
    `SELECT id, name, wallet_type, wallet_number, completed_trips, earned_fees, settled_amount
 FROM users WHERE role='driver'`
  );
  const settlements = await pool.query('SELECT * FROM settlements ORDER BY created_at DESC LIMIT 100');
  res.json({ commissionPct: DEFAULT_COMMISSION, drivers: drivers.rows, settlements: settlements.rows });
});

app.post('/v1/admin/finance/settle', auth, requireRole('admin'), async (req, res) => {
  const { driverId, amount } = req.body;
  const drvRes = await pool.query('SELECT * FROM users WHERE id=$1 AND role=$2', [driverId, 'driver']);
  if (!drvRes.rows.length) return res.status(404).json({ error: 'الكابتن غير موجود' });
  const drv = drvRes.rows[0];
  const settleAmt = Number(amount || 0);
  if (settleAmt <= 0) return res.status(400).json({ error: 'المبلغ غير صحيح' });

  await pool.query('UPDATE users SET settled_amount = settled_amount + $1 WHERE id=$2', [settleAmt, driverId]);
  const sRes = await pool.query(
    'INSERT INTO settlements (driver_id, driver_name, wallet_type, wallet_number, amount) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [drv.id, drv.name, drv.wallet_type, drv.wallet_number, settleAmt]
  );
  res.json({ ok: true, settlement: sRes.rows[0] });
});

/* تحميل بيانات المتاجر الحقيقية — استبدال كامل، تغيير بيانات مش كود */
app.post('/v1/admin/stores/import', auth, requireRole('admin'), async (req, res) => {
  const stores = req.body && Array.isArray(req.body.stores) ? req.body.stores : null;
  if (!stores || !stores.length) return res.status(400).json({ error: 'ابعت مصفوفة stores فيها متجر واحد على الأقل' });
  try {
    const counts = await importStores(stores);
    res.json({ ok: true, stores: counts.stores, items: counts.items, placeholder: stores.filter(s => s && s.placeholder === true).length });
  } catch (e) {
    res.status(500).json({ error: 'تعذر تحميل بيانات المتاجر' });
  }
});

/* حذف بيانات الاختبار المعروفة فقط — للإدارة وحدها */
const TEST_PHONES = ['01000000001', '01000000002'];
const TEST_ORDER_IDS = ['KH-47150', 'KH-54196', 'ER-73237', 'KH-68834'];

app.post('/v1/admin/cleanup-test-data', auth, requireRole('admin'), async (req, res) => {
  const extraPhones = Array.isArray(req.body && req.body.phones) ? req.body.phones : [];
  const extraOrderIds = Array.isArray(req.body && req.body.orderIds) ? req.body.orderIds : [];
  const phones = TEST_PHONES.concat(extraPhones);
  const orderIds = TEST_ORDER_IDS.concat(extraOrderIds);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const usersRes = await client.query(
      'SELECT id FROM users WHERE phone = ANY($1) AND role <> $2',
      [phones, 'admin']
    );
    const ids = usersRes.rows.map((r) => r.id);
    const reports = await client.query(
      'DELETE FROM admin_reports WHERE order_id = ANY($1) OR driver_id = ANY($2)',
      [orderIds, ids]
    );
    const offers = await client.query(
      'DELETE FROM order_offers WHERE order_id = ANY($1) OR driver_id = ANY($2)',
      [orderIds, ids]
    );
    const orders = await client.query(
      'DELETE FROM orders WHERE id = ANY($1) OR customer_id = ANY($2) OR driver_id = ANY($3)',
      [orderIds, ids, ids]
    );
    const ratings = await client.query(
      'DELETE FROM store_ratings WHERE customer_id = ANY($1) OR order_id = ANY($2)',
      [ids, orderIds]
    );
    const settlements = await client.query(
      'DELETE FROM settlements WHERE driver_id = ANY($1)',
      [ids]
    );
    const users = await client.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
    await client.query('COMMIT');
    res.json({
      ok: true,
      deletedOrders: orders.rowCount,
      deletedOffers: offers.rowCount,
      deletedReports: reports.rowCount,
      deletedRatings: ratings.rowCount,
      deletedSettlements: settlements.rowCount,
      deletedUsers: users.rowCount,
      removedPhones: phones,
      removedOrderIds: orderIds
    });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'فشل حذف بيانات الاختبار' });
  } finally {
    client.release();
  }
});

/* إدارة وصلني: /v1/admin/* — كل مسار محمي بدور admin على السيرفر */
app.use('/v1/admin', adminApi.router(pool));

const PORT = process.env.PORT || 3000;
initDB().then(() => {
  app.listen(PORT, () => console.log(`Wasalni Kharga API running on port ${PORT}`));
}).catch(err => {
  console.error('DB Init Failed:', err);
  process.exit(1);
});
