// L2 Fact builders — สร้างจาก L1 ได้ใหม่ทุกครั้ง (ลบ-แล้ว-ใส่ ตามช่วงวันที่) · กติกา: docs/kpi_decision_log.md
const { getDb, nowTH } = require('../db');
const { isBreach, applyEpidemic } = require('../scenario');
const C = require('./config');

const EPIDEMIC_ID = 0;
const slotOrder = slot => (/^\d{2}:\d{2}$/.test(String(slot)) ? String(slot) : '99:99');
const slotIso = (date, slot) => (/^\d{2}:\d{2}$/.test(String(slot)) ? `${date}T${slot}:00.000+07:00` : `${date}T23:59:59.999+07:00`);
const num = v => { const x = parseFloat(v); return Number.isFinite(x) ? x : null; };

// เขียนหลายพันแถวต่อรอบ → ทำใน transaction เดียว (ไม่งั้น node-sqlite3-wasm sync ไฟล์ทุกแถว ช้ามาก)
function tx(db, fn) {
  db.run('BEGIN');
  try { const r = fn(); db.run('COMMIT'); return r; }
  catch (e) { try { db.run('ROLLBACK'); } catch { /* already closed */ } throw e; }
}

// ── เกณฑ์ ณ เวลา (เร็วกว่า scenarioHistory.makeResolver: โหลดช่วงทั้งหมดครั้งเดียว ไม่ query ต่อแถว) ──
function makePeriodResolver(db) {
  const periods = db.all('SELECT * FROM scenario_periods ORDER BY started_at ASC, id ASC');
  const thrCache = new Map();
  const revRows = (sid, rev) => db.all(
    'SELECT param_key, lcl AS min, ucl AS max FROM scenario_period_thresholds WHERE scenario_id = ? AND rev = ?', [sid, rev]);
  function thresholds(p) {
    if (!p) return {};
    if (!thrCache.has(p.id)) {
      let list = revRows(p.scenario_id, p.rev);
      if (p.epidemic && p.epidemic_rev) list = applyEpidemic(list, revRows(EPIDEMIC_ID, p.epidemic_rev));
      thrCache.set(p.id, Object.fromEntries(list.map(t => [t.param_key, t])));
    }
    return thrCache.get(p.id);
  }
  // ช่วงสุดท้ายที่เริ่ม ≤ ts (ไม่มี = ช่วงแรกสุด เหมือน scenarioHistory.periodAt)
  function periodAt(ts) {
    let lo = 0, hi = periods.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (periods[mid].started_at <= ts) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found >= 0 ? periods[found] : periods[0] || null;
  }
  return (date, slot) => { const p = periodAt(slotIso(date, slot)); return { period: p, thr: thresholds(p) }; };
}

// ค่าที่ใช้ตัดสินสี: AquaDAT snapshot แล้วทับด้วย node_records (ค่าที่คนแก้ชนะ — เหมือน /api/progress/trend)
function loadRecords(db, source, from, to) {
  if (source === 'baseline') {
    return db.all('SELECT param_key, trans_dtm, trans_time, trans_value FROM kpi_baseline_records WHERE trans_dtm BETWEEN ? AND ?', [from, to]);
  }
  const map = new Map();
  for (const r of db.all('SELECT param_key, trans_dtm, trans_time, trans_value FROM aquadat_snapshots WHERE trans_dtm BETWEEN ? AND ?', [from, to])) {
    map.set(`${r.param_key}|${r.trans_dtm}|${r.trans_time}`, r);
  }
  for (const r of db.all('SELECT param_key, trans_dtm, trans_time, trans_value FROM node_records WHERE trans_dtm BETWEEN ? AND ?', [from, to])) {
    map.set(`${r.param_key}|${r.trans_dtm}|${r.trans_time}`, r);
  }
  return [...map.values()];
}

