// L3 Metric — คำนวณตัวชี้วัดจาก fact ตามช่วงเวลา (วัน/เดือน/ปีงบ) และมิติ (ทั้งหมด/สถานี/รหัส CAR)
// เก็บตัวตั้ง+ตัวหารเสมอ → รวมข้ามช่วงได้ถูกต้อง; ค่าที่คนกรอกเอง (baseline_manual) ไม่ถูกลบตอนคำนวณใหม่
const { getDb, nowTH } = require('../db');
const C = require('./config');
const { DEFINITIONS } = require('./definitions');

const DEF = Object.fromEntries(DEFINITIONS.map(d => [d.code, d]));

function seedDefinitions(db = getDb()) {
  const s = C.kpiSettings();
  const now = nowTH();
  for (const d of DEFINITIONS) {
    db.run(`INSERT INTO kpi_metric_definitions (code, def_version, tier, name_th, unit, direction, agg, description, target, sort, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(code) DO UPDATE SET def_version = excluded.def_version, tier = excluded.tier, name_th = excluded.name_th,
              unit = excluded.unit, direction = excluded.direction, agg = excluded.agg, description = excluded.description,
              target = excluded.target, sort = excluded.sort, updated_at = excluded.updated_at`,
      [d.code, C.DEF_VERSION, d.tier, d.name_th, d.unit, d.direction, d.agg, d.description, s.targets[d.code] ?? d.target ?? null, d.sort, now]);
  }
}

// ── ตัวปล่อยข้อมูลของแต่ละตัวชี้วัด: emit(source, ymd, dims, num, den, sample) ─────
// dims: [[dim_type, dim_value], ...] — 'all' ถูกเพิ่มให้เสมอ
function loadCtx(db, from, to) {
  const s = C.kpiSettings();
  const inRange = 'BETWEEN ? AND ?';
  return {
    s,
    episodes: db.all(`SELECT source, start_date, node_id, max_level, status, car_id FROM kpi_exceedance_episodes
                       WHERE is_test = 0 AND start_date ${inRange}`, [from, to]),
    cars: db.all('SELECT * FROM kpi_car_facts WHERE deleted = 0'),
    slots: db.all(`SELECT trans_dtm, node_id, status, COUNT(*) AS n FROM kpi_slot_expectations
                    WHERE trans_dtm ${inRange} GROUP BY trans_dtm, node_id, status`, [from, to]),
    notifs: db.all(`SELECT substr(at, 1, 10) AS d, at, COUNT(*) AS n, SUM(COALESCE(minutes, ?)) AS m FROM notification_log
                     WHERE kind IN ('resend', 'chase') AND ok = 1 GROUP BY at`, [s.chase_minutes_default]),
    periods: db.all('SELECT started_at, sync_result FROM scenario_periods WHERE is_test = 0 AND sync_result IS NOT NULL'),
  };
}

const ymdOf = v => C.ymdTH(C.toMs(v));

