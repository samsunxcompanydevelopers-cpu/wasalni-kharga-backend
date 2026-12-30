'use strict';
/* =========================================================================
   إدارة وصلني — واجهة برمجة قسم الإدارة (app admin API)
   كل مسار هنا محمي بدور admin على السيرفر نفسه، مش في التطبيق.
   ========================================================================= */
const express = require('express');
const jwt = require('jsonwebtoken');

const RATE_KEYS = ['commission_mode', 'commission_value', 'commission_base'];
const ALL_KEYS = RATE_KEYS.concat(['commission_payer', 'payouts_enabled', 'min_delivery_fee', 'max_delivery_fee']);

const SETTING_DEFAULTS = {
  // 5 جنيه على كل 30 جنيه من قيمة الطلب (نسبة 16.67% من قيمة الطلب)
  commission_mode: 'per_amount',
  commission_value: '5',
  commission_base: '30',
  // العمولة بتتخصم من رسم التوصيل: صاحب التطبيق أكد كده
  commission_payer: 'driver',
  // التحويلات مقفولة لحد ما صاحب التطبيق يوافق على طريقة التحويل
  payouts_enabled: 'false',
  min_delivery_fee: '30',
  max_delivery_fee: '30'
};

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function jwtSecret() {
  return process.env.JWT_SECRET || 'change_this_secret_in_render';
}

