// E2E: LabVenture ↔ AquaDAT 2.0 (AQUADAT_API=v2) ตาม SOP_Aquadat2_Read_Write_Remark
// รัน LabVenture server จริง (port 3997, DB สำเนา, Excel ชั่วคราว) ต่อกับ mock AquaDAT 2.0 (port 3998)
// mock จำลอง: ADFS 6 ขั้น · PMisStationList · PTransRemPatternList · PTransGetNestedheadersPattern
//             PTransJsonUpdate · PREM0101TransRemarkList · verify-refresh-token · BellBeast stage
// ไม่มี request ใดออกไป production — AquaDAT v1/BellBeast ชี้ไปที่ mock / port ว่าง
//   node scripts/e2e_aquadat2_test.js            (ผลสรุป + debug print [aq2] ของ server)
//   $env:E2E_QUIET='1'                           → พิมพ์ debug เฉพาะตอน FAIL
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

const mock = { log: [], adfsPosts: 0, tokens: new Map(), refresh: new Map(), expired: new Set(), writes: [], issued: 0 };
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
    if (u.pathname === '/api/stage') return send(res, 200, { stage: 1, source: 'ping' });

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
        return send(res, 200, NESTED);
      }
      if (r === '/api/Trans/PTransJsonUpdate') {
        const items = json?.transUpdateItems;
        if (!Array.isArray(items) || json.apiPlantId !== 0) return send(res, 400, { title: 'validation', status: 400, errors: { transUpdateItems: ['required'] } });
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
let cookie = '';
async function api(method, url, body, { auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth && cookie) headers.Cookie = cookie;
  const res = await fetch(LV + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie');
  let data; const t = await res.text(); try { data = JSON.parse(t); } catch { data = t; }
  return { status: res.status, data, setCookie: sc };
}

async function main() {
  await new Promise(r => mockServer.listen(MOCK_PORT, r));
  const server = spawn('node', ['index.js'], {
    cwd: SERVER,
    env: {
      ...process.env, PORT: String(LV_PORT), LV_DB_PATH: DB, LV_EXCEL_DIR: path.join(TMP, 'push'), LV_LOCAL_DATA: path.join(TMP, 'local'),
      AQUADAT_API: 'v2', AQUADAT2_BASE: AQ2, AQUADAT2_LOGIN: 'adfs', AQUADAT2_DEBUG: '1',
      AQUADAT_GRAPHQL_URL: 'http://127.0.0.1:9/graphql', AQUADAT_REST_BASE: 'http://127.0.0.1:9',
      BELLBEAST_STAGE_URL: `${AQ2}/api/stage`, BELLBEAST_HOST: '127.0.0.1', BELLBEAST_PORT: '9',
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
    let r = await api('POST', '/api/auth/login', { username: USER, password: 'wrong' }, { auth: false });
    check('login รหัสผิด → 401', r.status === 401, String(r.data?.error).slice(0, 90));
    check('login รหัสผิด → POST ADFS ครั้งเดียว', mock.adfsPosts === 1, `adfsPosts=${mock.adfsPosts}`);

    // 2. login ถูก → cookie aquadat_token = JWT จาก loginbypass
    r = await api('POST', '/api/auth/login', { username: USER, password: GOOD_PASS }, { auth: false });
    const tokCookie = (r.setCookie || '').match(/aquadat_token=([^;]+)/)?.[1];
    cookie = tokCookie ? `aquadat_token=${tokCookie}` : '';
    check('login ADFS 6 ขั้น → 200 + cookie', r.status === 200 && tokCookie && mock.tokens.has(decodeURIComponent(tokCookie)), `status=${r.status} bypass=${!!r.data?.bypass}`);
    check('login ถูก → ไม่เข้า auto-bypass', !r.data?.bypass);

    // 3. /me → โปรไฟล์จาก loginbypass
    r = await api('GET', '/api/auth/me');
    check('/api/auth/me → ชื่อจาก AquaDAT 2.0', r.status === 200 && r.data?.name === 'นายทดสอบ อีทูอี', `name=${r.data?.name} position=${r.data?.position}`);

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

    // 10. เขียนหมายเหตุ — ยังไม่อยู่ใน SOP → error ชัดเจน (ไม่เงียบ)
    r = await api('POST', '/api/data/remarks', { plant_id: 2, station_id: 20, trans_remark_date: '20261123', description: 'e2e' });
    check('เขียนหมายเหตุ → แจ้งว่ายังไม่รองรับ (ไม่ใช่ 2xx)', r.status >= 400, `status=${r.status} ${String(r.data?.error || '').slice(0, 70)}`);

    // 11. debug print ต้องไม่รั่วรหัสผ่าน / JWT เต็ม
    const leaked = [GOOD_PASS, 'wrong', ...mock.tokens.keys(), ...mock.refresh.keys()].filter(s => log.includes(s));
    check('debug print ไม่รั่ว password/JWT/refreshToken', leaked.length === 0, leaked.length ? `leaked ${leaked.length}` : `${(log.match(/\[aq2\]/g) || []).length} บรรทัด [aq2]`);
  } finally {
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
