const express = require('express');
const router = express.Router();
const { getDb, persist, nowTH } = require('../services/db');
const { pushCarMessage } = require('../services/line');
const { fetchUserProfile } = require('../services/aquadat');
const { createCar, nextCarNumber } = require('../services/carCreate');
const { isSuperadminIdentity, identityOf } = require('../services/actor');
const { normalizeFindings } = require('../services/carFindings');
const { logCarStep } = require('../services/kpi/events');

// ใบที่ถูกลบ (soft delete) ไม่แสดงในรายการ/ทะเบียน แต่ยังอยู่ใน DB ให้ตัวชี้วัดนับได้
const LIVE = 'deleted_at IS NULL';

// ── attachCarUser middleware ───────────────────────────────────────────────
async function attachCarUser(req, res, next) {
  try {
    const { token, api } = identityOf(req);   // ตัวตน: v1 ก่อน ไม่มีค่อย v2
    if (!token) { req.carUser = null; return next(); }
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (payload.exp < Date.now() / 1000) { req.carUser = null; return next(); }
    const profile = await fetchUserProfile(token, { api }).catch(() => null);
    if (!profile?.name) { req.carUser = null; return next(); }
    const db = getDb();
    const entries = db.all('SELECT * FROM car_whitelist WHERE name = ?', [profile.name]);
    // Admin = badge AND synced from EHR (synced_at IS NOT NULL), OR is superadmin
    const isAdmin = isSuperadminIdentity(payload, profile) || entries.some(e => e.is_admin === 1 && e.synced_at != null);
    const groups = entries.map(e => e.group_code);
    const primary = groups.find(g => g === '3a' || g === '3b') || groups[0] || null;
    const primaryEntry = entries.find(e => e.group_code === primary) || entries[0];
    req.carUser = {
      name: profile.name,
      position: profile.position || '',
      group: primary,
      groups,
      shift: primaryEntry?.shift || null,
      deptLabel: primaryEntry?.dept_label || '',
      isAdmin,
    };
  } catch {
    req.carUser = null;
  }
  next();
}

router.use(attachCarUser);

function mergeFormData(existing, incoming) {
  try {
    const base = JSON.parse(existing || '{}');
    return JSON.stringify({ ...base, ...incoming });
  } catch {
    return JSON.stringify(incoming || {});
  }
}

// ── ผู้ถือใบ (ส่วนที่ 2) ─────────────────────────────────────────────────
// ยังไม่ส่งต่อ → ผู้รับตามข้อ 1.3 · ส่งต่อแล้ว (15) → assignee
function holderOf(car) {
  return car.assignee_name
    ? { name: car.assignee_name, dept: car.assignee_dept || '' }
    : { name: car.receiver_name || '', dept: car.receiver_dept || '' };
}
const shiftOfDept = dept => Number(/สคน(\d)กผจ/.exec(dept || '')?.[1]) || null;

// ทำแทนผู้ถือใบได้ไหม (ตอบ / ส่งต่อ): Admin · ชื่อตรงผู้ถือ · กลุ่ม 2 ผลัดเดียวกับผู้ถือ · bypass operator (โหมดออฟไลน์)
function canHold(u, car) {
  if (!u) return false;
  const h = holderOf(car);
  if (h.name && u.name === h.name) return true;
  // คนที่ส่งต่อใบนี้ไปแล้ว (ผู้รับไม้แรก + ทุกทอด) ถูกล็อก แม้เป็น Admin — ผู้รับไม้แรกต้อง "ปลดล็อก" ก่อน
  if ((car.status_code || 10) === 15 && u.name) {
    const fwds = parseFdObj(car).s2_forwards || [];
    const forwardedBy = new Set([car.receiver_name, ...fwds.filter(f => f.type === 'forward').map(f => f.from_name)]);
    if (forwardedBy.has(u.name)) return false;
  }
  if (u.isAdmin) return true;
  const groups = u.groups || (u.group ? [u.group] : []);
  if (!groups.includes('2')) return false;
  if (u.bypass) return true;
  const s = shiftOfDept(h.dept);
  return !!s && Number(u.shift) === s;
}

function parseFdObj(car) { try { return JSON.parse(car.form_data || '{}'); } catch { return {}; } }

