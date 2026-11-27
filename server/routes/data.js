const express = require('express');
const router = express.Router();
const { readData, readRemarks, writeRemark } = require('../services/aquadat');
const { aqToken, writeTargets } = require('../services/aqSession');

function requireAuth(req, res, next) {
  if (!aqToken(req)) return res.status(401).json({ error: 'Not authenticated' });
  next();
}

// Read production data (REST, Intranet only)
router.get('/read', requireAuth, async (req, res) => {
  const token = aqToken(req);
  const { plant_id, stationtype_code, begin_dt, end_dt, format } = req.query;
  if (!plant_id || !stationtype_code || !begin_dt || !end_dt) {
    return res.status(400).json({ error: 'plant_id, stationtype_code, begin_dt, end_dt required' });
  }
  try {
    const data = await readData({ token, plant_id, stationtype_code, begin_dt, end_dt, format: format || 'json' });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Read remarks via GraphQL
router.get('/remarks', requireAuth, async (req, res) => {
  const token = aqToken(req);
  const { plant_id, station_id, begin_dt, end_dt, load_file_data } = req.query;
  try {
    const data = await readRemarks(token, {
      plant_id: parseInt(plant_id) || 2,
      station_id: parseInt(station_id) || 0,
      begin_dt,
      end_dt,
      load_file_data: load_file_data !== 'false',
    });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Write a remark to AquaDAT station_id 20
// เขียนได้เฉพาะ AquaDAT 1 (SOP AquaDAT 2.0 ยังไม่มี endpoint เขียนหมายเหตุ) — ไม่ขึ้นกับ persona
router.post('/remarks', requireAuth, async (req, res) => {
  const targets = writeTargets(req);
  const v1 = targets.find(t => t.api === 'v1');
  if (!v1) return res.status(409).json({ error: 'เขียนหมายเหตุได้เฉพาะ AquaDAT 1 — กรุณา login AquaDAT 1 (AquaDAT 2 ยังไม่มี endpoint เขียนหมายเหตุ)' });
  const token = v1.token;
  const { description, trans_type, trans_remark_date } = req.body;
  if (!description) return res.status(400).json({ error: 'description required' });
  const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().split('T')[0].replace(/-/g, '');
  try {
    const result = await writeRemark(token, {
      plant_id: 2,
      station_id: 20,
      trans_remark_date: trans_remark_date || today,
      trans_type: trans_type || '',
      description,
      api: 'v1',
    });
    const skipped = targets.some(t => t.api === 'v2') ? { v2: 'AquaDAT 2 ยังไม่รองรับการเขียนหมายเหตุ' } : undefined;
    res.json({ ok: true, result, skipped });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Debug (AquaDAT 2.0 เท่านั้น): ดู pattern ทั้งหมด + หา configparam ว่าอยู่ pattern ไหน มีค่าไหม — อ่านอย่างเดียว
//   GET /api/data/aq2/diagnose?plant_id=2&date=2026-11-23&ids=873,875
router.get('/aq2/diagnose', requireAuth, async (req, res) => {
  if (req.aq?.persona !== 'v2') return res.status(400).json({ error: 'ใช้ได้เฉพาะ persona AquaDAT 2' });
  const ids = String(req.query.ids || '').split(',').map(Number).filter(Number.isFinite);
  try {
    res.json(await require('../services/aquadat2').diagnose(aqToken(req), {
      plant_id: req.query.plant_id || 2, date: req.query.date, configparam_ids: ids,
    }));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

module.exports = router;
