// E2E: LabVenture ↔ AquaDAT 1 + AquaDAT 2.0 (login 2 กล่อง, persona, บันทึกเข้าทุกระบบ) ตาม SOP_Aquadat2_Read_Write_Remark
// รัน LabVenture server จริง (port 3997, DB สำเนา, Excel ชั่วคราว) ต่อกับ mock AquaDAT 1/2 (port 3998)
// mock จำลอง: ADFS 6 ขั้น · PMisStationList · PTransRemPatternList · PTransGetNestedheadersPattern
//             PTransJsonUpdate · PREM0101TransRemarkList · verify-refresh-token · BellBeast stage
//             AquaDAT 1: REST Enroll/Data (/v1rest) + GraphQL write/remark/user_info (/v1gql)
// ไม่มี request ใดออกไป production — AquaDAT v1/BellBeast ชี้ไปที่ mock / port ว่าง
//   node scripts/e2e_aquadat2_test.js            (ผลสรุป + debug print [aq2] ของ server)
//   $env:E2E_QUIET='1'                           → พิมพ์ debug เฉพาะตอน FAIL
//   $env:E2E_HOLD='1'                            → ทดสอบจบแล้วเปิด server+mock ค้างไว้ (ลองหน้าเว็บผ่าน Vite: API_TARGET=http://localhost:3997)
// ถ้ามีไฟล์ capture จริงจาก field kit (Uroboros) บนเครื่อง จะใช้เป็น response ของ PTransGetNestedheadersPattern
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const LV_PORT = +process.env.E2E_PORT || 3997;
const MOCK_PORT = +process.env.E2E_MOCK_PORT || 3998;
const LV = `http://127.0.0.1:${LV_PORT}`;
const AQ2 = `http://127.0.0.1:${MOCK_PORT}`;       // host ของ aquadat2
const ADFS = `http://localhost:${MOCK_PORT}`;      // host ของ ADFS (ต่างชื่อ host → cookie jar แยกกัน)
const QUIET = process.env.E2E_QUIET === '1';
const HOLD = process.env.E2E_HOLD === '1';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lv_e2e_aq2_'));
const DB = path.join(TMP, 'labventure.db');
fs.copyFileSync(path.join(SERVER, 'labventure.db'), DB);
fs.mkdirSync(path.join(TMP, 'push')); fs.mkdirSync(path.join(TMP, 'local'));