// role filter shared by the list and the printed log
function roleFilter(cu) {
  const params = [];
  // Role-based filter (admins and Group 1 see everything)
  const groups = cu?.groups || (cu?.group ? [cu.group] : []);
  if (!cu || cu.isAdmin || groups.includes('1')) return { where: '', params };
  const conditions = [];
  if (groups.includes('2')) {
    // ผู้รับเป็นชื่อตัวเอง · หน่วยงานเดิม "…สคน. … ผลัด n" · หรือหน่วยงานจาก whitelist "สคน{n}กผจ.ฝผม." (ฟอร์มสร้าง CAR ใหม่)
    // + ผู้รับปัจจุบันหลังส่งต่อ (assignee) และผลัดของผู้รับปัจจุบัน · ผู้รับเดิมยังเห็นเสมอ (receiver_* ไม่ถูกแก้)
    const shiftLike = cu.shift ? `%สคน${cu.shift}กผจ.%` : '\u0000';
    conditions.push(`(receiver_name = ? OR (receiver_dept LIKE ? AND receiver_dept LIKE ?) OR receiver_dept LIKE ?
      OR assignee_name = ? OR assignee_dept LIKE ?)`);
    params.push(cu.name, '%สคน.%', `%ผลัด ${cu.shift}%`, shiftLike, cu.name, shiftLike);
  }
  // ใครเคยถือใบแล้วส่งต่อ (ทุกทอด) ยังเห็นใบนั้น
  conditions.push(`(assignee_name = ? OR form_data LIKE ?)`);
  params.push(cu.name, `%"from_name":"${cu.name}"%`);
  if (groups.includes('3a')) {
    conditions.push(`(status_code = 20 OR form_data LIKE ?)`);
    params.push(`%"s2_approver":"${cu.name}%`);
  }
  if (groups.includes('3b')) {
    conditions.push(`(status_code = 50 OR form_data LIKE ?)`);
    params.push(`%"s5_approver":"${cu.name}%`);
  }
  // Not in whitelist (หรือใครก็ตาม): ใบที่ตัวเองออก / เป็นผู้รับ
  conditions.push(`(issuer_name = ? OR receiver_name = ?)`);
  params.push(cu.name, cu.name);
  return { where: ` AND (${conditions.join(' OR ')})`, params };
}

// List all (role-filtered)
router.get('/', (req, res) => {
  const db = getDb();
  const { status_code, from, to } = req.query;
  const rf = roleFilter(req.carUser);
  let sql = `SELECT * FROM car_log WHERE ${LIVE}` + rf.where;
  const params = rf.params;

  if (status_code) { sql += ' AND status_code = ?'; params.push(parseInt(status_code)); }
  if (from) { sql += ' AND issued_at >= ?'; params.push(from); }
  if (to) { sql += ' AND issued_at <= ?'; params.push(to + 'T23:59:59'); }
  sql += ' ORDER BY issued_at DESC';
  res.json(db.all(sql, params));
});

// ── printed forms (original Excel templates, services/carXlsx.js) ─────────
const sendFile = (res, fmt, name, body) => require('../services/sendFile').sendFile(res, fmt, name, body, 'car');
// xlsx as filled; pdf exported by Excel
async function sendXlsx(res, fmt, name, buf) {
  sendFile(res, fmt, name, fmt === 'pdf' ? await require('../services/officePdf').toPdf(buf, 'xlsx') : buf);
}

