// L1 event helpers — ทุกจุดที่เปลี่ยนสถานะ CAR / ส่งแจ้งเตือน / ตามงาน เรียกผ่านที่นี่ (append-only)
const { getDb, nowTH } = require('../db');

// step: สถานะใหม่ ('10','20',…) หรือ 'reclaim' | 'edited' | 'revert:<n>' | 'deleted'
// updated_at คงรูปแบบเดิม (UTC datetime('now')) ให้หน้า CAR ที่อ่านอยู่แล้ว; at_th = เวลาไทยสำหรับวัดผล
function logCarStep(carId, step, { from = null, to = null, actor = null, note = null } = {}) {
  const toStatus = to ?? (/^\d+$/.test(String(step)) ? Number(step) : null);
  getDb().run(
    `INSERT INTO car_steps (car_id, step, updated_at, updated_by, notes, from_status, to_status, actor, at_th)
     VALUES (?, ?, datetime('now'), ?, ?, ?, ?, ?, ?)`,
    [carId, String(step), actor, note, from, toStatus, actor, nowTH()]
  );
}

// channel: line | iot | phone | walk | other · kind: auto | resend | chase
function logNotification({ channel, kind, target_type = 'car', target_id = null, status_code = null,
  recipient = null, actor = null, minutes = null, ok = true, error = null, note = null, at = null }) {
  try {
    getDb().run(
      `INSERT INTO notification_log (at, channel, kind, target_type, target_id, status_code, recipient, actor, minutes, ok, error, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [at || nowTH(), channel, kind, target_type, target_id == null ? null : String(target_id), status_code,
        recipient, actor, minutes, ok ? 1 : 0, error, note]
    );
  } catch (e) {
    // การจด log ต้องไม่ทำให้งานหลักล้ม (เช่น ตารางหายเพราะไฟล์ DB ถูกวางทับ — dbHealth จะซ่อมเอง)
    console.warn('[kpi] notification_log:', e.message);
  }
}

// ใส่ชื่อผู้บันทึกให้แถว log ที่ trigger เพิ่งสร้างใน request นี้ (trigger ไม่รู้ว่าใครบันทึก)
function stampRecordLog(at, { actor = null, source = null } = {}) {
  try {
    getDb().run(
      `UPDATE node_record_log SET actor = COALESCE(?, actor), source = COALESCE(?, source)
        WHERE at = ? AND actor IS NULL`,
      [actor, source, at]
    );
  } catch (e) { console.warn('[kpi] stampRecordLog:', e.message); }
}

// ค่าที่ดึงมาจาก AquaDAT (sync) ไม่ได้ถูกบันทึก "ตอนนี้" — เปลี่ยนป้ายแหล่งที่มาเป็น aquadat
// (กติกาตรงเวลา: ค่าจาก aquadat ที่เห็นช้ากว่ากำหนดเกิน 24 ชม. = ไม่ทราบเวลาจริง ไม่นับ — services/kpi/facts.js)
function markSyncedFirstSeen(at) {
  try {
    getDb().run("UPDATE record_first_seen SET first_source = 'aquadat' WHERE first_at = ? AND first_source = 'labventure'", [at]);
  } catch (e) { console.warn('[kpi] markSyncedFirstSeen:', e.message); }
}

module.exports = { logCarStep, logNotification, stampRecordLog, markSyncedFirstSeen };
