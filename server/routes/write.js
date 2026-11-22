const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { writeData } = require('../services/aquadat');
const { getDb, persist, nowTH } = require('../services/db');
const { writeToExcel, buildDailyLab } = require('../services/excelWriter');
const { rememberToken, processAquadatQueue, processExcelQueue } = require('../services/queueWorker');

const NODES_PATH = path.join(__dirname, '..', 'config', 'nodes.json');

function requireAuth(req, res, next) {
  if (!req.cookies?.aquadat_token) return res.status(401).json({ error: 'Not authenticated' });
  next();
}

// Build a flat param_key → param lookup from nodes.json
function getParamMap() {
  const data = JSON.parse(fs.readFileSync(NODES_PATH, 'utf8'));
  const map = {};
  for (const node of data.nodes) {
    for (const p of node.parameters) {
      map[p.param_key] = p;
    }
  }
  return map;
}

function getNodesConfig() {
  return JSON.parse(fs.readFileSync(NODES_PATH, 'utf8'));
}

function normalizeParamKey(paramKey) {
  if (typeof paramKey !== 'string') return paramKey;
  const jarMatch = paramKey.match(/^JarTest\.(Alum|PACl)\.(Dose|Turb|pH|Alk)(\d)$/);
  if (jarMatch) {
    const [, chem, metric, doseNo] = jarMatch;
    const m = metric === 'Turb' ? 'turb' : metric === 'Alk' ? 'alk' : metric;
    return `JarTest.${chem}.D${doseNo}.${m}`;
  }
  return paramKey;
}

function applyJarTestLegacyReadCompat(values, legacyRows) {
  const latestByKey = new Map();
  for (const row of legacyRows) latestByKey.set(row.param_key, row.trans_value);

  // Mirror legacy JarTest keys such as JarTest.PACl.Dose1 -> JarTest.PACl.D1.Dose
  // so the daily Record screen can prefill from imported non-daily legacy rows.
  for (const [legacyKey, transValue] of latestByKey.entries()) {
    const normalizedKey = normalizeParamKey(legacyKey);
    if (normalizedKey !== legacyKey) values[normalizedKey] = transValue;
  }

  const setIfLegacyExists = (targetKey, sourceKey) => {
    if (latestByKey.has(sourceKey)) values[targetKey] = latestByKey.get(sourceKey);
  };

  setIfLegacyExists('JarTest.Alum.RW_ref_Turb', 'JarTest.Alum.RW_ref_Turb');
  setIfLegacyExists('JarTest.Alum.RW_ref_pH', 'JarTest.Alum.RW_ref_pH');
  setIfLegacyExists('JarTest.Alum.RW_ref_Alk', 'JarTest.Alum.RW_ref_Alk');
  setIfLegacyExists('JarTest.Alum.RW_ref_Temp', 'JarTest.Alum.RW_ref_Temp');
  setIfLegacyExists('JarTest.PACl.RW_ref_turb', 'JarTest.PACl.RW_ref_turb');
  setIfLegacyExists('JarTest.PACl.RW_ref_pH', 'JarTest.PACl.RW_ref_pH');
  setIfLegacyExists('JarTest.PACl.RW_ref_Alkalinity', 'JarTest.PACl.RW_ref_Alkalinity');
  setIfLegacyExists('JarTest.PACl.RW_ref_Temp', 'JarTest.PACl.RW_ref_Temp');
  setIfLegacyExists('JarTest.Alum.RecommendDose1', 'JarTest.Alum.RecommendDose1');
  setIfLegacyExists('JarTest.Alum.RecommendDose2', 'JarTest.Alum.RecommendDose2');
  setIfLegacyExists('JarTest.PACl.RecommendDose1', 'JarTest.PACl.RecommendDose1');
  setIfLegacyExists('JarTest.PACl.RecommendDose2', 'JarTest.PACl.RecommendDose2');
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function buildRangeText(start, step) {
  if (!Number.isFinite(start) || !Number.isFinite(step)) return '-';
  return `${start} - ${start + step}`;
}

function findMatchDescendingIndex(values, lookup) {
  let matchIndex = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) break;
    if (v >= lookup) matchIndex = i;
    else break;
  }
  return matchIndex;
}

function computeRecommendRange({ rwRefTurb, doses, turbs, lookup, selectedOffset }) {
  const step = doses.length >= 2 && Number.isFinite(doses[0]) && Number.isFinite(doses[1]) ? doses[1] - doses[0] : null;
  if (!Number.isFinite(step) || !Number.isFinite(doses[0])) return null;
  if (!Number.isFinite(rwRefTurb)) return buildRangeText(doses[0], step);

  const matchIndex = findMatchDescendingIndex(turbs, lookup);
  if (matchIndex === null) return buildRangeText(doses[0], step);
  const doseIndex = matchIndex + selectedOffset;
  if (!Number.isFinite(doses[doseIndex])) return '-';
  return buildRangeText(doses[doseIndex], step);
}

