// ส่งไฟล์รายงาน (DailyLab / สาหร่าย) ขึ้นระบบรายงานผู้บริหารที่ 172.16.198.150
// ระบบปลายทางเป็น ASP.NET WebForms → token (__VIEWSTATE/__EVENTVALIDATION) เปลี่ยนทุกครั้งที่โหลดหน้า
// จึงต้อง GET หน้าก่อนเพื่อขูด token แล้วค่อย POST ในชุด cookie เดียวกัน (ทำฝั่ง server เพราะ CORS + ต้องถือ session)
// credential/base_url อยู่ใน config/mgmt_upload.json (gitignored, แก้ผ่านหน้า Config)
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');

const CFG = path.join(__dirname, '..', 'config', 'mgmt_upload.json');
const DEFAULTS = { base_url: 'http://172.16.198.150', username: '', password: '', enabled: false };

const REPORT_TYPES = ['Daily Report', 'Algae Report', 'Other'];

function readCfg() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CFG, 'utf8')) }; }
  catch { return { ...DEFAULTS }; }
}
function writeCfg(patch) {
  const next = { ...readCfg(), ...patch };
  fs.writeFileSync(CFG, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

// ── cookie jar (node-fetch v2 ไม่เก็บ cookie ให้ ต้องทำเอง) ──────────────────
function addCookies(jar, res) {
  for (const c of res.headers.raw()['set-cookie'] || []) {
    const pair = c.split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}
const cookieHeader = jar => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

// ── ขูด hidden field ของ ASP.NET (ค่าเป็น base64 ไม่มีอักขระ HTML พิเศษ) ─────
const decode = s => String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
function field(html, id) {
  const m = html.match(new RegExp(`id="${id}"[^>]*\\svalue="([^"]*)"`, 'i'))
         || html.match(new RegExp(`name="${id}"[^>]*\\svalue="([^"]*)"`, 'i'));
  return m ? decode(m[1]) : '';
}
const aspFields = html => ({
  __VIEWSTATE: field(html, '__VIEWSTATE'),
  __VIEWSTATEGENERATOR: field(html, '__VIEWSTATEGENERATOR'),
  __EVENTVALIDATION: field(html, '__EVENTVALIDATION'),
});
const looksLikeLogin = html => /name="login_password"/i.test(html);

// ── login: GET /login → scrape → POST credentials → เก็บ auth cookie ─────────
async function login(cfg) {
  const url = `${cfg.base_url}/login`;
  const jar = {};
  const g = await fetch(url, { redirect: 'manual' });
  addCookies(jar, g);
  const f = aspFields(await g.text());
  const body = new URLSearchParams({
    __EVENTTARGET: '', __EVENTARGUMENT: '',
    __VIEWSTATE: f.__VIEWSTATE, __VIEWSTATEGENERATOR: f.__VIEWSTATEGENERATOR, __EVENTVALIDATION: f.__EVENTVALIDATION,
    login_username: cfg.username, login_password: cfg.password, Button1: 'Login to System',
  });
  const p = await fetch(url, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(jar) },
    body,
  });
  addCookies(jar, p);
  if (p.status === 302) {
    if (/\/login/i.test(p.headers.get('location') || '')) throw new Error('เข้าสู่ระบบ 172.16.198.150 ไม่สำเร็จ (user/pass ไม่ถูกต้อง)');
  } else if (looksLikeLogin(await p.text())) {
    throw new Error('เข้าสู่ระบบ 172.16.198.150 ไม่สำเร็จ (user/pass ไม่ถูกต้อง)');
  }
  return jar;
}

// ── multipart/form-data builder ──────────────────────────────────────────────
const CRLF = '\r\n';
function multipart(fields, file) {
  const boundary = '----LVForm' + Date.now().toString(16) + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="${k}"${CRLF}${CRLF}${v ?? ''}${CRLF}`, 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="${file.field}"; filename="${file.filename}"${CRLF}Content-Type: ${file.contentType}${CRLF}${CRLF}`, 'utf8'));
  parts.push(file.buffer, Buffer.from(`${CRLF}--${boundary}--${CRLF}`, 'utf8'));
  return { boundary, body: Buffer.concat(parts) };
}

