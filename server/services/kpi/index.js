// KPI job: L1 → L2 (fact) → L3 (metric) · รันเองทุก schedule_minutes (ค่าเริ่ม 60) และตอนเปิด server (ย้อนเต็มช่วง)
const { getDb, nowTH } = require('../db');
const C = require('./config');
const facts = require('./facts');
const metrics = require('./metrics');

let running = false;
let timer = null;
let lastRun = null;

// full = คำนวณใหม่ทั้งหมดตั้งแต่วันแรก · ไม่งั้นย้อน recompute_days วัน
// baseline = คำนวณ episode ของ baseline ด้วย (หลังนำเข้าไฟล์ DailyLab)
function runKpi({ from, to, full = false, baseline = false, trigger = 'manual', actor = null } = {}) {
  if (running) return { skipped: 'running' };
  running = true;
  const db = getDb();
  const s = C.kpiSettings();
  const today = C.todayTH();
  to = to || today;
  from = from || (full ? (s.start_date || facts.firstDataDate(db)) : C.addDays(today, -(s.recompute_days || 8)));
  const t0 = Date.now();
  db.run('INSERT INTO kpi_runs (started_at, trigger, actor, from_date, to_date) VALUES (?,?,?,?,?)', [nowTH(), trigger, actor, from, to]);
  const runId = db.get('SELECT last_insert_rowid() AS id').id;
  try {
    const summary = { from, to };
    summary.episodes = facts.buildEpisodes({ source: 'live', from, to });
    if (baseline) {
      const b = db.get('SELECT MIN(trans_dtm) AS a, MAX(trans_dtm) AS z FROM kpi_baseline_records');
      if (b?.a) summary.baseline_episodes = facts.buildEpisodes({ source: 'baseline', from: b.a, to: b.z });
    }
    summary.slots = facts.buildSlotFacts({ from, to });
    summary.cars = facts.buildCarFacts();
    summary.metrics = metrics.buildMetricValues();
    summary.ms = Date.now() - t0;
    db.run('UPDATE kpi_runs SET finished_at = ?, ok = 1, summary = ? WHERE id = ?', [nowTH(), JSON.stringify(summary), runId]);
    lastRun = { id: runId, ok: true, ...summary };
    console.log(`[kpi] run #${runId} (${trigger}) ${from}..${to}: ${summary.episodes.episodes} episodes, ${summary.slots.slots} slots, ${summary.cars.cars} cars, ${summary.metrics.values} values in ${summary.ms} ms`);
    return lastRun;
  } catch (e) {
    db.run('UPDATE kpi_runs SET finished_at = ?, ok = 0, error = ? WHERE id = ?', [nowTH(), e.stack || e.message, runId]);
    lastRun = { id: runId, ok: false, error: e.message };
    console.error('[kpi] run failed:', e);
    throw e;
  } finally {
    running = false;
  }
}

function start() {
  // ตอนเปิด server: ย้อนเต็มช่วง (รอ 30 วิ ให้ server รับ request ได้ก่อน)
  setTimeout(() => {
    try { runKpi({ full: true, trigger: 'startup' }); } catch { /* logged */ }
    schedule();
  }, 30e3).unref?.();
}
function schedule() {
  if (timer) clearTimeout(timer);
  const min = Number(C.kpiSettings().schedule_minutes);
  if (!Number.isFinite(min) || min <= 0) { timer = setTimeout(schedule, 10 * 60e3); return; }   // ปิดอยู่ → ตรวจค่าตั้งใหม่ทุก 10 นาที
  timer = setTimeout(() => {
    try { runKpi({ trigger: 'schedule' }); } catch { /* logged */ }
    schedule();
  }, min * 60e3);
  timer.unref?.();
}

const status = () => ({ running, last: lastRun });

module.exports = { runKpi, start, status };