function buildDerivedJarTestRecords(records) {
  const groups = new Map();

  for (const record of records) {
    if (record.trans_time !== 'daily') continue;
    const key = `${record.trans_dtm}|${record.trans_time}`;
    if (!groups.has(key)) groups.set(key, { trans_dtm: record.trans_dtm, trans_time: record.trans_time, values: {} });
    groups.get(key).values[normalizeParamKey(record.param_key)] = record.trans_value;
  }

  const derived = [];
  for (const group of groups.values()) {
    const values = group.values;
    const alumDoses = [1, 2, 3, 4, 5, 6].map(i => toNumber(values[`JarTest.Alum.D${i}.Dose`]));
    const alumTurbs = [1, 2, 3, 4, 5, 6].map(i => toNumber(values[`JarTest.Alum.D${i}.Turb`]));
    const paclDoses = [1, 2, 3, 4, 5, 6].map(i => toNumber(values[`JarTest.PACl.D${i}.Dose`]));
    const paclTurbs = [1, 2, 3, 4, 5, 6].map(i => toNumber(values[`JarTest.PACl.D${i}.Turb`]));

    const alumRecommend1 = computeRecommendRange({
      rwRefTurb: toNumber(values['JarTest.Alum.RW_ref_Turb']),
      doses: alumDoses,
      turbs: alumTurbs,
      lookup: 5.1,
      selectedOffset: 2,
    });
    const alumRecommend2 = computeRecommendRange({
      rwRefTurb: toNumber(values['JarTest.Alum.RW_ref_Turb']),
      doses: alumDoses,
      turbs: alumTurbs,
      lookup: 5.1,
      selectedOffset: 1,
    });
    const paclRecommend1 = computeRecommendRange({
      rwRefTurb: toNumber(values['JarTest.PACl.RW_ref_turb']),
      doses: paclDoses,
      turbs: paclTurbs,
      lookup: 5.1,
      selectedOffset: 1,
    });
    const paclRecommend2 = computeRecommendRange({
      rwRefTurb: toNumber(values['JarTest.PACl.RW_ref_turb']),
      doses: paclDoses,
      turbs: paclTurbs,
      lookup: 5.1,
      selectedOffset: 1,
    });

    const computedEntries = [
      ['JarTest.Alum.RecommendDose1', alumRecommend1],
      ['JarTest.Alum.RecommendDose2', alumRecommend2],
      ['JarTest.PACl.RecommendDose1', paclRecommend1],
      ['JarTest.PACl.RecommendDose2', paclRecommend2],
    ];

    for (const [param_key, trans_value] of computedEntries) {
      if (!trans_value) continue;
      derived.push({
        param_key,
        trans_dtm: group.trans_dtm,
        trans_time: group.trans_time,
        trans_value: String(trans_value),
      });
    }
  }

  return derived;
}

// GET /api/write/nodes?date=&slot= — fetch existing values from node_records
// { date: { shift_range: { name, position_label } } } — ผู้บันทึกแต่ละกะ สำหรับช่องลงชื่อใน DailyLab
function loadRecorders(db, dates) {
  const out = {};
  for (const d of dates) {
    out[d] = {};
    for (const row of db.all('SELECT shift_range, recorder_name, position_label FROM slot_recorders WHERE trans_dtm = ?', [d])) {
      out[d][row.shift_range] = { name: row.recorder_name, position_label: row.position_label };
    }
  }
  return out;
}

