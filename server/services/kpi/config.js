// ค่าตั้ง + helper เวลา/ช่วงเวลา/พารามิเตอร์ ที่ทุกส่วนของ KPI ใช้ร่วมกัน
const fs = require('fs');
const path = require('path');

const NODES_PATH = path.join(__dirname, '..', '..', 'config', 'nodes.json');
const DEF_VERSION = 1;   // เปลี่ยนเมื่อกติกาคำนวณ fact/metric เปลี่ยน (ค่าเดิมยังอยู่ใน kpi_metric_values ด้วย version เดิม)

// app_settings.json → "kpi": {...} (hot-reload ทุกครั้งที่อ่าน เหมือน config อื่น)
const DEFAULTS = {
  start_date: null,               // วันเริ่มวัดผลจริง (หลังมติ) — null = วันแรกที่มีข้อมูล
  on_time_grace_min: 60,          // บันทึกได้ช้าสุดกี่นาทีหลังสิ้นสุดรอบ (รอบ 2 ชม. 13:00 = 12:00–14:00 → ครบกำหนด 14:00 + grace)
  aquadat_unknown_after_h: 24,    // ค่าที่ระบบเห็นครั้งแรกจาก AquaDAT ช้ากว่ากำหนดเกินกี่ชม. = ไม่ทราบเวลาบันทึกจริง (ดึงย้อนหลัง)
  car_match_window_h: 48,         // จับคู่ CAR ↔ เหตุการณ์หลุดเกณฑ์อัตโนมัติ ภายในกี่ชม.
  chase_minutes_default: 10,      // เวลาที่ใช้ตามงาน 1 ครั้ง (นาที) ถ้าไม่ได้ระบุ
  labor_rate_thb_per_hour: null,  // อัตราค่าแรงหัวหน้างาน (บาท/ชม.) — null = ยังไม่คิดบาท/ปี
  recompute_days: 8,              // job รายชั่วโมงคำนวณย้อนหลังกี่วัน
  schedule_minutes: 60,           // ความถี่ job (นาที) — 0 = ปิด
  targets: {},                    // { metric_code: เป้าหมาย } ทับค่าใน definitions
};
function kpiSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'app_settings.json'), 'utf8')).kpi || {}; }
  catch { /* ใช้ค่า default */ }
  return { ...DEFAULTS, ...s, targets: { ...DEFAULTS.targets, ...(s.targets || {}) } };
}

// ── เวลา ──────────────────────────────────────────────────────────────────
// DB นี้มีเวลา 3 รูปแบบ (ดู docs/kpi_decision_log.md D-04):
//   'YYYY-MM-DD HH:MM:SS'          → datetime('now') ของ SQLite = UTC (car_log.issued_at, car_steps.updated_at)
//   'YYYY-MM-DDTHH:MM[:SS]' ไม่มี offset → เวลาไทยที่คนกรอก (car_log.record_datetime)
//   ISO มี offset/Z                → ตามที่ระบุ (nowTH() = +07:00)
//   'YYYY-MM-DD'                   → เริ่มวัน (เวลาไทย)
const TH = 7 * 3600e3;
function toMs(s) {
  if (s == null || s === '') return null;
  const str = String(s).trim();
  let m;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(str)) { const t = Date.parse(str); return Number.isFinite(t) ? t : null; }
  if ((m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(:\d{2}(\.\d+)?)?)$/.exec(str))) return Date.parse(`${m[1]}T${m[2]}Z`);
  if ((m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(:\d{2}(\.\d+)?)?)$/.exec(str))) return Date.parse(`${m[1]}T${m[2]}+07:00`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return Date.parse(`${str}T00:00:00+07:00`);
  const t = Date.parse(str);
  return Number.isFinite(t) ? t : null;
}
const isoTH = ms => (ms == null ? null : new Date(ms + TH).toISOString().replace('Z', '+07:00'));
const ymdTH = ms => (ms == null ? null : new Date(ms + TH).toISOString().slice(0, 10));
const todayTH = () => ymdTH(Date.now());
function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function datesBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const hours = (a, b) => (a == null || b == null ? null : (b - a) / 3600e3);

// เวลาของรอบ (HH:MM = เวลานั้น · daily/weekly = สิ้นวัน) — เหมือน scenarioHistory.slotTs
const slotMs = (date, slot) => toMs(/^\d{2}:\d{2}$/.test(String(slot)) ? `${date}T${slot}:00+07:00` : `${date}T23:59:59+07:00`);

// ── ช่วงเวลา (period) ─────────────────────────────────────────────────────
// ปีงบประมาณไทย: 1 ต.ค. – 30 ก.ย. · period_start ของปีงบ = YYYY-10-01 (ค.ศ.) ของปีก่อนหน้า
function periodStart(type, ymd) {
  if (type === 'day') return ymd;
  if (type === 'month') return `${ymd.slice(0, 7)}-01`;
  if (type === 'fiscal_year') {
    const y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7));
    return `${m >= 10 ? y : y - 1}-10-01`;
  }
  throw new Error(`period type ${type}`);
}
function periodEnd(type, start) {
  if (type === 'day') return start;
  if (type === 'month') { const d = new Date(`${start}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); }
  if (type === 'fiscal_year') return `${Number(start.slice(0, 4)) + 1}-09-30`;
  throw new Error(`period type ${type}`);
}
const fiscalYearBE = start => Number(start.slice(0, 4)) + 544;   // period_start 2026-10-01 → ปีงบ 2570
const PERIOD_TYPES = ['day', 'month', 'fiscal_year'];

// ── พารามิเตอร์ (nodes.json) ──────────────────────────────────────────────
function paramIndex() {
  let nodes = [];
  try { nodes = JSON.parse(fs.readFileSync(NODES_PATH, 'utf8')).nodes || []; } catch { /* empty */ }
  const idx = {};
  for (const n of nodes) {
    for (const p of n.parameters || []) idx[p.param_key] = { ...p, node_id: n.id, node_label: n.label };
  }
  return idx;
}
function nodeList() {
  try { return (JSON.parse(fs.readFileSync(NODES_PATH, 'utf8')).nodes || []).map(n => ({ id: n.id, label: n.label, sort: n.sort || 0 })); }
  catch { return []; }
}

module.exports = {
  DEF_VERSION, kpiSettings, toMs, isoTH, ymdTH, todayTH, addDays, datesBetween, hours, slotMs,
  periodStart, periodEnd, fiscalYearBE, PERIOD_TYPES, paramIndex, nodeList,
};
