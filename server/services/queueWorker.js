// Background retry for aquadat_queue + excel_queue.
// - Excel: retry ทุก 5 นาที (เช่น ไฟล์ถูกเปิดค้างที่เครื่องอื่น → รอจนปิด)
// - AquaDAT: ต้องมี token จริง → จำ token ล่าสุดของผู้ใช้ที่ login AquaDAT (ไม่ใช่ bypass) แล้วใช้ retry
//   เฉพาะตอน stage 1
// ทั้งสองคิวส่ง "ค่าล่าสุดใน node_records" แทน payload เดิม กันค่าเก่าในคิวเขียนทับค่าที่แก้ภายหลัง
const fs = require('fs');
const path = require('path');
const { getDb, nowTH, persist } = require('./db');
const { QUEUE_TARGETS } = require('./aqWrite');
const { writeData } = require('./aquadat');
const { writeToExcel } = require('./excelWriter');
const { getStage } = require('./stageMonitor');

const NODES_PATH = path.join(__dirname, '..', 'config', 'nodes.json');
const INTERVAL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 288;   // ~24 ชม. ที่รอบละ 5 นาที แล้วค่อยเป็น 'dead' (ยังกด retry มือได้)

// ── AquaDAT token cache (แยกต่อระบบ v1 / v2) ─────────────────────────────────
const _tokens = { v1: { token: null, exp: 0 }, v2: { token: null, exp: 0 } };

function rememberToken(token, api = 'v1') {
  if (!token || token.endsWith('.bypass') || !_tokens[api]) return;
  let exp = 0;
  try { exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp || 0; } catch {}
  _tokens[api] = { token, exp };
}

function usableToken(api = 'v1') {
  const t = _tokens[api];
  if (!t?.token) return null;
  if (t.exp && t.exp * 1000 < Date.now() + 60_000) return null;
  return t.token;
}

// token ที่ใช้ได้ทุกระบบ { v1?: token, v2?: token }
function usableTokens() {
  const out = {};
  for (const api of Object.keys(_tokens)) { const t = usableToken(api); if (t) out[api] = t; }
  return out;
}

// ── helpers ──────────────────────────────────────────────────────────────────
function currentValue(db, param_key, trans_dtm, trans_time) {
  const row = db.get(
    'SELECT trans_value FROM node_records WHERE param_key = ? AND trans_dtm = ? AND trans_time = ?',
    [param_key, trans_dtm, trans_time]
  );
  return row ? row.trans_value : null;
}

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

function cfgToParamKey() {
  const map = {};
  try {
    for (const node of JSON.parse(fs.readFileSync(NODES_PATH, 'utf8')).nodes) {
      for (const p of node.parameters) if (p.configparam_id) map[p.configparam_id] = p.param_key;
    }
  } catch {}
  return map;
}

function markSuccess(db, table, id) {
  db.run(`UPDATE ${table} SET status='success', last_attempt=? WHERE id=?`, [nowTH(), id]);
}

function markFailed(db, table, item, err, maxAttempts) {
  const attempts = item.attempts + 1;
  db.run(
    `UPDATE ${table}
        SET attempts=?, last_attempt=?, last_error=?,
            status=CASE WHEN ? >= ? THEN 'dead' ELSE 'pending' END
      WHERE id=?`,
    [attempts, nowTH(), err.message, attempts, maxAttempts, item.id]
  );
}

// ── Excel ────────────────────────────────────────────────────────────────────
let _excelBusy = false;

async function processExcelQueue({ statuses = ['pending'], maxAttempts = MAX_ATTEMPTS } = {}) {
  if (_excelBusy) return { skipped: true, succeeded: 0, failed: 0 };
  _excelBusy = true;
  const db = getDb();
  let succeeded = 0, failed = 0;
  try {
    const items = db.all(
      `SELECT * FROM excel_queue WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY id ASC`,
      statuses
    );
    for (const item of items) {
      try {
        const payload = JSON.parse(item.payload);
        const queued = Array.isArray(payload) ? payload : (payload.records || []);
        const records = queued.map(r => {
          const v = currentValue(db, r.param_key, r.trans_dtm, r.trans_time);
          return v === null ? r : { ...r, trans_value: v };
        });
        const recorders = loadRecorders(db, [...new Set(records.map(r => r.trans_dtm))]);
        await writeToExcel(records, recorders, Array.isArray(payload) ? {} : (payload.cells || {}));
        markSuccess(db, 'excel_queue', item.id);
        succeeded++;
      } catch (err) {
        // ยังไม่มีไฟล์ปลายทาง = รอคนสร้าง → ไม่นับครั้ง (ไม่ให้กลายเป็น dead ระหว่างรอ)
        const waiting = /ยังไม่มีไฟล์ปลายทาง/.test(err.message);
        markFailed(db, 'excel_queue', waiting ? { ...item, attempts: Math.min(item.attempts, maxAttempts - 2) } : item, err, maxAttempts);
        failed++;
        // ไฟล์เดียวกันยังเปิดค้าง → รายการถัดไปก็จะล้มเหมือนกัน ไม่ต้องเปิด Excel ซ้ำทุกรายการ
        if (/ถูกเปิดค้าง|read-only/.test(err.message)) break;
      }
    }
  } finally {
    _excelBusy = false;
  }
  if (succeeded || failed) console.log(`[queueWorker] excel: ${succeeded} ok, ${failed} failed`);
  return { succeeded, failed };
}

