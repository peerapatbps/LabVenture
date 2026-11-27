// AquaDAT 2 ระบบใช้พร้อมกัน: v1 (REST/GraphQL เดิม) กับ v2 (AquaDAT 2.0, ADFS/JWT)
// - token แยก cookie: aquadat_token (v1 + bypass ออฟไลน์) · aquadat2_token (v2)
// - persona = ระบบที่ "อ่าน/แสดงผล" ของ request นี้ ← header X-AquaDAT-Persona จาก client (ปุ่มใต้ LabVenture)
//   ถ้าระบบที่ขอยังไม่ได้ login → ใช้ระบบที่ login อยู่ (v1 ก่อน)
// - การ "เขียน" ยิงทุกระบบที่ login อยู่ (ดู writeAll ใน services/aqWrite.js) ไม่ขึ้นกับ persona
// - services/aquadat.js อ่าน persona ของ request ปัจจุบันจาก AsyncLocalStorage → call site เดิมไม่ต้องส่ง api
const { AsyncLocalStorage } = require('async_hooks');

const SYSTEMS = ['v1', 'v2'];
const COOKIE = { v1: 'aquadat_token', v2: 'aquadat2_token' };
const als = new AsyncLocalStorage();

function decode(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString()); } catch { return null; }
}
function isBypass(token) { return String(token || '').endsWith('.bypass'); }
function expired(token) {
  const exp = decode(token)?.exp;
  return !!exp && exp * 1000 < Date.now();
}

// token ที่ยังใช้ได้ของแต่ละระบบ (ไม่มี/หมดอายุ = null)
function tokensOf(req) {
  const out = {};
  for (const s of SYSTEMS) {
    const t = req.cookies?.[COOKIE[s]];
    out[s] = t && !expired(t) ? t : null;
  }
  return out;
}

function normPersona(v) {
  const s = String(v || '').toLowerCase().replace(/^aquadat/, '');
  return s === '2' || s === 'v2' ? 'v2' : s === '1' || s === 'v1' ? 'v1' : null;
}

function resolvePersona(req, tokens) {
  const want = normPersona(req.get?.('x-aquadat-persona') || req.query?.persona);
  if (want && tokens[want]) return want;
  return tokens.v1 ? 'v1' : tokens.v2 ? 'v2' : (want || 'v1');
}

// ติดไว้ก่อนทุก route: req.aq = { persona, token, tokens, bypass }
function middleware(req, res, next) {
  const tokens = tokensOf(req);
  const persona = resolvePersona(req, tokens);
  const token = tokens[persona] || null;
  req.aq = { persona, token, tokens, bypass: isBypass(token) };
  als.run({ api: persona }, next);
}

// token ของ persona ปัจจุบัน (แทน req.cookies.aquadat_token เดิม)
function aqToken(req) {
  return req.aq ? req.aq.token : (req.cookies?.aquadat_token || null);
}

// ระบบที่ request นี้กำลังอ่าน (นอก request เช่น background job = v1)
function currentApi() {
  return als.getStore()?.api || 'v1';
}
function runAs(api, fn) { return als.run({ api }, fn); }

// ระบบที่ login จริง (ไม่นับ bypass) → ใช้ตอนเขียน
function writeTargets(req) {
  const t = req.aq?.tokens || tokensOf(req);
  return SYSTEMS.filter(s => t[s] && !isBypass(t[s])).map(s => ({ api: s, token: t[s] }));
}

module.exports = { SYSTEMS, COOKIE, middleware, aqToken, currentApi, runAs, writeTargets, tokensOf, isBypass, decode, normPersona };
