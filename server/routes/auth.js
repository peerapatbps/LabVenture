const express = require('express');
const router = express.Router();
const { restLogin, graphqlLogin, fetchUserProfile } = require('../services/aquadat');
const { getDb } = require('../services/db');
const { getStage, getLoginStage } = require('../services/stageMonitor');
const { rememberToken } = require('../services/queueWorker');
const { isSuperadminIdentity, SUPERADMIN_NAME } = require('../services/actor');
const GROUP_ROLE_MAP = { '1': 'scientist', '2': 'operator', '3a': 'executive_3a', '3b': 'executive_3b' };

// ── กรณีที่ 4: เก็บ token จริงไว้ตอนสลับเป็น bypass เพื่อ "ใช้ต่อในนามคนเดิม" เมื่อกลับ stage 1 ──
// cookie หลัก aquadat_token เก็บได้ทีละอย่าง (จริง | bypass) → ก่อนทับด้วย bypass ย้าย token จริงไป aquadat_saved (httpOnly)
const SAVED_COOKIE = 'aquadat_saved';
const COOKIE_OPTS = { httpOnly: true, sameSite: 'lax' };
const profileNameByToken = new Map();   // token จริง → ชื่อจาก AquaDAT (เติมตอน /me) ใช้แสดงชื่อ/เลือก dropdown ตอนออฟไลน์

function rememberProfileName(token, name) {
  if (!token || !name) return;
  if (profileNameByToken.size > 200) profileNameByToken.clear();
  profileNameByToken.set(token, name);
}

function tokenExp(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString());
    return typeof p.exp === 'number' ? p.exp : null;
  } catch { return null; }
}

function isRealToken(token) {
  return !!token && !String(token).endsWith('.bypass');
}

function stashRealToken(req, res) {
  const token = req.cookies?.aquadat_token;
  if (!isRealToken(token)) return;
  const now = Date.now() / 1000;
  const exp = tokenExp(token) ?? now + 86400;   // ไม่มี exp → อายุเท่ากับที่ /login ตั้งให้ (24 ชม.); /resume ตรวจกับ AquaDAT อีกชั้น
  if (exp <= now) return;
  const value = Buffer.from(JSON.stringify({ token, exp, name: profileNameByToken.get(token) || null })).toString('base64url');
  res.cookie(SAVED_COOKIE, value, { ...COOKIE_OPTS, maxAge: (exp - now) * 1000 });
}

function readSaved(req) {
  try {
    const s = JSON.parse(Buffer.from(req.cookies?.[SAVED_COOKIE] || '', 'base64url').toString());
    if (!isRealToken(s.token) || !s.exp || s.exp <= Date.now() / 1000) return null;
    return s;
  } catch { return null; }
}

// Shared helper: issue a bypass JWT and set cookie
function issueBypass(res, role) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 86400;
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: `bypass-${role}`, role, bypass: true, iat, exp })).toString('base64url');
  const fakeToken = `${header}.${payload}.bypass`;
  res.cookie('aquadat_token', fakeToken, { httpOnly: true, sameSite: 'lax', maxAge: 86400 * 1000 });
  return { ok: true, username: `bypass-${role}`, role, exp, iat, bypass: true };
}

// Login: relay to AquaDAT, set JWT in HTTP-only cookie
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });

  // Auto-bypass when Aquadat is unreachable (stage 0 or 2)
  const stage = getStage();
  if (stage === 0 || stage === 2) {
    // Determine role from query param or default; operator_bypass for multi-user station
    const role = req.body.role === 'scientist' ? 'scientist_bypass' : 'operator_bypass';
    console.log(`[login] stage=${stage} → auto bypass (${role})`);
    stashRealToken(req, res);
    const data = issueBypass(res, role);
    return res.json(data);
  }

  try {
    // Try REST login first (for data reading token)
    let token, exp;
    try {
      token = await restLogin(username, password);
    } catch {
      // Fallback to GraphQL login
      token = await graphqlLogin(username, password);
    }

    // Decode JWT exp without a library
    const parts = token.split('.');
    let expTime = Date.now() / 1000 + 86400; // default 24h
    if (parts.length === 3) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
        if (payload.exp) expTime = payload.exp;
      } catch {}
    }

    rememberToken(token);
    res.cookie('aquadat_token', token, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: (expTime - Date.now() / 1000) * 1000,
    });
    res.clearCookie(SAVED_COOKIE);   // login ใหม่ = ตัวตนใหม่ → ทิ้ง token ที่เก็บไว้ของคนก่อน

    res.json({
      ok: true,
      username,
      exp: expTime,
      iat: Math.floor(Date.now() / 1000),
    });
  } catch (err) {
    console.error('[login] failed:', err.message);
    res.status(401).json({ error: err.message || 'Login failed' });
  }
});