const EMITTERS = {
  breach_escalation_pct(ctx, emit) {
    for (const e of ctx.episodes) emit(e.source, e.start_date, [['node', e.node_id]], e.max_level === 'red' ? 1 : 0, 1);
  },
  breach_to_close_h(ctx, emit) {
    for (const c of ctx.cars) {
      if (!c.is_closed || c.lead_time_h == null || c.lead_time_h < 0) continue;
      emit(c.source, ymdOf(c.closed_at), [['prefix', c.prefix || '-']], c.lead_time_h, 1, c.lead_time_h);
    }
  },
  on_time_pct(ctx, emit) {
    for (const r of ctx.slots) {
      if (!['on_time', 'late', 'missing'].includes(r.status)) continue;
      emit('live', r.trans_dtm, [['node', r.node_id]], r.status === 'on_time' ? r.n : 0, r.n);
    }
  },
  chase_count(ctx, emit) {
    for (const r of ctx.notifs) emit('live', ymdOf(r.at), [], r.n, null);
    for (const c of ctx.cars) if (c.source === 'baseline' && c.n_chase) emit('baseline', ymdOf(c.found_at), [], c.n_chase, null);
  },
  chase_cost_thb(ctx, emit) {
    const rate = Number(ctx.s.labor_rate_thb_per_hour);
    if (!Number.isFinite(rate) || rate <= 0) return;
    for (const r of ctx.notifs) emit('live', ymdOf(r.at), [], (r.m / 60) * rate, null);
    for (const c of ctx.cars) if (c.source === 'baseline' && c.chase_minutes) emit('baseline', ymdOf(c.found_at), [], (c.chase_minutes / 60) * rate, null);
  },
  blue_contained_count(ctx, emit) {
    for (const e of ctx.episodes) if (e.max_level === 'blue' && e.status === 'recovered') emit(e.source, e.start_date, [['node', e.node_id]], 1, null);
  },
  red_with_car_pct(ctx, emit) {
    for (const e of ctx.episodes) if (e.source === 'live' && e.max_level === 'red') emit('live', e.start_date, [['node', e.node_id]], e.car_id ? 1 : 0, 1);
  },
  car_issued_count(ctx, emit) {
    for (const c of ctx.cars) emit(c.source, ymdOf(c.issued_at || c.found_at), [['prefix', c.prefix || '-']], 1, null);
  },
  car_on_time_close_pct(ctx, emit) {
    const today = C.todayTH();
    for (const c of ctx.cars) {
      if (c.source !== 'live' || !c.deadline_at || c.final_status === 70) continue;
      const d = String(c.deadline_at).slice(0, 10);
      if (d >= today) continue;   // ยังไม่ครบกำหนด
      emit('live', d, [['prefix', c.prefix || '-']], c.is_closed && !c.overdue ? 1 : 0, 1);
    }
  },
  record_completeness_pct(ctx, emit) {
    for (const r of ctx.slots) {
      if (r.status === 'pending') continue;
      emit('live', r.trans_dtm, [['node', r.node_id]], r.status === 'missing' ? 0 : r.n, r.n);
    }
  },
  threshold_sync_ok_pct(ctx, emit) {
    for (const p of ctx.periods) emit('live', ymdOf(p.started_at), [], /^(failed|skipped)/i.test(p.sync_result) ? 0 : 1, 1);
  },
};

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function finalize(code, b) {
  const agg = DEF[code].agg;
  let value = null, extra = null;
  if (agg === 'ratio') value = b.den ? (b.num / b.den) * 100 : null;
  else if (agg === 'mean') {
    value = b.den ? b.num / b.den : null;
    const xs = b.samples.slice().sort((x, y) => x - y);
    if (xs.length) extra = { median: quantile(xs, 0.5), p90: quantile(xs, 0.9), n: xs.length };
  } else value = b.num;
  return { value, extra };
}

// bucketOf(ymd) → [{ period_type, period_start }] · คืน Map ของ bucket
function aggregate(ctx, codes, bucketOf, inRange) {
  const buckets = new Map();
  for (const code of codes) {
    const emit = (source, ymd, dims, num, den, sample) => {
      if (!ymd || !inRange(ymd)) return;
      for (const { period_type, period_start } of bucketOf(ymd)) {
        for (const [dim_type, dim_value] of [['all', ''], ...dims]) {
          const k = [code, source, period_type, period_start, dim_type, dim_value ?? '-'].join('\u0001');
          let b = buckets.get(k);
          if (!b) buckets.set(k, b = { code, source, period_type, period_start, dim_type, dim_value: dim_value ?? '-', num: 0, den: 0, samples: [] });
          b.num += num || 0;
          if (den != null) b.den += den;
          if (sample != null) b.samples.push(sample);
        }
      }
    };
    EMITTERS[code](ctx, emit);
  }
  return buckets;
}