const USER = '00102616', GOOD_PASS = 'e2e-pass';   // ค่าทดสอบของ mock เท่านั้น
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const mkJwt = (n) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ nameid: USER, n, exp: Math.floor(Date.now() / 1000) + 43200 })}.sig${n}`;

// ── ข้อมูลของ mock ────────────────────────────────────────────────────────────
const KIT = path.join(process.env.USERPROFILE || '', 'OneDrive', 'Desktop', 'Uroboros', 'Uroboros', 'Uroboros', 'handoff', 'Aquadat2', 'kit', 'results', '20261124_080421_X', '001_X_200.txt');
let NESTED, NESTED_SRC;
if (fs.existsSync(KIT)) {
  const t = fs.readFileSync(KIT, 'utf8');
  NESTED = JSON.parse(t.slice(t.indexOf('\n{') + 1)); NESTED_SRC = 'capture จริง (kit 24 พ.ย. 2569)';
} else {
  const T = v => ({ value: v, bgColor: 'time_series' });
  const rows = [[T('00:00'), { value: '99', _id: 5, _time: '00:00', className: 'yesterday' }]];
  for (let h = 2; h <= 24; h += 2) { const t = `${String(h).padStart(2, '0')}:00`; rows.push([T(t), { value: '100', _id: 5, _time: t }, { value: '4.40', _id: 1, _time: t }]); }
  NESTED = { data: [{ patternId: 20, datasPattern: [{ varData: rows.map(r => JSON.stringify(r)).join(',') }] }], success: true, message: 'successfully', messageCode: 0 };
  NESTED_SRC = 'synthetic';
}
const STATIONS = [{ stationId: 13, t: 'RWS' }, { stationId: 18, t: 'TPS' }, { stationId: 20, t: 'QWS' }];

const mock = { log: [], adfsPosts: 0, tokens: new Map(), refresh: new Map(), expired: new Set(), writes: [], issued: 0,
  v1tokens: new Set(), v1writes: [], v1reads: 0, v1remarks: [], v1fail: false, v2fail: false };
const V1_PASS = 'e2e-v1-pass';   // ค่าทดสอบของ mock AquaDAT 1 เท่านั้น
const okJ = data => ({ data, success: true, message: 'successfully', messageCode: 0 });

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', ...headers });
  res.end(text);
}
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map(c => c.split('=')));

const mockServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', d => raw += d);
  req.on('end', () => {
    const u = new URL(req.url, `http://${req.headers.host}`);
    const host = req.headers.host.split(':')[0];
    const json = /json/.test(req.headers['content-type'] || '') && raw ? JSON.parse(raw) : null;
    const form = /urlencoded/.test(req.headers['content-type'] || '') ? new URLSearchParams(raw) : null;
    const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
    mock.log.push(`${req.method} ${host}${u.pathname}${json ? ' ' + JSON.stringify(json) : ''}`);   // เก็บเต็ม ตัดตอนพิมพ์

    // BellBeast stage (ให้ LabVenture เห็น AquaDAT ปกติ → ไม่ auto-bypass)
    if (u.pathname === '/api/stage') return send(res, 200, { stage: mock.stage ?? 1, source: 'ping' });

    // ── AquaDAT 1 (mock): REST Enroll/Data + GraphQL ──
    if (u.pathname === '/v1rest/api/aquaDATService/Enroll') {
      if (json?.username !== USER || json?.password !== V1_PASS) return send(res, 401, { error: 'bad v1 login' });
      const tok = `${b64({ alg: 'HS256' })}.${b64({ sub: USER, v1: true, exp: Math.floor(Date.now() / 1000) + 86400 })}.v1sig${mock.v1tokens.size}`;
      mock.v1tokens.add(tok);
      return send(res, 200, { results: { token: tok } });
    }
    if (u.pathname === '/v1rest/api/aquaDATService/Data') {
      mock.v1reads++;
      if (!mock.v1tokens.has(u.searchParams.get('token'))) return send(res, 401, { error: 'bad token' });
      return send(res, 200, [{ trans_type: 'RWS', configparam_id: 5, plant_id: 2, trans_dtm: '2026-11-23', trans_time: '08:00', trans_value: '111' }]);
    }
    if (u.pathname === '/v1gql') {
      if (/logIn\(/.test(json?.query || '')) return send(res, 200, { errors: [{ message: 'bad v1 login' }] });
      if (!mock.v1tokens.has(auth)) return send(res, 401, { errors: [{ message: 'unauthorized' }] });
      const q = json?.query || '';
      if (q.includes('get_user_info')) return send(res, 200, { data: { get_user_info: [{ user_id: 102616, title_name: 'นาย', first_name: 'หนึ่ง', last_name: 'วันวี', position_name: 'นักวิทย์ v1' }] } });
      if (q.includes('update_transaction_datavalues')) {
        if (mock.v1fail) return send(res, 503, { errors: [{ message: 'v1 down' }] });
        mock.v1writes.push(q);
        return send(res, 200, { data: { update_transaction_datavalues: { return_status: true, return_message: 'ok' } } });
      }
      if (q.includes('update_transaction_remark')) { mock.v1remarks.push(q); return send(res, 200, { data: { update_transaction_remark: { return_status: true } } }); }
      if (q.includes('get_transaction_remark')) return send(res, 200, { data: { get_transaction_remark: [] } });
      return send(res, 400, { errors: [{ message: 'unknown query' }] });
    }

    // ── ADFS 6 ขั้น ──
    if (host === '127.0.0.1' && u.pathname === '/api/Authen/Saml/login')
      return send(res, 303, '', { Location: `${ADFS}/adfs/ls/?SAMLRequest=abc&RelayState=R1`, 'Set-Cookie': 'Saml2.R1=blob; path=/; httponly' });
    if (host === 'localhost' && u.pathname === '/adfs/ls/' && req.method === 'GET')
      return send(res, 200, `<form id="loginForm" method="post" action="/adfs/ls/?SAMLRequest=abc&amp;RelayState=R1&amp;client-request-id=9"><input name="UserName" type="email"/><input name="Password" type="password"/><input type="hidden" name="AuthMethod" value="FormsAuthentication"/></form>`, { 'Set-Cookie': 'MSISSamlRequest=q; path=/adfs' });
    if (host === 'localhost' && u.pathname === '/adfs/ls/' && req.method === 'POST') {
      mock.adfsPosts++;
      if (form.get('UserName') !== `water.mwa\\${USER}` || form.get('Password') !== GOOD_PASS || cookies(req).MSISSamlRequest !== 'q')
        return send(res, 200, `<form id="loginForm"></form><span id="errorText">Incorrect user ID or password.</span>`);
      return send(res, 200, `<form method="POST" action="${AQ2}/Saml2/Acs"><input type="hidden" name="SAMLResponse" value="PHNhbWw+"/><input type="hidden" name="RelayState" value="R1"/></form>`);
    }
    if (u.pathname === '/Saml2/Acs') {
      if (cookies(req)['Saml2.R1'] !== 'blob' || form.get('SAMLResponse') !== 'PHNhbWw+') return send(res, 400, 'bad acs');
      return send(res, 200, `<script>location.href='/adfs_bypasstoken?token=eyJONCE.${++mock.issued}';</script>`, { 'Set-Cookie': 'AuthCookie=ac; path=/' });
    }
    if (u.pathname === '/api/Authen/Saml/loginbypass') {
      if (!/^eyJONCE\./.test(json?.token)) return send(res, 400, { success: false });
      const tok = mkJwt(mock.issued), rt = `RT${mock.issued}`;
      mock.tokens.set(tok, true); mock.refresh.set(rt, tok);
      return send(res, 200, okJ({ token: tok, refreshToken: rt, userId: 77, title: 'นาย', firstName: 'ทดสอบ', lastName: 'อีทูอี', positionName: 'นักวิทยาศาสตร์', tokenTimeoutMins: 720 }));
    }
    if (u.pathname === '/api/Authen/verify-refresh-token') {
      if (!mock.refresh.has(json?.token)) return send(res, 401, { success: false, messageCode: 401 });
      const tok = mkJwt(++mock.issued), rt = `RT${mock.issued}`;
      mock.tokens.set(tok, true); mock.refresh.set(rt, tok);
      return send(res, 200, okJ({ token: tok, refreshToken: rt }));
    }

    // ── /apibackend ต้องมี Bearer ที่ออกโดย mock และยังไม่หมดอายุ ──
    if (u.pathname.startsWith('/apibackend/')) {
      if (!mock.tokens.has(auth)) return send(res, 401, { data: null, success: false, message: 'Unauthorized', messageCode: 401 });
      if (mock.expired.has(auth)) return send(res, 401, { data: null, success: false, message: 'Token expired', messageCode: 402 });
      const r = u.pathname.replace('/apibackend', '');
      if (r === '/api/Mis/PMisStationList') return send(res, 200, okJ(STATIONS.map(s => ({ stationId: s.stationId, plantId: json.plantIds[0] }))));
      if (r === '/api/Trans/PTransRemPatternList') {
        const st = STATIONS.find(s => s.stationId === json.stationId);
        return send(res, 200, okJ([
          { patternId: 300 + json.stationId, patternName: `${st.t} main (Formula)`, transType: st.t, isFormula: true },
          { patternId: json.stationId === 13 ? 20 : 100 + json.stationId, patternName: `${st.t} main`, transType: st.t, isFormula: false },
        ]));
      }
      if (r === '/api/Trans/PTransGetNestedheadersPattern') {
        if (json.includeDatasPattern !== true || typeof json.patternId !== 'string' || !/^20\d\d-/.test(json.transDate))
          return send(res, 400, { title: 'validation', status: 400, errors: { body: ['bad'] } });
        if (json.patternId === '549') {   // สถานีวิเคราะห์ฯ Test 2 HR.: RW.turb (cfg 887) 01:00 = 12.3
          const T = v => ({ value: v, bgColor: 'time_series' });
          const rows = [[T('01:00'), { _id: 887, _time: '01:00', value: '12.3' }]];
          return send(res, 200, { data: [{ patternId: 549, datasPattern: [{ varData: rows.map(x => JSON.stringify(x)).join(',') }] }], success: true, messageCode: 0 });
        }
        return send(res, 200, NESTED);
      }
      if (r === '/api/Trans/PTransJsonUpdate') {
        const items = json?.transUpdateItems;
        if (!Array.isArray(items) || json.apiPlantId !== 0) return send(res, 400, { title: 'validation', status: 400, errors: { transUpdateItems: ['required'] } });
        if (mock.v2fail) return send(res, 503, { title: 'v2 down', status: 503 });
        mock.writes.push(json);
        return send(res, 200, okJ({ statusCode: 'C', statusMessage: `บันทึกสำเร็จ [${items.length}] รายการ`, returnId: String(items.length) }));
      }
      if (r === '/api/REM/PREM0101TransRemarkList') {
        const page = json.gridCriteria.page;
        return send(res, 200, {
          items: [{ transRemarkId: 1000 + page, transType: 'dps', transRemarkDate: '11/23/2026 22:22:00', plantId: 2, stationId: 19, stationNameTh: '[มหาสวัสดิ์] สถานีสูบจ่าย', description: `หน้า ${page}|บรรทัด 2`, remarkType: '', createdUser: 'นาย XXXXX', createdDtm: '11/23/2026 22:23:14', updatedDtm: '', fileDataList: [] }],
          gridCriteria: { pageSize: 100, page, totalRecord: 2, totalPage: 2 }, success: true, message: null, messageCode: 0,
        });
      }
    }
    send(res, 404, { title: 'Not Found', status: 404 });
  });
});

