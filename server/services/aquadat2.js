// services/aquadat2.js
// ─────────────────────────────────────────────────────────────────────────────
// ไคลเอนต์ AquaDAT 2.0 (https://aquadat2.mwa.co.th) — REST + JWT
// อ้างอิงหลัก: Uroboros\handoff\Aquadat2\SOP_Aquadat2_Read_Write_Remark.docx (24 พ.ย. 2569)
//
//   งาน            endpoint (POST ใต้ /apibackend, Bearer JWT)          SOP
//   login          ADFS SAML 6 ขั้น → /api/Authen/Saml/loginbypass      บทที่ 2 การยืนยันตัวตน
//   refresh        /api/Authen/verify-refresh-token                     (เมื่อ 401 / messageCode 401,402,407)
//   readData       Mis/PMisStationList → Trans/PTransRemPatternList
//                  → Trans/PTransGetNestedheadersPattern (pattern × วัน) ขั้นที่ 2.1–2.3
//   writeData      Trans/PTransJsonUpdate                               การบันทึกข้อมูล
//   readRemarks    REM/PREM0101TransRemarkList                          การเรียกอ่านหมายเหตุ
//   writeRemark    — ยังไม่มีใน SOP → throw ข้อความชัดเจน
//
// ข้อควรจำจาก SOP:
//   1. HTTP 200 ยังไม่พอ ต้องตรวจ success === true ทุกครั้ง
//   2. วันที่ใน request ต้องเป็น ค.ศ. (เครื่องปฏิทินไทยส่ง 2569 → ได้ผลว่างเงียบ ๆ) — ทุกวันที่ผ่าน ceDate()
//   3. Login ผิดนับรวม AD lockout — login ครั้งเดียวต่อรอบ ไม่ retry รหัส ใช้ refresh token แทน
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();

let _fetch = require('node-fetch');
// สำหรับ test เท่านั้น — ฉีด fetch ปลอมเข้าไปแทน network จริง
function __setFetch(f) { _fetch = f; }

const V2_BASE = (process.env.AQUADAT2_BASE || 'https://aquadat2.mwa.co.th').replace(/\/+$/, '');
const AD_DOMAIN = process.env.AQUADAT2_AD_DOMAIN || 'water.mwa';
// AQUADAT2_LOGIN=plain → ใช้ POST /api/Authen/Login (non-AD) แทน ADFS (ค่าปริยาย adfs ตาม SOP)
const LOGIN_MODE = (process.env.AQUADAT2_LOGIN || 'adfs').toLowerCase();
const READ_CONCURRENCY = Math.max(1, parseInt(process.env.AQUADAT2_READ_CONCURRENCY || '3', 10));
const TIMEOUT = 30000;

// ── debug print ──────────────────────────────────────────────────────────────
// AQUADAT2_DEBUG=1 → log ทุก request (route, status, ขนาด, เวลา, success/messageCode)
// ไม่ log รหัสผ่าน / JWT / refreshToken / SAMLResponse เด็ดขาด — token แสดงแค่ 6 ตัวแรก + ความยาว
const DEBUG = /^(1|true|yes|on)$/i.test(process.env.AQUADAT2_DEBUG || '');
function maskTok(t) { return t ? `${String(t).slice(0, 6)}…(${String(t).length})` : '-'; }
function dbg(...a) { if (DEBUG) console.log('[aq2]', ...a); }
// body ที่ปลอดภัยต่อการ log: ตัด key ที่เป็นความลับ และย่อ array ยาว
function safeBody(b) {
  if (!b || typeof b !== 'object') return '';
  const j = JSON.stringify(b, (k, v) => (/^(password|token|refreshToken|SAMLResponse)$/i.test(k) ? '***' : v));
  return j.length > 300 ? j.slice(0, 300) + '…' : j;
}

