// services/aquadat2.js
// ─────────────────────────────────────────────────────────────────────────────
// ไคลเอนต์ aquadat2 (เวอร์ชัน 2 ของ AquaDAT) — React SPA + ASP.NET Core, REST ทั้งหมด
// ref handoff: C:\Users\peera\OneDrive\Desktop\Uroboros\Uroboros\Uroboros\handoff\Aquadat2
//
// ขอบเขตที่ทำได้ตอนนี้ (verified ในฝั่ง Uroboros แล้ว):
//   • login     → POST /api/Authen/Login {username,password}  (non-AD plain login ต่อผู้ใช้)
//   • writeData → POST /apibackend/api/Trans/PTransJsonUpdate  (แทน GraphQL update_transaction_datavalues)
//   • readRemarks → POST /apibackend/api/REM/PREM0101TransRemarkList
//
// ยังไม่พร้อม (รอ doc REST จาก Fab / ยังไม่ถอดใน handoff):
//   • readData   — raw read ยังไม่ปล่อย doc + ต้อง rebuild aqtable.db (tagId↔configparam)
//   • writeRemark — endpoint เขียน remark ยังไม่ถูกถอด (handoff ถอดเฉพาะ "อ่าน" remark)
//   ฟังก์ชันสองตัวนี้จะ throw ข้อความชัดเจนเมื่อถูกเรียกใต้ v2
//
// ความต่างจาก v1 (สรุปจาก 03_trans_update.md):
//   auth  : v1 opaque token (Enroll)         → v2 HS256 JWT อายุ 12 ชม. (Login/loginbypass)
//   write : v1 GraphQL mutation string       → v2 REST JSON {transUpdateItems[], apiPlantId}
//   ฟิลด์ต่อ item เหมือนเดิมทุกตัว: date,time,value,configparam_id,trans_type,flag_value
//   ตรวจสำเร็จ: v1 return_status===true      → v2 success===true && data.statusCode==='C'
// ─────────────────────────────────────────────────────────────────────────────
const fetch = require('node-fetch');
require('dotenv').config();

const V2_BASE = (process.env.AQUADAT2_BASE || 'https://aquadat2.mwa.co.th').replace(/\/+$/, '');

// โปรไฟล์ผู้ใช้ที่ได้ตอน login (v2 คืนมาใน response เลย) — cache ไว้ด้วย token
// ให้ /me (fetchUserProfile) อ่านกลับได้โดยไม่ต้องยิง endpoint เพิ่ม (v2 ไม่มี get_user_info ตรง ๆ)
const profileByToken = new Map();
function rememberProfile(token, profile) {
  if (!token || !profile) return;
  if (profileByToken.size > 300) profileByToken.clear();
  profileByToken.set(token, profile);
}

// สร้างชื่อไทยแบบเดียวกับ v1 fetchUserProfile: title+first (ไม่เว้นวรรค) + " " + last
function thaiName(d) {
  if (!d) return null;
  if (d.fullName) return d.fullName;
  const firstPart = [d.title, d.firstName].filter(Boolean).join('');
  const name = [firstPart, d.lastName].filter(Boolean).join(' ');
  return name || null;
}

function toProfile(d) {
  if (!d) return null;
  return {
    userId: d.userId != null ? String(d.userId) : null,
    name: thaiName(d),
    position: d.positionName || d.position || null,
    avatarUrl: d.userProfile || null,
  };
}

// ── login (plain, non-AD) ────────────────────────────────────────────────────
// POST /api/Authen/Login {username,password} → { data:{ token, refreshToken, ... }, success, messageCode }
// คืน token string (ให้เข้ากับ interface v1 ที่ auth.js คาดหวัง) และ cache โปรไฟล์ไว้ให้ /me
async function login(username, password) {
  const url = `${V2_BASE}/api/Authen/Login`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ username, password }),
    timeout: 20000,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data) throw new Error(`aquadat2 login failed: ${res.status} ${text.slice(0, 200)}`);
  if (data.success === false) throw new Error(data.message || 'aquadat2 login rejected');
  const d = data.data || {};
  const token = d.token;
  if (!token) throw new Error('No token in aquadat2 login response');
  rememberProfile(token, toProfile(d));
  return token;
}

// ── fetchUserProfile ─────────────────────────────────────────────────────────
// v2 ไม่มี endpoint โปรไฟล์จาก token เปล่า ๆ → อ่านจาก cache ที่เก็บไว้ตอน login
// ถ้าไม่มีใน cache (เช่น server restart) คืน null แบบ best-effort เหมือน v1 ที่ยอม null ได้
async function fetchUserProfile(token) {
  return profileByToken.get(token) || null;
}

