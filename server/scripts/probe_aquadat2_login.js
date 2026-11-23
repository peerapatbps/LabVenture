// scripts/probe_aquadat2_login.js
// ทดสอบว่า aquadat2 plain login (POST /api/Authen/Login) ใช้ได้จริงไหม — รันบนเครื่องที่เข้า intranet MWA ได้
//
// วิธีใช้ (PowerShell) — อย่าใส่รหัสในบรรทัดคำสั่ง ให้ตั้ง env ก่อน:
//   $env:AQ2_USER='<username>'; $env:AQ2_PASS='<password>'; node scripts/probe_aquadat2_login.js
//   (ออปชัน) $env:AQUADAT2_BASE='https://aquadat2.mwa.co.th'
//
// ปลอดภัย: login แค่ครั้งเดียว (กัน AD lockout), ปิดบัง token/refreshToken, ไม่เขียนข้อมูลใด ๆ
const fetch = require('node-fetch');
const BASE = (process.env.AQUADAT2_BASE || 'https://aquadat2.mwa.co.th').replace(/\/+$/, '');

function mask(s, keep = 6) {
  if (!s) return s;
  s = String(s);
  return s.length <= keep ? '***' : `${s.slice(0, keep)}…(${s.length} chars)`;
}

(async () => {
  const username = process.env.AQ2_USER;
  const password = process.env.AQ2_PASS;
  if (!username || !password) {
    console.error('✗ ต้องตั้ง env AQ2_USER และ AQ2_PASS ก่อน (ห้ามใส่รหัสในบรรทัดคำสั่ง)');
    process.exit(2);
  }
  const url = `${BASE}/api/Authen/Login`;
  console.log(`→ POST ${url}`);
  console.log(`  username: ${username}`);
  let res, text;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ username, password }),
      timeout: 20000,
    });
    text = await res.text();
  } catch (e) {
    console.error(`✗ เชื่อมต่อไม่ได้: ${e.message}`);
    console.error('  (ถ้าเป็น ENOTFOUND/getaddrinfo = เครื่องนี้ไม่ได้อยู่บน intranet MWA)');
    process.exit(1);
  }
  console.log(`← HTTP ${res.status} ${res.statusText}`);
  let data; try { data = JSON.parse(text); } catch { data = null; }
  if (!data) {
    console.log('  body (ไม่ใช่ JSON):', text.slice(0, 400));
    console.log(res.status === 404
      ? '\n⟹ 404 = ไม่มี endpoint นี้ → plain Login ใช้ไม่ได้ ต้องไปทาง ADFS SAML'
      : '\n⟹ ตอบไม่เป็น JSON — ดู body ด้านบน');
    process.exit(res.ok ? 0 : 1);
  }
  console.log('  envelope:', JSON.stringify({
    success: data.success, message: data.message, messageCode: data.messageCode,
  }));
  const d = data.data || {};
  if (data.success === true && d.token) {
    console.log('✓ LOGIN สำเร็จ — plain Login ใช้ได้!');
    console.log('  data keys:', Object.keys(d).join(', '));
    console.log('  token:', mask(d.token), '| refreshToken:', mask(d.refreshToken));
    console.log('  profile:', JSON.stringify({
      userId: d.userId, fullName: d.fullName, positionName: d.positionName,
      tokenExpire: d.tokenExpire, tokenTimeoutMins: d.tokenTimeoutMins,
    }));
    process.exit(0);
  }
  console.log('✗ LOGIN ไม่สำเร็จ —', data.message || `(messageCode ${data.messageCode})`);
  console.log('  (ถ้าเป็นรหัสผิด/บัญชีถูกปฏิเสธ = endpoint มีจริงแต่ไม่รับ cred นี้)');
  process.exit(1);
})();
