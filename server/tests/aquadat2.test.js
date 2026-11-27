// tests/aquadat2.test.js — ทดสอบ services/aquadat2.js เทียบ SOP_Aquadat2_Read_Write_Remark (24 พ.ย. 2569)
// รัน:  cd server; node --test tests/
// ไม่ยิง network จริง — ใช้ fetch ปลอม; ถ้ามีผล capture จริงจาก field kit (Uroboros) บนเครื่อง จะทดสอบ parser กับข้อมูลจริงด้วย
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

process.env.AQUADAT2_BASE = 'https://aq2.test';
const aq2 = require('../services/aquadat2');
const { ceDate, mdyToIso, flattenPattern, toItem, qualifyUser, metaCache } = aq2._internal;

// ── fetch ปลอม ────────────────────────────────────────────────────────────────
function mkRes(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status, ok: status >= 200 && status < 300,
    headers: {
      get: k => { const v = h[k.toLowerCase()]; return Array.isArray(v) ? v[0] : (v ?? null); },
      raw: () => ({ 'set-cookie': [].concat(h['set-cookie'] || []) }),
    },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}
function mockFetch(handler) {
  const calls = [];
  aq2.__setFetch(async (url, opt = {}) => {
    const body = opt.body && /json/.test(opt.headers?.['Content-Type'] || '') ? JSON.parse(opt.body) : opt.body;
    const call = { url, path: new URL(url).pathname, method: opt.method || 'GET', headers: opt.headers || {}, body };
    calls.push(call);
    return handler(call, calls);
  });
  return calls;
}
const ok = data => mkRes(200, { data, success: true, message: 'successfully', messageCode: 0 });

// ── วันที่ / payload ─────────────────────────────────────────────────────────────
test('ceDate: ค.ศ. เสมอ (กันเครื่องปฏิทินไทย)', () => {
  assert.equal(ceDate('2026-11-23'), '2026-11-23');
  assert.equal(ceDate('20261123'), '2026-11-23');
  assert.equal(ceDate('2569-11-23'), '2026-11-23');
  assert.equal(ceDate('2026-11-20T11:32:07'), '2026-11-20');
  assert.throws(() => ceDate('23/11/2569'));
});

test('mdyToIso: MM/dd/yyyy HH:mm:ss → yyyy-MM-dd HH:mm:ss', () => {
  assert.equal(mdyToIso('11/24/2026 07:33:00'), '2026-11-24 07:33:00');
  assert.equal(mdyToIso(''), '');
});

test('qualifyUser: เติม domain water.mwa\\ ให้รหัสพนักงานเปล่า', () => {
  assert.equal(qualifyUser('00102616'), 'water.mwa\\00102616');
  assert.equal(qualifyUser('water.mwa\\00102616'), 'water.mwa\\00102616');
  assert.equal(qualifyUser('u@water.mwa'), 'u@water.mwa');
});

test('toItem: ตรงตารางที่ 2 ของ SOP (24:00 ไม่ทำให้ date เพี้ยน)', () => {
  assert.deepEqual(toItem({ trans_dtm: '2026-11-20', trans_time: '08:00', trans_value: 3, configparam_id: '1', trans_type: 'RWS' }),
    { date: '2026-11-20T00:00:00', time: '08:00', value: '3', configparam_id: 1, trans_type: 'rws', flag_value: '0' });
  assert.equal(toItem({ trans_dtm: '2026-11-20', trans_time: '24:00', trans_value: 1, configparam_id: 1, trans_type: 'tps' }).date, '2026-11-20T00:00:00');
});