// ทะเบียน CAR/PAR (สบค-09) — ?fy=<ปีงบ พ.ศ.>&system=<HACCP|ISO14001:2015|ISO45001:2018> (blank = all systems)
router.get('/log/:fmt(xlsx|pdf)', async (req, res) => {
  const { buildCarLog, fiscalYearBE, ymdTH, SYSTEMS } = require('../services/carXlsx');
  const fy = Number(req.query.fy) || fiscalYearBE(nowTH());
  const system = req.query.system || '';
  if (system && !SYSTEMS.includes(system)) return res.status(400).json({ error: `ระบบไม่ถูกต้อง (${system})` });
  const rf = roleFilter(req.carUser);
  const cars = getDb().all(`SELECT * FROM car_log WHERE ${LIVE}${rf.where} ORDER BY issued_at ASC, id ASC`, rf.params)
    .filter(c => fiscalYearBE(ymdTH(c.issued_at, true)) === fy && (!system || c.system_type === system));
  const systems = system ? [system] : SYSTEMS.filter(x => cars.some(c => c.system_type === x));
  try {
    // both formats are finished by Excel (row heights / page breaks for wrapped text)
    const { buf, layout } = await buildCarLog(cars, systems);
    const fmt = req.params.fmt;
    const out = await require('../services/officePdf').excelLog(buf, fmt, layout);
    sendFile(res, fmt, `ทะเบียน CAR สบค-09 ปีงบ ${fy}${system ? ` ${system}` : ''}`, out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ใบ CAR/PAR (สบค-08)
router.get('/:id/form/:fmt(xlsx|pdf)', async (req, res) => {
  const car = getDb().get('SELECT * FROM car_log WHERE id = ?', [parseInt(req.params.id)]);
  if (!car) return res.status(404).json({ error: 'Not found' });
  try {
    const { buildCarForm } = require('../services/carXlsx');
    await sendXlsx(res, req.params.fmt, `${car.car_type || 'CAR'} ${car.car_number || car.unique_key} สบค-08`, await buildCarForm(car));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Analytics (overdue)
router.get('/analytics', (req, res) => {
  const db = getDb();
  const overdue = db.all(`
    SELECT * FROM car_log
    WHERE status_code NOT IN (60, 70) AND ${LIVE}
    AND deadline_at < date('now')
    ORDER BY deadline_at ASC
  `);
  res.json({ overdue });
});

// Steps history for a car
router.get('/steps/:id', (req, res) => {
  const db = getDb();
  const steps = db.all('SELECT * FROM car_steps WHERE car_id = ? ORDER BY updated_at ASC', [req.params.id]);
  res.json(steps);
});

// Find by unique_key
router.get('/by-key/:key', (req, res) => {
  const db = getDb();
  const car = db.get(`SELECT * FROM car_log WHERE unique_key = ? AND ${LIVE}`, [req.params.key]);
  if (!car) return res.status(404).json({ error: 'Not found' });
  res.json(car);
});

// Create (Section 1)
router.post('/', async (req, res) => {
  const { parameter_name, record_datetime } = req.body;

  if (!parameter_name || !record_datetime) {
    return res.status(400).json({ error: 'parameter_name and record_datetime required' });
  }

  // Lock issuer identity to logged-in user
  const cu = req.carUser;
  try {
    const result = await createCar(req.body, { name: cu?.name, dept: cu?.deptLabel });
    res.json({ ok: true, ...result });
  } catch (e) {
    if (!e.status) throw e;
    res.status(e.status).json({ error: e.message });
  }
});

// Preview of the next auto number (actual number is assigned at create time)
router.get('/next-number', (req, res) => {
  const { prefix, car_type = 'CAR' } = req.query;
  try { res.json({ car_number: nextCarNumber(getDb(), prefix, car_type) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Update status and/or form section data
router.patch('/:id', async (req, res) => {
  const db = getDb();
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });

  const car = db.get(`SELECT * FROM car_log WHERE id = ? AND ${LIVE}`, [id]);
  if (!car) return res.status(404).json({ error: 'Not found' });

  const { status_code, form_data, followup2_deadline, ...rest } = req.body;
  let actorName = req.carUser?.name || null;   // ผู้เปลี่ยนสถานะ → car_steps.actor

  // อนุมัติ (20 → 30) = กลุ่ม 3A เท่านั้น · พิจารณาปิด/ตีกลับ (50 → 60/70) = กลุ่ม 3B เท่านั้น (Admin ทำแทนไม่ได้)
  const from = car.status_code || 10;
  const needGroup = from === 20 && status_code === 30 ? '3a'
    : from === 50 && (status_code === 60 || status_code === 70) ? '3b' : null;
  if (needGroup) {
    const { resolveCarUser } = require('./carAdmin');
    const u = await resolveCarUser(req).catch(() => null);
    const groups = u?.groups || (u?.group ? [u.group] : []);
    if (!groups.includes(needGroup)) {
      return res.status(403).json({ error: needGroup === '3a' ? 'อนุมัติได้เฉพาะกลุ่ม 3A (ผอ.กผจ.)' : 'พิจารณาปิดได้เฉพาะกลุ่ม 3B (ผอ.ฝผม.)' });
    }
    actorName = u?.name || actorName;
  }

  // ตอบส่วนที่ 2 (10/15 → 20): เฉพาะผู้ถือใบปัจจุบัน / คนในผลัดเดียวกัน / Admin
  // สถานะ 15 → ผู้รับเดิมตอบไม่ได้จนกว่าจะ "ปลดล็อก" (POST /:id/reclaim)
  if (status_code === 20 && [10, 15].includes(car.status_code || 10)) {
    const { resolveCarUser } = require('./carAdmin');
    const u = await resolveCarUser(req).catch(() => null);
    if (!canHold(u, car)) {
      return res.status(403).json({ error: `ใบนี้อยู่ที่ ${holderOf(car).name || 'ผู้รับ'} — คุณยังตอบไม่ได้` });
    }
    actorName = u?.name || actorName;
  }

  const sets = [], params = [];

  if (status_code != null) {
    sets.push('status_code = ?');
    params.push(status_code);
    // Also update legacy current_step for compat
    const legacyStep = { 10:'issued', 20:'responded', 30:'approved', 50:'validated', 60:'closed' }[status_code];
    if (legacyStep) { sets.push('current_step = ?'); params.push(legacyStep); }
  }

  if (followup2_deadline != null) {
    sets.push('followup2_deadline = ?');
    params.push(followup2_deadline);
  }

  if (form_data && typeof form_data === 'object') {
    // Lock identity fields to logged-in user
    const cu = req.carUser;
    if (cu?.name) {
      if ('s2_respondent' in form_data) { form_data.s2_respondent = cu.name; form_data.s2_respondent_pos = cu.deptLabel || cu.position; }
      if ('s2_approver' in form_data)   { form_data.s2_approver = cu.name; }
      if ('s5_approver' in form_data)   { form_data.s5_approver = cu.name; }
    }
    sets.push('form_data = ?');
    params.push(mergeFormData(car.form_data, form_data));
    const fd = { ...((() => { try { return JSON.parse(car.form_data || '{}'); } catch { return {}; } })()), ...form_data };
    if (fd.s2_correction_deadline) { sets.push('correction_deadline = ?'); params.push(fd.s2_correction_deadline); }
    if (fd.s2_prevention_deadline) { sets.push('prevention_deadline = ?'); params.push(fd.s2_prevention_deadline); }
    if (fd.s4_check2_deadline) { sets.push('followup2_deadline = ?'); params.push(fd.s4_check2_deadline); }
  }

  const allowedFields = ['car_number','car_type','system_type','issue_type','issuer_name','issuer_dept','receiver_name','receiver_dept'];
  for (const f of allowedFields) {
    if (rest[f] != null) { sets.push(`${f} = ?`); params.push(rest[f]); }
  }

  if (sets.length > 0) {
    params.push(id);
    db.run(`UPDATE car_log SET ${sets.join(', ')} WHERE id = ?`, params);

    // Record step history
    if (status_code != null && status_code !== car.status_code) {
      logCarStep(id, String(status_code), { from: car.status_code || 10, actor: actorName });
    }
  }

  const updated = db.get('SELECT * FROM car_log WHERE id = ?', [id]);

  if (status_code != null && status_code !== car.status_code) {
    const toMeeting = status_code === 50 && !!parseFdObj(updated).s4_to_meeting;
    try { await pushCarMessage(updated, status_code, toMeeting ? '🗣 ติดตาม 2 ครั้งยังปิดไม่ได้ → ประเด็นเข้าที่ประชุม' : null); }
    catch (e) { console.warn('[CAR] LINE push failed:', e.message); }
  }

  persist();
  res.json({ ok: true, car: updated });
});

// ── Admin: แก้ส่วนที่ 1 / ลบ CAR ───────────────────────────────────────────
// ใช้ resolveCarUser ของ carAdmin (รองรับ bypass superadmin) — attachCarUser ด้านบนไม่รู้จัก bypass
async function requireCarAdmin(req, res, next) {
  try {
    const { resolveCarUser } = require('./carAdmin');
    const u = await resolveCarUser(req);
    if (!u?.isAdmin) return res.status(403).json({ error: 'เฉพาะ Admin เท่านั้น' });
    req.carAdminUser = u;
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

// ส่ง LINE ซ้ำ (ข้อความตามสถานะปัจจุบัน) — ผู้ใช้ที่ login แล้ว (ไม่ใช่ผู้สังเกตการณ์)
router.post('/:id/resend-line', async (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });
  try {
    const { resolveCarUser } = require('./carAdmin');
    const u = await resolveCarUser(req);
    if (!u || u.isObserver) return res.status(403).json({ error: 'ไม่มีสิทธิ์ส่ง LINE' });
    const db = getDb();
    const car = db.get(`SELECT * FROM car_log WHERE id = ? AND ${LIVE}`, [id]);
    if (!car) return res.status(404).json({ error: 'Not found' });
    // ส่งซ้ำ = การตามงาน 1 ครั้ง (notification_log kind=resend) — ตัวชี้วัด "ภาระการตามงาน"
    const sent = await pushCarMessage(car, car.status_code || 10, null, { kind: 'resend', actor: u.name });
    if (!sent) return res.status(503).json({ error: 'ยังไม่ได้ตั้งค่า LINE (token / group) ที่ server' });
    const at = nowTH();
    db.run('UPDATE car_log SET line_sent_at = ? WHERE id = ?', [at, id]);
    persist();
    console.log(`[CAR] LINE re-sent for #${id} (${car.car_number || car.unique_key}) by ${u.name}`);
    res.json({ ok: true, line_sent_at: at });
  } catch (e) {
    res.status(502).json({ error: `ส่ง LINE ไม่สำเร็จ: ${e.message}` });
  }
});

// ── ส่งต่อ (10/15 → 15) — "ผู้ก่อปัญหาย่อมเป็นผู้แก้ปัญหา" ─────────────────
// body: { to_name, to_dept, to_group: '1'..'4'|'worker'|'other', reason }
// ประวัติเก็บใน form_data.s2_forwards[] (type forward | reclaim); deadline ไม่เริ่มนับใหม่
router.post('/:id/forward', async (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });
  const { resolveCarUser } = require('./carAdmin');
  const u = await resolveCarUser(req).catch(() => null);
  const db = getDb();
  const car = db.get('SELECT * FROM car_log WHERE id = ?', [id]);
  if (!car) return res.status(404).json({ error: 'Not found' });
  if (![10, 15].includes(car.status_code || 10)) return res.status(409).json({ error: 'ส่งต่อได้เฉพาะใบที่ยังไม่ได้ตอบ' });
  if (!canHold(u, car)) return res.status(403).json({ error: 'เฉพาะผู้รับปัจจุบัน (หรือผลัดเดียวกัน / Admin) ที่ส่งต่อได้' });

  const toName = String(req.body?.to_name || '').trim();
  const toDept = String(req.body?.to_dept || '').trim();
  const reason = String(req.body?.reason || '').trim();
  if (!toName) return res.status(400).json({ error: 'ต้องระบุผู้รับต่อ' });
  const h = holderOf(car);
  if (toName === h.name) return res.status(400).json({ error: 'ผู้รับต่อเป็นคนเดียวกับผู้ถือใบปัจจุบัน' });

  const fd = parseFdObj(car);
  const at = nowTH();
  fd.s2_forwards = [...(fd.s2_forwards || []), {
    type: 'forward', from_name: h.name, from_dept: h.dept, to_name: toName, to_dept: toDept,
    to_group: req.body?.to_group || null, reason, by: u.name, at,
  }];
  db.run(`UPDATE car_log SET status_code = 15, assignee_name = ?, assignee_dept = ?, form_data = ? WHERE id = ?`,
    [toName, toDept || null, JSON.stringify(fd), id]);
  logCarStep(id, '15', { from: car.status_code || 10, actor: u?.name, note: `ส่งต่อให้ ${toName}${reason ? ` — ${reason}` : ''}` });
  persist();

  const updated = db.get('SELECT * FROM car_log WHERE id = ?', [id]);
  try { await pushCarMessage(updated, 15, `ส่งต่อจาก ${h.name}${reason ? ` — เหตุผล: ${reason}` : ''}`); }
  catch (e) { console.warn('[CAR] LINE push failed:', e.message); }
  res.json({ ok: true, car: updated });
});

// ── ปลดล็อก (15 → 10): ผู้รับไม้แรกยกเลิกการส่งต่อ แล้วดำเนินการเอง ─────────
router.post('/:id/reclaim', async (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });
  const { resolveCarUser } = require('./carAdmin');
  const u = await resolveCarUser(req).catch(() => null);
  const db = getDb();
  const car = db.get('SELECT * FROM car_log WHERE id = ?', [id]);
  if (!car) return res.status(404).json({ error: 'Not found' });
  if ((car.status_code || 10) !== 15) return res.status(409).json({ error: 'ใบนี้ไม่ได้อยู่ในสถานะส่งต่อ' });
  if (!u || !(u.isAdmin || (car.receiver_name && u.name === car.receiver_name))) {
    return res.status(403).json({ error: 'เฉพาะผู้รับไม้แรก (หรือ Admin) ที่ปลดล็อกได้' });
  }
  const h = holderOf(car);
  const fd = parseFdObj(car);
  fd.s2_forwards = [...(fd.s2_forwards || []), {
    type: 'reclaim', from_name: h.name, from_dept: h.dept, to_name: car.receiver_name, to_dept: car.receiver_dept,
    by: u.name, at: nowTH(),
  }];
  db.run('UPDATE car_log SET status_code = 10, assignee_name = NULL, assignee_dept = NULL, form_data = ? WHERE id = ?',
    [JSON.stringify(fd), id]);
  logCarStep(id, 'reclaim', { from: 15, to: 10, actor: u.name });
  persist();

  const updated = db.get('SELECT * FROM car_log WHERE id = ?', [id]);
  try { await pushCarMessage(updated, 10, `ผู้รับไม้แรกปลดล็อก ยกเลิกการส่งต่อให้ ${h.name} — ดำเนินการเอง`); }
  catch (e) { console.warn('[CAR] LINE push failed:', e.message); }
  res.json({ ok: true, car: updated });
});

// ── Admin: ย้อนขั้นตอน (ไม่ส่ง LINE) ────────────────────────────────────────
// to: 20 รออนุมัติ · 30 รอติดตาม#1 (ต้นขั้นที่ 4) · 40 รอติดตาม#2 · 50 รอ ผอ.ฝผม.
// ล้างข้อมูลของขั้นที่อยู่หลังเป้าหมาย; ประวัติ car_steps เดิมเก็บไว้ + เพิ่มแถว revert:<to>
const REVERT_CLEAR = {
  20: [/^s2_approve/, /^s4_/, /^s5_/],
  30: [/^s4_/, /^s5_/],
  40: [/^s4_check2_(result|notes|date|by|by_pos|items)$/, /^s4_meeting_/, /^s4_to_meeting$/, /^s5_/],
  50: [/^s5_/],
};
router.post('/:id/revert', requireCarAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const to = Number(req.body?.to);
  if (isNaN(id) || !REVERT_CLEAR[to]) return res.status(400).json({ error: 'to ต้องเป็น 20 / 30 / 40 / 50' });
  const db = getDb();
  const car = db.get('SELECT * FROM car_log WHERE id = ?', [id]);
  if (!car) return res.status(404).json({ error: 'Not found' });
  if ((car.status_code || 10) <= to) return res.status(409).json({ error: `สถานะปัจจุบัน ${car.status_code} ไม่ได้อยู่หลังขั้น ${to}` });

  const fd = parseFdObj(car);
  const removed = Object.keys(fd).filter(k => REVERT_CLEAR[to].some(re => re.test(k)));
  removed.forEach(k => delete fd[k]);
  const legacyStep = { 20: 'responded', 30: 'approved', 40: 'approved', 50: 'validated' }[to];
  db.run(`UPDATE car_log SET status_code = ?, current_step = ?, form_data = ?${to <= 30 ? ', followup2_deadline = NULL' : ''} WHERE id = ?`,
    [to, legacyStep, JSON.stringify(fd), id]);
  logCarStep(id, `revert:${to}`, { from: car.status_code, to, actor: req.carAdminUser.name, note: removed.length ? `ล้าง ${removed.join(',')}` : null });
  console.log(`[CAR] #${id} (${car.car_number || car.unique_key}) reverted ${car.status_code} → ${to} by ${req.carAdminUser.name}; cleared ${removed.join(',')}`);
  persist();
  res.json({ ok: true, car: db.get('SELECT * FROM car_log WHERE id = ?', [id]), cleared: removed });
});

// แก้ข้อมูลส่วนที่ 1 (ไม่เปลี่ยนสถานะ ไม่ส่ง LINE). ผู้ออกไม่ให้แก้ (ล็อกตามผู้ login ตอนออกใบ)
router.put('/:id/section1', requireCarAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });
  const db = getDb();
  const car = db.get('SELECT * FROM car_log WHERE id = ?', [id]);
  if (!car) return res.status(404).json({ error: 'Not found' });

  const b = req.body || {};
  if (!b.parameter_name || !b.record_datetime) return res.status(400).json({ error: 'ต้องมีเรื่องที่พบ และวันที่-เวลาที่พบ' });
  const type = b.car_type || car.car_type || 'CAR';
  let carNumber = String(b.car_number ?? '').trim() || null;
  // เลือกรหัส (HA/EA/…) แล้วเว้นเลขว่าง → ออกเลขอัตโนมัติเหมือนตอนสร้าง
  if (!carNumber && b.car_prefix) {
    try { carNumber = nextCarNumber(db, b.car_prefix, type); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  if (carNumber && db.get('SELECT id FROM car_log WHERE car_number = ? AND car_type = ? AND id <> ?', [carNumber, type, id])) {
    return res.status(409).json({ error: `เลข ${type} ${carNumber} ถูกใช้แล้ว` });
  }
  const findings = normalizeFindings(b.findings);
  const f0 = findings[0] || null;

  db.run(
    `UPDATE car_log SET car_number = ?, car_type = ?, system_type = ?, issue_type = ?, parameter_name = ?,
       record_datetime = ?, receiver_name = ?, receiver_dept = ?,
       findings = ?, recorded_value = ?, threshold_value = ?, threshold_direction = ?
     WHERE id = ?`,
    [carNumber, type, b.system_type || null, b.issue_type || null, b.parameter_name,
     b.record_datetime, b.receiver_name || null, b.receiver_dept || null,
     findings.length ? JSON.stringify(findings) : null, f0?.value ?? null, f0?.threshold ?? null, f0?.direction ?? null,
     id]
  );
  logCarStep(id, 'edited', { from: car.status_code, to: car.status_code, actor: req.carAdminUser.name, note: 'แก้ส่วนที่ 1' });
  console.log(`[CAR] section 1 of #${id} (${carNumber || car.unique_key}) edited by ${req.carAdminUser.name}`);
  persist();
  res.json({ ok: true, car: db.get('SELECT * FROM car_log WHERE id = ?', [id]) });
});

// ลบ CAR — soft delete: หายจากทุกรายการ/ทะเบียน แต่แถวและประวัติ car_steps ยังอยู่ (ตัวชี้วัดย้อนหลังไม่เปลี่ยน)
// car_number ย้ายไป deleted_car_number → เลขนั้นออกใหม่ได้เหมือนการลบแบบเดิม · body.reason (ไม่บังคับ)
// เหตุการณ์แจ้งเตือนที่ผูกอยู่ → กลับเป็น pending ให้ออกใหม่ได้
router.delete('/:id', requireCarAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });
  const db = getDb();
  const car = db.get(`SELECT * FROM car_log WHERE id = ? AND ${LIVE}`, [id]);
  if (!car) return res.status(404).json({ error: 'Not found' });
  const reason = String(req.body?.reason || req.query?.reason || '').trim() || null;
  db.run(`UPDATE car_log SET deleted_at = ?, deleted_by = ?, deleted_reason = ?, deleted_car_number = car_number, car_number = NULL
          WHERE id = ?`, [nowTH(), req.carAdminUser.name, reason, id]);
  logCarStep(id, 'deleted', { from: car.status_code, to: car.status_code, actor: req.carAdminUser.name, note: reason });
  let occ = 0;
  try {
    occ = db.get('SELECT COUNT(*) AS n FROM event_occurrences WHERE car_key = ?', [car.unique_key]).n;
    db.run("UPDATE event_occurrences SET car_status = 'pending', car_key = NULL, car_note = ? WHERE car_key = ?",
      [`CAR ${car.car_number || car.unique_key} ถูกลบ`, car.unique_key]);
  } catch { /* ตาราง event_occurrences อาจยังไม่มีในบาง DB */ }
  console.log(`[CAR] #${id} (${car.car_number || car.unique_key}) deleted by ${req.carAdminUser.name}`);
  persist();
  res.json({ ok: true, deleted: id, event_occurrences_reset: occ });
});

// Get single by numeric ID
router.get('/:id', (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });
  const db = getDb();
  const car = db.get(`SELECT * FROM car_log WHERE id = ? AND ${LIVE}`, [id]);
  if (!car) return res.status(404).json({ error: 'Not found' });
  res.json(car);
});

module.exports = router;