// ── เหตุการณ์หลุดเกณฑ์ (episode) ───────────────────────────────────────────
// กติกาเดียวกับสีบนจอ (scenario.breachMarks): ตัวอย่างแรกที่เกิน = น้ำเงิน, เกินติดกันตั้งแต่ตัวที่ 2 = แดง,
// ตัวอย่างที่เข้าเกณฑ์ (หรือรอบที่ไม่มีเกณฑ์) = จบ episode, ค่าที่ไม่ใช่ตัวเลขข้ามไป
function computeEpisodes(records, resolve, idx) {
  const byParam = {};
  for (const r of records) (byParam[r.param_key] ||= []).push(r);
  const out = [];
  for (const [key, rows] of Object.entries(byParam)) {
    rows.sort((a, b) => (a.trans_dtm + slotOrder(a.trans_time)).localeCompare(b.trans_dtm + slotOrder(b.trans_time)));
    let cur = null;
    for (const r of rows) {
      const v = num(r.trans_value);
      if (r.trans_value === '' || r.trans_value == null || v === null) continue;
      const { period, thr } = resolve(r.trans_dtm, r.trans_time);
      const t = thr[key];
      const ts = slotIso(r.trans_dtm, r.trans_time);
      if (isBreach(v, t)) {
        if (!cur) {
          cur = {
            param_key: key, node_id: idx[key]?.node_id || null, configparam_id: idx[key]?.configparam_id ?? null,
            start_date: r.trans_dtm, start_slot: r.trans_time, first_breach_at: ts, first_value: v,
            direction: t.max != null && v > t.max ? 'above' : 'below', lcl: t.min ?? null, ucl: t.max ?? null,
            period_id: period?.id ?? null, scenario_id: period?.scenario_id ?? null, rev: period?.rev ?? null,
            is_test: period?.is_test ? 1 : 0, n_breach: 0, max_level: 'blue', red_at: null,
          };
        }
        cur.n_breach += 1;
        if (cur.n_breach === 2) { cur.max_level = 'red'; cur.red_at = ts; }
        cur.last_breach_at = ts;
        if (period?.id !== cur.period_id) cur.scenario_changed = 1;
        if (period?.is_test) cur.is_test = 1;
      } else if (cur) {
        out.push({ ...cur, recovered_at: ts, recovered_value: v, status: 'recovered' });
        cur = null;
      }
    }
    if (cur) out.push({ ...cur, recovered_at: null, recovered_value: null, status: 'open' });
  }
  return out;
}

// จับคู่ episode ↔ CAR: (1) ผูกด้วยมือ (2) configparam_id ตรงและเวลาที่พบอยู่ในช่วง (3) alarm ของ Event Class พารามิเตอร์เดียวกันที่ออก CAR
function linkCars(db, episodes, windowH) {
  const manual = new Map(db.all('SELECT episode_key, car_id FROM kpi_episode_car_links').map(r => [r.episode_key, r.car_id]));
  const cars = db.all('SELECT id, unique_key, configparam_id, record_datetime FROM car_log WHERE deleted_at IS NULL')
    .map(c => ({ ...c, found: C.toMs(c.record_datetime) }));
  const byKey = new Map(cars.map(c => [c.unique_key, c]));
  let occ = [];
  try {
    occ = db.all(`SELECT o.first_seen_at, o.car_key, c.param_key FROM event_occurrences o
                   JOIN event_classes c ON c.event_class_id = o.event_class_id
                  WHERE o.car_key IS NOT NULL AND c.param_key IS NOT NULL`)
      .map(o => ({ ...o, at: C.toMs(o.first_seen_at), car: byKey.get(o.car_key) })).filter(o => o.car);
  } catch { /* ตาราง event_* อาจยังไม่มี */ }
  const nowMs = Date.now();
  for (const e of episodes) {
    if (manual.has(e.episode_key)) { e.car_id = manual.get(e.episode_key); e.car_link = 'manual'; continue; }
    const lo = C.toMs(e.first_breach_at) - 3 * 3600e3;
    const hi = (C.toMs(e.recovered_at) ?? nowMs) + windowH * 3600e3;
    const inWin = t => t != null && t >= lo && t <= hi;
    const cand = [
      ...cars.filter(c => e.configparam_id != null && c.configparam_id === e.configparam_id && inWin(c.found)).map(c => ({ id: c.id, t: c.found })),
      ...occ.filter(o => o.param_key === e.param_key && inWin(o.at)).map(o => ({ id: o.car.id, t: o.at })),
    ].sort((a, b) => a.t - b.t);
    e.car_id = cand[0]?.id ?? null;
    e.car_link = cand.length ? 'auto' : null;
  }
}