// ── write ──────────────────────────────────────────────────────────────────────
test('writeData: POST PTransJsonUpdate payload ตาม SOP + ตรวจ statusCode C', async () => {
  const calls = mockFetch(() => ok({ statusCode: 'C', statusMessage: 'บันทึกสำเร็จ [1] รายการ', returnId: '1' }));
  const r = await aq2.writeData('JWT', [{ trans_dtm: '2026-11-20', trans_time: '08:00', trans_value: '3', configparam_id: 1, trans_type: 'rws' }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/apibackend/api/Trans/PTransJsonUpdate');
  assert.equal(calls[0].headers.Authorization, 'Bearer JWT');
  assert.deepEqual(calls[0].body, {
    transUpdateItems: [{ date: '2026-11-20T00:00:00', time: '08:00', value: '3', configparam_id: 1, trans_type: 'rws', flag_value: '0' }],
    apiPlantId: 0,
  });
  assert.equal(r.return_status, true);
  assert.match(r.return_message, /บันทึกสำเร็จ/);
});

test('writeData: HTTP 200 แต่ statusCode ≠ C / success=false / 400 RFC9110 → throw', async () => {
  const rec = [{ trans_dtm: '2026-11-20', trans_time: '08:00', trans_value: '3', configparam_id: 1, trans_type: 'rws' }];
  mockFetch(() => ok({ statusCode: 'E', statusMessage: 'ผิดพลาด' }));
  await assert.rejects(aq2.writeData('JWT', rec), /statusCode=E/);
  mockFetch(() => mkRes(200, { data: null, success: false, message: 'nope', messageCode: 500 }));
  await assert.rejects(aq2.writeData('JWT', rec), /success=false nope/);
  mockFetch(() => mkRes(400, { type: 'x', title: 'One or more validation errors occurred.', status: 400, errors: { 'transUpdateItems[0].configparam_id': ['bad'] } }));
  await assert.rejects(aq2.writeData('JWT', rec), /HTTP 400.*configparam_id/);
});

// ── read ───────────────────────────────────────────────────────────────────────
// grid ตัวอย่างตาม SOP ขั้นที่ 2.3: cell แรกเป็นเวลา, 00:00 yesterday ต้องตัด, ช่องว่างตัด
function grid(rows) {
  const varData = rows.map(r => JSON.stringify(r)).join(', ');   // ไม่มีวงเล็บนอกสุด
  return [{ patternId: 20, nestedheaders: '', columns: '', datasPattern: [{ varData }] }];
}
const T = t => ({ value: t, bgColor: 'time_series' });

test('flattenPattern: ตัด yesterday / ค่าว่าง / คอลัมน์เวลา', () => {
  const d = grid([
    [T('00:00'), { value: '4.40', _id: 1, _time: '00:00', className: 'yesterday' }, { value: '100', _id: 5, _time: '00:00', className: 'yesterday' }],
    [T('02:00'), { value: '4.40', _id: 1, _time: '02:00' }, { value: '100', _id: 5, _time: '02:00' }],
    [T('04:00'), { value: '', _id: 1, _time: '04:00' }, { value: '100', _id: 5, _time: '04:00' }],
  ]);
  const rows = flattenPattern(d, '2026-11-23', 'RWS', 2);
  assert.deepEqual(rows, [
    { trans_type: 'RWS', configparam_id: 1, plant_id: 2, trans_dtm: '2026-11-23', trans_time: '02:00', trans_value: '4.40' },
    { trans_type: 'RWS', configparam_id: 5, plant_id: 2, trans_dtm: '2026-11-23', trans_time: '02:00', trans_value: '100' },
    { trans_type: 'RWS', configparam_id: 5, plant_id: 2, trans_dtm: '2026-11-23', trans_time: '04:00', trans_value: '100' },
  ]);
});

test('readData: 3 ขั้น station → pattern (กรอง transType + isFormula) → nested × วัน, ตัดซ้ำ', async () => {
  metaCache.clear();
  const calls = mockFetch(({ path, body }) => {
    if (path.endsWith('/Mis/PMisStationList')) return ok([{ stationId: 13 }, { stationId: 18 }]);
    if (path.endsWith('/Trans/PTransRemPatternList')) {
      if (body.stationId === 13) return ok([
        { patternId: 348, patternName: 'FLOW RPS1 (Formula)', transType: 'RWS', isFormula: true },
        { patternId: 20, patternName: 'FLOW RPS1', transType: 'RWS', isFormula: false },
        { patternId: 21, patternName: 'RPS1 CURRENT TEMP', transType: 'RWS', isFormula: false },
      ]);
      return ok([{ patternId: 99, patternName: 'TPS 1', transType: 'TPS', isFormula: false }]);
    }
    if (path.endsWith('/Trans/PTransGetNestedheadersPattern')) {
      // pattern 21 มี configparam 5 ซ้ำกับ pattern 20 → ต้องตัดซ้ำ
      return ok(grid([[T('02:00'), { value: '100', _id: 5, _time: '02:00' }, { value: '7', _id: body.patternId === '20' ? 1 : 2, _time: '02:00' }]]));
    }
    return mkRes(404, 'nf');
  });
  const rows = await aq2.readData({ token: 'JWT', plant_id: '2', stationtype_code: 'RWS', begin_dt: '2569-11-22', end_dt: '2026-11-23' });
  const nested = calls.filter(c => c.path.endsWith('PTransGetNestedheadersPattern'));
  assert.equal(nested.length, 4);                                     // 2 pattern × 2 วัน (ไม่รวม formula / TPS)
  assert.deepEqual(new Set(nested.map(c => c.body.patternId)), new Set(['20', '21']));
  assert.deepEqual(new Set(nested.map(c => c.body.transDate)), new Set(['2026-11-22', '2026-11-23']));
  for (const c of nested) {
    assert.equal(c.body.dayshiftId, '0'); assert.equal(c.body.shapeId, ''); assert.equal(c.body.includeDatasPattern, true);
    assert.equal(typeof c.body.patternId, 'string');
  }
  assert.deepEqual(calls.find(c => c.path.endsWith('PMisStationList')).body, { plantIds: [2] });
  assert.deepEqual(calls.find(c => c.path.endsWith('PTransRemPatternList')).body, { stationId: 13, patternId: 0 });
  assert.equal(rows.length, 6);                                       // ต่อวัน: cfg 1, 2, 5 (5 ตัดซ้ำ)
  assert.equal(rows.filter(r => r.configparam_id === 5).length, 2);

  // cache: เรียกซ้ำไม่ยิง station/pattern list อีก
  const before = calls.length;
  await aq2.readData({ token: 'JWT', plant_id: 2, stationtype_code: 'RWS,TPS', begin_dt: '2026-11-23', end_dt: '2026-11-23' });
  const extra = calls.slice(before);
  assert.ok(extra.every(c => c.path.endsWith('PTransGetNestedheadersPattern')));
  assert.equal(extra.length, 3);                                      // RWS 2 + TPS 1
});

test('selectPatterns: ข้ามเฉพาะ "(Formula)" ที่มีคู่ปกติ — เก็บ isFormula ที่ไม่มีคู่ (DPS 258)', () => {
  const { selectPatterns } = aq2._internal;
  const dps = [
    { patternId: 258, patternName: '1-FLOW, PRESSURE, POWER, SPEED (ทุก 1 ชั่วโมง)', transType: 'DPS', isFormula: true },
    { patternId: 259, patternName: '2 - CURRENT, TEMP, Battery (ทุก 3 ชั่วโมง)', transType: 'DPS', isFormula: false },
  ];
  assert.deepEqual(selectPatterns(dps, ['DPS']).map(p => p.patternId), [259, 258]);   // ปกติก่อน
  const cds = [
    { patternId: 6, patternName: '2-สารส้ม เฟส 1-2', transType: 'CDS', isFormula: false },
    { patternId: 350, patternName: '2-สารส้ม เฟส 1-2 (Formula)', transType: 'CDS', isFormula: true },
    { patternId: 367, patternName: '5 - PACl (Formula)', transType: 'CDS', isFormula: true },
    { patternId: 354, patternName: '5 - PACl', transType: 'CDS', isFormula: false },
  ];
  assert.deepEqual(selectPatterns(cds, ['CDS']).map(p => p.patternId), [6, 354]);
});

test('selectPatterns: transType ว่าง → ใช้ประเภทของสถานี (QWS stationId 20 จาก aquadat2 จริง)', () => {
  const { selectPatterns } = aq2._internal;
  const qws = [{ patternId: 559, transType: '' }, { patternId: 561, transType: 'QWS' }, { patternId: 558, transType: '' }, { patternId: 556, transType: 'QWS' }];
  assert.deepEqual(selectPatterns(qws, ['QWS']).map(p => [p.patternId, p.transType]), [[559, 'QWS'], [561, 'QWS'], [558, 'QWS'], [556, 'QWS']]);
  assert.deepEqual(selectPatterns(qws, ['RWS']), []);
});

test('readData: ค่าซ้ำระหว่าง pattern ปกติกับ isFormula → ใช้ค่าจาก pattern ปกติ', async () => {
  metaCache.clear();
  mockFetch(({ path, body }) => {
    if (path.endsWith('/Mis/PMisStationList')) return ok([{ stationId: 19 }]);
    if (path.endsWith('/Trans/PTransRemPatternList')) return ok([
      { patternId: 258, patternName: 'FLOW hourly', transType: 'DPS', isFormula: true },
      { patternId: 115, patternName: 'Daily report check', transType: 'DPS', isFormula: false },
    ]);
    const v = body.patternId === '258' ? 'F' : 'P';
    return ok(grid([[T('24:00'), { value: v, _id: 873, _time: '24:00' }, { value: '9', _id: 876, _time: '24:00' }]]));
  });
  const rows = await aq2.readData({ token: 'JWT', plant_id: 2, stationtype_code: 'DPS', begin_dt: '2026-11-23', end_dt: '2026-11-23' });
  assert.equal(rows.find(r => r.configparam_id === 873).trans_value, 'P');
  assert.ok(rows.find(r => r.configparam_id === 876));
});

test('readData: success=false ต้อง throw แม้ HTTP 200', async () => {
  metaCache.clear();
  mockFetch(() => mkRes(200, { data: null, success: false, message: 'denied', messageCode: 403 }));
  await assert.rejects(aq2.readData({ token: 'JWT', plant_id: 2, stationtype_code: 'RWS', begin_dt: '2026-11-23', end_dt: '2026-11-23' }), /denied/);
});

// ── remark ─────────────────────────────────────────────────────────────────────
test('readPatternsHistory: pattern ปกติชนะ (Formula), ข้าม =สูตร / yesterday, เติม cfg ที่มีแต่ใน (Formula)', async () => {
  // แบบเดียวกับที่ track จาก aquadat2: 350 (Formula) มีช่อง '=...' + cfg 1,2 (flow) ; 6 (ปกติ) มีค่าคำนวณจริงแต่ไม่มี cfg 1,2
  const T = v => ({ value: v, bgColor: 'time_series' });
  const grid = rows => ({ data: [{ datasPattern: [{ varData: rows.map(r => JSON.stringify(r)).join(',') }] }], success: true, messageCode: 0 });
  const calls = mockFetch(c => {
    if (c.body.patternId === '6') return mkRes(200, grid([
      [T('00:00'), { _id: 30, _time: '00:00', value: '9', className: 'yesterday' }],
      [T('02:00'), { _id: 30, _time: '02:00', value: '12.5' }, { _id: 31, _time: '02:00', value: '40.1' }],
    ]));
    if (c.body.patternId === '350') return mkRes(200, grid([
      [T('02:00'), { _id: 30, _time: '02:00', value: '99' }, { _id: 31, _time: '02:00', value: '=A1*B1' }, { _id: 1, _time: '02:00', value: '4200' }],
    ]));
    return mkRes(404, {});
  });
  const out = await aq2.readPatternsHistory('tok', [6, 350], '2569-11-25');
  assert.deepEqual(calls.map(c => [c.body.patternId, c.body.transDate, c.body.includeDatasPattern]), [['6', '2026-11-25', true], ['350', '2026-11-25', true]]);
  assert.deepEqual(out, { 30: { '02:00': '12.5' }, 31: { '02:00': '40.1' }, 1: { '02:00': '4200' } });
});

test('readRemarks: yyyyMMdd → ISO, อ่าน items[] ครบทุกหน้า, map snake_case', async () => {
  const calls = mockFetch(({ body }) => mkRes(200, {
    items: [{ transRemarkId: body.gridCriteria.page, transType: 'dps', transRemarkDate: '11/23/2026 22:22:00', plantId: 2, stationId: 19, stationNameTh: 'สูบจ่าย', description: 'a|b', createdUser: 'X', createdDtm: '11/23/2026 22:23:14', updatedDtm: '' }],
    gridCriteria: { pageSize: 100, page: body.gridCriteria.page, totalRecord: 2, totalPage: 2 }, success: true, message: null, messageCode: 0,
  }));
  const r = await aq2.readRemarks('JWT', { plant_id: 2, station_id: 0, begin_dt: '20261123', end_dt: '20261123' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].path, '/apibackend/api/REM/PREM0101TransRemarkList');
  assert.equal(calls[0].body.transRemarkDate, '2026-11-23T00:00:00');
  assert.equal(calls[0].body.transRemarkDateEnd, '2026-11-23T23:59:59');
  assert.equal(calls[0].body.stationId, 0);
  assert.equal(r.length, 2);
  assert.deepEqual(r[0], {
    trans_remark_id: 1, plant_id: 2, station_id: 19, station_name_th: 'สูบจ่าย', trans_type: 'dps',
    trans_remark_date: '2026-11-23 22:22:00', description: 'a|b', created_user: 'X', created_dtm: '2026-11-23 22:23:14', updated_dtm: '',
  });
});

test('writeRemark: ยังไม่อยู่ใน SOP → throw ชัดเจน', async () => {
  await assert.rejects(aq2.writeRemark('JWT', {}), /ยังไม่อยู่ใน SOP/);
});

// ── login ADFS 6 ขั้น ───────────────────────────────────────────────────────────
function adfsServer({ goodPass = 'pw' } = {}) {
  return ({ url, path, method, headers, body }) => {
    const u = new URL(url);
    if (u.host === 'aq2.test' && path === '/api/Authen/Saml/login')
      return mkRes(303, '', { location: 'https://madfed.test/adfs/ls/?SAMLRequest=abc&RelayState=R1', 'set-cookie': ['Saml2.R1=blob; path=/; secure; httponly'] });
    if (u.host === 'madfed.test' && method === 'GET')
      return mkRes(200, `<form id="loginForm" method="post" action="/adfs/ls/?SAMLRequest=abc&amp;RelayState=R1&amp;client-request-id=9"><input id="userNameInput" name="UserName" type="email" value=""/><input name="Password" type="password"/><input id="optionForms" type="hidden" name="AuthMethod" value="FormsAuthentication"/><input type="submit" name="go" value="Sign in"/></form>`,
        { 'set-cookie': ['MSISSamlRequest=q; path=/adfs'] });
    if (u.host === 'madfed.test' && method === 'POST') {
      const f = new URLSearchParams(body);
      assert.equal(headers.Cookie, 'MSISSamlRequest=q');
      assert.equal(u.searchParams.get('client-request-id'), '9');
      if (f.get('Password') !== goodPass || f.get('UserName') !== 'water.mwa\\00102616')
        return mkRes(200, `<form id="loginForm"></form><span id="errorText" class="fieldMargin error">Incorrect user ID or password.</span>`);
      return mkRes(200, `<form method="POST" name="hiddenform" action="https://aq2.test:443/Saml2/Acs"><input type="hidden" name="SAMLResponse" value="PHNhbWw+" /><input type="hidden" name="RelayState" value="R1" /></form>`);
    }
    if (path === '/Saml2/Acs') {
      assert.equal(headers.Cookie, 'Saml2.R1=blob');
      const f = new URLSearchParams(body);
      assert.equal(f.get('SAMLResponse'), 'PHNhbWw+'); assert.equal(f.get('RelayState'), 'R1');
      return mkRes(200, `<script>window.location.href='/adfs_bypasstoken?token=eyJONE.TIME.tok';</script>`, { 'set-cookie': ['AuthCookie=ac; path=/'] });
    }
    if (path === '/api/Authen/Saml/loginbypass') {
      assert.deepEqual(body, { token: 'eyJONE.TIME.tok' });
      return ok({ token: 'ACCESS.JWT.1', refreshToken: 'REFRESH1', userId: 77, title: 'นาย', firstName: 'ทดสอบ', lastName: 'ระบบ', positionName: 'นักวิทยาศาสตร์' });
    }
    return mkRes(404, 'nf');
  };
}

test('login ADFS: 6 ขั้น → JWT + โปรไฟล์ (เติม domain ให้เอง)', async () => {
  const calls = mockFetch(adfsServer());
  const tok = await aq2.login('00102616', 'pw');
  assert.equal(tok, 'ACCESS.JWT.1');
  assert.deepEqual(calls.map(c => `${c.method} ${new URL(c.url).host}${c.path}`), [
    'GET aq2.test/api/Authen/Saml/login', 'GET madfed.test/adfs/ls/', 'POST madfed.test/adfs/ls/',
    'POST aq2.test/Saml2/Acs', 'POST aq2.test/api/Authen/Saml/loginbypass',
  ]);
  const p = await aq2.fetchUserProfile(tok);
  assert.deepEqual(p, { userId: '77', name: 'นายทดสอบ ระบบ', position: 'นักวิทยาศาสตร์', avatarUrl: null });
});

test('login ADFS: รหัสผิด → throw พร้อม errorText และยิง ADFS POST แค่ครั้งเดียว', async () => {
  const calls = mockFetch(adfsServer());
  await assert.rejects(aq2.login('00102616', 'wrong'), /ADFS ปฏิเสธ — Incorrect user ID or password/);
  assert.equal(calls.filter(c => c.method === 'POST' && c.url.includes('madfed')).length, 1);
  assert.equal(calls.filter(c => c.path === '/Saml2/Acs').length, 0);
});

test('token หมดอายุ (401) → verify-refresh-token แล้ว retry; token เดิมใช้ต่อได้ผ่าน alias', async () => {
  mockFetch(adfsServer());
  const tok = await aq2.login('00102616', 'pw');
  let refreshed = 0;
  const calls = mockFetch(({ path, headers, body }) => {
    if (path === '/api/Authen/verify-refresh-token') { refreshed++; assert.deepEqual(body, { token: 'REFRESH1' }); return ok({ token: 'ACCESS.JWT.2', refreshToken: 'REFRESH2' }); }
    if (headers.Authorization === 'Bearer ACCESS.JWT.1') return mkRes(401, { data: null, success: false, message: 'expired', messageCode: 401 });
    return ok({ statusCode: 'C', statusMessage: 'บันทึกสำเร็จ [1] รายการ', returnId: '1' });
  });
  const rec = [{ trans_dtm: '2026-11-20', trans_time: '08:00', trans_value: '3', configparam_id: 1, trans_type: 'rws' }];
  await aq2.writeData(tok, rec);
  assert.equal(refreshed, 1);
  await aq2.writeData(tok, rec);                 // ครั้งที่ 2 ใช้ token ใหม่ทันที ไม่ refresh ซ้ำ
  assert.equal(refreshed, 1);
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer ACCESS.JWT.2');
  assert.ok(await aq2.fetchUserProfile(tok));     // โปรไฟล์ยังหาเจอจาก token เดิมใน cookie
});

// ── ข้อมูลจริงจาก field kit (24 พ.ย. 2569) — ข้ามถ้าไม่มีไฟล์บนเครื่อง ─────────────
const KIT = process.env.AQ2_KIT_RESULTS ||
  path.join(process.env.USERPROFILE || '', 'OneDrive', 'Desktop', 'Uroboros', 'Uroboros', 'Uroboros', 'handoff', 'Aquadat2', 'kit', 'results');
function kitJson(rel) {
  const f = path.join(KIT, rel);
  if (!fs.existsSync(f)) return null;
  const t = fs.readFileSync(f, 'utf8');
  const i = t.indexOf('\n{');
  return JSON.parse(t.slice(i + 1));
}

test('ข้อมูลจริง: PTransGetNestedheadersPattern pattern 20 วันที่ 23 พ.ย. — ตรงตารางตัวอย่างใน SOP', (t) => {
  const j = kitJson(path.join('20261124_080421_X', '001_X_200.txt'));
  if (!j) return t.skip('ไม่มีไฟล์ capture ของ kit บนเครื่องนี้');
  assert.equal(j.success, true);
  const rows = flattenPattern(j.data, '2026-11-23', 'RWS', 2);
  assert.ok(rows.length > 50, `rows=${rows.length}`);
  assert.ok(!rows.some(r => r.trans_time === '00:00'), 'ต้องไม่มี 00:00 (yesterday)');
  const c5 = rows.filter(r => r.configparam_id === 5).slice(0, 5);
  assert.deepEqual(c5.map(r => [r.trans_time, r.trans_value]),
    [['02:00', '100'], ['04:00', '100'], ['06:00', '100'], ['08:00', '100'], ['10:00', '100']]);
});

test('ข้อมูลจริง: PREM0101TransRemarkList 62 รายการ map ครบ', async (t) => {
  const j = kitJson(path.join('20261124_091517_X', '001_X_200.txt'));
  if (!j) return t.skip('ไม่มีไฟล์ capture ของ kit บนเครื่องนี้');
  mockFetch(() => mkRes(200, j));
  const r = await aq2.readRemarks('JWT', { plant_id: 2, station_id: 0, begin_dt: '20261117', end_dt: '20261124' });
  assert.equal(r.length, j.gridCriteria.totalRecord);
  assert.ok(r.every(x => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(x.trans_remark_date)));
  assert.ok(r.every(x => x.trans_remark_id && x.station_id != null));
});
