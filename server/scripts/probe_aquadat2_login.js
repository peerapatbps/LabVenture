// scripts/probe_aquadat2_login.js
// ทดสอบ AquaDAT 2.0 ตาม SOP_Aquadat2_Read_Write_Remark — รันบนเครื่องที่เข้า intranet MWA ได้
//   1) login ADFS (6 ขั้น) ครั้งเดียว  2) อ่านค่า (readData) 1 วัน  3) อ่านหมายเหตุ 1 วัน
// อ่านอย่างเดียว ไม่เขียนข้อมูลใด ๆ; ปิดบัง token
//
// วิธีใช้ (PowerShell) — อย่าใส่รหัสในบรรทัดคำสั่ง ให้ตั้ง env ก่อน:
//   $env:AQ2_USER='water.mwa\<รหัสพนักงาน>'; $env:AQ2_PASS='<AD password>'; node scripts/probe_aquadat2_login.js
//   ออปชัน: $env:AQ2_PLANT='2'; $env:AQ2_STTYPE='RWS'; $env:AQ2_DAY='2026-11-23' (ค.ศ., ว่าง = เมื่อวาน)
//           $env:AQUADAT2_BASE='https://aquadat2.mwa.co.th'; $env:AQUADAT2_LOGIN='plain' (ทดสอบ non-AD)
//
// ระวัง AD lockout: login ผิดนับรวม AD — สคริปต์ยิง login ครั้งเดียวเสมอ
const aq2 = require('../services/aquadat2');

const mask = s => (!s ? s : `${String(s).slice(0, 6)}…(${String(s).length} chars)`);

(async () => {
  const { AQ2_USER: user, AQ2_PASS: pass } = process.env;
  if (!user || !pass) {
    console.error('✗ ต้องตั้ง env AQ2_USER และ AQ2_PASS ก่อน (ห้ามใส่รหัสในบรรทัดคำสั่ง)');
    process.exit(2);
  }
  const plant = Number(process.env.AQ2_PLANT || 2);
  const sttype = process.env.AQ2_STTYPE || 'RWS';
  const day = process.env.AQ2_DAY || new Date(Date.now() + 7 * 3600e3 - 86400e3).toISOString().slice(0, 10);

  console.log(`→ login ${aq2.V2_BASE} (${process.env.AQUADAT2_LOGIN || 'adfs'}) user=${user}`);
  let token;
  try {
    token = await aq2.login(user, pass);
  } catch (e) {
    console.error(`✗ LOGIN ไม่สำเร็จ: ${e.message}`);
    if (/ENOTFOUND|getaddrinfo/.test(e.message)) console.error('  (เครื่องนี้ไม่ได้อยู่บน intranet MWA)');
    process.exit(1);
  }
  const p = await aq2.fetchUserProfile(token);
  console.log(`✓ LOGIN สำเร็จ token=${mask(token)} profile=${JSON.stringify(p)}`);

  try {
    const t0 = Date.now();
    const rows = await aq2.readData({ token, plant_id: plant, stationtype_code: sttype, begin_dt: day, end_dt: day });
    console.log(`✓ readData plant=${plant} ${sttype} ${day}: ${rows.length} แถว (${Date.now() - t0} ms)`);
    console.table(rows.slice(0, 8));
  } catch (e) { console.error(`✗ readData: ${e.message}`); }

  try {
    const r = await aq2.readRemarks(token, { plant_id: plant, station_id: 0, begin_dt: day, end_dt: day });
    console.log(`✓ readRemarks ${day}: ${r.length} รายการ`);
    for (const x of r.slice(0, 3)) console.log(`  [${x.trans_type}] ${x.trans_remark_date} ${String(x.description).slice(0, 80)}`);
  } catch (e) { console.error(`✗ readRemarks: ${e.message}`); }
})();