// คำนวณแล้วเก็บทุกช่วง (วัน/เดือน/ปีงบ) — ลบค่าเก่าของ source live/baseline ก่อน (ค่า baseline_manual คงไว้)
function buildMetricValues() {
  const db = getDb();
  seedDefinitions(db);
  const ctx = loadCtx(db, '0000-01-01', '9999-12-31');
  const buckets = aggregate(ctx, Object.keys(EMITTERS),
    ymd => C.PERIOD_TYPES.map(t => ({ period_type: t, period_start: C.periodStart(t, ymd) })), () => true);
  const now = nowTH();
  const { tx } = require('./facts');
  tx(db, () => {
    db.run("DELETE FROM kpi_metric_values WHERE source IN ('live', 'baseline') AND def_version = ?", [C.DEF_VERSION]);
    for (const b of buckets.values()) {
      const { value, extra } = finalize(b.code, b);
      db.run(`INSERT OR REPLACE INTO kpi_metric_values
        (metric_code, def_version, period_type, period_start, dim_type, dim_value, source, numerator, denominator, value, extra, computed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [b.code, C.DEF_VERSION, b.period_type, b.period_start, b.dim_type, b.dim_value, b.source, b.num,
          DEF[b.code].agg === 'sum' ? null : b.den, value, extra ? JSON.stringify(extra) : null, now]);
    }
  });
  return { values: buckets.size };
}

// สรุปช่วงใดก็ได้ (ไม่เก็บลง DB) — ใช้กับหน้าสืบค้น: live ในช่วงที่เลือก เทียบ baseline ทั้งหมดที่มี
function summarize({ from, to, dimType = 'all' }) {
  const db = getDb();
  const ctx = loadCtx(db, '0000-01-01', '9999-12-31');
  const live = aggregate(ctx, Object.keys(EMITTERS), () => [{ period_type: 'range', period_start: from }], ymd => ymd >= from && ymd <= to);
  const base = aggregate(ctx, Object.keys(EMITTERS), () => [{ period_type: 'range', period_start: 'baseline' }], () => true);
  const s = C.kpiSettings();
  const manual = db.all("SELECT metric_code, value, numerator, denominator, period_start, note FROM kpi_metric_values WHERE source = 'baseline_manual' AND def_version = ?", [C.DEF_VERSION]);
  const pick = (map, code, source) => {
    const out = [];
    for (const b of map.values()) if (b.code === code && b.source === source && b.dim_type === dimType) out.push({ ...b, ...finalize(code, b), samples: undefined });
    return dimType === 'all' ? out[0] || null : out;
  };
  // ตัวชี้วัดแบบ sum (เช่น จำนวนครั้งตามงาน) เทียบกันได้ต้องเป็น "ต่อปี" — คิด rate ต่อ 365 วันจากจำนวนวันของช่วง
  // baseline: ช่วงวันของข้อมูล baseline ทั้งหมด (ค่าแลปย้อนหลัง + ทะเบียน CAR กระดาษ) · ค่าที่กรอกเอง = ค่าต่อปีอยู่แล้ว
  const days = C.datesBetween(from, to).length;
  const span = db.get(`SELECT MIN(d) AS a, MAX(d) AS z FROM (
      SELECT trans_dtm AS d FROM kpi_baseline_records
      UNION ALL SELECT substr(COALESCE(found_at, issued_at), 1, 10) FROM kpi_car_facts WHERE source = 'baseline')`);
  const baseDays = span?.a ? C.datesBetween(span.a, span.z).length : 0;
  return { days, baseline_days: baseDays, baseline_range: span?.a ? span : null, metrics: DEFINITIONS.slice().sort((a, b) => a.sort - b.sort).map(d => {
    const cur = pick(live, d.code, 'live');
    let baseline = pick(base, d.code, 'baseline');
    const m = manual.filter(x => x.metric_code === d.code);
    if (dimType === 'all' && m.length) {
      // ค่าที่กรอกเอง: ใช้ค่าล่าสุด (ตาม period_start)
      const last = m.sort((a, b) => String(a.period_start).localeCompare(String(b.period_start))).at(-1);
      baseline = { value: last.value, num: last.numerator, den: last.denominator, manual: true, note: last.note, period_start: last.period_start };
    }
    return {
      ...d, target: s.targets[d.code] ?? d.target ?? null,
      current: cur, baseline,
      per_year: d.agg === 'sum' && cur && days ? (cur.value * 365) / days : null,
      baseline_per_year: d.agg !== 'sum' || !baseline ? null
        : baseline.manual ? baseline.value : baseDays ? (baseline.value * 365) / baseDays : null,
    };
  }) };
}

module.exports = { seedDefinitions, buildMetricValues, summarize, EMITTERS };