// ── upload: login → GET labmanagement → scrape → POST multipart ──────────────
// date = 'YYYY-MM-DD' (date input) · reportType ∈ REPORT_TYPES · ระบบปลายทางเปลี่ยนชื่อไฟล์เองตามวัน+ประเภท
async function upload({ date, reportType, otherText, filename, buffer }) {
  const cfg = readCfg();
  if (!cfg.enabled) throw new Error('ปิดการส่งขึ้นระบบผู้บริหารอยู่ (เปิดในหน้า Config)');
  if (!cfg.username || !cfg.password) throw new Error('ยังไม่ได้ตั้ง user/pass ของระบบผู้บริหาร (ตั้งในหน้า Config)');
  if (!REPORT_TYPES.includes(reportType)) throw new Error(`ประเภทไม่ถูกต้อง: ${reportType}`);

  const jar = await login(cfg);
  const pageUrl = `${cfg.base_url}/management/labmanagement`;
  const g = await fetch(pageUrl, { redirect: 'manual', headers: { Cookie: cookieHeader(jar) } });
  if (g.status === 302 && /\/login/i.test(g.headers.get('location') || '')) throw new Error('เซสชันหมดอายุหลัง login — ลองใหม่อีกครั้ง');
  const html = await g.text();
  addCookies(jar, g);
  if (looksLikeLogin(html)) throw new Error('เซสชันหมดอายุหลัง login — ลองใหม่อีกครั้ง');
  const f = aspFields(html);

  const fields = {
    __EVENTTARGET: '', __EVENTARGUMENT: '', __LASTFOCUS: '',
    __VIEWSTATE: f.__VIEWSTATE, __VIEWSTATEGENERATOR: f.__VIEWSTATEGENERATOR, __EVENTVALIDATION: f.__EVENTVALIDATION,
    'ctl00$MainContent$tbReportDate': date,
    'ctl00$MainContent$DropDownListReportType': reportType,
    ...(reportType === 'Other' ? { 'ctl00$MainContent$tbOtherInput': otherText || '' } : {}),
    'ctl00$MainContent$btnAdd': 'Upload',
  };
  const { boundary, body } = multipart(fields, {
    field: 'ctl00$MainContent$FileUpload1',
    filename,
    buffer,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const p = await fetch(pageUrl, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Cookie: cookieHeader(jar), 'Content-Length': body.length },
    body,
  });

  // ASP.NET ใช้ PRG: สำเร็จ → 302 กลับมาหน้าเดิม · ถ้า 200 มักเป็นหน้าเดิมที่มี validation error
  if (p.status === 302) {
    const loc = p.headers.get('location') || '';
    if (/\/login/i.test(loc)) throw new Error('เซสชันหมดอายุระหว่างอัปโหลด');
    return { ok: true, status: 302 };
  }
  const t = await p.text().catch(() => '');
  if (p.status === 200 && !looksLikeLogin(t)) return { ok: true, status: 200 };
  throw new Error(`อัปโหลดไม่สำเร็จ (HTTP ${p.status})`);
}

// ตรวจ login + เข้าถึงหน้า labmanagement ได้ไหม โดยไม่อัปโหลดจริง (ใช้ปุ่มทดสอบใน Config)
// override = ค่าที่กรอกในฟอร์ม (ยังไม่บันทึก) → เทสค่านั้นจริง · password ว่าง = ใช้รหัสที่บันทึกไว้
async function checkConnection(override = {}) {
  const base = readCfg();
  const cfg = {
    ...base,
    ...(override.base_url ? { base_url: String(override.base_url).trim().replace(/\/+$/, '') } : {}),
    ...(override.username !== undefined && override.username !== '' ? { username: String(override.username).trim() } : {}),
    ...(override.password ? { password: String(override.password) } : {}),
  };
  if (!cfg.username || !cfg.password) throw new Error('ยังไม่ได้ตั้ง user/pass');
  const jar = await login(cfg);
  const g = await fetch(`${cfg.base_url}/management/labmanagement`, { redirect: 'manual', headers: { Cookie: cookieHeader(jar) } });
  const reachable = !(g.status === 302 && /\/login/i.test(g.headers.get('location') || '')) && !looksLikeLogin(await g.text());
  if (!reachable) throw new Error('login ผ่านแต่เข้าหน้า labmanagement ไม่ได้');
  return { ok: true };
}

module.exports = { readCfg, writeCfg, login, upload, checkConnection, REPORT_TYPES };
