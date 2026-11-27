// เขียนค่าเข้า "ทุกระบบที่ login อยู่" (AquaDAT 1 และ/หรือ 2) ตาม token ของแต่ละระบบ
// - ยิงพร้อมกัน ระบบหนึ่งล้มไม่กระทบอีกระบบ → ผลแยกต่อระบบ { v1: {ok,result}, v2: {ok:false,error} }
// - AquaDAT 1 = ระบบหลัก: ล้ม → aquadat_queue (target 'v1') ให้ queueWorker retry
// - AquaDAT 2 = parallel test run: ล้ม → log + เตือนผู้ใช้เท่านั้น ไม่เข้าคิว ไม่ส่งซ้ำ
const { writeData } = require('./aquadat');
const { writeTargets, isBypass } = require('./aqSession');
const { getDb, persist, nowTH } = require('./db');

const LABEL = { v1: 'AquaDAT 1', v2: 'AquaDAT 2' };
// ระบบที่ล้มแล้วเข้าคิว retry — v2 ไม่อยู่ในนี้ (ทดสอบคู่ขนาน ยึด v1 เป็นหลัก)
const QUEUE_TARGETS = new Set(['v1']);
const NOTE = { true: 'เข้าคิวส่งใหม่', false: 'ไม่ส่งซ้ำ' };

function errorText(results, failed) {
  return failed.length
    ? failed.map(s => {
        const r = results[s];
        const note = r.queued === undefined ? '' : ` (${NOTE[r.queued]})`;
        return `${LABEL[s]}: ${r.error}${note}`;
      }).join(' · ')
    : null;
}

// opts.only = ['v2'] → ยิงเฉพาะระบบในรายการ (เช่น stage 0: v1 ออฟไลน์ไป Uroboros แต่ v2 ยังยิงตรง)
async function writeAll(req, records, { only } = {}) {
  const targets = writeTargets(req).filter(t => !only || only.includes(t.api));
  const results = {};
  await Promise.all(targets.map(async ({ api, token }) => {
    try {
      results[api] = { ok: true, result: await writeData(token, records, { api }) };
    } catch (err) {
      console.error(`[aqWrite] ${api} write failed:`, err.message);
      results[api] = { ok: false, error: err.message };
    }
  }));
  const failed = Object.keys(results).filter(s => !results[s].ok);
  return {
    targets: targets.map(t => t.api),
    results,
    ok: targets.length > 0 && failed.length === 0,
    any_ok: Object.values(results).some(r => r.ok),
    failed,
    // ข้อความรวม (รูปแบบเดิมของ warnings.aquadat) — null เมื่อไม่มีระบบไหนล้ม
    error: errorText(results, failed),
  };
}

// คิวของระบบ `target`: ลบแถวเก่าที่ช่องเดียวกัน (วัน + เวลา + configparam ซ้อนกัน) แล้วใส่ใหม่
// คืน true เมื่อเข้าคิวจริง; ระบบที่ไม่อยู่ใน QUEUE_TARGETS (v2) → false ไม่แตะคิว
function enqueue(target, records) {
  if (!QUEUE_TARGETS.has(target)) {
    if (records.length) console.warn(`[aqWrite] ${target} write failed — not queued (${records.length} records, parallel test)`);
    return false;
  }
  if (!records.length) return false;
  const db = getDb();
  const transDtm = records[0]?.trans_dtm ?? '';
  const newTransTime = records[0]?.trans_time;
  const newCfgIds = new Set(records.map(r => r.configparam_id));
  const existing = db.all(
    `SELECT id, payload FROM aquadat_queue
      WHERE trans_dtm = ? AND status IN ('pending','dead') AND COALESCE(target, 'v1') = ?`,
    [transDtm, target]
  );
  for (const row of existing) {
    try {
      const p = JSON.parse(row.payload);
      if (p[0]?.trans_time === newTransTime && p.some(r => newCfgIds.has(r.configparam_id))) {
        db.run('DELETE FROM aquadat_queue WHERE id = ?', [row.id]);
      }
    } catch {}
  }
  db.run(
    `INSERT INTO aquadat_queue (created_at, trans_dtm, payload, status, target) VALUES (?, ?, ?, 'pending', ?)`,
    [nowTH(), transDtm, JSON.stringify(records), target]
  );
  persist();
  return true;
}

// เข้าคิวระบบที่ล้มใน out (เฉพาะ v1) + ติด results[s].queued และสร้างข้อความ out.error ใหม่
function queueFailed(out, records) {
  for (const s of out.failed) out.results[s].queued = enqueue(s, records);
  out.error = errorText(out.results, out.failed);
  return out;
}

// writeAll + เข้าคิวระบบที่ล้ม
// ออฟไลน์ (bypass ของ AquaDAT 1) = ยังไม่ยิง แต่เข้าคิว v1 ไว้ให้ส่งเมื่อมีคน login จริงตอน stage 1 (พฤติกรรมเดิม)
async function writeAllQueued(req, records) {
  const out = queueFailed(await writeAll(req, records), records);
  const v1 = req.aq?.tokens?.v1;
  if (v1 && isBypass(v1) && !out.targets.includes('v1')) {
    enqueue('v1', records);
    out.results.v1 = { ok: false, queued: true, error: 'ออฟไลน์ (bypass)' };
    out.failed.push('v1');
    out.ok = false;
    out.error = errorText(out.results, out.failed);
  }
  return out;
}

module.exports = { writeAll, writeAllQueued, enqueue, queueFailed, LABEL, QUEUE_TARGETS };
