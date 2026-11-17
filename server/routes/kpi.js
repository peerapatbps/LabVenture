// /api/kpi — ตัวชี้วัด Output/Outcome ตาม CAR Lean proposal
// GET = อ่านได้โดยไม่ login (เหมือน /api/daily-report — หน้า BellBeast สืบค้นผ่าน proxy /labventure/api/kpi)
// POST = ต้อง login · คำนวณใหม่/นำเข้า baseline/ผูก CAR = Admin เท่านั้น
const express = require('express');
const router = express.Router();
const { getDb, nowTH } = require('../services/db');
const C = require('../services/kpi/config');
const kpi = require('../services/kpi');
const metrics = require('../services/kpi/metrics');
const baseline = require('../services/kpi/baseline');
const { logNotification } = require('../services/kpi/events');
const { DEFINITIONS } = require('../services/kpi/definitions');

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const bad = (res, msg) => res.status(400).json({ error: msg });
function range(req, defDays = 30) {
  const to = YMD.test(req.query.to || '') ? req.query.to : C.todayTH();
  const from = YMD.test(req.query.from || '') ? req.query.from : C.addDays(to, -(defDays - 1));
  return from <= to ? { from, to } : { from: to, to: from };
}
const clampInt = (v, d, max) => Math.min(Math.max(parseInt(v, 10) || d, 1), max);

async function user(req) {
  const { resolveCarUser } = require('./carAdmin');
  return resolveCarUser(req).catch(() => null);
}
function needUser(admin) {
  return async (req, res, next) => {
    const u = await user(req);
    if (!u || u.isObserver) return res.status(401).json({ error: 'ต้องเข้าสู่ระบบ LabVenture ก่อน' });
    if (admin && !u.isAdmin) return res.status(403).json({ error: 'เฉพาะ Admin เท่านั้น' });
    req.kpiUser = u;
    next();
  };
}
const fail = (res, e) => res.status(e.status || 500).json({ error: e.message });

// ── อ่าน ──────────────────────────────────────────────────────────────────
router.get('/definitions', (req, res) => {
  const s = C.kpiSettings();
  res.json({ def_version: C.DEF_VERSION, definitions: DEFINITIONS.map(d => ({ ...d, target: s.targets[d.code] ?? d.target ?? null })) });
});

// ตัวเลือกสำหรับหน้าสืบค้น (สถานี, ค่าตั้งที่เกี่ยวกับการแปลผล, ช่วงข้อมูลที่มี)
router.get('/options', (req, res) => {
  const db = getDb();
  const s = C.kpiSettings();
  const idx = C.paramIndex();
  res.json({
    nodes: C.nodeList(),
    params: Object.values(idx).map(p => ({ param_key: p.param_key, label: p.label, node_id: p.node_id, unit: p.unit || '' })),
    settings: { start_date: s.start_date, on_time_grace_min: s.on_time_grace_min, labor_rate_thb_per_hour: s.labor_rate_thb_per_hour,
      chase_minutes_default: s.chase_minutes_default, car_match_window_h: s.car_match_window_h },
    data_range: {
      live: db.get("SELECT MIN(start_date) AS a, MAX(start_date) AS z, COUNT(*) AS n FROM kpi_exceedance_episodes WHERE source = 'live'"),
      baseline_records: db.get('SELECT MIN(trans_dtm) AS a, MAX(trans_dtm) AS z, COUNT(*) AS n FROM kpi_baseline_records'),
      baseline_cars: db.get('SELECT COUNT(*) AS n FROM kpi_baseline_cars').n,
    },
    status: kpi.status(),
  });
});

// สรุปตัวชี้วัดทุกตัวของช่วงที่เลือก เทียบ baseline
router.get('/summary', (req, res) => {
  const { from, to } = range(req, 30);
  try { res.json({ from, to, computed_at: nowTH(), ...metrics.summarize({ from, to }) }); }
  catch (e) { fail(res, e); }
});

// ค่าตามช่วงเวลา (กราฟแนวโน้ม) — period_type day | month | fiscal_year
router.get('/values', (req, res) => {
  const { from, to } = range(req, 90);
  const pt = ['day', 'month', 'fiscal_year'].includes(req.query.period_type) ? req.query.period_type : 'day';
  const dimType = req.query.dim_type || 'all';
  const codes = String(req.query.metric || '').split(',').map(s => s.trim()).filter(Boolean);
  const params = [C.DEF_VERSION, pt, C.periodStart(pt, from), to, dimType];
  let sql = `SELECT metric_code, period_type, period_start, dim_type, dim_value, source, numerator, denominator, value, extra, note
               FROM kpi_metric_values WHERE def_version = ? AND period_type = ? AND period_start BETWEEN ? AND ? AND dim_type = ?`;
  if (codes.length) { sql += ` AND metric_code IN (${codes.map(() => '?').join(',')})`; params.push(...codes); }
  if (req.query.source) { sql += ' AND source = ?'; params.push(req.query.source); }
  sql += ' ORDER BY metric_code, period_start, dim_value';
  res.json({ from, to, period_type: pt, rows: getDb().all(sql, params).map(r => ({ ...r, extra: r.extra ? JSON.parse(r.extra) : null })) });
});