function buildEpisodes({ source = 'live', from, to }) {
  const db = getDb();
  const s = C.kpiSettings();
  const idx = C.paramIndex();
  // ขยายช่วงย้อนหลังให้ครอบ episode ที่ยังเปิดอยู่/ต่อเนื่องเข้ามาในช่วง (ไม่งั้นจุดเริ่มของ episode จะผิด)
  let scanFrom = C.addDays(from, -7);
  const carry = db.get(`SELECT MIN(start_date) AS d FROM kpi_exceedance_episodes
                         WHERE source = ? AND start_date < ? AND (status = 'open' OR substr(last_breach_at, 1, 10) >= ?)`,
    [source, scanFrom, scanFrom])?.d;
  if (carry) scanFrom = carry;

  const records = loadRecords(db, source, scanFrom, to);
  const episodes = computeEpisodes(records, makePeriodResolver(db), idx);
  const firstSeen = source === 'live' ? new Map(db.all(
    'SELECT param_key, trans_dtm, trans_time, first_at FROM record_first_seen WHERE trans_dtm BETWEEN ? AND ?', [scanFrom, to])
    .map(r => [`${r.param_key}|${r.trans_dtm}|${r.trans_time}`, r.first_at])) : new Map();
  for (const e of episodes) {
    e.episode_key = `${source}|${e.param_key}|${e.start_date}|${e.start_slot}`;
    e.first_seen_at = firstSeen.get(`${e.param_key}|${e.start_date}|${e.start_slot}`) || null;
  }
  if (source === 'live') linkCars(db, episodes, s.car_match_window_h);

  const now = nowTH();
  tx(db, () => {
  db.run('DELETE FROM kpi_exceedance_episodes WHERE source = ? AND start_date BETWEEN ? AND ?', [source, scanFrom, to]);
  for (const e of episodes) {
    db.run(`INSERT OR REPLACE INTO kpi_exceedance_episodes
      (episode_key, source, param_key, node_id, configparam_id, start_date, start_slot, first_breach_at, first_value, direction,
       lcl, ucl, period_id, scenario_id, rev, scenario_changed, n_breach, max_level, red_at, last_breach_at, recovered_at,
       recovered_value, status, first_seen_at, car_id, car_link, is_test, def_version, computed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [e.episode_key, source, e.param_key, e.node_id, e.configparam_id, e.start_date, e.start_slot, e.first_breach_at, e.first_value,
        e.direction, e.lcl, e.ucl, e.period_id, e.scenario_id, e.rev, e.scenario_changed ? 1 : 0, e.n_breach, e.max_level, e.red_at,
        e.last_breach_at, e.recovered_at, e.recovered_value, e.status, e.first_seen_at, e.car_id ?? null, e.car_link ?? null,
        e.is_test, C.DEF_VERSION, now]);
  }
  });
  return { source, from: scanFrom, to, records: records.length, episodes: episodes.length,
    red: episodes.filter(e => e.max_level === 'red').length };
}

// ── CAR facts (สร้างใหม่ทั้งตารางทุกครั้ง — จำนวนใบน้อย) ───────────────────
function stepTimes(steps) {
  const first = {}, last = {};
  let reverts = 0;
  for (const st of steps) {
    const t = C.toMs(st.at_th) ?? C.toMs(st.updated_at);
    if (String(st.step).startsWith('revert:')) reverts++;
    const code = st.to_status ?? (/^\d+$/.test(st.step) ? Number(st.step) : null);
    if (code == null || t == null || st.step === 'edited' || st.step === 'deleted') continue;
    if (first[code] == null) first[code] = t;
    last[code] = t;
  }
  return { first, last, reverts };
}

function buildCarFacts() {
  const db = getDb();
  const s = C.kpiSettings();
  const now = nowTH();
  const nowMs = Date.now();
  const epiByCar = new Map();
  for (const r of db.all("SELECT car_id, MIN(first_breach_at) AS t FROM kpi_exceedance_episodes WHERE source = 'live' AND car_id IS NOT NULL GROUP BY car_id")) {
    epiByCar.set(r.car_id, C.toMs(r.t));
  }
  const notif = new Map();
  for (const r of db.all(`SELECT target_id, kind, COUNT(*) AS n, SUM(COALESCE(minutes, 0)) AS m, SUM(CASE WHEN minutes IS NULL THEN 1 ELSE 0 END) AS nm
                            FROM notification_log WHERE target_type = 'car' AND kind IN ('resend', 'chase') AND ok = 1 GROUP BY target_id, kind`)) {
    const o = notif.get(r.target_id) || { resend: 0, chase: 0, minutes: 0 };
    o[r.kind] += r.n;
    o.minutes += r.m + r.nm * s.chase_minutes_default;
    notif.set(r.target_id, o);
  }
  const stepsBy = new Map();
  for (const st of db.all('SELECT * FROM car_steps ORDER BY id')) {
    if (!stepsBy.has(st.car_id)) stepsBy.set(st.car_id, []);
    stepsBy.get(st.car_id).push(st);
  }

  const cars = db.all('SELECT * FROM car_log');
  tx(db, () => {
  db.run("DELETE FROM kpi_car_facts WHERE source = 'live'");
  for (const c of cars) {
    const { first, last, reverts } = stepTimes(stepsBy.get(c.id) || []);
    const issued = C.toMs(c.issued_at);
    let found = C.toMs(c.record_datetime) ?? issued;
    const epi = epiByCar.get(c.id);
    if (epi != null && (found == null || epi < found)) found = epi;
    const status = c.status_code || 10;
    const closed = status === 60 ? (last[60] ?? null) : null;
    const rejected = status === 70 ? (last[70] ?? null) : null;
    const deadline = c.deadline_at ? C.toMs(`${String(c.deadline_at).slice(0, 10)}T23:59:59+07:00`) : null;
    const endMs = closed ?? rejected ?? nowMs;
    let fd = {};
    try { fd = JSON.parse(c.form_data || '{}'); } catch { /* ignore */ }
    const n = notif.get(String(c.id)) || { resend: 0, chase: 0, minutes: 0 };
    const number = c.car_number || c.deleted_car_number || null;
    db.run(`INSERT INTO kpi_car_facts
      (car_id, source, car_number, car_type, prefix, system_type, issue_type, found_at, issued_at, responded_at, approved_at,
       validated_at, closed_at, rejected_at, deadline_at, final_status, is_closed, lead_time_h, response_h, overdue,
       n_forwards, n_reverts, n_resend, n_chase, chase_minutes, receiver_dept, deleted, def_version, computed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [c.id, 'live', number, c.car_type || 'CAR', number ? number.split(' ')[0] : null, c.system_type, c.issue_type,
        C.isoTH(found), C.isoTH(issued), C.isoTH(first[20] ?? null), C.isoTH(first[30] ?? null), C.isoTH(first[50] ?? null),
        C.isoTH(closed), C.isoTH(rejected), c.deadline_at || null, status, closed != null ? 1 : 0,
        closed != null ? C.hours(found, closed) : null, first[20] != null ? C.hours(issued, first[20]) : null,
        deadline != null && endMs > deadline ? 1 : 0,
        (fd.s2_forwards || []).filter(f => f.type === 'forward').length, reverts, n.resend, n.chase, n.minutes,
        c.assignee_dept || c.receiver_dept || null, c.deleted_at ? 1 : 0, C.DEF_VERSION, now]);
  }

  // baseline (ทะเบียน CAR กระดาษก่อนใช้ระบบ) — car_id ติดลบ เพื่อไม่ชนกับใบจริง
  db.run("DELETE FROM kpi_car_facts WHERE source = 'baseline'");
  for (const b of db.all('SELECT * FROM kpi_baseline_cars')) {
    const found = C.toMs(b.found_at) ?? C.toMs(b.issued_at);
    const closed = C.toMs(b.closed_at);
    const status = b.final_status || (closed != null ? 60 : 10);
    db.run(`INSERT INTO kpi_car_facts (car_id, source, car_number, car_type, prefix, system_type, found_at, issued_at, closed_at,
              final_status, is_closed, lead_time_h, n_chase, chase_minutes, def_version, computed_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [-b.id, 'baseline', b.car_number, b.car_type || 'CAR', b.car_number ? String(b.car_number).split(' ')[0] : null, b.system_type,
        C.isoTH(found), C.isoTH(C.toMs(b.issued_at)), C.isoTH(closed), status, status === 60 && closed != null ? 1 : 0,
        status === 60 && closed != null ? C.hours(found, closed) : null, b.n_chase || 0,
        (b.n_chase || 0) * s.chase_minutes_default, C.DEF_VERSION, now]);
  }
  });
  return { cars: cars.length };
}

// ── รอบที่ต้องบันทึก (ตรงเวลา / ช้า / ขาด) ──────────────────────────────────
const SLOTS = { '2h': ['01:00', '03:00', '05:00', '07:00', '09:00', '11:00', '13:00', '15:00', '17:00', '19:00', '21:00', '23:00'],
  '4h': ['01:00', '05:00', '09:00', '13:00', '17:00', '21:00'], '12h': ['09:00', '21:00'] };

// รอบตามตารางใน nodes.json (กติกาเดียวกับ /api/progress/nodes-today) — weekly, skip_progress, ไม่มีความถี่ = ไม่นับ
function expectedSlots(p) {
  if (p.skip_progress || !p.frequency) return [];
  if (SLOTS[p.frequency]) return SLOTS[p.frequency].map(slot => ({ slot, time: slot }));
  if (p.frequency === 'daily') {
    if (p.inSlot && SLOTS['2h'].includes(p.fixedTime)) return [{ slot: p.fixedTime, time: p.fixedTime }];
    return [{ slot: 'daily', time: /^\d{2}:\d{2}$/.test(p.fixedTime || '') ? p.fixedTime : null }];
  }
  return [];
}

// วันแรกที่มีข้อมูลบันทึก (ใช้เมื่อไม่ได้ตั้ง kpi.start_date)
function firstDataDate(db) {
  const a = db.get('SELECT MIN(trans_dtm) AS d FROM node_records')?.d;
  const b = db.get('SELECT MIN(trans_dtm) AS d FROM aquadat_snapshots')?.d;
  return [a, b].filter(Boolean).sort()[0] || C.todayTH();
}

function buildSlotFacts({ from, to }) {
  const db = getDb();
  const s = C.kpiSettings();
  const idx = C.paramIndex();
  const today = C.todayTH();
  // ก่อนวันเริ่มวัด (หรือก่อนวันแรกที่มีข้อมูล) ไม่สร้างรอบ — ไม่งั้นทุกรอบก่อนเริ่มใช้ระบบกลายเป็น "ขาด"
  const startDate = s.start_date || firstDataDate(db);
  if (to > today) to = today;
  if (from < startDate) from = startDate;
  if (from > to) return { slots: 0 };
  const nowMs = Date.now();
  const graceMs = s.on_time_grace_min * 60e3;
  const unknownMs = s.aquadat_unknown_after_h * 3600e3;

  const seen = new Map();       // param|date|slot → {at, src}
  const seenDaily = new Map();  // param|date → earliest
  for (const r of db.all('SELECT param_key, trans_dtm, trans_time, first_at, first_source FROM record_first_seen WHERE trans_dtm BETWEEN ? AND ?', [from, to])) {
    const at = C.toMs(r.first_at);
    const v = { at, src: r.first_source };
    seen.set(`${r.param_key}|${r.trans_dtm}|${r.trans_time}`, v);
    const dk = `${r.param_key}|${r.trans_dtm}`;
    const cur = seenDaily.get(dk);
    if (!cur || (at != null && (cur.at == null || at < cur.at))) seenDaily.set(dk, v);
  }

  const now = nowTH();
  let n = 0;
  tx(db, () => {
  db.run('DELETE FROM kpi_slot_expectations WHERE trans_dtm BETWEEN ? AND ?', [from, to]);
  for (const date of C.datesBetween(from, to)) {
    for (const p of Object.values(idx)) {
      for (const { slot, time } of expectedSlots(p)) {
        // ครบกำหนด: รอบเวลา HH:00 = กลางช่วง 2 ชม. → สิ้นสุดช่วง +1 ชม. แล้วบวก grace · รายวันไม่มีเวลา = สิ้นวัน + grace
        const due = (time ? C.toMs(`${date}T${time}:00+07:00`) + 3600e3 : C.toMs(`${date}T23:59:59+07:00`)) + graceMs;
        const hit = slot === 'daily' ? (seen.get(`${p.param_key}|${date}|daily`) || seenDaily.get(`${p.param_key}|${date}`)) : seen.get(`${p.param_key}|${date}|${slot}`);
        let status, lateMin = null;
        if (!hit) status = due > nowMs ? 'pending' : 'missing';
        else if (hit.src === 'backfill' || hit.at == null) status = 'unknown';
        else if (hit.at <= due) status = 'on_time';
        else if (hit.src === 'aquadat' && hit.at - due > unknownMs) status = 'unknown';
        else { status = 'late'; lateMin = (hit.at - due) / 60e3; }
        db.run(`INSERT OR REPLACE INTO kpi_slot_expectations
          (trans_dtm, param_key, slot, node_id, frequency, due_at, first_seen_at, first_source, status, late_min, def_version, computed_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [date, p.param_key, slot, p.node_id, p.frequency, C.isoTH(due), hit ? C.isoTH(hit.at) : null, hit?.src || null,
            status, lateMin, C.DEF_VERSION, now]);
        n++;
      }
    }
  }
  });
  return { from, to, slots: n };
}

module.exports = { tx, firstDataDate, buildEpisodes, buildCarFacts, buildSlotFacts, computeEpisodes, makePeriodResolver, expectedSlots };
