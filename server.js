require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
 connectionString: process.env.DATABASE_URL,
 ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
 ? false
 : { rejectUnauthorized: false }
});

const JWT_SECRET = process.env.JWT_SECRET || 'change_this_secret_in_render';
const DEFAULT_COMMISSION = Number(process.env.APP_COMMISSION_PCT || 20);
const MIN_DELIVERY_FEE = Number(process.env.MIN_DELIVERY_FEE || 25);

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

 // تنضيف بيانات التحقق من الإصدار 2 (بيتنفذ على كل تشغيل، آمن لو اتكرر)
 try {
 const r1 = await pool.query("DELETE FROM admin_reports WHERE order_id = 'KH-68834'");
 const r2 = await pool.query("DELETE FROM orders WHERE id = 'KH-68834'");
 const r3 = await pool.query("DELETE FROM users WHERE phone IN ('01000000001','01000000002') AND role <> 'admin'");
 const c1 = await pool.query("SELECT count(*)::int AS n FROM orders WHERE id = 'KH-68834'");
 const c2 = await pool.query("SELECT count(*)::int AS n FROM users WHERE phone IN ('01000000001','01000000002')");
 console.log('v2-testdata-cleanup', JSON.stringify({ reportsDeleted: r1.rowCount, ordersDeleted: r2.rowCount, usersDeleted: r3.rowCount, ordersLeft: c1.rows[0].n, usersLeft: c2.rows[0].n }));
 } catch (e) {
 console.error('v2-testdata-cleanup failed', e.message);
 }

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
 `);

 if (process.env.ADMIN_PHONE && process.env.ADMIN_PASSWORD) {
 const exists = await pool.query('SELECT id FROM users WHERE phone=$1', [process.env.ADMIN_PHONE]);
 if (!exists.rows.length) {
 const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
 await pool.query(
 'INSERT INTO users (role, name, phone, password_hash) VALUES ($1,$2,$3,$4)',
 ['admin', 'إدارة وصلني الخارجة', process.env.ADMIN_PHONE, hash]
 );
 }
 }
}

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

app.get('/v1/health', (req, res) => res.json({ ok: true, service: 'wasalni-kharga-api' }));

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
 const { phone, password } = req.body;
 if (!phone || !password) return res.status(400).json({ error: 'أدخل رقم الهاتف وكلمة المرور' });

 const { rows } = await pool.query('SELECT * FROM users WHERE phone=$1', [phone.trim()]);
 if (!rows.length) return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });

 const user = rows[0];
 const ok = await bcrypt.compare(password, user.password_hash);
 if (!ok) return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });

 delete user.password_hash;
 res.json({ token: signUser(user), user });
});

async function findFreeDriver(preferredDistrictId) {
 const { rows } = await pool.query(
 `SELECT id, name, phone, vehicle, wallet_type, wallet_number
 FROM users
 WHERE role='driver' AND availability_status='available'
 ORDER BY (preferred_district = $1) DESC, completed_trips ASC
 LIMIT 1`,
 [preferredDistrictId]
 );
 return rows[0] || null;
}

function parseMoney(value) {
 if (value === undefined || value === null || value === '') return 0;
 const n = Number(value);
 return Number.isFinite(n) ? n : NaN;
}

async function createAndDispatch(req, res, type) {
 const {
 storeName, fromDistrictId, toDistrictId, items,
 subtotal, deliveryFee, discount, paymentMethod, receiverPhone, notes, dropoff
 } = req.body;

 // موقع العميل على الخريطة (اختياري، ما بيأثرش على أي طلب قديم)
 const dropLatNum = dropoff && Number.isFinite(Number(dropoff.lat)) ? Number(dropoff.lat) : null;
 const dropLngNum = dropoff && Number.isFinite(Number(dropoff.lng)) ? Number(dropoff.lng) : null;
 const dropLat = (dropLatNum !== null && Math.abs(dropLatNum) <= 90) ? dropLatNum : null;
 const dropLng = (dropLngNum !== null && Math.abs(dropLngNum) <= 180) ? dropLngNum : null;

 // المبالغ تُحسب على السيرفر فقط، ولا يُعتمد على أي total قادم من التطبيق
 const subtotalNum = parseMoney(subtotal);
 const deliveryNum = parseMoney(deliveryFee);
 const discountNum = parseMoney(discount);
 if (!Number.isFinite(subtotalNum) || subtotalNum < 0 ||
 !Number.isFinite(deliveryNum) || deliveryNum < 0 ||
 !Number.isFinite(discountNum) || discountNum < 0) {
 return res.status(400).json({ error: 'قيم المبالغ غير صحيحة' });
 }
 const minFee = Number.isFinite(MIN_DELIVERY_FEE) && MIN_DELIVERY_FEE > 0 ? MIN_DELIVERY_FEE : 25;
 const safeFee = Math.max(deliveryNum, minFee);
 const safeTotal = Math.max(0, Math.round((subtotalNum + safeFee - discountNum) * 100) / 100);

 const prefix = type === 'errand' ? 'ER-' : 'KH-';
 const orderId = prefix + Math.floor(10000 + Math.random() * 89999);
 const driver = await findFreeDriver(fromDistrictId);

 const client = await pool.connect();
 try {
 await client.query('BEGIN');
 const { rows } = await client.query(
 `INSERT INTO orders (
 id, type, customer_id, driver_id, store_name, from_district_id, to_district_id,
 items_json, subtotal, delivery_fee, discount, total, payment_method, receiver_phone, notes,
 dropoff_lat, dropoff_lng
 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
 RETURNING *`,
 [
 orderId, type, req.user.id, driver ? driver.id : null,
 storeName || 'مشوار خاص / طرد سريع', fromDistrictId, toDistrictId,
 JSON.stringify(items || []), subtotalNum, safeFee,
 discountNum, safeTotal, paymentMethod || 'cash',
 receiverPhone || null, notes || null,
 dropLat, dropLng
 ]
 );

 if (driver) {
 await client.query("UPDATE users SET availability_status='busy' WHERE id=$1", [driver.id]);
 }
 await client.query('COMMIT');
 res.status(201).json({ order: rows[0], assignedDriver: driver });
 } catch (e) {
 await client.query('ROLLBACK');
 res.status(500).json({ error: 'تعذر تسجيل الطلب' });
 } finally {
 client.release();
 }
}

app.post('/v1/orders', auth, (req, res) => createAndDispatch(req, res, 'store'));
app.post('/v1/errands', auth, (req, res) => createAndDispatch(req, res, 'errand'));

app.get('/v1/orders', auth, async (req, res) => {
 if (req.user.role === 'admin') {
 const { rows } = await pool.query(
 `SELECT o.*, d.name AS driver_name, d.phone AS driver_phone, d.vehicle AS driver_vehicle
 FROM orders o LEFT JOIN users d ON o.driver_id = d.id ORDER BY o.created_at DESC`
 );
 return res.json(rows);
 }
 const col = req.user.role === 'driver' ? 'driver_id' : 'customer_id';
 const { rows } = await pool.query(`SELECT * FROM orders WHERE ${col}=$1 ORDER BY created_at DESC`, [req.user.id]);
 res.json(rows);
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
 res.json(order);
});

// الكابتن بيبعت موقعه الحالي على الطلب، والعميل بيقراه من /orders/:id/track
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

 await client.query('UPDATE orders SET status_step=$1 WHERE id=$2', [nextStep, order.id]);

 let report = null;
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
 'SELECT COUNT(*)::int AS cnt FROM orders WHERE driver_id=$1 AND id<>$2 AND status_step<3',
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

app.get('/v1/drivers', auth, requireRole('admin'), async (req, res) => {
 const { rows } = await pool.query(
 `SELECT id, name, phone, wallet_type, wallet_number, always_available, vehicle,
 preferred_district, availability_status, completed_trips, earned_fees, settled_amount
 FROM users WHERE role='driver' ORDER BY availability_status='available' DESC, id DESC`
 );
 res.json(rows);
});

app.get('/v1/drivers/available', auth, async (req, res) => {
 const district = String(req.query.district || '').trim();
 // كل كباتن الخارجة المتاحين: الأقرب لحي الطلب الأول، وبعدهم أي كابتن متاح في المدينة
 const { rows } = await pool.query(
 `SELECT id, name, vehicle, preferred_district, completed_trips
 FROM users WHERE role='driver' AND availability_status='available'
 ORDER BY (CASE WHEN $1 <> '' AND preferred_district = $1 THEN 0 ELSE 1 END) ASC,
 completed_trips DESC, id ASC`,
 [district]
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

app.post('/v1/admin/dispatch', auth, requireRole('admin'), async (req, res) => {
 const { orderId, driverId } = req.body;
 await pool.query('UPDATE orders SET driver_id=$1 WHERE id=$2', [driverId || null, orderId]);
 if (driverId) {
 await pool.query("UPDATE users SET availability_status='busy' WHERE id=$1 AND role='driver'", [driverId]);
 }
 res.json({ ok: true });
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

// حذف بيانات الاختبار المعروفة فقط — للإدارة وحدها
const TEST_PHONES = ['01000000001', '01000000002'];
const TEST_ORDER_IDS = ['KH-47150', 'KH-54196', 'ER-73237'];

app.post('/v1/admin/cleanup-test-data', auth, requireRole('admin'), async (req, res) => {
 const client = await pool.connect();
 try {
 await client.query('BEGIN');
 const usersRes = await client.query(
 'SELECT id FROM users WHERE phone = ANY($1) AND role <> $2',
 [TEST_PHONES, 'admin']
 );
 const ids = usersRes.rows.map((r) => r.id);
 const reports = await client.query(
 'DELETE FROM admin_reports WHERE order_id = ANY($1) OR driver_id = ANY($2)',
 [TEST_ORDER_IDS, ids]
 );
 const orders = await client.query(
 'DELETE FROM orders WHERE id = ANY($1) OR customer_id = ANY($2) OR driver_id = ANY($3)',
 [TEST_ORDER_IDS, ids, ids]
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
 deletedReports: reports.rowCount,
 deletedSettlements: settlements.rowCount,
 deletedUsers: users.rowCount,
 removedPhones: TEST_PHONES,
 removedOrderIds: TEST_ORDER_IDS
 });
 } catch (e) {
 await client.query('ROLLBACK');
 res.status(500).json({ error: 'فشل حذف بيانات الاختبار' });
 } finally {
 client.release();
 }
});

app.post('/v1/coupons/validate', auth, (req, res) => {
 const code = String(req.body.code || '').toUpperCase();
 const subtotal = Number(req.body.subtotal || 0);
 if (code === 'KHARGA15') return res.json({ valid: true, type: 'delivery_pct', value: 100 });
 if (code === 'WAHA20' && subtotal >= 100) return res.json({ valid: true, type: 'flat', value: 20 });
 res.status(400).json({ valid: false, error: 'كود الخصم غير صالح' });
});

const PORT = process.env.PORT || 3000;
initDB().then(() => {
 app.listen(PORT, () => console.log(`Wasalni Kharga API running on port ${PORT}`));
}).catch(err => {
 console.error('DB Init Failed:', err);
 process.exit(1);
});