// Bypass login without AquaDAT
// login stage 1 (AquaDAT up, reported by Aquadat.ping): superadmin only (hidden, Ctrl+Shift+F12 on login page)
// other / unknown stage: scientist | operator | superadmin
router.post('/bypass', (req, res) => {
  const { role = 'scientist' } = req.body;
  const stage = getLoginStage();
  const allowed = stage === 1 ? ['superadmin'] : ['scientist', 'operator', 'superadmin'];
  if (!allowed.includes(role)) return res.status(403).json({ error: `bypass role '${role}' not allowed at stage ${stage}` });
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 86400;
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: `dev-${role}`, role, bypass: true, iat, exp })).toString('base64url');
  const fakeToken = `${header}.${payload}.bypass`;

  stashRealToken(req, res);
  res.cookie('aquadat_token', fakeToken, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 86400 * 1000,
  });
  res.json({ ok: true, username: `dev-${role}`, role, exp, iat });
});

router.post('/logout', (req, res) => {
  res.clearCookie('aquadat_token');
  res.clearCookie(SAVED_COOKIE);   // ไม่ให้คนถัดไปเห็นปุ่ม "ใช้ต่อในนาม…" ของคนก่อน
  res.json({ ok: true });
});

// GET /api/auth/saved — มี token จริงที่เก็บไว้ไหม (ไม่ส่งตัว token ออกไป) — ใช้แสดงปุ่มใน popup + เลือก dropdown ตอนออฟไลน์
router.get('/saved', (req, res) => {
  const s = readSaved(req);
  res.json(s ? { available: true, name: s.name || null, exp: s.exp } : { available: false });
});

// POST /api/auth/resume — "ใช้ต่อในนามคนเดิม": ตรวจ token ที่เก็บไว้กับ AquaDAT แล้วคืนเป็น cookie หลัก
router.post('/resume', async (req, res) => {
  if (getStage() !== 1) return res.status(409).json({ error: 'AquaDAT ยังไม่ออนไลน์' });
  const s = readSaved(req);
  if (!s) {
    res.clearCookie(SAVED_COOKIE);
    return res.status(404).json({ error: 'ไม่มีการเข้าสู่ระบบเดิม หรือหมดอายุแล้ว — กรุณาเข้าสู่ระบบ' });
  }
  const profile = await fetchUserProfile(s.token);
  if (!profile?.name) {
    res.clearCookie(SAVED_COOKIE);
    return res.status(401).json({ error: 'การเข้าสู่ระบบเดิมใช้ไม่ได้แล้ว — กรุณาเข้าสู่ระบบใหม่' });
  }
  rememberToken(s.token);
  rememberProfileName(s.token, profile.name);
  res.cookie('aquadat_token', s.token, { ...COOKIE_OPTS, maxAge: (s.exp - Date.now() / 1000) * 1000 });
  res.clearCookie(SAVED_COOKIE);
  res.json({ ok: true, name: profile.name });
});

// Return token expiry info + user profile for header display
router.get('/me', async (req, res) => {
  const token = req.cookies?.aquadat_token;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    const sub = payload.sub;

    // Bypass tokens: return role directly without AquaDAT lookup
    if (payload.bypass) {
      const ROLE_LABELS = {
        scientist:         'นักวิทยาศาสตร์ (Dev)',
        operator:          'Operator (Dev)',
        executive_3a:      'ผอ.กผจ. (Dev)',
        executive_3b:      'ผอ.ฝผม. (Dev)',
        observer:          'ผู้สังเกตการณ์ (Dev)',
        superadmin:        'Super Admin (Dev)',
        operator_bypass:   'Operator (Offline)',
        scientist_bypass:  'นักวิทยาศาสตร์ (Offline)',
      };
      const role = payload.role || 'scientist';
      return res.json({
        ok: true,
        exp: payload.exp,
        sub,
        iat: payload.iat,
        role,
        bypass: true,
        is_admin: isSuperadminIdentity(payload, null),
        is_superadmin: isSuperadminIdentity(payload, null),
        name: ROLE_LABELS[role] || `Dev [${role}]`,
        position: role,
        avatarUrl: null,
      });
    }

    // Try to fetch name/position/avatar from AquaDAT get_user_info (best-effort)
    const profile = await fetchUserProfile(token);
    rememberProfileName(token, profile?.name);

    // Derive page-access role from whitelist group
    let role = null, isAdmin = false;
    if (profile?.name) {
      try {
        const db = getDb();
        const entries = db.all('SELECT group_code, is_admin, synced_at FROM car_whitelist WHERE name = ?', [profile.name]);
        isAdmin = profile.name === SUPERADMIN_NAME || entries.some(e => e.is_admin === 1 && e.synced_at != null);
        if (!isAdmin && entries.length > 0) {
          const groups = entries.map(e => e.group_code);
          const primary = groups.find(g => g === '3a' || g === '3b') || groups[0] || null;
          role = GROUP_ROLE_MAP[primary] || null;
        }
      } catch { /* DB not ready or whitelist empty — no restriction */ }
    }

    // Permanent superadmin (employee ID / name) sees every page, hidden ones included
    const isSuperadmin = isSuperadminIdentity(payload, profile);

    res.json({
      ok: true,
      exp: payload.exp,
      sub,
      iat: payload.iat,
      role,
      bypass: false,
      is_admin: isAdmin || isSuperadmin,
      is_superadmin: isSuperadmin,
      name: profile?.name || null,
      position: profile?.position || null,
      avatarUrl: profile?.avatarUrl || null,
    });
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
});

module.exports = router;