// เหตุการณ์หลุดเกณฑ์ — level blue|red · status open|recovered · has_car 1|0
router.get('/episodes', (req, res) => {
  const { from, to } = range(req, 30);
  const q = req.query;
  const params = [q.source === 'baseline' ? 'baseline' : 'live', from, to];
  let sql = `SELECT e.*, c.car_number, c.unique_key AS car_key, c.status_code AS car_status FROM kpi_exceedance_episodes e
               LEFT JOIN car_log c ON c.id = e.car_id AND c.deleted_at IS NULL
              WHERE e.source = ? AND e.start_date BETWEEN ? AND ?`;
  if (q.include_test !== '1') sql += ' AND e.is_test = 0';
  if (['blue', 'red'].includes(q.level)) { sql += ' AND e.max_level = ?'; params.push(q.level); }
  if (['open', 'recovered'].includes(q.status)) { sql += ' AND e.status = ?'; params.push(q.status); }
  if (q.has_car === '1') sql += ' AND e.car_id IS NOT NULL';
  if (q.has_car === '0') sql += ' AND e.car_id IS NULL';
  if (q.node) { sql += ' AND e.node_id = ?'; params.push(q.node); }
  if (q.param) { sql += ' AND e.param_key LIKE ?'; params.push(`%${q.param}%`); }
  sql += ` ORDER BY e.first_breach_at DESC LIMIT ${clampInt(q.limit, 500, 5000)}`;
  const idx = C.paramIndex();
  res.json({ from, to, rows: getDb().all(sql, params).map(r => ({ ...r, label: idx[r.param_key]?.label || r.param_key, unit: idx[r.param_key]?.unit || '' })) });
});

// CAR พร้อมเวลาแต่ละขั้น — date_field found|issued|closed
router.get('/cars', (req, res) => {
  const { from, to } = range(req, 90);
  const q = req.query;
  const field = { issued: 'issued_at', closed: 'closed_at' }[q.date_field] || 'found_at';
  const params = [q.source === 'baseline' ? 'baseline' : 'live', from, to];
  let sql = `SELECT f.*, c.parameter_name, c.unique_key FROM kpi_car_facts f LEFT JOIN car_log c ON c.id = f.car_id
              WHERE f.source = ? AND substr(f.${field}, 1, 10) BETWEEN ? AND ?`;
  if (q.include_deleted !== '1') sql += ' AND f.deleted = 0';
  if (q.status === 'open') sql += ' AND f.final_status NOT IN (60, 70)';
  else if (/^\d+$/.test(q.status || '')) { sql += ' AND f.final_status = ?'; params.push(Number(q.status)); }
  if (q.overdue === '1') sql += ' AND f.overdue = 1';
  if (q.prefix) { sql += ' AND f.prefix = ?'; params.push(q.prefix); }
  sql += ` ORDER BY f.${field} DESC LIMIT ${clampInt(q.limit, 500, 5000)}`;
  res.json({ from, to, date_field: field, rows: getDb().all(sql, params) });
});

// การบันทึกตรงเวลา: สรุปต่อสถานี + รายการรอบที่ช้า/ขาด
router.get('/slots', (req, res) => {
  const { from, to } = range(req, 7);
  const db = getDb();
  const where = 'trans_dtm BETWEEN ? AND ?' + (req.query.node ? ' AND node_id = ?' : '');
  const params = [from, to, ...(req.query.node ? [req.query.node] : [])];
  const byNode = db.all(`SELECT node_id, status, COUNT(*) AS n FROM kpi_slot_expectations WHERE ${where} GROUP BY node_id, status`, params);
  const st = ['late', 'missing', 'on_time', 'unknown', 'pending'].includes(req.query.status) ? req.query.status : null;
  const list = db.all(`SELECT * FROM kpi_slot_expectations WHERE ${where} ${st ? 'AND status = ?' : "AND status IN ('late', 'missing')"}
                        ORDER BY trans_dtm DESC, due_at DESC LIMIT ${clampInt(req.query.limit, 500, 5000)}`, st ? [...params, st] : params);
  const idx = C.paramIndex();
  res.json({ from, to, by_node: byNode, rows: list.map(r => ({ ...r, label: idx[r.param_key]?.label || r.param_key })) });
});

// ประวัติการตามงาน / แจ้งเตือน ของ CAR หนึ่งใบ (หรือทั้งหมดในช่วง)
router.get('/notifications', (req, res) => {
  const { from, to } = range(req, 30);
  const params = [from, `${to}T23:59:59.999+07:00`];
  let sql = 'SELECT * FROM notification_log WHERE at BETWEEN ? AND ?';
  if (req.query.car_id) { sql = "SELECT * FROM notification_log WHERE target_type = 'car' AND target_id = ?"; params.splice(0, 2, String(req.query.car_id)); }
  if (req.query.kind) { sql += ' AND kind = ?'; params.push(req.query.kind); }
  sql += ` ORDER BY at DESC LIMIT ${clampInt(req.query.limit, 300, 5000)}`;
  res.json({ rows: getDb().all(sql, params) });
});