// ── writeData (transaction) ──────────────────────────────────────────────────
// แปลง record ของ LabVenture → transUpdateItems แล้ว POST /apibackend/api/Trans/PTransJsonUpdate
function toIsoDate(r) {
  // v2 อยากได้ date เป็น ISO datetime เต็ม (slot จริงคีย์ด้วย time); v1 record มักเป็น "yyyy-MM-dd"
  const d = String(r.trans_dtm || r.date || '').trim();
  const t = String(r.trans_time || r.time || '').trim();
  if (!d) return new Date().toISOString().slice(0, 19);     // ไม่มีวันที่ → ใช้เวลาปัจจุบัน
  if (d.includes('T')) return d.slice(0, 19);               // ISO อยู่แล้ว
  const hhmm = /^\d{2}:\d{2}$/.test(t) ? t : '00:00';
  return `${d}T${hhmm}:00`;                                 // ประกอบเป็น ISO
}

async function writeData(token, records) {
  const transUpdateItems = records.map(r => ({
    date:           toIsoDate(r),
    time:           String(r.trans_time ?? r.time ?? ''),
    value:          String(r.trans_value ?? r.value ?? ''),
    configparam_id: Number(r.configparam_id),
    trans_type:     String(r.trans_type ?? ''),
    flag_value:     '0',
  }));
  const body = { transUpdateItems, apiPlantId: 0 };   // 0 = ให้ server อนุมานจาก item/session
  const url = `${V2_BASE}/apibackend/api/Trans/PTransJsonUpdate`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    timeout: 20000,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data) throw new Error(`aquadat2 write failed: ${res.status} ${text.slice(0, 200)}`);
  // สำเร็จเมื่อ success===true และ data.statusCode==='C' (บันทึกสำเร็จ)
  if (data.success !== true || (data.data && data.data.statusCode && data.data.statusCode !== 'C')) {
    throw new Error(data.data?.statusMessage || data.message || 'aquadat2 write returned non-success');
  }
  // คืนรูปให้ใกล้ v1 (return_status/return_message) เผื่อ caller ตรวจ
  return {
    return_status: true,
    return_message: data.data?.statusMessage || data.message || 'ok',
    returnId: data.data?.returnId,
    statusCode: data.data?.statusCode,
  };
}

// ── readRemarks ──────────────────────────────────────────────────────────────
// POST /apibackend/api/REM/PREM0101TransRemarkList (step5) — คืน rows ใน items[], page ด้วย gridCriteria
// map ชื่อฟิลด์ v2(camelCase) → v1(snake_case) ให้ caller เดิมใช้ต่อได้ (description delimiter "|" เหมือนกัน)
async function readRemarks(token, { plant_id, station_id = 0, begin_dt, end_dt }) {
  const out = [];
  let page = 1, totalPage = 1;
  do {
    const body = {
      gridCriteria: { pageSize: 100, page, sortBy: '', sortDir: '', totalItems: 0, totalPage: 0 },
      transRemarkId: 0, userId: '', plantId: Number(plant_id), stationId: Number(station_id),
      transRemarkDate: begin_dt, transRemarkDateEnd: end_dt, remarkType: '', keyword: '',
    };
    const res = await fetch(`${V2_BASE}/apibackend/api/REM/PREM0101TransRemarkList`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(body),
      timeout: 20000,
    });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = null; }
    if (!res.ok || !data) throw new Error(`aquadat2 readRemarks failed: ${res.status} ${text.slice(0, 200)}`);
    for (const it of (data.items || [])) {
      out.push({
        trans_remark_id:  it.transRemarkId,
        plant_id:         it.plantId,
        station_id:       it.stationId,
        station_name_th:  it.stationNameTh,
        trans_type:       it.transType,
        trans_remark_date: it.transRemarkDate,
        description:      it.description,
        created_user:     it.createdUser,
        created_dtm:      it.createdDtm,
        updated_dtm:      it.updatedDtm,
      });
    }
    totalPage = data.gridCriteria?.totalPage || 1;
    page += 1;
  } while (page <= totalPage);
  return out;
}

// ── ยังไม่พร้อมใต้ v2 (รอ doc Fab / ยังไม่ถอด endpoint) ────────────────────────
async function readData() {
  throw new Error('aquadat2: readData (REST read) ยังไม่พร้อม — รอ API doc จาก Fab; โปรดใช้ AQUADAT_API=v1 สำหรับการอ่าน');
}
async function writeRemark() {
  throw new Error('aquadat2: writeRemark endpoint ยังไม่ถูกถอดใน handoff (ถอดเฉพาะอ่าน remark) — ยังใช้ไม่ได้ใต้ v2');
}

module.exports = { login, writeData, readData, readRemarks, writeRemark, fetchUserProfile, V2_BASE };