// ── harness ───────────────────────────────────────────────────────────────────
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const jar = {};   // aquadat_token (v1) / aquadat2_token (v2)
let persona = null;
function takeCookies(sc) {
  for (const m of String(sc || '').matchAll(/(aquadat2?_token)=([^;]*)/g)) {
    if (m[2]) jar[m[1]] = m[2]; else delete jar[m[1]];
  }
}
async function api(method, url, body, { auth = true, as } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  if (auth && cookie) headers.Cookie = cookie;
  if (as || persona) headers['X-AquaDAT-Persona'] = as || persona;
  const res = await fetch(LV + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie');
  if (auth) takeCookies(sc);
  let data; const t = await res.text(); try { data = JSON.parse(t); } catch { data = t; }
  return { status: res.status, data, setCookie: sc };
}

async function main() {
  await new Promise(r => mockServer.listen(MOCK_PORT, r));
  const server = spawn('node', ['index.js'], {
    cwd: SERVER,
    env: {
      ...process.env, PORT: String(LV_PORT), LV_DB_PATH: DB, LV_EXCEL_DIR: path.join(TMP, 'push'), LV_LOCAL_DATA: path.join(TMP, 'local'),
      AQUADAT2_BASE: AQ2, AQUADAT2_LOGIN: 'adfs', AQUADAT2_DEBUG: '1',
      AQUADAT_GRAPHQL_URL: `${AQ2}/v1gql`, AQUADAT_REST_BASE: `${AQ2}/v1rest`,
      BELLBEAST_STAGE_URL: `${AQ2}/api/stage`, BELLBEAST_HOST: '127.0.0.1', BELLBEAST_PORT: '9', STAGE_POLL_MS: '300',
      LINE_CHANNEL_ACCESS_TOKEN: '', LINE_GROUP_ID: '', LINE_NOTIFY_TOKEN: '',
    },
  });
  let log = '';
  server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
  for (let i = 0; i < 60 && !log.includes('running on'); i++) await new Promise(r => setTimeout(r, 500));
  if (!log.includes('running on')) throw new Error('server did not start:\n' + log);
  await new Promise(r => setTimeout(r, 800));   // ให้ stageMonitor poll ครั้งแรก
  console.log(`mock nested data: ${NESTED_SRC}\n`);

  try {
    // 1. login รหัสผิด → 401 และยิง ADFS แค่ครั้งเดียว (ไม่ fallback ซ้ำ = กัน AD lockout)
    let r = await api('POST', '/api/auth/login/v2', { username: USER, password: 'wrong' }, { auth: false });
    check('login รหัสผิด → 401', r.status === 401, String(r.data?.error).slice(0, 90));
    check('login รหัสผิด → POST ADFS ครั้งเดียว', mock.adfsPosts === 1, `adfsPosts=${mock.adfsPosts}`);

    // 2. login ถูก (กล่อง AquaDAT 2) → cookie aquadat2_token = JWT จาก loginbypass; ไม่แตะ cookie ของ v1
    r = await api('POST', '/api/auth/login/v2', { username: USER, password: GOOD_PASS });
    const tokCookie = jar.aquadat2_token;
    check('login ADFS 6 ขั้น → 200 + cookie aquadat2_token', r.status === 200 && tokCookie && mock.tokens.has(decodeURIComponent(tokCookie)) && !jar.aquadat_token, `status=${r.status} system=${r.data?.system} name=${r.data?.name}`);
    check('login ถูก → ไม่เข้า auto-bypass', !r.data?.bypass);

    // 3. /me → โปรไฟล์จาก loginbypass, persona = v2 (login แค่ v2 → ใช้ v2 แม้ขอ v1)
    r = await api('GET', '/api/auth/me', null, { as: 'v1' });
    check('/api/auth/me → ชื่อจาก AquaDAT 2.0', r.status === 200 && r.data?.name === 'นายทดสอบ อีทูอี', `name=${r.data?.name} position=${r.data?.position}`);
    check('/me: login แค่ v2 → persona v2, systems v1✗ v2✓', r.data?.persona === 'v2' && r.data?.systems?.v2?.ok && !r.data?.systems?.v1?.ok, JSON.stringify(r.data?.systems));
    persona = 'v2';

    // 4. อ่านค่า: /api/data/read (SOP 2.1–2.3)
    const before = mock.log.length;
    r = await api('GET', '/api/data/read?plant_id=2&stationtype_code=RWS&begin_dt=2026-11-23&end_dt=2026-11-23');
    const rows = Array.isArray(r.data) ? r.data : [];
    const calls = mock.log.slice(before);
    check('/api/data/read → 200 rows', r.status === 200 && rows.length > 0, `rows=${rows.length}`);
    check('read: เรียก 3 ขั้น station→pattern→nested', calls.some(c => c.includes('PMisStationList')) && calls.some(c => c.includes('PTransRemPatternList')) && calls.some(c => c.includes('PTransGetNestedheadersPattern')));
    check('read: เลือกเฉพาะ RWS + ไม่เอา formula', calls.filter(c => c.includes('PTransGetNestedheadersPattern')).every(c => c.includes('"patternId":"20"')),
      calls.filter(c => c.includes('Nested')).map(c => c.match(/"patternId":"(\d+)"/)?.[1]).join(','));
    check('read: ไม่มี 00:00 (yesterday) และมี 24:00', !rows.some(x => x.trans_time === '00:00') && rows.some(x => x.trans_time === '24:00'));
    const c5 = rows.filter(x => x.configparam_id === 5).slice(0, 3).map(x => `${x.trans_time}=${x.trans_value}`);
    check('read: shape เดิม {trans_type,configparam_id,plant_id,trans_dtm,trans_time,trans_value}',
      rows[0] && ['trans_type', 'configparam_id', 'plant_id', 'trans_dtm', 'trans_time', 'trans_value'].every(k => k in rows[0]) && rows[0].trans_dtm === '2026-11-23',
      `cfg5: ${c5.join(' ')}`);

    // 5. อ่านแบบปฏิทินไทย (2569) → ต้องส่ง ค.ศ.
    const b2 = mock.log.length;
    r = await api('GET', '/api/data/read?plant_id=2&stationtype_code=TPS,QWS&begin_dt=2569-11-23&end_dt=2569-11-23');
    const n2 = mock.log.slice(b2).filter(c => c.includes('Nested'));
    check('read: พ.ศ. → ค.ศ. + หลาย stationtype', r.status === 200 && n2.length === 2 && n2.every(c => c.includes('"transDate":"2026-11-23"')), `calls=${n2.length}`);

    // 6. progress/init — ทาง readData ของหน้า Dashboard ลง aquadat_snapshots (DB สำเนา)
    r = await api('GET', '/api/progress/init?date=2026-11-23');
    check('/api/progress/init ผ่าน v2', r.status === 200 && r.data?.debug?.rawRows >= 0, `rawRows=${r.data?.debug?.rawRows} mapped=${r.data?.count}`);

    // 7. หมายเหตุ: yyyyMMdd → ISO + แบ่งหน้า
    const b3 = mock.log.length;
    r = await api('GET', '/api/data/remarks?plant_id=2&station_id=0&begin_dt=20261123&end_dt=20261123&load_file_data=false');
    const rem = Array.isArray(r.data) ? r.data : [];
    const remCalls = mock.log.slice(b3).filter(c => c.includes('PREM0101'));
    check('/api/data/remarks → 2 หน้า รวม 2 รายการ', r.status === 200 && rem.length === 2 && remCalls.length === 2, `items=${rem.length} calls=${remCalls.length}`);
    check('remarks: date ISO + snake_case', rem[0]?.trans_remark_date === '2026-11-23 22:22:00' && rem[0]?.station_name_th && remCalls[0].includes('"transRemarkDate":"2026-11-23T00:00:00"'), JSON.stringify(rem[0])?.slice(0, 120));

    // 8. บันทึก: /api/write → PTransJsonUpdate payload ตาม SOP
    const rec = [{ trans_type: 'RWS', configparam_id: 1, plant_id: 2, trans_dtm: '2026-11-20', trans_time: '08:00', trans_value: 3 },
                 { trans_type: 'RWS', configparam_id: 1, plant_id: 2, trans_dtm: '2026-11-20', trans_time: '24:00', trans_value: 4 }];
    r = await api('POST', '/api/write', { records: rec });
    const w = mock.writes.at(-1);
    check('/api/write → ok + statusCode C', r.status === 200 && r.data?.ok && r.data?.result?.statusCode === 'C', r.data?.result?.return_message || r.data?.error);
    check('/api/write (login แค่ v2) → ยิง v2 อย่างเดียว', Object.keys(r.data?.systems || {}).join() === 'v2' && mock.v1writes.length === 0);
    check('write: payload ตรงตารางที่ 2 ของ SOP', w && w.apiPlantId === 0 && JSON.stringify(w.transUpdateItems[0]) ===
      JSON.stringify({ date: '2026-11-20T00:00:00', time: '08:00', value: '3', configparam_id: 1, trans_type: 'rws', flag_value: '0' })
      && w.transUpdateItems[1].time === '24:00' && w.transUpdateItems[1].date === '2026-11-20T00:00:00', JSON.stringify(w?.transUpdateItems?.[1]));

    // 9. token หมดอายุกลางทาง → refresh อัตโนมัติ แล้วบันทึกสำเร็จ (cookie เดิมใช้ต่อได้)
    mock.expired.add(decodeURIComponent(tokCookie));
    const issuedBefore = mock.issued;
    r = await api('POST', '/api/write', { records: rec.slice(0, 1) });
    check('token หมดอายุ → verify-refresh-token แล้วบันทึกสำเร็จ', r.status === 200 && r.data?.ok && mock.issued === issuedBefore + 1, `issued ${issuedBefore}→${mock.issued}`);
    r = await api('GET', '/api/data/remarks?plant_id=2&station_id=0&begin_dt=20261123&end_dt=20261123');
    check('หลัง refresh: cookie เดิมยังอ่านได้ (alias token ใหม่)', r.status === 200 && mock.issued === issuedBefore + 1);

    // 10. เขียนหมายเหตุ — v2 ยังไม่อยู่ใน SOP และยังไม่ได้ login v1 → error ชัดเจน (ไม่เงียบ)
    r = await api('POST', '/api/data/remarks', { plant_id: 2, station_id: 20, trans_remark_date: '20261123', description: 'e2e' });
    check('เขียนหมายเหตุ (มีแค่ v2) → แจ้งว่ายังไม่รองรับ (ไม่ใช่ 2xx)', r.status >= 400, `status=${r.status} ${String(r.data?.error || '').slice(0, 70)}`);

    // ── 2 ระบบพร้อมกัน ────────────────────────────────────────────────────────
    // 12. login กล่อง AquaDAT 1 → cookie aquadat_token เพิ่ม (v2 ยังอยู่)
    r = await api('POST', '/api/auth/login/v1', { username: USER, password: V1_PASS });
    check('login AquaDAT 1 → 200 + cookie aquadat_token, aquadat2_token ยังอยู่', r.status === 200 && r.data?.system === 'v1' && jar.aquadat_token && jar.aquadat2_token, `name=${r.data?.name}`);
    r = await api('GET', '/api/auth/status');
    check('/api/auth/status → v1✓ v2✓', r.data?.systems?.v1?.ok && r.data?.systems?.v2?.ok, JSON.stringify(r.data?.systems));
    r = await api('GET', '/api/auth/me', null, { as: 'v2' });
    check('/me: ตัวตนจาก v1 ก่อน, persona ตามที่ขอ (v2)', r.data?.name === 'นายหนึ่ง วันวี' && r.data?.identity_system === 'v1' && r.data?.persona === 'v2', `name=${r.data?.name} persona=${r.data?.persona}`);

    // 13. persona เลือกระบบที่อ่าน
    let bv = mock.log.length, v1r = mock.v1reads;
    r = await api('GET', '/api/data/read?plant_id=2&stationtype_code=RWS&begin_dt=2026-11-23&end_dt=2026-11-23', null, { as: 'v1' });
    check('persona v1 → อ่านจาก AquaDAT 1 (REST Data) ไม่แตะ v2', r.status === 200 && mock.v1reads === v1r + 1 && !mock.log.slice(bv).some(c => c.includes('/apibackend/')) && r.data?.[0]?.trans_value === '111');
    bv = mock.log.length; v1r = mock.v1reads;
    r = await api('GET', '/api/data/read?plant_id=2&stationtype_code=RWS&begin_dt=2026-11-23&end_dt=2026-11-23', null, { as: 'v2' });
    check('persona v2 → อ่านจาก AquaDAT 2 ไม่แตะ v1', r.status === 200 && mock.v1reads === v1r && mock.log.slice(bv).some(c => c.includes('PTransGetNestedheadersPattern')));

    // 13b. หน้า OP บันทึก: /api/operator/history ตามโหมด — v2 อ่าน pattern ปกติก่อน (Formula) (config v2_pattern_ids)
    bv = mock.log.length;
    r = await api('GET', '/api/operator/history?station_id=RWS1&date=2026-11-23&topic=' + encodeURIComponent('FLOW RPS1'), null, { as: 'v2' });
    const hp = mock.log.slice(bv).filter(c => c.includes('PTransGetNestedheadersPattern')).map(c => c.match(/"patternId":"(\d+)"/)?.[1]);
    check('op history (v2) → Nested pattern 20 แล้ว 348, ได้ค่า cfg', r.status === 200 && hp.join() === '20,348' && Object.keys(r.data || {}).length > 0 && !Object.values(r.data).some(m => Object.values(m).some(v => String(v).startsWith('='))),
      `patterns=${hp} cfg=${Object.keys(r.data || {}).length}`);
    bv = mock.log.length;
    r = await api('GET', '/api/operator/history?station_id=CHEM2&date=2026-11-23&topic=' + encodeURIComponent('CHLORINE P#34'), null, { as: 'v2' });
    const hp2 = mock.log.slice(bv).filter(c => c.includes('PTransGetNestedheadersPattern')).map(c => c.match(/"patternId":"(\d+)"/)?.[1]);
    check('op history (v2) CHEM2 Chlorine: 352/9 → อ่าน 9 แล้ว 352 ครั้งเดียว', hp2.join() === '9,352', `patterns=${hp2}`);

    // 13c. หน้า Sci บันทึก: ปุ่ม Sync ตามโหมด — v2 อ่าน pattern สถานีวิเคราะห์ฯ (aquadat_configs.json v2.pattern_ids) ไม่ผ่าน process server
    bv = mock.log.length;
    r = await api('POST', '/api/aquadat/sync', { date: '2026-11-23', configIDs: ['5', '1'] }, { as: 'v2' });
    const sp = mock.log.slice(bv).filter(c => c.includes('PTransGetNestedheadersPattern')).map(c => c.match(/"patternId":"(\d+)"/)?.[1]);
    check('Sci sync (v2) → AquaDAT 2 pattern QWS 549…561, source=aquadat2', r.status === 200 && r.data?.source === 'aquadat2' && sp.join() === '549,551,556,557,558,559,561',
      `status=${r.status} patterns=${sp} inserted=${r.data?.inserted}`);
    // ค่าของ v2 ลง aquadat2_records เท่านั้น: หน้า Sci โหมด v2 เห็น 12.3, โหมด v1 (node_records) ไม่เห็น
    r = await api('POST', '/api/aquadat/sync', { date: '2026-11-22', configIDs: ['887'] }, { as: 'v2' });
    check('Sci sync (v2) RW.turb → inserted 1', r.status === 200 && r.data?.inserted === 1, `inserted=${r.data?.inserted}`);
    r = await api('GET', '/api/write/nodes?date=2026-11-22&slot=01:00', null, { as: 'v2' });
    const sv2 = r.data;
    r = await api('GET', '/api/write/nodes?date=2026-11-22&slot=01:00', null, { as: 'v1' });
    check('Sci แสดงตามโหมด: v2 = 12.3 (aquadat2), v1 ไม่ใช่ค่าของ v2', sv2?.source === 'aquadat2' && sv2?.values?.['RW.turb'] === '12.3' && r.data?.source === 'aquadat1' && r.data?.values?.['RW.turb'] !== '12.3',
      `v2=${sv2?.values?.['RW.turb']} v1=${r.data?.values?.['RW.turb']}`);

    // 13d. Sci บันทึก (login 2 ระบบ) → v2 สำเร็จ → mirror ลง aquadat2_records → โหมด v2 เห็นทันที
    r = await api('POST', '/api/write/nodes', { records: [{ param_key: 'RW.turb', trans_dtm: '2026-11-21', trans_time: '03:00', trans_value: '7.7' }], plant_id: 2 }, { as: 'v1' });
    const sv = r.data?.aquadatSystems;
    r = await api('GET', '/api/write/nodes?date=2026-11-21&slot=03:00', null, { as: 'v2' });
    check('Sci save → v2 ok → โหมด v2 แสดง 7.7 ทันที', sv?.v2?.ok && r.data?.values?.['RW.turb'] === '7.7', `v2ok=${sv?.v2?.ok} v2value=${r.data?.values?.['RW.turb']}`);

    // 14. บันทึก 1 ครั้ง → ยิงทั้ง 2 ระบบ (ไม่ขึ้นกับ persona)
    let n1 = mock.v1writes.length, nw = mock.writes.length;
    r = await api('POST', '/api/write', { records: rec.slice(0, 1) }, { as: 'v1' });
    check('/api/write (login 2 ระบบ) → ยิง v1 + v2', r.status === 200 && r.data?.systems?.v1?.ok && r.data?.systems?.v2?.ok && mock.v1writes.length === n1 + 1 && mock.writes.length === nw + 1,
      `v1 ${n1}→${mock.v1writes.length} v2 ${nw}→${mock.writes.length}`);

    // 15. v1 ล้ม (v2 ผ่าน) → ok + warning, เข้าคิวเฉพาะ v1
    mock.v1fail = true;
    nw = mock.writes.length;
    const orec = [{ trans_type: 'RWS', configparam_id: 5, plant_id: 2, trans_dtm: '2026-11-21', trans_time: '10:00', trans_value: '7' }];
    r = await api('POST', '/api/operator/record', { records: orec, station_id: 'RWS1' });
    check('operator/record: v1 ล้ม v2 ผ่าน → ok + warning', r.status === 200 && r.data?.systems?.v2?.ok && r.data?.systems?.v1?.ok === false && /AquaDAT 1/.test(r.data?.warning || '') && mock.writes.length === nw + 1,
      `status=${r.status} warning=${String(r.data?.warning || r.data?.error).slice(0, 80)}`);
    r = await api('GET', '/api/write/queue');
    const q = (r.data?.items || []).filter(i => i.trans_dtm === '2026-11-21');
    check('คิว: แถวของระบบที่ล้ม target=v1 อย่างเดียว', q.length === 1 && q[0].target === 'v1', JSON.stringify(q.map(i => i.target)));

    // 15a. v2 ล้ม (v1 ผ่าน) → ok + warning "ไม่ส่งซ้ำ", ไม่มีแถวคิว v2 (ทดสอบคู่ขนาน — ยึด v1)
    mock.v1fail = false; mock.v2fail = true;
    const orec2 = [{ trans_type: 'RWS', configparam_id: 5, plant_id: 2, trans_dtm: '2026-11-22', trans_time: '10:00', trans_value: '8' }];
    r = await api('POST', '/api/operator/record', { records: orec2, station_id: 'RWS1' });
    check('operator/record: v2 ล้ม v1 ผ่าน → ok + warning ไม่ส่งซ้ำ', r.status === 200 && r.data?.systems?.v1?.ok && r.data?.systems?.v2?.ok === false && r.data?.systems?.v2?.queued === false && /AquaDAT 2.*ไม่ส่งซ้ำ/.test(r.data?.warning || ''),
      `status=${r.status} warning=${String(r.data?.warning || r.data?.error).slice(0, 90)}`);
    r = await api('GET', '/api/write/queue');
    const q2 = (r.data?.items || []).filter(i => i.trans_dtm === '2026-11-22');
    check('คิว: v2 ที่ล้มไม่เข้าคิว', q2.length === 0, JSON.stringify(q2.map(i => i.target)));
    mock.v2fail = false;

    // 15b. OP บันทึก ยึดตารางบันทึก (cfg) ไม่ขึ้นกับโหมด: login 2 ระบบ → ยิงทั้งคู่ทั้งใน ?aq=1 และ ?aq=2
    //      รวม cfg ที่ไม่อยู่ใน pattern ใดของ v2 (RWS1|Temperature 6376) — เขียนตาม configparam_id + slot ของ v1
    // Sci บันทึก ก็ยึดตารางบันทึก (param_key → cfg ใน aquadat_configs.json) ไม่ขึ้นกับโหมด
    mock.v1fail = false;
    for (const as of ['v1', 'v2']) {
      const a1 = mock.v1writes.length, a2 = mock.writes.length;
      r = await api('POST', '/api/write/nodes', { records: [{ param_key: 'RW.turb', trans_dtm: '2026-11-19', trans_time: '05:00', trans_value: '6.6' }], plant_id: 2 }, { as });
      const sy = r.data?.aquadatSystems;
      check(`Sci write/nodes (โหมด ${as}, login 2 ระบบ) → ยิง v1 + v2`, r.status === 200 && sy?.v1?.ok && sy?.v2?.ok && mock.v1writes.length === a1 + 1 && mock.writes.length === a2 + 1,
        `status=${r.status} v1 ${a1}→${mock.v1writes.length} v2 ${a2}→${mock.writes.length}`);
    }

    // stage 0 (AquaDAT 1 ออฟไลน์): v1 → Uroboros (ใน E2E ปิดอยู่ = ล้ม) แต่ v2 ที่ login อยู่ยังได้ค่าตาม cfg
    mock.stage = 0; await new Promise(r => setTimeout(r, 900));
    {
      const a1 = mock.v1writes.length, a2 = mock.writes.length;
      r = await api('POST', '/api/operator/record', { records: [{ trans_type: 'RWS', configparam_id: 5, plant_id: 2, trans_dtm: '2026-11-18', trans_time: '14:00', trans_value: '9' }], station_id: 'RWS1' }, { as: 'v2' });
      check('operator/record stage 0 → ยิง v2 ตรง (ไม่ยิง v1) + เตือน Uroboros', r.status === 200 && r.data?.stage === 0 && r.data?.systems?.v2?.ok && mock.writes.length === a2 + 1 && mock.v1writes.length === a1 && /Uroboros/.test(r.data?.warning || ''),
        `status=${r.status} stage=${r.data?.stage} v2 ${a2}→${mock.writes.length} warn=${r.data?.warning || r.data?.error}`);
    }
    mock.stage = 1; await new Promise(r => setTimeout(r, 900));

    // OP บันทึก CHEM2 จากหน้า (operator_nodes.json ไม่มี trans_type → client ส่ง "") → v2 ได้ trans_type จาก cfg ในตารางบันทึก
    {
      const a2 = mock.writes.length;
      r = await api('POST', '/api/operator/record', { records: [{ configparam_id: 137, trans_dtm: '2026-11-17', trans_time: '02:00', trans_value: 'STANDBY', trans_type: '', plant_id: 1 }], station_id: 'CHEM2' }, { as: 'v1' });
      const it = mock.writes[a2]?.transUpdateItems?.[0];
      check('OP CHEM2 trans_type ว่าง → v2 ได้ trans_type=cds', r.status === 200 && r.data?.systems?.v2?.ok && it?.trans_type === 'cds', `status=${r.status} item=${JSON.stringify(it)} warn=${r.data?.warning}`);
    }

    mock.v1fail = false;   // ข้อ 15 ตั้งให้ v1 ล้มไว้ — คืนก่อน (คิว v1 ของข้อ 15 ยังอยู่ให้ข้อ 16)
    for (const as of ['v1', 'v2']) {
      const a1 = mock.v1writes.length, a2 = mock.writes.length;
      const rr = [5, 6376].map(id => ({ trans_type: 'RWS', configparam_id: id, plant_id: 2, trans_dtm: '2026-11-20', trans_time: '12:00', trans_value: '8' }));
      r = await api('POST', '/api/operator/record', { records: rr, station_id: 'RWS1' }, { as });
      check(`operator/record (โหมด ${as}, login 2 ระบบ) → ยิง v1 + v2 ครบ cfg`, r.status === 200 && r.data?.systems?.v1?.ok && r.data?.systems?.v2?.ok && !r.data?.warning && mock.v1writes.length === a1 + 1 && mock.writes.length === a2 + 1,
        `status=${r.status} v1 ${a1}→${mock.v1writes.length} v2 ${a2}→${mock.writes.length} warn=${r.data?.warning}`);
    }

    // 16. v1 กลับมา → retry ส่งเฉพาะ v1 (v2 ไม่ถูกยิงซ้ำ)
    mock.v1fail = false;
    n1 = mock.v1writes.length; nw = mock.writes.length;
    r = await api('POST', '/api/write/queue/retry');
    check('queue/retry → ส่ง v1 สำเร็จ, ไม่ยิง v2 ซ้ำ', r.status === 200 && r.data?.aquadat?.succeeded >= 1 && mock.v1writes.length > n1 && mock.writes.length === nw,
      `succeeded=${r.data?.aquadat?.succeeded} v1 ${n1}→${mock.v1writes.length} v2 ${nw}→${mock.writes.length}`);

    // 17. เขียนหมายเหตุตอนมี v1 → ลง v1, แจ้งว่า v2 ข้าม
    r = await api('POST', '/api/data/remarks', { description: 'e2e both' }, { as: 'v2' });
    check('เขียนหมายเหตุ (v1+v2) → ลง v1 + skipped.v2', r.status === 200 && mock.v1remarks.length === 1 && r.data?.skipped?.v2, `status=${r.status}`);

    // 18. ออกจาก v2 อย่างเดียว → persona ขอ v2 ตกไป v1, บันทึกยิง v1 อย่างเดียว
    r = await api('POST', '/api/auth/logout/v2');
    check('logout/v2 → ลบเฉพาะ aquadat2_token', r.status === 200 && !jar.aquadat2_token && jar.aquadat_token);
    r = await api('GET', '/api/auth/me', null, { as: 'v2' });
    check('/me หลัง logout v2: ขอ v2 → ได้ v1', r.data?.persona === 'v1' && !r.data?.systems?.v2?.ok);
    n1 = mock.v1writes.length; nw = mock.writes.length;
    r = await api('POST', '/api/write', { records: rec.slice(0, 1) }, { as: 'v2' });
    check('/api/write หลัง logout v2 → ยิง v1 อย่างเดียว', r.status === 200 && Object.keys(r.data?.systems || {}).join() === 'v1' && mock.v1writes.length === n1 + 1 && mock.writes.length === nw);

    // 11. debug print ต้องไม่รั่วรหัสผ่าน / JWT เต็ม
    const leaked = [GOOD_PASS, V1_PASS, 'wrong', ...mock.tokens.keys(), ...mock.refresh.keys()].filter(s => log.includes(s));
    check('debug print ไม่รั่ว password/JWT/refreshToken', leaked.length === 0, leaked.length ? `leaked ${leaked.length}` : `${(log.match(/\[aq2\]/g) || []).length} บรรทัด [aq2]`);
  } catch (e) {
    console.log('\n──── server log tail (crash) ────\n' + log.slice(-3000));
    throw e;
  } finally {
    if (HOLD) {
      const failedNow = results.filter(r => !r.ok).length;
      console.log(`
${results.length - failedNow}/${results.length} PASS — HOLD: LabVenture ${LV} + mock ${AQ2} เปิดค้างไว้ (Ctrl+C เพื่อปิด)`);
      process.on('SIGINT', () => { server.kill(); process.exit(0); });
      process.on('SIGTERM', () => { server.kill(); process.exit(0); });
      server.stdout.on('data', d => process.stdout.write(d));
      await new Promise(() => {});
    }
    server.kill();
    mockServer.close();
  }

  const failed = results.filter(r => !r.ok);
  if (!QUIET || failed.length) {
    console.log('\n──── debug print ของ LabVenture server ([aq2] + error) ────');
    for (const l of log.split(/\r?\n/)) if (/\[aq2\]|\[login\]|error|fail/i.test(l)) console.log('  ' + l.slice(0, 260));
    console.log('\n──── request ที่ mock AquaDAT 2.0 ได้รับ ────');
    for (const l of mock.log) console.log('  ' + l.slice(0, 170));
  }
  console.log(`\n${results.length - failed.length}/${results.length} PASS${failed.length ? ' — FAIL: ' + failed.map(f => f.name).join(' | ') : ''}`);
  console.log(`tmp: ${TMP}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error(e); mockServer.close(); process.exit(1); });