router.get('/runs', (req, res) => {
  res.json({ status: kpi.status(), rows: getDb().all('SELECT * FROM kpi_runs ORDER BY id DESC LIMIT 20') });
});

// ── เขียน ─────────────────────────────────────────────────────────────────
// บันทึกการตามงานนอกระบบ (โทร/เดินไปตาม) — ผู้ใช้ที่ login ทุกคน
router.post('/chase', needUser(false), (req, res) => {
  const { car_id, channel = 'phone', minutes, note } = req.body || {};
  const id = parseInt(car_id, 10);
  if (!id) return bad(res, 'ต้องระบุ car_id');
  const car = getDb().get('SELECT id, status_code FROM car_log WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!car) return res.status(404).json({ error: 'ไม่พบ CAR' });
  if (!['phone', 'walk', 'line', 'other'].includes(channel)) return bad(res, 'channel ต้องเป็น phone / walk / line / other');
  const m = minutes === '' || minutes == null ? null : Number(minutes);
  if (m !== null && !(m >= 0 && m <= 600)) return bad(res, 'minutes ต้องอยู่ระหว่าง 0–600');
  logNotification({ channel, kind: 'chase', target_type: 'car', target_id: id, status_code: car.status_code, actor: req.kpiUser.name, minutes: m, note: note || null });
  res.json({ ok: true });
});

router.post('/recompute', needUser(true), (req, res) => {
  const b = req.body || {};
  if (b.from && !YMD.test(b.from)) return bad(res, 'from ต้องเป็น YYYY-MM-DD');
  if (b.to && !YMD.test(b.to)) return bad(res, 'to ต้องเป็น YYYY-MM-DD');
  try {
    const r = kpi.runKpi({ from: b.from, to: b.to, full: !!b.full, baseline: !!b.baseline, trigger: 'manual', actor: req.kpiUser.name });
    if (r.skipped) return res.status(409).json({ error: 'กำลังคำนวณอยู่ ลองใหม่อีกครั้ง' });
    res.json(r);
  } catch (e) { fail(res, e); }
});

// ผูก/ยกเลิก CAR ของเหตุการณ์ด้วยมือ (car_id null = ยืนยันว่าไม่มี CAR) · ลบ = กลับไปจับคู่อัตโนมัติ
router.post('/episodes/link', needUser(true), (req, res) => {
  const { episode_key, car_id = null, note = null } = req.body || {};
  const db = getDb();
  if (!db.get('SELECT 1 FROM kpi_exceedance_episodes WHERE episode_key = ?', [episode_key])) return res.status(404).json({ error: 'ไม่พบเหตุการณ์' });
  if (car_id != null && !db.get('SELECT 1 FROM car_log WHERE id = ? AND deleted_at IS NULL', [car_id])) return res.status(404).json({ error: 'ไม่พบ CAR' });
  db.run('INSERT OR REPLACE INTO kpi_episode_car_links (episode_key, car_id, actor, at, note) VALUES (?,?,?,?,?)',
    [episode_key, car_id, req.kpiUser.name, nowTH(), note]);
  db.run("UPDATE kpi_exceedance_episodes SET car_id = ?, car_link = 'manual' WHERE episode_key = ?", [car_id, episode_key]);
  res.json({ ok: true });
});
router.delete('/episodes/link', needUser(true), (req, res) => {
  getDb().run('DELETE FROM kpi_episode_car_links WHERE episode_key = ?', [req.query.episode_key || req.body?.episode_key]);
  res.json({ ok: true, note: 'จะจับคู่อัตโนมัติอีกครั้งในการคำนวณรอบถัดไป' });
});

// baseline: นำเข้าไฟล์ DailyLab → คำนวณ episode ของ baseline
router.post('/baseline/dailylab', needUser(true), async (req, res) => {
  const { dir, from, to } = req.body || {};
  try {
    const report = await baseline.importDailyLab({ dir, from, to, actor: req.kpiUser.name });
    const run = kpi.runKpi({ baseline: true, trigger: 'import', actor: req.kpiUser.name });
    res.json({ ok: true, report, run });
  } catch (e) { fail(res, e); }
});
router.post('/baseline/cars', needUser(true), (req, res) => {
  try {
    const r = baseline.importBaselineCars({ ...(req.body || {}), actor: req.kpiUser.name });
    const run = kpi.runKpi({ trigger: 'import', actor: req.kpiUser.name });
    res.json({ ok: true, ...r, run });
  } catch (e) { fail(res, e); }
});
router.get('/baseline/cars', (req, res) => {
  res.json({ fields: baseline.CAR_FIELDS, rows: getDb().all('SELECT * FROM kpi_baseline_cars ORDER BY found_at, id') });
});
router.post('/baseline/metric', needUser(true), (req, res) => {
  try { res.json({ ok: true, ...baseline.setManualBaseline({ ...(req.body || {}), actor: req.kpiUser.name }) }); }
  catch (e) { fail(res, e); }
});

module.exports = router;