async function initSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS app_settings_history (
      id SERIAL PRIMARY KEY,
      key TEXT NOT NULL,
      value TEXT,
      changed_by INT,
      effective_from TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS app_settings_history_key_idx ON app_settings_history(key, effective_from);
    CREATE TABLE IF NOT EXISTS audit_log (
      id SERIAL PRIMARY KEY,
      admin_id INT,
      admin_name TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      details JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS settlement_trips (
      settlement_id INT NOT NULL,
      order_id TEXT NOT NULL,
      PRIMARY KEY (settlement_id, order_id)
    );
    ALTER TABLE admin_reports ADD COLUMN IF NOT EXISTS payout_id INT;
    ALTER TABLE settlements ADD COLUMN IF NOT EXISTS method TEXT;
    ALTER TABLE settlements ADD COLUMN IF NOT EXISTS note TEXT;
  `);
  for (const key of ALL_KEYS) {
    await pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [key, SETTING_DEFAULTS[key]]
    );
  }
  // ترقية: الحد الأدنى لرسم التوصيل كان 25 وبقى 30 — بنغيّر القيمة القديمة بس
  await pool.query("UPDATE app_settings SET value='30', updated_at=NOW() WHERE key='min_delivery_fee' AND value='25'");
  // نسجّل البداية في التاريخ مرة واحدة، عشان أي رحلة قديمة تلاقي نسبة تحسبها
  const hist = await pool.query('SELECT COUNT(*)::int AS cnt FROM app_settings_history');
  if (hist.rows[0].cnt === 0) {
    const cur = await settingsMap(pool);
    for (const key of RATE_KEYS) {
      await pool.query(
        'INSERT INTO app_settings_history (key, value, effective_from) VALUES ($1, $2, NOW())',
        [key, cur[key]]
      );
    }
  }
}

async function settingsMap(pool) {
  const { rows } = await pool.query('SELECT key, value FROM app_settings');
  const out = Object.assign({}, SETTING_DEFAULTS);
  rows.forEach(r => { out[r.key] = r.value; });
  return out;
}

/* العمولة بتتحسب على رسم التوصيل (مش على قيمة الطلب) */
function commissionFor(deliveryFee, rate) {
  const v = Number(deliveryFee) || 0;
  const value = Number(rate.value) || 0;
  if (rate.mode === 'percent') return round2((v * value) / 100);
  if (rate.mode === 'fixed') return round2(value);
  if (rate.mode === 'per_amount') {
    const base = Number(rate.base) || 0;
    return base > 0 ? round2((v * value) / base) : 0;
  }
  return 0;
}

function rateLabel(rate) {
  if (rate.mode === 'percent') return rate.value + '% من رسم التوصيل';
  if (rate.mode === 'fixed') return rate.value + ' ج.م لكل رحلة';
  return rate.value + ' ج.م لكل ' + rate.base + ' ج.م من رسم التوصيل';
}

async function loadRateHistory(pool) {
  const { rows } = await pool.query(
    `SELECT key, value, effective_from FROM app_settings_history
     WHERE key = ANY($1) ORDER BY effective_from ASC, id ASC`,
    [RATE_KEYS]
  );
  return rows;
}

/* النسبة اللي كانت سارية وقت الرحلة — تغيير النسبة بعد كده مبيغيّرش حساب قديم */
function rateAt(history, current, ts) {
  const when = new Date(ts).getTime();
  const picked = {};
  for (const row of history) {
    if (new Date(row.effective_from).getTime() <= when) picked[row.key] = row.value;
  }
  return {
    mode: picked.commission_mode || current.mode,
    value: Number(picked.commission_value !== undefined ? picked.commission_value : current.value),
    base: Number(picked.commission_base !== undefined ? picked.commission_base : current.base)
  };
}

function rangeFromQuery(q) {
  const now = new Date();
  let to = q.to ? new Date(q.to) : now;
  if (isNaN(to.getTime())) to = now;
  let from;
  if (q.from) {
    from = new Date(q.from);
    if (isNaN(from.getTime())) from = null;
  }
  if (!from) {
    const days = Number(q.days) > 0 ? Number(q.days) : 30;
    from = new Date(to.getTime() - days * 24 * 3600 * 1000);
  }
  return { from, to };
}

function router(pool) {
  const r = express.Router();

  const auth = (req, res, next) => {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'يجب تسجيل الدخول أولاً' });
    try {
      req.user = jwt.verify(token, jwtSecret());
      next();
    } catch (e) {
      res.status(401).json({ error: 'انتهت صلاحية الجلسة' });
    }
  };
  const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'القسم ده للإدارة فقط' });
    }
    next();
  };

  async function audit(req, action, targetType, targetId, details) {
    try {
      await pool.query(
        `INSERT INTO audit_log (admin_id, admin_name, action, target_type, target_id, details)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [req.user.id, req.user.name || '', action, targetType || null,
          targetId === undefined || targetId === null ? null : String(targetId),
          JSON.stringify(details || {})]
      );
    } catch (e) {
      console.error('audit failed:', e.message);
    }
  }

  r.use(auth, requireAdmin);

  /* ------------------------------ لوحة الأرقام ------------------------------ */
  r.get('/summary', async (req, res) => {
    try {
      const { from, to } = rangeFromQuery(req.query);
      const settings = await settingsMap(pool);
      const history = await loadRateHistory(pool);
      const currentRate = {
        mode: settings.commission_mode,
        value: Number(settings.commission_value),
        base: Number(settings.commission_base)
      };

      const ordersAgg = await pool.query(
        `SELECT
           COUNT(*)::int AS orders,
           COUNT(*) FILTER (WHERE order_state = 'completed')::int AS completed,
           COUNT(*) FILTER (WHERE order_state = 'active')::int AS active,
           COUNT(*) FILTER (WHERE order_state = 'cancelled')::int AS cancelled,
           COALESCE(SUM(total) FILTER (WHERE order_state = 'completed'), 0) AS completed_value,
           COALESCE(SUM(delivery_fee) FILTER (WHERE order_state = 'completed'), 0) AS completed_fees
         FROM orders WHERE created_at >= $1 AND created_at <= $2`,
        [from, to]
      );

      const tripRows = await pool.query(
        `SELECT r.id, r.order_id, r.driver_id, r.driver_name, r.delivery_fee, r.created_at,
                o.total AS order_value, o.subtotal, o.store_name, o.order_state
         FROM admin_reports r LEFT JOIN orders o ON o.id = r.order_id
         WHERE r.created_at >= $1 AND r.created_at <= $2
         ORDER BY r.created_at DESC LIMIT 5000`,
        [from, to]
      );

      let commission = 0;
      let tripFees = 0;
      let tripValue = 0;
      let driverShare = 0;
      const perDay = {};
      for (const t of tripRows.rows) {
        const rate = rateAt(history, currentRate, t.created_at);
        const value = Number(t.order_value || 0);
        const fee = Number(t.delivery_fee || 0);
        const cut = commissionFor(fee, rate);
        const share = round2(Math.max(0, fee - cut));
        commission += cut;
        driverShare += share;
        tripFees += fee;
        tripValue += value;
        const day = new Date(t.created_at).toISOString().slice(0, 10);
        if (!perDay[day]) perDay[day] = { day, trips: 0, value: 0, fees: 0, commission: 0, driver_share: 0 };
        perDay[day].trips += 1;
        perDay[day].value = round2(perDay[day].value + value);
        perDay[day].fees = round2(perDay[day].fees + fee);
        perDay[day].commission = round2(perDay[day].commission + cut);
        perDay[day].driver_share = round2(perDay[day].driver_share + share);
      }

      const payoutsAgg = await pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS paid, COUNT(*)::int AS count
         FROM settlements WHERE created_at >= $1 AND created_at <= $2`,
        [from, to]
      );

      const captains = await pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE availability_status = 'available')::int AS available
         FROM users WHERE role = 'driver'`
      );
      const stores = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE is_placeholder = FALSE)::int AS real_stores,
                COUNT(*) FILTER (WHERE is_placeholder = FALSE AND is_open = TRUE)::int AS open_stores
         FROM stores`
      );

      res.json({
        range: { from, to },
        rate: { mode: currentRate.mode, value: currentRate.value, base: currentRate.base, label: rateLabel(currentRate) },
        payer: { value: settings.commission_payer, confirmed: true, note: 'بتتخصم من رسم التوصيل' },
        limits: { min: Number(settings.min_delivery_fee), max: Number(settings.max_delivery_fee) },
        payouts_enabled: settings.payouts_enabled === 'true',
        orders: ordersAgg.rows[0],
        trips: {
          count: tripRows.rows.length,
          order_value: round2(tripValue),
          delivery_fees: round2(tripFees),
          commission: round2(commission),
          driver_share: round2(driverShare)
        },
        payouts: { amount: Number(payoutsAgg.rows[0].paid), count: payoutsAgg.rows[0].count },
        captains: captains.rows[0],
        stores: stores.rows[0],
        per_day: Object.values(perDay).sort((a, b) => (a.day < b.day ? 1 : -1))
      });
    } catch (e) {
      console.error('summary failed:', e.message);
      res.status(500).json({ error: 'تعذر تحميل ملخص الإدارة' });
    }
  });

  /* ------------------------------ الرحلات والحساب ------------------------------ */
  r.get('/trips', async (req, res) => {
    try {
      const { from, to } = rangeFromQuery(req.query);
      const settings = await settingsMap(pool);
      const history = await loadRateHistory(pool);
      const currentRate = {
        mode: settings.commission_mode,
        value: Number(settings.commission_value),
        base: Number(settings.commission_base)
      };
      const params = [from, to];
      let where = 'r.created_at >= $1 AND r.created_at <= $2';
      if (req.query.captainId) {
        params.push(Number(req.query.captainId));
        where += ' AND r.driver_id = $' + params.length;
      }
      if (req.query.storeId) {
        params.push(String(req.query.storeId));
        where += ' AND o.store_id = $' + params.length;
      }
      const limit = Math.min(Number(req.query.limit) || 300, 1000);
      const { rows } = await pool.query(
        `SELECT r.id, r.order_id, r.driver_id, r.driver_name, r.wallet_type, r.wallet_number,
                r.delivery_fee, r.payout_id, r.created_at,
                o.store_id, o.store_name, o.subtotal, o.total AS order_value, o.discount,
                o.order_state, o.payment_method, o.items_json
         FROM admin_reports r LEFT JOIN orders o ON o.id = r.order_id
         WHERE ${where}
         ORDER BY r.created_at DESC LIMIT ${limit}`,
        params
      );
      let totals = { trips: 0, order_value: 0, delivery_fees: 0, commission: 0, driver_share: 0 };
      const trips = rows.map(t => {
        const rate = rateAt(history, currentRate, t.created_at);
        const value = Number(t.order_value || 0);
        const fee = Number(t.delivery_fee || 0);
        const cut = commissionFor(fee, rate);
        const share = round2(Math.max(0, fee - cut));
        totals.trips += 1;
        totals.order_value = round2(totals.order_value + value);
        totals.delivery_fees = round2(totals.delivery_fees + fee);
        totals.commission = round2(totals.commission + cut);
        totals.driver_share = round2(totals.driver_share + share);
        return {
          id: t.id,
          order_id: t.order_id,
          captain_id: t.driver_id,
          captain_name: t.driver_name,
          wallet_type: t.wallet_type,
          wallet_number: t.wallet_number,
          store_id: t.store_id,
          store_name: t.store_name,
          order_value: value,
          delivery_fee: fee,
          rate: { mode: rate.mode, value: rate.value, base: rate.base, label: rateLabel(rate) },
          commission: cut,
          driver_share: share,
          paid_out: t.payout_id !== null && t.payout_id !== undefined,
          completed_at: t.created_at,
          payment_method: t.payment_method
        };
      });
      res.json({
        range: { from, to },
        rate: { mode: currentRate.mode, value: currentRate.value, base: currentRate.base, label: rateLabel(currentRate) },
        payer: { value: settings.commission_payer, confirmed: true, note: 'بتتخصم من رسم التوصيل' },
        limits: { min: Number(settings.min_delivery_fee), max: Number(settings.max_delivery_fee) },
        totals,
        trips
      });
    } catch (e) {
      console.error('trips failed:', e.message);
      res.status(500).json({ error: 'تعذر تحميل الرحلات' });
    }
  });

  /* ------------------------------ الكباتن ------------------------------ */
  r.get('/captains', async (req, res) => {
    try {
      const settings = await settingsMap(pool);
      const history = await loadRateHistory(pool);
      const currentRate = {
        mode: settings.commission_mode,
        value: Number(settings.commission_value),
        base: Number(settings.commission_base)
      };
      const drivers = await pool.query(
        `SELECT id, name, phone, vehicle, preferred_district, availability_status,
                completed_trips, earned_fees, settled_amount, wallet_type, wallet_number, created_at
         FROM users WHERE role = 'driver' ORDER BY id DESC`
      );
      const reports = await pool.query(
        `SELECT r.driver_id, r.delivery_fee, r.created_at, r.payout_id, o.total AS order_value
         FROM admin_reports r LEFT JOIN orders o ON o.id = r.order_id`
      );
      const byDriver = {};
      for (const row of reports.rows) {
        const d = byDriver[row.driver_id] || (byDriver[row.driver_id] = { trips: 0, fees: 0, value: 0, commission: 0, share: 0, due: 0 });
        const rate = rateAt(history, currentRate, row.created_at);
        const fee = Number(row.delivery_fee || 0);
        const cut = commissionFor(fee, rate);
        const share = round2(Math.max(0, fee - cut));
        d.trips += 1;
        d.fees = round2(d.fees + fee);
        d.value = round2(d.value + Number(row.order_value || 0));
        d.commission = round2(d.commission + cut);
        d.share = round2(d.share + share);
        if (row.payout_id === null || row.payout_id === undefined) d.due = round2(d.due + share);
      }
      res.json({
        rate: { mode: currentRate.mode, value: currentRate.value, base: currentRate.base, label: rateLabel(currentRate) },
        payer: { value: settings.commission_payer, confirmed: true, note: 'بتتخصم من رسم التوصيل' },
        limits: { min: Number(settings.min_delivery_fee), max: Number(settings.max_delivery_fee) },
        payouts_enabled: settings.payouts_enabled === 'true',
        captains: drivers.rows.map(d => {
          const m = byDriver[d.id] || { trips: 0, fees: 0, value: 0, commission: 0, share: 0, due: 0 };
          return {
            id: d.id,
            name: d.name,
            phone: d.phone,
            vehicle: d.vehicle,
            district: d.preferred_district,
            status: d.availability_status,
            completed_trips: d.completed_trips,
            earned_fees: Number(d.earned_fees || 0),
            settled_amount: Number(d.settled_amount || 0),
            wallet_type: d.wallet_type,
            wallet_number: d.wallet_number,
            trips_in_ledger: m.trips,
            trip_value: m.value,
            trip_fees: m.fees,
            commission_on_trips: m.commission,
            driver_share: m.share,
            due: m.due
          };
        })
      });
    } catch (e) {
      console.error('captains failed:', e.message);
      res.status(500).json({ error: 'تعذر تحميل الكباتن' });
    }
  });

  /* ------------------------------ سجل الفلوس والأحداث ------------------------------ */
  r.get('/money-events', async (req, res) => {
    try {
      const params = [];
      let where = '1=1';
      if (req.query.orderId) { params.push(String(req.query.orderId)); where += ' AND order_id = $' + params.length; }
      if (req.query.from) {
        const from = new Date(req.query.from);
        if (!isNaN(from.getTime())) { params.push(from); where += ' AND created_at >= $' + params.length; }
      }
      const limit = Math.min(Number(req.query.limit) || 200, 500);
      const { rows } = await pool.query(
        `SELECT id, order_id, event, amount, currency, actor_role, actor_id, detail, created_at
         FROM money_events WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
        params
      );
      const totals = {};
      for (const row of rows) {
        const key = row.event;
        totals[key] = round2((totals[key] || 0) + Number(row.amount || 0));
      }
      res.json({ events: rows, totals });
    } catch (e) {
      console.error('money events failed:', e.message);
      res.status(500).json({ error: 'تعذر تحميل سجل الفلوس' });
    }
  });

  r.get('/order-events', async (req, res) => {
    try {
      const params = [];
      let where = '1=1';
      if (req.query.orderId) { params.push(String(req.query.orderId)); where += ' AND order_id = $' + params.length; }
      if (req.query.from) {
        const from = new Date(req.query.from);
        if (!isNaN(from.getTime())) { params.push(from); where += ' AND created_at >= $' + params.length; }
      }
      const limit = Math.min(Number(req.query.limit) || 200, 500);
      const { rows } = await pool.query(
        `SELECT id, order_id, event, actor_role, actor_id, from_state, to_state, note, created_at
         FROM order_events WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
        params
      );
      res.json({ events: rows });
    } catch (e) {
      console.error('order events failed:', e.message);
      res.status(500).json({ error: 'تعذر تحميل سجل الأحداث' });
    }
  });

  /* ------------------------------ العملاء ------------------------------ */
  r.get('/customers', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT u.id, u.name, u.phone, u.district_id, u.created_at,
                (SELECT COUNT(*)::int FROM orders o WHERE o.customer_id = u.id) AS orders,
                (SELECT MAX(o.created_at) FROM orders o WHERE o.customer_id = u.id) AS last_order
         FROM users u WHERE u.role = 'customer' ORDER BY u.id DESC LIMIT 300`
      );
      res.json({ customers: rows });
    } catch (e) {
      console.error('customers failed:', e.message);
      res.status(500).json({ error: 'تعذر تحميل العملاء' });
    }
  });

  /* ------------------------------ الإعدادات ------------------------------ */
  r.get('/settings', async (req, res) => {
    const s = await settingsMap(pool);
    const rate = { mode: s.commission_mode, value: Number(s.commission_value), base: Number(s.commission_base) };
    res.json({
      commission_mode: s.commission_mode,
      commission_value: Number(s.commission_value),
      commission_base: Number(s.commission_base),
      commission_payer: s.commission_payer,
      payer_confirmed: true,
      payouts_enabled: s.payouts_enabled === 'true',
      min_delivery_fee: Number(s.min_delivery_fee),
      max_delivery_fee: Number(s.max_delivery_fee),
      rate_label: rateLabel(rate)
    });
  });

  r.put('/settings', async (req, res) => {
    try {
      const body = req.body || {};
      const current = await settingsMap(pool);
      const next = {};
      if (body.commission_mode !== undefined) {
        if (!['per_amount', 'percent', 'fixed'].includes(body.commission_mode)) {
          return res.status(400).json({ error: 'طريقة الحساب غير صحيحة' });
        }
        next.commission_mode = body.commission_mode;
      }
      if (body.commission_value !== undefined) {
        const v = Number(body.commission_value);
        if (!Number.isFinite(v) || v < 0 || v > 100000) return res.status(400).json({ error: 'قيمة النسبة غير صحيحة' });
        next.commission_value = String(v);
      }
      if (body.commission_base !== undefined) {
        const v = Number(body.commission_base);
        if (!Number.isFinite(v) || v <= 0) return res.status(400).json({ error: 'المبلغ الأساسي لازم يكون أكبر من صفر' });
        next.commission_base = String(v);
      }
      if (body.commission_payer !== undefined) {
        if (!['driver', 'store', 'customer'].includes(body.commission_payer)) {
          return res.status(400).json({ error: 'جهة دفع العمولة غير صحيحة' });
        }
        next.commission_payer = body.commission_payer;
      }
      if (body.min_delivery_fee !== undefined || body.max_delivery_fee !== undefined) {
        const lo = Number(body.min_delivery_fee !== undefined ? body.min_delivery_fee : current.min_delivery_fee);
        const hi = Number(body.max_delivery_fee !== undefined ? body.max_delivery_fee : current.max_delivery_fee);
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < 0 || hi < lo) {
          return res.status(400).json({ error: 'حدود رسم التوصيل غير صحيحة' });
        }
        next.min_delivery_fee = String(lo);
        next.max_delivery_fee = String(hi);
      }
      // تفعيل التحويلات مش من التطبيق: محتاج موافقة صاحب التطبيق على طريقة التحويل
      if (body.payouts_enabled !== undefined && Boolean(body.payouts_enabled) !== (current.payouts_enabled === 'true')) {
        return res.status(409).json({ error: 'تفعيل التحويلات محتاج موافقة صاحب التطبيق على طريقة التحويل' });
      }

      const changed = {};
      for (const [key, value] of Object.entries(next)) {
        if (current[key] === value) continue;
        changed[key] = { from: current[key], to: value };
        await pool.query(
          'UPDATE app_settings SET value=$1, updated_at=NOW() WHERE key=$2',
          [value, key]
        );
        if (RATE_KEYS.includes(key)) {
          await pool.query(
            'INSERT INTO app_settings_history (key, value, changed_by) VALUES ($1,$2,$3)',
            [key, value, req.user.id]
          );
        }
      }
      if (Object.keys(changed).length) await audit(req, 'settings.update', 'settings', 'commission', changed);
      const s = await settingsMap(pool);
      const rate = { mode: s.commission_mode, value: Number(s.commission_value), base: Number(s.commission_base) };
      res.json({
        ok: true,
        changed,
        commission_mode: s.commission_mode,
        commission_value: Number(s.commission_value),
        commission_base: Number(s.commission_base),
        commission_payer: s.commission_payer,
        payouts_enabled: s.payouts_enabled === 'true',
        rate_label: rateLabel(rate)
      });
    } catch (e) {
      console.error('settings update failed:', e.message);
      res.status(500).json({ error: 'تعذر حفظ الإعدادات' });
    }
  });

  /* ------------------------------ المتاجر ------------------------------ */
  r.patch('/stores/:id', async (req, res) => {
    try {
      const id = String(req.params.id);
      const body = req.body || {};
      const fields = [];
      const params = [];
      const push = (col, value) => { params.push(value); fields.push(col + ' = $' + params.length); };

      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name) return res.status(400).json({ error: 'اسم المتجر مطلوب' });
        push('name', name);
      }
      if (body.is_open !== undefined) push('is_open', body.is_open === true);
      if (body.is_featured !== undefined) push('is_featured', body.is_featured === true);
      if (body.badge !== undefined) push('badge', body.badge === null ? null : String(body.badge));
      if (body.category !== undefined) push('category', String(body.category));
      if (body.eta !== undefined) push('eta', String(body.eta));
      if (body.eta_min !== undefined) {
        const v = Number(body.eta_min);
        if (!Number.isFinite(v) || v < 0) return res.status(400).json({ error: 'وقت التحضير غير صحيح' });
        push('eta_min', v);
      }
      for (const col of ['fee', 'fee_min', 'fee_max']) {
        if (body[col] !== undefined && body[col] !== null && body[col] !== '') {
          const v = Number(body[col]);
          if (!Number.isFinite(v) || v < 0) return res.status(400).json({ error: 'رسم التوصيل غير صحيح' });
          push(col, v);
        } else if (body[col] === null || body[col] === '') {
          push(col, null);
        }
      }
      if (!fields.length) return res.status(400).json({ error: 'مفيش حاجة اتغيرت' });

      const exists = await pool.query('SELECT id, name FROM stores WHERE id=$1', [id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'المتجر غير موجود' });

      params.push(id);
      const { rows } = await pool.query(
        `UPDATE stores SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`,
        params
      );
      await audit(req, 'store.update', 'store', id, { changed: Object.keys(body) });
      res.json({ ok: true, store: rows[0] });
    } catch (e) {
      console.error('store patch failed:', e.message);
      res.status(500).json({ error: 'تعذر تعديل المتجر' });
    }
  });

  r.post('/stores', async (req, res) => {
    try {
      const b = req.body || {};
      const id = String(b.id || '').trim();
      const name = String(b.name || '').trim();
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/i.test(id)) return res.status(400).json({ error: 'معرّف المتجر لازم يكون حروف وأرقام إنجليزية' });
      if (!name) return res.status(400).json({ error: 'اسم المتجر مطلوب' });
      const dup = await pool.query('SELECT id FROM stores WHERE id=$1', [id]);
      if (dup.rows.length) return res.status(409).json({ error: 'فيه متجر بنفس المعرّف' });
      const fee = b.fee === undefined || b.fee === null || b.fee === '' ? null : Number(b.fee);
      if (fee !== null && (!Number.isFinite(fee) || fee < 0)) return res.status(400).json({ error: 'رسم التوصيل غير صحيح' });
      const { rows } = await pool.query(
        `INSERT INTO stores (id, name, category, district_id, image_url, address_text, phones, fee, fee_min, fee_max,
                             eta, eta_min, is_open, is_featured, badge, is_placeholder, sort_order, updated_at)
         VALUES ($1,$2,$3,'',NULL,$4,'[]'::jsonb,$5,$6,$7,$8,$9,TRUE,FALSE,NULL,FALSE,999,NOW()) RETURNING *`,
        [id, name, b.category ? String(b.category) : 'food', b.address_text ? String(b.address_text) : null,
          fee, b.fee_min === undefined || b.fee_min === null ? null : Number(b.fee_min),
          b.fee_max === undefined || b.fee_max === null ? null : Number(b.fee_max),
          b.eta ? String(b.eta) : '', Number(b.eta_min) || 0]
      );
      await audit(req, 'store.create', 'store', id, { name });
      res.status(201).json({ ok: true, store: rows[0] });
    } catch (e) {
      console.error('store create failed:', e.message);
      res.status(500).json({ error: 'تعذر إضافة المتجر' });
    }
  });

  r.patch('/stores/:id/items/:itemId', async (req, res) => {
    try {
      const { id, itemId } = req.params;
      const body = req.body || {};
      const fields = [];
      const params = [];
      const push = (col, value) => { params.push(value); fields.push(col + ' = $' + params.length); };
      if (body.name !== undefined) push('name', String(body.name));
      if (body.price !== undefined) {
        if (body.price === null || body.price === '') push('price', null);
        else {
          const v = Number(body.price);
          if (!Number.isFinite(v) || v < 0) return res.status(400).json({ error: 'السعر غير صحيح' });
          push('price', v);
        }
      }
      if (body.is_available !== undefined) push('is_available', body.is_available === true);
      if (!fields.length) return res.status(400).json({ error: 'مفيش حاجة اتغيرت' });
      params.push(itemId, id);
      const { rows } = await pool.query(
        `UPDATE store_items SET ${fields.join(', ')} WHERE id = $${params.length - 1} AND store_id = $${params.length} RETURNING *`,
        params
      );
      if (!rows.length) return res.status(404).json({ error: 'الصنف غير موجود' });
      await audit(req, 'item.update', 'store_item', itemId, { store: id, changed: Object.keys(body) });
      res.json({ ok: true, item: rows[0] });
    } catch (e) {
      console.error('item patch failed:', e.message);
      res.status(500).json({ error: 'تعذر تعديل الصنف' });
    }
  });

  /* ------------------------------ التحويلات ------------------------------ */
  r.get('/payouts', async (req, res) => {
    try {
      const settings = await settingsMap(pool);
      const { rows } = await pool.query(
        `SELECT s.*, (SELECT COUNT(*)::int FROM settlement_trips t WHERE t.settlement_id = s.id) AS trips
         FROM settlements s ORDER BY s.created_at DESC LIMIT 100`
      );
      res.json({ payouts_enabled: settings.payouts_enabled === 'true', payouts: rows });
    } catch (e) {
      res.status(500).json({ error: 'تعذر تحميل التحويلات' });
    }
  });

  r.post('/payouts', async (req, res) => {
    const settings = await settingsMap(pool);
    if (settings.payouts_enabled !== 'true') {
      return res.status(409).json({ error: 'التحويلات لسه مش مفعّلة — محتاجة موافقة صاحب التطبيق على طريقة التحويل' });
    }
    const client = await pool.connect();
    try {
      const { driverId, amount, method, note, orderIds } = req.body || {};
      const amt = Number(amount);
      if (!driverId) return res.status(400).json({ error: 'اختار الكابتن' });
      if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'المبلغ غير صحيح' });
      if (!['wallet', 'cash', 'instapay'].includes(method)) return res.status(400).json({ error: 'طريقة التحويل غير صحيحة' });

      await client.query('BEGIN');
      const drvRes = await client.query('SELECT * FROM users WHERE id=$1 AND role=$2 FOR UPDATE', [Number(driverId), 'driver']);
      if (!drvRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'الكابتن غير موجود' });
      }
      const drv = drvRes.rows[0];
      const ins = await client.query(
        `INSERT INTO settlements (driver_id, driver_name, wallet_type, wallet_number, amount, method, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [drv.id, drv.name, drv.wallet_type, drv.wallet_number, amt, method, note ? String(note).slice(0, 300) : null]
      );
      const settlement = ins.rows[0];
      await client.query('UPDATE users SET settled_amount = settled_amount + $1 WHERE id=$2', [amt, drv.id]);
      let linked = 0;
      if (Array.isArray(orderIds) && orderIds.length) {
        for (const orderId of orderIds.slice(0, 200)) {
          const ok = await client.query(
            `UPDATE admin_reports SET payout_id=$1
             WHERE order_id=$2 AND driver_id=$3 AND payout_id IS NULL RETURNING id`,
            [settlement.id, String(orderId), drv.id]
          );
          if (ok.rows.length) {
            await client.query(
              'INSERT INTO settlement_trips (settlement_id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
              [settlement.id, String(orderId)]
            );
            linked++;
          }
        }
      }
      await client.query('COMMIT');
      await audit(req, 'payout.create', 'driver', drv.id, { amount: amt, method, linked, note: note || null });
      res.json({ ok: true, settlement, linked_trips: linked });
    } catch (e) {
      await client.query('ROLLBACK');
      console.error('payout failed:', e.message);
      res.status(500).json({ error: 'تعذر تسجيل التحويل' });
    } finally {
      client.release();
    }
  });

  /* ------------------------------ سجل الإدارة ------------------------------ */
  r.get('/audit', async (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 100, 300);
      const { rows } = await pool.query(
        `SELECT id, admin_id, admin_name, action, target_type, target_id, details, created_at
         FROM audit_log ORDER BY id DESC LIMIT ${limit}`
      );
      res.json(rows);
    } catch (e) {
      res.status(500).json({ error: 'تعذر تحميل السجل' });
    }
  });

  return r;
}

async function getRate(pool) {
  const s = await settingsMap(pool);
  const rate = { mode: s.commission_mode, value: Number(s.commission_value), base: Number(s.commission_base) };
  return { mode: rate.mode, value: rate.value, base: rate.base, label: rateLabel(rate) };
}

async function getLimits(pool) {
  const s = await settingsMap(pool);
  return { min: Number(s.min_delivery_fee), max: Number(s.max_delivery_fee) };
}

module.exports = { router, initSchema, getLimits, getRate, _internal: { commissionFor, rateAt, rateLabel, settingsMap, SETTING_DEFAULTS } };