// GET /api/write/record-dates?from=&to= — DailyLab ที่บันทึกแล้วต่อวัน (นับอย่างเดียว ไม่คืนค่า) สำหรับปฏิทินหน้า DailyReport ของ BellBeast
router.get('/record-dates', (req, res) => {
  const { from, to } = req.query;
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(from || '') || !re.test(to || '') || from > to) return res.status(400).json({ error: 'from/to required (YYYY-MM-DD)' });
  try {
    const db = getDb();
    const rows = db.all(
      `SELECT trans_dtm AS date, COUNT(DISTINCT param_key || '|' || trans_time) AS values_count, MAX(recorded_at) AS last_recorded_at
         FROM node_records WHERE trans_dtm BETWEEN ? AND ? GROUP BY trans_dtm ORDER BY trans_dtm`,
      [from, to]
    );
    const slots = db.all('SELECT trans_dtm AS date, COUNT(*) AS n FROM slot_recorders WHERE trans_dtm BETWEEN ? AND ? GROUP BY trans_dtm', [from, to]);
    const slotsBy = Object.fromEntries(slots.map(s => [s.date, s.n]));
    res.json(rows.map(r => ({ ...r, recorder_slots: slotsBy[r.date] || 0 })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DailyLab ดาวน์โหลด (Excel เท่านั้น — PDF ผ่าน Excel COM ช้าเกินไปเมื่อหลายวัน): ?from=YYYY-MM-DD&to=YYYY-MM-DD → 1 ชีทต่อวัน จาก theme + node_records ──
const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MAX_EXPORT_DAYS = 62;
// ไม่ต้อง login: หน้า DailyReport ของ BellBeast โหลดไฟล์นี้โดยไม่มี session LabVenture (อ่านอย่างเดียว)
router.get('/export.xlsx', async (req, res) => {
  const { from, to } = req.query;
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(from || '') || !re.test(to || '') || from > to) return res.status(400).json({ error: 'ช่วงวันที่ไม่ถูกต้อง' });
  const dates = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86400000) {
    dates.push(new Date(t).toISOString().slice(0, 10));
    if (dates.length > MAX_EXPORT_DAYS) return res.status(400).json({ error: `เลือกได้ไม่เกิน ${MAX_EXPORT_DAYS} วัน` });
  }

  const db = getDb();
  // ค่าวันละครั้ง: ใช้ค่าล่าสุดของวัน ไม่ว่าจะบันทึกใน slot ไหน (เหมือน GET /nodes?slot=daily)
  const daily = new Set(getNodesConfig().nodes.flatMap(n => n.parameters || []).filter(p => p.frequency === 'daily').map(p => p.param_key));
  const { dailyLabMarkup, LOOKBACK_DAYS } = require('../services/dailyLabMarkup');
  const lbFrom = new Date(Date.parse(from + 'T00:00:00Z') - LOOKBACK_DAYS * 86400000).toISOString().slice(0, 10);
  const all = db.all(
    'SELECT param_key, trans_dtm, trans_time, trans_value FROM node_records WHERE trans_dtm BETWEEN ? AND ? ORDER BY recorded_at ASC, id ASC',
    [lbFrom, to]
  ).map(r => {
    const param_key = normalizeParamKey(r.param_key);
    return { ...r, param_key, trans_time: daily.has(param_key) ? 'daily' : r.trans_time };
  });
  const records = all.filter(r => r.trans_dtm >= from);
  // ตัวล่าสุดต่อ param/วัน/รอบ (เหมือนที่ excel_writer เขียนทับ) → ใช้ตัดสินการเกินเกณฑ์
  const latest = list => [...new Map(list.map(r => [`${r.param_key}|${r.trans_dtm}|${r.trans_time}`, r])).values()];
  const markup = dailyLabMarkup(dates, latest(records), latest(all.filter(r => r.trans_dtm < from)));

  const be = d => `${+d.slice(0, 4) + 543}-${d.slice(5)}`;
  const [y, m] = from.split('-');
  const monthEnd = new Date(Date.UTC(+y, +m, 0)).toISOString().slice(0, 10);
  const name = from === to ? `DailyLab_${be(from)}`
    : from === `${y}-${m}-01` && to === monthEnd ? `${m}DailyLab_${MONTH_ABBR[+m - 1]}${String((+y + 543) % 100).padStart(2, '0')}`
    : `DailyLab_${be(from)}_${be(to)}`;

  // dosage=1 (from /record "DailyLab + Operation daily report"): Daily Dosage cells per date —
  // today / yesterday: the Daily Report the user just queried (server cache);
  // older days: the values stored by SAVE DB on the DAILY page.
  const extraCells = markup.cells;   // Control Value / ตัวเลขนับ / หมายเหตุ ของแต่ละวัน
  if (req.query.dosage === '1') {
    const { getCachedReport, isLiveReportDate, getSavedMhCells } = require('./dailyReport');
    const { dailyLabDosageCells, dailyLabDosageFromMh } = require('../services/dailyReport');
    for (const d of dates) {
      const cells = isLiveReportDate(d)
        ? dailyLabDosageCells(getCachedReport(d))
        : dailyLabDosageFromMh(getSavedMhCells(d));
      if (Object.keys(cells).length) extraCells[d] = { ...extraCells[d], ...cells };
    }
  }

  try {
    const buf = await buildDailyLab(dates, records, loadRecorders(db, dates), extraCells, markup.fonts);
    require('../services/sendFile').sendFile(res, 'xlsx', name, buf, 'dailylab');
  } catch (e) {
    console.error('[write/export]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── ตารางดิบ (ไม่ลงฟอร์ม) สำหรับหน้า DailyReport ของ BellBeast: ?from=&to=&lab=1&mh=1 ──
// DailyLab: 1 แถวต่อ วันที่+เวลา, 1 คอลัมน์ต่อ param_key · MH_summary / MH_detail: 1 แถวต่อวัน (SAVE DB ล่าสุด)
// ไม่ต้อง login (อ่านอย่างเดียว เหมือน export.xlsx)
router.get('/table.xlsx', async (req, res) => {
  const { from, to } = req.query;
  const wantLab = req.query.lab === '1', wantMh = req.query.mh === '1';
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(from || '') || !re.test(to || '') || from > to) return res.status(400).json({ error: 'ช่วงวันที่ไม่ถูกต้อง' });
  if ((Date.parse(to) - Date.parse(from)) / 86400000 + 1 > MAX_EXPORT_DAYS) return res.status(400).json({ error: `เลือกได้ไม่เกิน ${MAX_EXPORT_DAYS} วัน` });
  if (!wantLab && !wantMh) return res.status(400).json({ error: 'เลือก lab=1 และ/หรือ mh=1' });

  // 'YYYY-MM-DD' (+ 'HH:MM') → Date that Excel shows as that local time
  const toExcelDate = (ymd, hm = '00:00') => {
    const [y, mo, d] = ymd.split('-').map(Number);
    const [h, mi] = /^\d{2}:\d{2}$/.test(hm) ? hm.split(':').map(Number) : [0, 0];
    return new Date(Date.UTC(y, mo - 1, d, h, mi));
  };
  const num = v => (v !== null && v !== '' && !isNaN(Number(v)) ? Number(v) : v);
  const styleHeader = ws => {
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', xSplit: 1, ySplit: 1 }];
  };

  try {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const db = getDb();

    if (wantLab) {
      const nodes = getNodesConfig().nodes || [];
      const meta = new Map();
      for (const n of nodes) for (const p of n.parameters || []) meta.set(p.param_key, { node: n.label || n.id, ...p });
      const daily = new Set([...meta.values()].filter(p => p.frequency === 'daily').map(p => p.param_key));

      // same rule as export.xlsx: daily params collapse to one 'daily' value per day, latest wins
      const cells = new Map(); // 'date|time' → { param_key: value }
      const used = new Set();
      for (const r of db.all('SELECT param_key, trans_dtm, trans_time, trans_value FROM node_records WHERE trans_dtm BETWEEN ? AND ? ORDER BY recorded_at ASC, id ASC', [from, to])) {
        const key = normalizeParamKey(r.param_key);
        const time = daily.has(key) ? 'daily' : r.trans_time;
        const rowKey = `${r.trans_dtm}|${time}`;
        if (!cells.has(rowKey)) cells.set(rowKey, {});
        cells.get(rowKey)[key] = r.trans_value;
        used.add(key);
      }
      const order = [...meta.keys()].filter(k => used.has(k)).concat([...used].filter(k => !meta.has(k)).sort());

      const ws = wb.addWorksheet('DailyLab');
      ws.columns = [
        { header: 'DateTime', key: '_dt', width: 18, style: { numFmt: 'yyyy-mm-dd hh:mm' } },
        { header: 'Slot', key: '_slot', width: 8 },
        ...order.map(k => ({ header: k, key: k, width: Math.max(10, Math.min(28, k.length + 2)) })),
      ];
      // rows: by date, 'daily' first, then by time
      const rowKeys = [...cells.keys()].sort((a, b) => {
        const [da, ta] = a.split('|'), [dbb, tb] = b.split('|');
        if (da !== dbb) return da < dbb ? -1 : 1;
        if (ta === 'daily' || tb === 'daily') return ta === 'daily' ? -1 : 1;
        return ta < tb ? -1 : ta > tb ? 1 : 0;
      });
      for (const rk of rowKeys) {
        const [d, t] = rk.split('|');
        const row = { _dt: toExcelDate(d, t), _slot: t };
        for (const [k, v] of Object.entries(cells.get(rk))) row[k] = num(v);
        ws.addRow(row);
      }
      styleHeader(ws);

      const wp = wb.addWorksheet('Params');
      wp.columns = [
        { header: 'param_key', key: 'param_key', width: 28 },
        { header: 'กลุ่ม', key: 'node', width: 22 },
        { header: 'ชื่อ', key: 'label', width: 28 },
        { header: 'หน่วย', key: 'unit', width: 10 },
        { header: 'ความถี่', key: 'frequency', width: 10 },
      ];
      for (const k of order) wp.addRow({ param_key: k, ...(meta.get(k) || {}) });
      styleHeader(wp);
    }

    if (wantMh) {
      const SKIP = new Set(['MhCells', 'RecycleCfg']);
      const sheetFromRows = (title, rows) => {
        const ws = wb.addWorksheet(title);
        const cols = rows.length ? Object.keys(rows[0]).filter(c => !SKIP.has(c) && c !== 'DateKey') : [];
        ws.columns = [
          { header: 'DateTime', key: '_dt', width: 14, style: { numFmt: 'yyyy-mm-dd' } },
          ...cols.map(c => ({ header: c, key: c, width: Math.max(10, Math.min(26, c.length + 2)) })),
        ];
        for (const r of rows) {
          const row = { _dt: toExcelDate(r.DateKey) };
          for (const c of cols) row[c] = num(r[c]);
          ws.addRow(row);
        }
        styleHeader(ws);
      };
      const saved = db.all('SELECT * FROM summary_table WHERE DateKey BETWEEN ? AND ? ORDER BY DateKey, GeneratedAt', [from, to]);
      const lastPerDay = {};
      for (const r of saved) lastPerDay[r.DateKey] = r; // later save wins (same as export-mh)
      const details = db.all('SELECT * FROM detail_table WHERE DateKey BETWEEN ? AND ? ORDER BY DateKey', [from, to]);
      const detailByDay = Object.fromEntries(details.map(d => [d.DateKey, d]));

      // MH_summary: per-phase values (from detail_table) placed just before their total column
      const P = [1, 2, 3, 4];
      const BEFORE = {
        RWS_TotalF: ['RWS1_P1F', 'RWS1_P2F', 'RWS2_P3F', 'RWS2_P4F'],
        Cl_Total_tonuse: [...P.map(p => `PreCl_P${p}tonuse`), ...P.map(p => `PosCl_P${p}tonuse`)],
        Alum_Total_tonuse: P.map(p => `Alum_P${p}tonuse`),
        Pacl_Total_tonuse: P.map(p => `Pacl_P${p}tonuse`),
        Polymer_Total_tonuse: P.map(p => `Polymer_P${p}tonuse`),
        FRT_Avg: P.map(p => `FRT_P${p}`),
        Sludge_drain_Total: P.map(p => `Sludge_drain_P${p}`),
        Wash_water_Total: P.map(p => `Wash_water_P${p}`),
      };
      // dose target / actual (mg/L) per phase, just after the chemical's total use
      const dose = (...chems) => chems.flatMap(c => ['targer', 'actual'].flatMap(k => P.map(p => `${c}_P${p}${k}_dose`)));
      const AFTER = {
        Cl_Total_tonuse: dose('PreCl', 'PosCl'),
        Alum_Total_tonuse: dose('Alum'),
        Pacl_Total_tonuse: dose('Pacl'),
      };
      const withPhases = s => {
        const d = detailByDay[s.DateKey] || {};
        const out = {};
        const put = pc => {
          // no polymer dosing data per phase — 0 when the day's polymer total is 0
          out[pc] = pc.startsWith('Polymer_') ? (s.Polymer_Total_tonuse === 0 ? 0 : null) : (d[pc] ?? null);
        };
        for (const [col, v] of Object.entries(s)) {
          (BEFORE[col] || []).forEach(put);
          out[col] = v;
          (AFTER[col] || []).forEach(put);
        }
        return out;
      };
      sheetFromRows('MH_summary', Object.values(lastPerDay).map(withPhases));
      sheetFromRows('MH_detail', details);
    }

    const be = d => `${+d.slice(0, 4) + 543}-${d.slice(5)}`;
    const name = from === to ? `DailyReport_table_${be(from)}` : `DailyReport_table_${be(from)}_${be(to)}`;
    require('../services/sendFile').sendFile(res, 'xlsx', name, await wb.xlsx.writeBuffer(), 'dailyreport_table');
  } catch (e) {
    console.error('[write/table]', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.get('/nodes', requireAuth, (req, res) => {
  const { date, slot } = req.query;
  if (!date || !slot) return res.status(400).json({ error: 'date and slot required' });
  const db = getDb();
  let rows = db.all(
    'SELECT param_key, trans_value FROM node_records WHERE trans_dtm = ? AND trans_time = ?',
    [date, slot]
  );

  if (slot === 'daily') {
    const nodesConfig = getNodesConfig();
    const dailyParamKeys = (nodesConfig.nodes || [])
      .flatMap(node => node.parameters || [])
      .filter(param => param.frequency === 'daily')
      .map(param => param.param_key);

    if (dailyParamKeys.length > 0) {
      const placeholders = dailyParamKeys.map(() => '?').join(', ');
      const dailyRows = db.all(
        `SELECT nr.param_key, nr.trans_value
           FROM node_records nr
           JOIN (
             SELECT param_key, MAX(recorded_at) AS latest_recorded_at
             FROM node_records
             WHERE trans_dtm = ?
               AND param_key IN (${placeholders})
             GROUP BY param_key
           ) latest
             ON latest.param_key = nr.param_key
            AND latest.latest_recorded_at = nr.recorded_at
          WHERE nr.trans_dtm = ?`,
        [date, ...dailyParamKeys, date]
      );

      const byKey = new Map(rows.map(row => [row.param_key, row]));
      for (const row of dailyRows) byKey.set(row.param_key, row);
      rows = Array.from(byKey.values());
    }
  }

  const values = {};
  for (const r of rows) values[normalizeParamKey(r.param_key)] = r.trans_value;

  if (slot === 'daily') {
    const legacyJarRows = db.all(
      `SELECT param_key, trans_time, trans_value
         FROM node_records
        WHERE trans_dtm = ?
          AND param_key LIKE 'JarTest.%'
          AND trans_time <> 'daily'
        ORDER BY recorded_at ASC, id ASC`,
      [date]
    );
    applyJarTestLegacyReadCompat(values, legacyJarRows);
  }

  res.json({ date, slot, values });
});

// Write records to AquaDAT via GraphQL
router.post('/', requireAuth, async (req, res) => {
  const token = req.cookies.aquadat_token;
  const { records } = req.body;
  if (!Array.isArray(records) || records.length === 0) {
    return res.status(400).json({ error: 'records array required' });
  }
  try {
    const result = await writeData(token, records);
    res.json({ ok: true, result });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// bypass token = login ตอนออฟไลน์ (stage 0) — ไม่มีตัวตนจริง ต้องให้ผู้ใช้เลือกชื่อผู้บันทึกเอง (กรณีที่ 4)
function isBypassToken(token) {
  return String(token || '').endsWith('.bypass');
}

// รายชื่อนักวิทยาศาสตร์ (CAR whitelist กลุ่ม 1) สำหรับ dropdown ผู้บันทึกตอนออฟไลน์
function scientistRecorders(db) {
  return db.all(
    `SELECT name, shift, position_label FROM car_whitelist WHERE group_code = '1' ORDER BY name`);
}

// GET /api/write/recorders — dropdown ผู้บันทึก (กลุ่ม 1)
router.get('/recorders', requireAuth, (req, res) => {
  try {
    res.json(scientistRecorders(getDb()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function serverTimeShiftRange() {
  const h = new Date().getHours();  // local server time
  if (h >= 0  && h < 8)  return '00-08';
  if (h >= 8  && h < 16) return '08-16';
  return '16-24';
}

// Write node-based records: save to local DB + forward to AquaDAT for params that have configparam_id
router.post('/nodes', requireAuth, async (req, res) => {
  const token = req.cookies.aquadat_token;
  rememberToken(token);   // ให้ queueWorker มี token จริงไว้ retry aquadat_queue
  const { records, plant_id, recorder_name } = req.body;
  if (!Array.isArray(records) || records.length === 0) {
    return res.status(400).json({ error: 'records array required' });
  }

  const paramMap = getParamMap();
  const db = getDb();

  // กรณีที่ 4: ออฟไลน์ (bypass) ต้องเลือกผู้บันทึกจาก whitelist กลุ่ม 1 — ไม่งั้นไม่ให้บันทึก
  const bypass = isBypassToken(token);
  if (bypass && !scientistRecorders(db).some(p => p.name === recorder_name)) {
    return res.status(400).json({ error: 'โหมดออฟไลน์: กรุณาเลือกผู้บันทึก (Whitelist กลุ่ม 1) ก่อนบันทึก' });
  }
  const derivedRecords = buildDerivedJarTestRecords(records);
  const mergedMap = new Map();
  for (const r of records) {
    mergedMap.set(`${normalizeParamKey(r.param_key)}|${r.trans_dtm}|${r.trans_time}`, { ...r, param_key: normalizeParamKey(r.param_key) });
  }
  for (const r of derivedRecords) {
    mergedMap.set(`${normalizeParamKey(r.param_key)}|${r.trans_dtm}|${r.trans_time}`, { ...r, param_key: normalizeParamKey(r.param_key) });
  }
  const finalRecords = Array.from(mergedMap.values());

  // Save all records locally
  const now = nowTH();
  for (const r of finalRecords) {
    db.run(
      `INSERT OR REPLACE INTO node_records
        (param_key, trans_dtm, trans_time, trans_value, recorded_at)
       VALUES (?, ?, ?, ?, ?)`,
      [r.param_key, r.trans_dtm, r.trans_time, r.trans_value, now]
    );
  }
  // KPI audit trail: ผู้บันทึกของแถว node_record_log ที่ trigger เพิ่งสร้าง (recorded_at = now ของ request นี้)
  require('../services/kpi/events').stampRecordLog(now, { actor: recorder_name || null, source: 'form' });
  persist();

  // Forward to AquaDAT only records that have configparam_id
  const aquadatRecords = finalRecords
    .filter(r => paramMap[r.param_key]?.configparam_id)
    .map(r => ({
      trans_type: 'RWS',
      configparam_id: paramMap[r.param_key].configparam_id,
      plant_id: plant_id || 2,
      trans_dtm: r.trans_dtm,
      trans_time: r.trans_time,
      trans_value: r.trans_value,
    }));

  let aquadatResult = null;
  let aquadatError = null;
  if (aquadatRecords.length > 0) {
    try {
      aquadatResult = await writeData(token, aquadatRecords);
    } catch (err) {
      aquadatError = err.message;
      console.error('[write/nodes] AquaDAT write failed:', err.message);
      const transDtm = finalRecords[0]?.trans_dtm ?? '';
      const newTransTime = aquadatRecords[0]?.trans_time;
      const newCfgIds = new Set(aquadatRecords.map(r => r.configparam_id));
      // Remove stale queue rows for the exact same (date, slot, overlapping params)
      // Must match trans_time from payload — not just trans_dtm — to avoid cross-slot data loss
      const existingRows = db.all(
        `SELECT id, payload FROM aquadat_queue WHERE trans_dtm = ? AND status IN ('pending','dead')`,
        [transDtm]
      );
      for (const row of existingRows) {
        try {
          const p = JSON.parse(row.payload);
          const sameSlot = p[0]?.trans_time === newTransTime;
          const overlaps = p.some(r => newCfgIds.has(r.configparam_id));
          if (sameSlot && overlaps) db.run(`DELETE FROM aquadat_queue WHERE id = ?`, [row.id]);
        } catch {}
      }
      db.run(
        `INSERT INTO aquadat_queue (created_at, trans_dtm, payload, status) VALUES (?, ?, ?, 'pending')`,
        [now, transDtm, JSON.stringify(aquadatRecords)]
      );
      persist();
    }
  }

  // Save recorder per shift (shift determined by server clock at time of submission)
  // กรณีที่ 4 — ลำดับความสำคัญในผลัด 8 ชม.: ชื่อจาก login จริงมาก่อนเสมอ (ทับแถว bypass ได้)
  // ส่วนชื่อจาก dropdown (bypass) ลงได้เฉพาะเมื่อผลัดนั้นยังไม่มีชื่อจาก login → ถ้าทั้งผลัดเป็น bypass ก็ใช้ชื่อที่เลือก
  if (recorder_name) {
    const shift = serverTimeShiftRange();
    const wlEntry = db.get('SELECT position_label FROM car_whitelist WHERE name = ? LIMIT 1', [recorder_name]);
    const posLabel = wlEntry?.position_label || null;
    const transDate = finalRecords[0]?.trans_dtm;
    const source = bypass ? 'bypass' : 'login';
    if (transDate) {
      db.run(
        `INSERT INTO slot_recorders (trans_dtm, shift_range, recorder_name, position_label, recorded_at, source)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(trans_dtm, shift_range) DO UPDATE SET
           recorder_name = excluded.recorder_name, position_label = excluded.position_label,
           recorded_at = excluded.recorded_at, source = excluded.source
         WHERE excluded.source = 'login' OR slot_recorders.source IS NOT 'login'`,
        [transDate, shift, recorder_name, posLabel, now, source]
      );
      persist();
    }
  }

  // Gather all recorder info for affected dates
  const recordersByDate = loadRecorders(db, [...new Set(finalRecords.map(r => r.trans_dtm))]);

  let excelResult = null;
  let excelError = null;
  try {
    excelResult = await writeToExcel(finalRecords, recordersByDate);
  } catch (err) {
    excelError = err.message;
    console.error('[write/nodes] Excel write failed:', err.message);
    const transDtmExcel = finalRecords[0]?.trans_dtm ?? '';
    db.run(
      `INSERT INTO excel_queue (created_at, trans_dtm, payload, status) VALUES (?, ?, ?, 'pending')`,
      [now, transDtmExcel, JSON.stringify({ records: finalRecords, recordersByDate })]
    );
    persist();
  }

  res.json({
    ok: true,
    saved: finalRecords.length,
    derived: derivedRecords.length,
    aquadat: aquadatRecords.length,
    aquadatResult,
    excelResult,
    warnings: {
      aquadat: aquadatError ?? null,
      excel: excelError ?? null,
    },
  });
});

// POST /api/write/dosage { date } — ปุ่ม "Query daily chemical dosing" (/record):
// เขียน Daily Dosage (ACTUAL) ลงไฟล์ DailyLab ใน excel_data_dir (เซลล์ X/Y/Z/AA แถว 4,5,7,9)
// วันนี้/เมื่อวาน → Daily Report ที่เพิ่ง QUERY (fetch-all) · เก่ากว่านั้น → ค่าที่ SAVE DB ไว้ (กฎเดียวกับ export.xlsx?dosage=1)
router.post('/dosage', requireAuth, async (req, res) => {
  const date = req.body?.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' });
  const { getCachedReport, isLiveReportDate, getSavedMhCells } = require('./dailyReport');
  const { dailyLabDosageCells, dailyLabDosageFromMh } = require('../services/dailyReport');

  let cells;
  if (isLiveReportDate(date)) {
    const report = getCachedReport(date);
    if (!report) return res.status(409).json({ error: 'ยังไม่ได้ QUERY Daily Report ของวันนั้น' });
    if (report.day_complete === false) return res.status(409).json({ error: 'วันยังไม่ครบ (ก่อน 24:00) — ยังบันทึก Daily Dosage ไม่ได้' });
    cells = dailyLabDosageCells(report);
  } else {
    const mh = getSavedMhCells(date);
    if (!mh) return res.status(409).json({ error: 'ยังไม่ได้ SAVE DB วันนั้นที่หน้า DAILY' });
    cells = dailyLabDosageFromMh(mh);
  }
  if (!Object.keys(cells).length) return res.status(409).json({ error: 'ไม่มีค่า Daily Dosage (ACTUAL) ที่คำนวณได้' });

  const payload = { records: [], recordersByDate: {}, cells: { [date]: cells } };
  try {
    const result = await writeToExcel([], {}, payload.cells);
    res.json({ ok: true, cells, result });
  } catch (err) {
    console.error('[write/dosage] Excel write failed:', err.message);
    const db = getDb();
    db.run(
      `INSERT INTO excel_queue (created_at, trans_dtm, payload, status) VALUES (?, ?, ?, 'pending')`,
      [nowTH(), date, JSON.stringify(payload)]
    );
    persist();
    res.json({ ok: false, queued: true, cells, error: err.message });
  }
});

// GET /api/write/queue — list pending/dead AquaDAT queue items
router.get('/queue', requireAuth, (req, res) => {
  const db = getDb();
  const items = db.all(
    `SELECT id, created_at, trans_dtm, attempts, last_error, status,
            'retry_' || trans_dtm || '_' || id AS script_name
       FROM aquadat_queue
      WHERE status IN ('pending', 'dead')
      ORDER BY created_at ASC`
  );
  const excelCount = db.get(`SELECT COUNT(*) AS n FROM excel_queue WHERE status IN ('pending', 'dead')`)?.n ?? 0;
  const excelLast = db.get(
    `SELECT last_error FROM excel_queue WHERE status IN ('pending', 'dead') AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1`
  );
  res.json({ items, count: items.length, excel_count: excelCount, excel_last_error: excelLast?.last_error ?? null });
});

// POST /api/write/queue/retry-excel — ปุ่ม retry ใน popup: ลองเขียน excel_queue ทันที แล้วบอกว่ายังค้างอยู่ไหม
router.post('/queue/retry-excel', requireAuth, async (req, res) => {
  const result = await processExcelQueue({ statuses: ['pending', 'dead'] });
  const db = getDb();
  const remaining = db.get(`SELECT COUNT(*) AS n FROM excel_queue WHERE status IN ('pending', 'dead')`)?.n ?? 0;
  const last = db.get(
    `SELECT last_error FROM excel_queue WHERE status IN ('pending', 'dead') AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1`
  );
  res.json({ ok: remaining === 0, ...result, remaining, last_error: last?.last_error ?? null });
});

// POST /api/write/queue/retry — retry all pending/dead items (AquaDAT ด้วย token ผู้ใช้ปัจจุบัน + Excel)
router.post('/queue/retry', requireAuth, async (req, res) => {
  const token = req.cookies.aquadat_token;
  rememberToken(token);
  const statuses = ['pending', 'dead'];
  const aquadat = token.endsWith('.bypass')
    ? { skipped: true, succeeded: 0, failed: 0 }
    : await processAquadatQueue(token, { statuses });
  const excel = await processExcelQueue({ statuses });
  res.json({
    ok: true,
    succeeded: aquadat.succeeded + excel.succeeded,
    failed: aquadat.failed + excel.failed,
    aquadat,
    excel,
  });
});

module.exports = router;
