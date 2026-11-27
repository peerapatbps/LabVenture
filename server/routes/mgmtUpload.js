// /api/mgmt-upload/* — ส่งไฟล์รายงานขึ้นระบบรายงานผู้บริหาร (172.16.198.150)
// สร้างไฟล์จาก endpoint เดิม (byte เดียวกับปุ่มพิมพ์) แล้ว proxy ขึ้นระบบปลายทางผ่าน services/mgmtUpload.js
// config (base_url/user/pass/enabled) อยู่ที่ /config — แก้ได้เฉพาะ admin
const express = require('express');
const router = express.Router();
const fetch = require('node-fetch');
const { attachActor, requireAdmin, can, SCI_WRITE } = require('../services/actor');
const mgmt = require('../services/mgmtUpload');

const PORT = process.env.PORT || 8889;
const INTERNAL = `http://127.0.0.1:${PORT}`;

// สร้างไฟล์รายงานโดยเรียก endpoint ดาวน์โหลดเดิมของเราเอง → ได้ byte เหมือนปุ่มพิมพ์เป๊ะ
async function buildReport(type, date) {
  const spec = {
    daily: { url: `/api/write/export.xlsx?from=${date}&to=${date}`, reportType: 'Daily Report', name: `DailyLab_${date}.xlsx` },
    algae: { url: `/api/algae/export.xlsx?from=${date}&to=${date}`, reportType: 'Algae Report', name: `Algae_${date}.xlsx` },
  }[type];
  if (!spec) throw new Error('ประเภทรายงานไม่ถูกต้อง');
  const r = await fetch(INTERNAL + spec.url);
  if (r.status === 404) throw new Error(type === 'algae' ? 'ไม่มีข้อมูลสาหร่ายในวันที่เลือก' : 'ไม่มีข้อมูลในวันที่เลือก');
  if (!r.ok) throw new Error(`สร้างไฟล์รายงานไม่สำเร็จ (HTTP ${r.status})`);
  let buffer = await r.buffer();
  // DailyLab: ครอบเหลือเฉพาะส่วนรายงาน (ตัด helper/LIST ที่ theme พกมา) ให้เหมือนไฟล์งานปกติ · สาหร่ายคนละ theme ไม่ครอบ
  if (type === 'daily') buffer = await require('../services/excelWriter').cropDailyLab(buffer);
  return { ...spec, buffer };
}

router.use(attachActor);

// ── config (admin) — ไม่เคยส่ง password กลับ client ──────────────────────────
const publicCfg = c => ({ base_url: c.base_url, username: c.username, enabled: !!c.enabled, has_password: !!c.password });

router.get('/config', requireAdmin, (req, res) => res.json(publicCfg(mgmt.readCfg())));

router.put('/config', requireAdmin, (req, res) => {
  const { base_url, username, password, enabled } = req.body || {};
  const patch = {};
  if (base_url !== undefined) patch.base_url = String(base_url).trim().replace(/\/+$/, '');
  if (username !== undefined) patch.username = String(username).trim();
  if (typeof enabled === 'boolean') patch.enabled = enabled;
  if (password) patch.password = String(password);   // ว่าง/ไม่ส่ง = คงรหัสเดิม
  res.json(publicCfg(mgmt.writeCfg(patch)));
});

// ทดสอบ login + เข้าหน้า labmanagement (ไม่อัปโหลดจริง) — ใช้ค่าที่ส่งมาจากฟอร์ม (ยังไม่บันทึกก็เทสได้)
router.post('/check', requireAdmin, async (req, res) => {
  const { base_url, username, password } = req.body || {};
  try { res.json(await mgmt.checkConnection({ base_url, username, password })); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// ── ส่งรายงาน (นักวิทยาศาสตร์) ───────────────────────────────────────────────
router.post('/send', async (req, res) => {
  if (!can(req.actor, SCI_WRITE)) return res.status(403).json({ error: 'เฉพาะนักวิทยาศาสตร์เท่านั้นที่ส่งรายงานได้' });
  const { type, date } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date ไม่ถูกต้อง (YYYY-MM-DD)' });
  try {
    const rep = await buildReport(type, date);
    const r = await mgmt.upload({ date, reportType: rep.reportType, filename: rep.name, buffer: rep.buffer });
    res.json({ ok: true, reportType: rep.reportType, filename: rep.name, bytes: rep.buffer.length, status: r.status });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

module.exports = router;
