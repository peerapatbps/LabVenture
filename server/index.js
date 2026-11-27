require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const path = require('path');
const { initDb } = require('./services/db');
const stageMonitor = require('./services/stageMonitor');
const queueWorker = require('./services/queueWorker');
const alarmWatcher = require('./services/alarmWatcher');
const dbHealth = require('./services/dbHealth');

const app = express();
const PORT = process.env.PORT || 8889;

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '5mb' }));   // debug-miss รับแถวข้อมูลทั้งวัน (เดิม 100kb)
app.use(cookieParser());
app.use(require('./services/aqSession').middleware);   // req.aq: persona (v1/v2) + token ของแต่ละระบบ

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/data', require('./routes/data'));
app.use('/api/write', require('./routes/write'));
app.use('/api/config', require('./routes/config'));
app.use('/api/scenarios', require('./routes/scenarios'));
app.use('/api/car', require('./routes/car'));
app.use('/api/car-admin', require('./routes/carAdmin'));
app.use('/api/progress', require('./routes/progress'));
app.use('/api/line/webhook', require('./routes/linewebhook'));
app.use('/api/aquadat', require('./routes/aquadatProcess'));
app.use('/api/chem-intake', require('./routes/chemIntake'));
app.use('/api/chem-lab', require('./routes/chemLab'));
app.use('/api/algae', require('./routes/algae'));
app.use('/api/mgmt-upload', require('./routes/mgmtUpload'));   // ส่งรายงานขึ้นระบบผู้บริหาร 172.16.198.150
app.use('/api/lab', require('./routes/labChart'));
app.use('/api/test', require('./routes/test'));
app.use('/api/operator', require('./routes/operator'));
app.use('/api/daily-report', require('./routes/dailyReport'));
app.use('/api/testmode', require('./routes/testMode'));   // /config test panel (super admin)
app.use('/api/kpi', require('./routes/kpi'));             // ตัวชี้วัด Output/Outcome (CAR Lean) — BellBeast หน้า KpiQuery อ่านผ่าน proxy
// Event Class — also under /labventure/api: Uroboros pulls LabVenture directly (not via BellBeast proxy)
const eventClassRouter = require('./routes/eventClass');
app.use('/api/eventclass', eventClassRouter);
app.use('/labventure/api/eventclass', eventClassRouter);
// DB health — ตารางที่ขาด / ไฟล์ที่เปิดอยู่จริง (ดู services/dbHealth.js)
const healthRouter = require('./routes/health');
app.use('/api/health', healthRouter);
app.use('/labventure/api/health', healthRouter);
// Daily Report auto-run — Uroboros task labventure.dailyreport calls /labventure/api/daily-report/auto-run directly
app.use('/labventure/api/daily-report', require('./routes/dailyReport'));

// Serve static assets from server/pic
app.use('/api/pic', express.static(path.join(__dirname, 'pic')));

// Serve React client in production
const CLIENT_DIST = path.join(__dirname, '..', 'client', 'dist');
const fs = require('fs');
if (fs.existsSync(CLIENT_DIST)) {
  app.use('/labventure', express.static(CLIENT_DIST, { etag: false }));
  app.get('/labventure/*', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
}

// query เจอ "no such table" (ไฟล์ DB ถูกวางทับตอน server รันอยู่) → ซ่อมตารางทันที แล้วตอบ 503 ให้ caller ลองใหม่
app.use((err, req, res, next) => {
  if (!/no such table/i.test(err?.message || '')) return next(err);
  console.warn(`[DB] ${req.method} ${req.originalUrl}: ${err.message}`);
  let st;
  try { st = dbHealth.ensureDb(`${req.method} ${req.originalUrl}`); } catch (e) { return next(e); }
  res.status(503).json({ ok: false, error: `${err.message} — ซ่อมตาราง DB แล้ว ลองใหม่อีกครั้ง`, db: { ok: st.ok, path: st.path, missing: st.missing } });
});

async function start() {
  await initDb();
  require('./services/scenarioHistory').initScenarioHistory();   // ย้าย scenario_log → scenario_periods (ครั้งแรก) + sync เกณฑ์
  dbHealth.start();   // ทุก 60 วิ: ตารางหาย → init ใหม่
  stageMonitor.start();
  queueWorker.start();
  alarmWatcher.start();
  require('./services/kpi').start();   // fact + metric ตอนเปิด (ย้อนเต็มช่วง) แล้วทุก kpi.schedule_minutes
  app.listen(PORT, () => {
    console.log(`LabVenture server running on http://localhost:${PORT}`);
    // Deploy machine may be set to พ.ศ. (Buddhist calendar). Server dates use toISOString()/nowTH() = always ค.ศ.;
    // only toLocale*() without a locale would follow the machine — never use it for stored/sent dates.
    const { locale, calendar } = Intl.DateTimeFormat().resolvedOptions();
    if (calendar !== 'gregory')
      console.log(`[CALENDAR] machine locale ${locale} uses calendar=${calendar} (พ.ศ.) — date strings must use toISOString()/nowTH(), not toLocale*() without a locale`);
    else
      console.log(`[CALENDAR] machine locale ${locale} calendar=gregory (ค.ศ.)`);
  });
}

start().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