// ── วันที่ ────────────────────────────────────────────────────────────────────
// คืน "yyyy-MM-dd" แบบ ค.ศ. เสมอ — รับ yyyy-MM-dd, yyyyMMdd, ISO; ปี > 2400 ถือเป็น พ.ศ. แล้วลบ 543
function ceDate(s) {
  const str = String(s || '').trim();
  const m = str.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  if (!m) throw new Error(`aquadat2: วันที่ไม่ถูกรูปแบบ "${str}" (ต้องเป็น yyyy-MM-dd)`);
  let y = parseInt(m[1], 10);
  if (y > 2400) y -= 543;
  return `${y}-${m[2]}-${m[3]}`;
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);   // UTC ISO = ค.ศ. เสมอ ไม่ขึ้นกับ locale เครื่อง
}
function daysBetween(begin, end) {
  const out = [];
  for (let d = begin; d <= end && out.length < 62; d = addDays(d, 1)) out.push(d);
  return out;
}
// "11/24/2026 07:33:00" (MM/dd/yyyy ค.ศ.) → "2026-11-24 07:33:00"
function mdyToIso(s) {
  const m = String(s || '').match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}:\d{2}(?::\d{2})?))?/);
  if (!m) return s || '';
  return `${m[3]}-${m[1]}-${m[2]}${m[4] ? ' ' + m[4] : ''}`;
}

