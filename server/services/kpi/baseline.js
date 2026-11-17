// Baseline = ข้อมูลก่อนเริ่มใช้ระบบ เก็บแยกจากข้อมูลจริง (kpi_baseline_*) ไม่ปน node_records / car_log
//  1) ค่าแลปย้อนหลังจากไฟล์ DailyLab (MMDailyLab_MonYY.xlsx, 1 ชีทต่อวัน) → kpi_baseline_records → episode source=baseline
//  2) ทะเบียน CAR กระดาษ (สบค-09) → kpi_baseline_cars (แถว JSON หรือ CSV)
//  3) ค่าตัวชี้วัดที่ไม่มีข้อมูลดิบ (เช่น จำนวนครั้งตามงานจากแบบสำรวจ) → kpi_metric_values source=baseline_manual
const fs = require('fs');
const path = require('path');
const { getDb, nowTH } = require('../db');
const C = require('./config');
const { DEFINITIONS } = require('./definitions');

const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const FILE_RE = /^(\d{2})DailyLab_([A-Za-z]{3})(\d{2})\.xlsx$/;

function cellValue(v) {
  if (v == null) return null;
  if (typeof v === 'object') {
    if ('result' in v) return cellValue(v.result);                     // สูตร
    if (Array.isArray(v.richText)) return v.richText.map(t => t.text).join('');
    if (v instanceof Date) return null;
    if ('text' in v) return v.text;
    return null;
  }
  const s = String(v).trim();
  return s === '' || s === '-' ? null : s;
}

// ไฟล์ DailyLab ทั้งหมดในโฟลเดอร์ (ค่าเริ่มต้น = config/paths.json excel_data_dir) ที่อยู่ในช่วง [from, to]
function listDailyLabFiles(dir) {
  return fs.readdirSync(dir).map(f => {
    const m = FILE_RE.exec(f);
    if (!m || !MONTHS[m[2]]) return null;
    const year = 2500 + Number(m[3]) - 543;   // 69 → พ.ศ. 2569 → ค.ศ. 2026
    return { file: path.join(dir, f), name: f, year, month: MONTHS[m[2]] };
  }).filter(Boolean);
}

async function importDailyLab({ dir, from = '0000-01-01', to = null, actor = null } = {}) {
  const ExcelJS = require('exceljs');
  // baseline = ก่อนเริ่มวัดผลจริง → ค่าเริ่มต้นตัดที่วันก่อน kpi.start_date (ไม่ตั้ง = เมื่อวาน) กันข้อมูลซ้อนกับช่วง live
  if (!to) to = C.addDays(C.kpiSettings().start_date || C.todayTH(), -1);
  if (!dir) {
    try { dir = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'paths.json'), 'utf8')).excel_data_dir; }
    catch { /* none */ }
  }
  if (!dir || !fs.existsSync(dir)) throw Object.assign(new Error(`ไม่พบโฟลเดอร์ ${dir || '(ไม่ได้ระบุ)'}`), { status: 400 });
  const cellMap = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'excel_cell_map.json'), 'utf8'));
  const db = getDb();
  const { tx } = require('./facts');
  const now = nowTH();
  const report = { dir, files: [], records: 0, from, to };
  for (const f of listDailyLabFiles(dir)) {
    const monthStart = `${f.year}-${String(f.month).padStart(2, '0')}-01`;
    if (C.periodEnd('month', monthStart) < from || monthStart > to) continue;
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.readFile(f.file); }
    catch (e) { report.files.push({ file: f.name, error: e.message }); continue; }
    const rows = [];
    for (const ws of wb.worksheets) {
      if (!/^\d{1,2}$/.test(ws.name)) continue;   // ชีท theme / อื่น ๆ ไม่ใช่วัน
      const date = `${monthStart.slice(0, 8)}${ws.name.padStart(2, '0')}`;
      if (date < from || date > to || C.periodStart('month', date) !== monthStart) continue;
      for (const [param, slots] of Object.entries(cellMap)) {
        for (const [slot, addr] of Object.entries(slots)) {
          const v = cellValue(ws.getCell(addr).value);
          if (v != null) rows.push([param, date, slot, v]);
        }
      }
    }
    tx(db, () => {
      for (const [p, d, s, v] of rows) {
        db.run(`INSERT OR REPLACE INTO kpi_baseline_records (param_key, trans_dtm, trans_time, trans_value, source_file, imported_at)
                VALUES (?,?,?,?,?,?)`, [p, d, s, v, f.name, now]);
      }
    });
    report.files.push({ file: f.name, records: rows.length });
    report.records += rows.length;
  }
  console.log(`[kpi] baseline DailyLab import by ${actor || 'system'}: ${report.records} values from ${report.files.length} file(s) in ${dir}`);
  return report;
}