// ── AquaDAT ──────────────────────────────────────────────────────────────────
let _aquadatBusy = false;

// tokens = { v1?: token, v2?: token } — retry เฉพาะแถวคิวที่ target มี token (string เดี่ยว = v1 แบบเดิม)
async function processAquadatQueue(tokens, { statuses = ['pending'], maxAttempts = MAX_ATTEMPTS } = {}) {
  if (typeof tokens === 'string') tokens = { v1: tokens };
  // v2 ไม่ retry (ทดสอบคู่ขนาน — ดู QUEUE_TARGETS ใน aqWrite.js)
  const targets = Object.keys(tokens || {}).filter(k => tokens[k] && QUEUE_TARGETS.has(k));
  if (!targets.length) return { skipped: true, succeeded: 0, failed: 0 };
  if (_aquadatBusy) return { skipped: true, succeeded: 0, failed: 0 };
  _aquadatBusy = true;
  const db = getDb();
  const keyOf = cfgToParamKey();
  let succeeded = 0, failed = 0;
  try {
    const items = db.all(
      `SELECT * FROM aquadat_queue
        WHERE status IN (${statuses.map(() => '?').join(',')})
          AND COALESCE(target, 'v1') IN (${targets.map(() => '?').join(',')})
        ORDER BY id ASC`,
      [...statuses, ...targets]
    );
    for (const item of items) {
      const api = item.target || 'v1';
      try {
        const records = JSON.parse(item.payload).map(r => {
          const key = keyOf[r.configparam_id];
          const v = key ? currentValue(db, key, r.trans_dtm, r.trans_time) : null;
          return v === null ? r : { ...r, trans_value: v };
        });
        await writeData(tokens[api], records, { api });
        markSuccess(db, 'aquadat_queue', item.id);
        succeeded++;
      } catch (err) {
        markFailed(db, 'aquadat_queue', item, err, maxAttempts);
        failed++;
      }
    }
  } finally {
    _aquadatBusy = false;
  }
  if (succeeded || failed) console.log(`[queueWorker] aquadat [${targets}]: ${succeeded} ok, ${failed} failed`);
  return { succeeded, failed };
}

// ── scheduler ────────────────────────────────────────────────────────────────
async function tick() {
  try { await processExcelQueue(); } catch (e) { console.error('[queueWorker] excel tick:', e.message); }
  // stage = สถานะ AquaDAT 1 (BellBeast ping) → v1 retry เฉพาะ stage 1; v2 ไม่ผูก stage
  const tokens = usableTokens();
  if (getStage() !== 1) delete tokens.v1;
  if (Object.keys(tokens).length) {
    try { await processAquadatQueue(tokens); } catch (e) { console.error('[queueWorker] aquadat tick:', e.message); }
  }
}

// แถวคิว v2 ที่ค้างจากก่อนเปลี่ยนนโยบาย → dead (ไม่ส่งซ้ำ แต่ยังเห็นในรายการคิว)
function retireUnqueuedTargets() {
  const db = getDb();
  const keep = [...QUEUE_TARGETS];
  const where = `status = 'pending' AND COALESCE(target, 'v1') NOT IN (${keep.map(() => '?').join(',')})`;
  const n = db.get(`SELECT COUNT(*) AS n FROM aquadat_queue WHERE ${where}`, keep)?.n ?? 0;
  if (!n) return 0;
  db.run(`UPDATE aquadat_queue SET status = 'dead', last_error = COALESCE(last_error, '') || ' [ไม่ส่งซ้ำ: AquaDAT 2 ทดสอบคู่ขนาน]' WHERE ${where}`, keep);
  persist();
  console.log(`[queueWorker] ${n} AquaDAT 2 queue rows → dead (not retried)`);
  return n;
}

function start() {
  try { retireUnqueuedTargets(); } catch (e) { console.error('[queueWorker] retire v2 rows:', e.message); }
  setInterval(tick, INTERVAL_MS);
}

module.exports = { start, tick, rememberToken, processExcelQueue, processAquadatQueue, retireUnqueuedTargets };