// ── cookie jar ขั้นต่ำ (สำหรับ SAML hop) ───────────────────────────────────────
class CookieJar {
  constructor() { this.map = new Map(); }   // host → Map(name → value)
  store(url, res) {
    const host = new URL(url).host;
    const raw = typeof res.headers.raw === 'function' ? (res.headers.raw()['set-cookie'] || []) : [];
    if (!raw.length) return;
    const jar = this.map.get(host) || new Map();
    for (const c of raw) {
      const first = c.split(';')[0];
      const eq = first.indexOf('=');
      if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
    this.map.set(host, jar);
  }
  header(url) {
    const jar = this.map.get(new URL(url).host);
    return jar && jar.size ? [...jar].map(([k, v]) => `${k}=${v}`).join('; ') : undefined;
  }
}

async function hop(jar, url, { method = 'GET', form, json } = {}) {
  const headers = { 'User-Agent': 'LabVenture-aq2/1.0', Accept: 'text/html,application/json' };
  const ck = jar.header(url);
  if (ck) headers.Cookie = ck;
  let body;
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const t0 = Date.now();
  const res = await _fetch(url, { method, headers, body, redirect: 'manual', timeout: TIMEOUT });
  jar.store(url, res);
  const text = await res.text();
  if (DEBUG) {
    const u = new URL(url);
    const ckNames = (typeof res.headers.raw === 'function' ? res.headers.raw()['set-cookie'] || [] : []).map(c => c.split('=')[0]);
    dbg(`  ${method} ${u.host}${u.pathname} → ${res.status} ${text.length}B ${Date.now() - t0}ms`
      + (res.headers.get('location') ? ` location=${new URL(res.headers.get('location'), url).host}${new URL(res.headers.get('location'), url).pathname}` : '')
      + (ckNames.length ? ` set-cookie=[${ckNames.join(',')}]` : ''));
  }
  return { status: res.status, location: res.headers.get('location'), text, url };
}

const htmlDecode = s => String(s || '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
const abs = (u, base) => new URL(htmlDecode(u), base).toString();

function parseLoginForm(html, pageUrl) {
  const fm = html.match(/<form\b[^>]*\bid=["']?loginForm["']?[^>]*>/i);
  if (!fm) return null;
  const am = fm[0].match(/\baction=["']([^"']+)["']/i);
  const fields = {};
  for (const inp of html.match(/<input\b[^>]*>/gi) || []) {
    const attr = k => { const m = inp.match(new RegExp(`\\b${k}=["']([^"']*)["']`, 'i')); return m ? htmlDecode(m[1]) : null; };
    const name = attr('name');
    if (!name || /^submit$/i.test(attr('type') || '')) continue;
    if (!(name in fields)) fields[name] = attr('value') || '';
  }
  return { action: am ? abs(am[1], pageUrl) : pageUrl, fields };
}
function parseSamlResponse(html) {
  const sm = html.match(/name=["']SAMLResponse["'][^>]*\bvalue=["']([^"']+)["']/i);
  if (!sm) return null;
  const rm = html.match(/name=["']RelayState["'][^>]*\bvalue=["']([^"']*)["']/i);
  const am = html.match(/<form\b[^>]*\baction=["']([^"']*Acs[^"']*)["']/i);
  return { samlResponse: htmlDecode(sm[1]), relayState: rm ? htmlDecode(rm[1]) : '', acs: am ? htmlDecode(am[1]) : '/Saml2/Acs' };
}
function extractOneTimeToken(location, body) {
  for (const src of [location || '', body || '']) {
    const m = src.match(/adfs_bypasstoken[^"'<>\s]*[?&]token=([^"'&<>\s\\]+)/i) || src.match(/[?&]token=([^"'&<>\s\\]+)/i);
    if (m) return htmlDecode(decodeURIComponent(m[1]));
  }
  return null;
}
function adfsErrorText(html) {
  const m = html.match(/id=["']errorText["'][^>]*>([^<]*)</i);
  return m ? m[1].trim() : '';
}

// ── session store: token → { refreshToken, profile } + alias หลัง refresh ───────
const sessions = new Map();
const aliases = new Map();   // token เดิม (ใน cookie ผู้ใช้) → token ใหม่หลัง refresh
function rememberSession(token, data) {
  if (!token) return;
  if (sessions.size > 500) { sessions.clear(); aliases.clear(); }
  sessions.set(token, { refreshToken: data.refreshToken || null, profile: toProfile(data) });
}
function current(token) { let t = token, g = 0; while (aliases.has(t) && g++ < 10) t = aliases.get(t); return t; }

function thaiName(d) {
  if (!d) return null;
  if (d.fullName) return d.fullName;
  const firstPart = [d.title, d.firstName].filter(Boolean).join('');
  return [firstPart, d.lastName].filter(Boolean).join(' ') || null;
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

// AD ต้องเป็น domain\user (SOP: water.mwa\<samaccount>) — ใส่ domain ให้ถ้าผู้ใช้พิมพ์แค่รหัสพนักงาน
function qualifyUser(u) {
  const s = String(u || '').trim();
  return /[\\@]/.test(s) ? s : `${AD_DOMAIN}\\${s}`;
}

// ── login ────────────────────────────────────────────────────────────────────
// ADFS SAML 6 ขั้น (SOP บทที่ 2) — ยิงครั้งเดียวต่อการเรียก ไม่ลองรหัสซ้ำ (กัน AD lockout)
async function loginAdfs(username, password) {
  const jar = new CookieJar();
  dbg(`login ADFS user=${qualifyUser(username)} base=${V2_BASE}`);
  // 1. GET /api/Authen/Saml/login → 303 ไป ADFS + cookie Saml2.<RelayState>
  const s1 = await hop(jar, `${V2_BASE}/api/Authen/Saml/login`);
  if (![302, 303].includes(s1.status) || !s1.location) throw new Error(`aquadat2 login: ขั้น 1 ได้ ${s1.status} (คาด 303 ไป ADFS)`);
  const adfsUrl = abs(s1.location, s1.url);
  // 2. GET หน้า ADFS → ฟอร์ม #loginForm
  const s2 = await hop(jar, adfsUrl);
  const form = parseLoginForm(s2.text, adfsUrl);
  if (!form) throw new Error(`aquadat2 login: ขั้น 2 ไม่พบฟอร์ม ADFS (HTTP ${s2.status})`);
  // 3. POST UserName/Password (AuthMethod=FormsAuthentication) → หน้า auto-post SAMLResponse
  const fields = { ...form.fields, UserName: qualifyUser(username), Password: password };
  if (!fields.AuthMethod) fields.AuthMethod = 'FormsAuthentication';
  let s3 = await hop(jar, form.action, { method: 'POST', form: fields });
  for (let g = 0; [302, 303].includes(s3.status) && s3.location && g < 5; g++) s3 = await hop(jar, abs(s3.location, s3.url));
  const saml = parseSamlResponse(s3.text);
  dbg(`  ขั้น 3 SAMLResponse=${saml ? 'พบ' : 'ไม่พบ'}`);
  if (!saml) {
    const err = adfsErrorText(s3.text);
    throw new Error(`aquadat2 login: ADFS ปฏิเสธ${err ? ` — ${err}` : ''} (ตรวจ username/password; ระวัง AD lockout)`);
  }
  // 4. POST /Saml2/Acs → 200 + AuthCookie; one-time token อยู่ใน body
  const s4 = await hop(jar, abs(saml.acs, V2_BASE), { method: 'POST', form: { SAMLResponse: saml.samlResponse, ...(saml.relayState ? { RelayState: saml.relayState } : {}) } });
  const once = extractOneTimeToken(s4.location, s4.text);
  dbg(`  ขั้น 4 one-time token=${maskTok(once)}`);
  if (!once) throw new Error(`aquadat2 login: ขั้น 4 (ACS) ไม่พบ one-time token (HTTP ${s4.status})`);
  // 5. POST /api/Authen/Saml/loginbypass {token} → data.token (JWT), data.refreshToken
  const s5 = await hop(jar, `${V2_BASE}/api/Authen/Saml/loginbypass`, { method: 'POST', json: { token: once } });
  let j; try { j = JSON.parse(s5.text); } catch { j = null; }
  const d = j?.data;
  if (!d?.token) throw new Error(`aquadat2 login: loginbypass ไม่คืน token (HTTP ${s5.status})`);
  dbg(`  ขั้น 5 JWT=${maskTok(d.token)} refresh=${d.refreshToken ? 'มี' : 'ไม่มี'} tokenTimeoutMins=${d.tokenTimeoutMins ?? '?'} userId=${d.userId ?? '?'}`);
  return d;
}

async function loginPlain(username, password) {
  const res = await _fetch(`${V2_BASE}/api/Authen/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ username, password }),
    timeout: TIMEOUT,
  });
  const text = await res.text();
  let j; try { j = JSON.parse(text); } catch { j = null; }
  if (!res.ok || !j) throw new Error(`aquadat2 login failed: ${res.status} ${text.slice(0, 200)}`);
  if (j.success !== true || !j.data?.token) throw new Error(j.message || 'aquadat2 login rejected');
  return j.data;
}

// คืน token string (interface เดียวกับ v1) — 6. ทุกคำขอถัดไปแนบ Authorization: Bearer <token>
async function login(username, password) {
  const d = LOGIN_MODE === 'plain' ? await loginPlain(username, password) : await loginAdfs(username, password);
  rememberSession(d.token, d);
  return d.token;
}

async function refresh(token) {
  const sess = sessions.get(token);
  if (!sess?.refreshToken) return null;
  const res = await _fetch(`${V2_BASE}/api/Authen/verify-refresh-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ token: sess.refreshToken }),
    timeout: TIMEOUT,
  });
  let j; try { j = await res.json(); } catch { j = null; }
  const nt = j?.data?.token;
  dbg(`refresh ${maskTok(token)} → ${nt ? maskTok(nt) : 'FAILED'} (HTTP ${res.status})`);
  if (!nt) return null;
  sessions.set(nt, { refreshToken: j.data.refreshToken || sess.refreshToken, profile: sess.profile });
  aliases.set(token, nt);
  return nt;
}

// ── POST กลาง: Bearer + ตรวจ success + refresh 1 ครั้งเมื่อ token หมดอายุ ─────────
async function post(token, route, body, { envelope = 'data' } = {}) {
  let tk = current(token);
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    const res = await _fetch(`${V2_BASE}/apibackend${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${tk}` },
      body: JSON.stringify(body),
      timeout: TIMEOUT,
    });
    const text = await res.text();
    let j; try { j = JSON.parse(text); } catch { j = null; }
    if (DEBUG) {
      const n = Array.isArray(j?.data) ? `data[${j.data.length}]` : Array.isArray(j?.items) ? `items[${j.items.length}]` : '';
      dbg(`POST ${route} ${safeBody(body)} → ${res.status} ${text.length}B ${Date.now() - t0}ms success=${j?.success} messageCode=${j?.messageCode} ${n} bearer=${maskTok(tk)}`);
    }
    const expired = res.status === 401 || [401, 402, 407].includes(Number(j?.messageCode));
    if (expired && attempt === 0) {
      const nt = await refresh(tk).catch(() => null);
      if (nt) { tk = nt; continue; }
    }
    if (!res.ok || !j) {
      // payload ผิด → RFC 9110 {title, errors} บอกฟิลด์ที่ผิด
      const detail = j?.errors ? ` ${JSON.stringify(j.errors).slice(0, 200)}` : ` ${text.slice(0, 200)}`;
      throw new Error(`aquadat2 ${route}: HTTP ${res.status}${j?.title ? ` ${j.title}` : ''}${detail}`);
    }
    if (j.success !== true) throw new Error(`aquadat2 ${route}: success=false ${j.message || `(messageCode ${j.messageCode})`}`);
    return envelope === 'raw' ? j : j.data;
  }
  throw new Error(`aquadat2 ${route}: token หมดอายุและ refresh ไม่สำเร็จ — กรุณา login ใหม่`);
}

async function fetchUserProfile(token) {
  const s = sessions.get(current(token)) || sessions.get(token);
  return s?.profile || null;
}

// ── readData (SOP ขั้นที่ 2.1–2.3) ─────────────────────────────────────────────
// cache รายชื่อสถานี/pattern (master data แทบไม่เปลี่ยน) ลดจำนวน call ต่อระบบ
const META_TTL = 6 * 3600 * 1000;
const metaCache = new Map();
async function cached(key, fn) {
  const hit = metaCache.get(key);
  if (hit && Date.now() - hit.at < META_TTL) return hit.v;
  const v = await fn();
  metaCache.set(key, { at: Date.now(), v });
  return v;
}

// varData = ข้อความ JSON ของแถวคั่นจุลภาค (ไม่มีวงเล็บนอกสุด) → ครอบ [ ] ก่อน parse
function parseVarData(varData) {
  const s = String(varData || '').trim();
  if (!s) return [];
  try { return JSON.parse(s.startsWith('[[') ? s : `[${s}]`); }
  catch { return JSON.parse(s); }   // บาง response อาจเป็น array สมบูรณ์อยู่แล้ว
}

// แปลง grid ของ 1 pattern × 1 วัน → แถวรูปแบบเดิมของ aquaDATService/Data
function flattenPattern(data, day, transType, plantId) {
  const rows = [];
  for (const blk of Array.isArray(data) ? data : []) {
    for (const dp of blk?.datasPattern || []) {
      for (const row of parseVarData(dp?.varData)) {
        for (const c of Array.isArray(row) ? row : []) {
          if (!c || c._id == null) continue;                        // คอลัมน์เวลา (bgColor time_series)
          const value = c.value == null ? '' : String(c.value).trim();
          if (value === '') continue;                                // ยังไม่มีค่า
          if (String(c.className || '').toLowerCase() === 'yesterday') continue;  // 00:00 = 24:00 ของวันก่อน
          const time = String(c._time || '').slice(0, 5);
          if (!/^\d{2}:\d{2}$/.test(time)) continue;
          rows.push({
            trans_type: transType,
            configparam_id: Number(c._id),
            plant_id: Number(plantId),
            trans_dtm: day,
            trans_time: time,
            trans_value: value,
          });
        }
      }
    }
  }
  return rows;
}

// เลือก pattern ที่จะอ่าน (ต่อสถานี):
//   SOP บอก "isFormula == false" แต่ข้อมูลจริงพบว่า isFormula=true มี 2 แบบ:
//   (ก) pattern "<ชื่อ> (Formula)" ที่เป็นมุมมองสูตรของ pattern ปกติชื่อเดียวกัน เช่น 348 "FLOW RPS1 (Formula)" ↔ 20 "FLOW RPS1" → ข้าม
//   (ข) pattern ที่มีแต่แบบ isFormula เช่น DPS 258 "1-FLOW, PRESSURE, POWER, SPEED (ทุก 1 ชั่วโมง)"
//       ถือค่ารายชั่วโมงจริง (cfg 873/875/876/878) → ต้องอ่าน ไม่งั้นรายงานประจำวันฝั่ง DPS เป็น null
//   เรียง pattern ปกติก่อน เพื่อให้ค่าจาก pattern ปกติชนะตอนตัดซ้ำ
const normName = n => String(n || '').replace(/\(\s*formula\s*\)/ig, '').replace(/\s+/g, ' ').trim().toLowerCase();
//   transType ว่าง: สถานีวิเคราะห์คุณภาพน้ำ (stationId 20) มี pattern 549/551/557/558/559/560 ที่ transType = ""
//   (มีแค่ 556/561 = "QWS") → ใช้ประเภทของสถานี (transType ที่พบมากสุดในสถานีนั้น) ไม่งั้น Jar Test/Bacteria/Test 2 HR. หาย
function stationTypeOf(list) {
  const n = {};
  for (const p of list || []) { const t = String(p?.transType || '').toUpperCase(); if (t) n[t] = (n[t] || 0) + 1; }
  return Object.keys(n).sort((a, b) => n[b] - n[a])[0] || '';
}
function selectPatterns(list, types) {
  const st = stationTypeOf(list);
  const ps = (list || []).filter(Boolean).map(p => (p.transType ? p : { ...p, transType: st }))
    .filter(p => types.includes(String(p.transType || '').toUpperCase()));
  const plainNames = new Set(ps.filter(p => !p.isFormula).map(p => normName(p.patternName)));
  const keep = ps.filter(p => !p.isFormula || !plainNames.has(normName(p.patternName)));
  return keep.sort((a, b) => Number(!!a.isFormula) - Number(!!b.isFormula));
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

async function readData({ token, plant_id, stationtype_code, begin_dt, end_dt, format = 'json' }) {
  const plantId = Number(plant_id);
  const types = String(stationtype_code || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (!plantId || !types.length) throw new Error('aquadat2 readData: ต้องระบุ plant_id และ stationtype_code');
  const begin = ceDate(begin_dt), end = ceDate(end_dt || begin_dt);
  const days = daysBetween(begin, end);

  // 2.1 สถานีของโรงงาน
  const stations = await cached(`st:${plantId}`, () => post(token, '/api/Mis/PMisStationList', { plantIds: [plantId] }));
  // 2.2 pattern ของแต่ละสถานี — เลือก transType ตรง แล้วตัด pattern สูตรคำนวณที่ซ้ำ (ดู selectPatterns)
  const perStation = await pool(stations || [], READ_CONCURRENCY, s =>
    cached(`pt:${s.stationId}`, () => post(token, '/api/Trans/PTransRemPatternList', { stationId: s.stationId, patternId: 0 })));
  const patterns = perStation.flatMap(list => selectPatterns(list, types));
  dbg(`readData plant=${plantId} types=${types.join(',')} ${begin}..${end}: stations=${(stations || []).length} patterns=${patterns.length} [${patterns.map(p => p.patternId).join(',')}] calls=${patterns.length * days.length}`);

  // 2.3 ค่ารายชั่วโมง ทีละ pattern × วัน
  const jobs = [];
  for (const day of days) for (const p of patterns) jobs.push({ day, p });
  const results = await pool(jobs, READ_CONCURRENCY, async ({ day, p }) => {
    const d = await post(token, '/api/Trans/PTransGetNestedheadersPattern', {
      patternId: String(p.patternId), transDate: day, dayshiftId: '0', shapeId: '', includeDatasPattern: true,
    });
    return flattenPattern(d, day, String(p.transType).toUpperCase(), plantId);
  });

  // configparam เดียวกันอาจอยู่หลาย pattern → ตัดซ้ำด้วย (วัน, _id, _time)
  // ค่าจาก pattern ปกติชนะ pattern isFormula (patterns เรียงปกติก่อน → เก็บตัวแรกที่เจอ)
  const seen = new Map();
  for (const r of results.flat()) { const k = `${r.trans_dtm}|${r.configparam_id}|${r.trans_time}`; if (!seen.has(k)) seen.set(k, r); }
  const rows = [...seen.values()].sort((a, b) =>
    a.trans_dtm.localeCompare(b.trans_dtm) || a.configparam_id - b.configparam_id || a.trans_time.localeCompare(b.trans_time));

  dbg(`readData → ${rows.length} แถว (ก่อนตัดซ้ำ ${results.flat().length})`);
  if (format === 'csv') {
    const cols = ['trans_type', 'configparam_id', 'plant_id', 'trans_dtm', 'trans_time', 'trans_value'];
    return [cols.join(','), ...rows.map(r => cols.map(c => r[c]).join(','))].join('\n');
  }
  return rows;
}

// ── writeData (PTransJsonUpdate) ─────────────────────────────────────────────
// date = ค.ศ. ISO "yyyy-MM-ddTHH:mm:ss" (ส่วนเวลาไม่ใช้ระบุช่อง — ช่องระบุด้วย time)
// ไม่ใส่ trans_time ลงใน date: "24:00" จะกลายเป็น ISO ที่ไม่ถูกต้อง
function toIsoDate(r) {
  const d = String(r.trans_dtm || r.date || '').trim();
  return `${ceDate(d)}T00:00:00`;
}
// trans_type ว่าง (เช่น OP บันทึก: operator_nodes.json ไม่มี trans_type → client ส่ง "") — v1 รับได้แต่ v2 บังคับ
// → หาจากตารางบันทึก: cfg อยู่สถานีไหนใน operator_nodes.json → ประเภทสถานี (CHEM = cds) · อ่านใหม่เมื่อไฟล์เปลี่ยน
const NODES_PATH = require('path').join(__dirname, '..', 'config', 'operator_nodes.json');
let _cfgType = { mtime: 0, map: new Map() };
function stationTransType(id) {
  const m = String(id || '').toUpperCase().match(/^(RWS|CHEM|CDS|CWS|FWS|TPS|DPS|QWS|CTS)/);
  return m ? (m[1] === 'CHEM' ? 'cds' : m[1].toLowerCase()) : '';
}
function cfgTransType(cfg) {
  try {
    const fs = require('fs');
    const mtime = fs.statSync(NODES_PATH).mtimeMs;
    if (mtime !== _cfgType.mtime) {
      const map = new Map();
      for (const st of JSON.parse(fs.readFileSync(NODES_PATH, 'utf8')).stations || []) {
        const t = stationTransType(st.trans_type || st.id);
        for (const tp of st.topics || []) for (const p of tp.params || []) if (t && !map.has(Number(p.configparam_id))) map.set(Number(p.configparam_id), t);
      }
      _cfgType = { mtime, map };
    }
  } catch { /* ไม่มีไฟล์ → คืนว่าง แล้ว writeData แจ้ง item ไม่ครบ */ }
  return _cfgType.map.get(Number(cfg)) || '';
}
function toItem(r) {
  return {
    date: toIsoDate(r),
    time: String(r.trans_time ?? r.time ?? '').slice(0, 5),
    value: String(r.trans_value ?? r.value ?? ''),
    configparam_id: Number(r.configparam_id),
    trans_type: String(r.trans_type || cfgTransType(r.configparam_id)).toLowerCase(),   // SOP: ตัวพิมพ์เล็ก
    flag_value: '0',
  };
}

async function writeData(token, records) {
  const transUpdateItems = records.map(toItem);
  for (const it of transUpdateItems) {
    if (!Number.isFinite(it.configparam_id) || !/^\d{2}:\d{2}$/.test(it.time) || !it.trans_type) {
      throw new Error(`aquadat2 write: item ไม่ครบ ${JSON.stringify(it)}`);
    }
  }
  const d = await post(token, '/api/Trans/PTransJsonUpdate', { transUpdateItems, apiPlantId: 0 });
  // สำเร็จเมื่อ success == true และ data.statusCode == "C"
  dbg(`writeData ${transUpdateItems.length} item → statusCode=${d?.statusCode} "${d?.statusMessage || ''}" returnId=${d?.returnId}`);
  if (!d || d.statusCode !== 'C') throw new Error(`aquadat2 write: statusCode=${d?.statusCode} ${d?.statusMessage || ''}`.trim());
  return { return_status: true, return_message: d.statusMessage || 'ok', returnId: d.returnId, statusCode: d.statusCode };
}

// ── readRemarks (PREM0101TransRemarkList) ────────────────────────────────────
// caller ส่ง begin_dt/end_dt เป็น yyyyMMdd (แบบ v1) → แปลงเป็น ISO ค.ศ.; end = ท้ายวัน
async function readRemarks(token, { plant_id, station_id = 0, begin_dt, end_dt }) {
  const from = ceDate(begin_dt), to = ceDate(end_dt || begin_dt);
  const out = [];
  let page = 1, totalPage = 1;
  do {
    const j = await post(token, '/api/REM/PREM0101TransRemarkList', {
      gridCriteria: { pageSize: 100, page, sortBy: '', sortDir: '', totalItems: 0, totalPage: 0 },
      transRemarkId: 0, userId: '', plantId: Number(plant_id), stationId: Number(station_id) || 0,
      transRemarkDate: `${from}T00:00:00`, transRemarkDateEnd: `${to}T23:59:59`, remarkType: '', keyword: '',
    }, { envelope: 'raw' });   // ข้อมูลอยู่ใน items[] (ไม่ใช่ data)
    for (const it of j.items || []) {
      out.push({
        trans_remark_id: it.transRemarkId,
        plant_id: it.plantId,
        station_id: it.stationId,
        station_name_th: it.stationNameTh,
        trans_type: it.transType,
        trans_remark_date: mdyToIso(it.transRemarkDate),
        description: it.description,
        created_user: it.createdUser,
        created_dtm: mdyToIso(it.createdDtm),
        updated_dtm: mdyToIso(it.updatedDtm),
      });
    }
    totalPage = Number(j.gridCriteria?.totalPage) || 1;
    page += 1;
  } while (page <= totalPage && page <= 50);
  dbg(`readRemarks plant=${plant_id} station=${station_id} ${from}..${to} → ${out.length} รายการ`);
  return out;
}

// ── diagnose (debug) — ดู pattern ทั้งหมดของโรงงาน (รวม formula) และหา configparam ที่ต้องการว่าอยู่ pattern ไหน
// อ่านอย่างเดียว ใช้ตอบคำถาม "ทำไม configparam X ไม่มาใน readData"
async function diagnose(token, { plant_id, date, configparam_ids = [] }) {
  const plantId = Number(plant_id), day = ceDate(date);
  const want = new Set(configparam_ids.map(Number));
  const stations = await post(token, '/api/Mis/PMisStationList', { plantIds: [plantId] });
  const out = { plant_id: plantId, date: day, stations: [], found: {} };
  for (const s of stations || []) {
    const ps = await post(token, '/api/Trans/PTransRemPatternList', { stationId: s.stationId, patternId: 0 });
    const st = { stationId: s.stationId, name: s.stationNameTh, patterns: [] };
    for (const p of ps || []) {
      const info = { patternId: p.patternId, name: p.patternName, transType: p.transType, isFormula: !!p.isFormula };
      if (want.size) {
        const d = await post(token, '/api/Trans/PTransGetNestedheadersPattern', {
          patternId: String(p.patternId), transDate: day, dayshiftId: '0', shapeId: '', includeDatasPattern: true,
        });
        // นับทุก cell รวม yesterday/ค่าว่าง เพื่อแยก "ไม่อยู่ pattern" กับ "อยู่แต่ไม่มีค่า"
        for (const blk of d || []) for (const dp of blk?.datasPattern || []) for (const row of parseVarData(dp?.varData)) for (const c of row || []) {
          if (!c || c._id == null || !want.has(Number(c._id))) continue;
          const f = (out.found[c._id] ||= { patterns: new Set(), withValue: 0, empty: 0, yesterday: 0, sample: [] });
          f.patterns.add(`${s.stationId}/${p.patternId}${p.isFormula ? '(F)' : ''} ${p.transType}`);
          if (String(c.className || '').toLowerCase() === 'yesterday') f.yesterday++;
          else if (c.value == null || String(c.value).trim() === '') f.empty++;
          else { f.withValue++; if (f.sample.length < 3) f.sample.push(`${c._time}=${c.value}`); }
        }
      }
      st.patterns.push(info);
    }
    out.stations.push(st);
  }
  for (const k of Object.keys(out.found)) out.found[k].patterns = [...out.found[k].patterns];
  out.not_found = [...want].filter(i => !out.found[i]);
  dbg(`diagnose plant=${plantId} ${day}: found=${Object.keys(out.found).length} not_found=[${out.not_found}]`);
  return out;
}

// ── อ่าน pattern เดียว (หน้า OP บันทึก) → { [configparam_id]: { 'HH:mm': value } } ───────────
// ids = pattern ตามลำดับความสำคัญ: ค่าจาก pattern แรกชนะ (ปกติก่อน (Formula) — ดู config/aquadat_patterns.json)
// ข้าม: ช่องสูตร '=...', ช่องว่าง, 00:00 className "yesterday" (= 24:00 ของวันก่อน)
async function readPatternsHistory(token, patternIds, date) {
  const day = ceDate(date);
  const out = {};
  for (const id of patternIds) {
    const d = await post(token, '/api/Trans/PTransGetNestedheadersPattern', {
      patternId: String(id), transDate: day, dayshiftId: '0', shapeId: '', includeDatasPattern: true,
    });
    let n = 0;
    for (const blk of Array.isArray(d) ? d : []) for (const dp of blk?.datasPattern || []) for (const row of parseVarData(dp?.varData)) {
      for (const c of Array.isArray(row) ? row : []) {
        if (!c || c._id == null) continue;
        if (String(c.className || '').toLowerCase() === 'yesterday') continue;
        const v = c.value == null ? '' : String(c.value).trim();
        if (v === '' || v.startsWith('=')) continue;
        const t = String(c._time || '').slice(0, 5);
        if (!/^\d{2}:\d{2}$/.test(t)) continue;
        const k = String(c._id);
        if (!out[k]) out[k] = {};
        if (!(t in out[k])) { out[k][t] = v; n++; }
      }
    }
    dbg(`readPatternsHistory pattern=${id} ${day}: +${n} ค่า`);
  }
  return out;
}

async function writeRemark() {
  throw new Error('aquadat2: การเขียนหมายเหตุยังไม่อยู่ใน SOP (มีเฉพาะอ่าน PREM0101TransRemarkList) — ยังใช้ไม่ได้ใต้ v2');
}

module.exports = {
  login, refresh, writeData, readData, readPatternsHistory, diagnose, readRemarks, writeRemark, fetchUserProfile, V2_BASE,
  // ส่วนภายใน export ไว้ให้ test
  _internal: { selectPatterns, ceDate, daysBetween, mdyToIso, parseVarData, flattenPattern, toItem, qualifyUser, parseLoginForm, parseSamlResponse, extractOneTimeToken, metaCache },
  __setFetch,
};