// ── ทะเบียน CAR กระดาษ ────────────────────────────────────────────────────
const CAR_FIELDS = ['car_number', 'car_type', 'system_type', 'subject', 'found_at', 'issued_at', 'closed_at', 'final_status', 'n_chase', 'note'];

// CSV แบบง่าย (คั่นด้วย , มีหัวคอลัมน์ตาม CAR_FIELDS, รองรับ "..." ) → แถว
function parseCsv(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return [];
  const split = line => {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out.map(s => s.trim());
  };
  const head = split(lines[0]);
  return lines.slice(1).map(l => Object.fromEntries(split(l).map((v, i) => [head[i], v])));
}

function importBaselineCars({ rows, csv, replace = false, actor = null }) {
  const list = Array.isArray(rows) ? rows : parseCsv(csv);
  if (!list.length) throw Object.assign(new Error('ไม่มีแถวข้อมูล (ต้องมีหัวคอลัมน์: ' + CAR_FIELDS.join(', ') + ')'), { status: 400 });
  const errors = [];
  const clean = list.map((r, i) => {
    const o = {};
    for (const f of CAR_FIELDS) o[f] = r[f] === '' || r[f] === undefined ? null : r[f];
    if (!o.found_at && !o.issued_at) errors.push(`แถว ${i + 1}: ต้องมี found_at หรือ issued_at`);
    for (const f of ['found_at', 'issued_at', 'closed_at']) if (o[f] && C.toMs(o[f]) == null) errors.push(`แถว ${i + 1}: ${f} อ่านวันที่ไม่ได้ (${o[f]})`);
    o.final_status = o.final_status == null ? null : Number(o.final_status);
    o.n_chase = o.n_chase == null ? null : Number(o.n_chase);
    return o;
  });
  if (errors.length) throw Object.assign(new Error(errors.slice(0, 10).join(' · ')), { status: 400 });
  const db = getDb();
  const now = nowTH();
  require('./facts').tx(db, () => {
    if (replace) db.run('DELETE FROM kpi_baseline_cars');
    for (const o of clean) {
      db.run(`INSERT INTO kpi_baseline_cars (car_number, car_type, system_type, subject, found_at, issued_at, closed_at, final_status, n_chase, note, imported_at, imported_by)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [o.car_number, o.car_type || 'CAR', o.system_type, o.subject, o.found_at, o.issued_at, o.closed_at, o.final_status, o.n_chase, o.note, now, actor]);
    }
  });
  return { imported: clean.length, replaced: !!replace };
}

// ── ค่าตัวชี้วัด baseline ที่กรอกเอง ───────────────────────────────────────
// period_start: วันเริ่มช่วงที่ค่านี้แทน (เช่น 2025-10-01 = ปีงบ 2569) · sum metric = ค่าต่อปี
function setManualBaseline({ metric_code, value, numerator = null, denominator = null, period_type = 'fiscal_year', period_start, note = null, actor = null }) {
  if (!DEFINITIONS.some(d => d.code === metric_code)) throw Object.assign(new Error(`ไม่รู้จักตัวชี้วัด ${metric_code}`), { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(period_start || ''))) throw Object.assign(new Error('period_start ต้องเป็น YYYY-MM-DD'), { status: 400 });
  const v = value === null || value === '' || value === undefined ? null : Number(value);
  const db = getDb();
  if (v === null) {
    db.run(`DELETE FROM kpi_metric_values WHERE metric_code = ? AND def_version = ? AND period_type = ? AND period_start = ?
              AND dim_type = 'all' AND source = 'baseline_manual'`, [metric_code, C.DEF_VERSION, period_type, period_start]);
    return { deleted: true };
  }
  if (!Number.isFinite(v)) throw Object.assign(new Error('value ต้องเป็นตัวเลข'), { status: 400 });
  db.run(`INSERT OR REPLACE INTO kpi_metric_values
    (metric_code, def_version, period_type, period_start, dim_type, dim_value, source, numerator, denominator, value, note, computed_at)
    VALUES (?,?,?,?, 'all', '', 'baseline_manual', ?,?,?,?,?)`,
    [metric_code, C.DEF_VERSION, period_type, period_start, numerator, denominator, v, [note, actor && `โดย ${actor}`].filter(Boolean).join(' · ') || null, nowTH()]);
  return { saved: true };
}

module.exports = { importDailyLab, importBaselineCars, setManualBaseline, parseCsv, listDailyLabFiles, CAR_FIELDS };
