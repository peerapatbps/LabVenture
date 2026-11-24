# LabVenture — patch AquaDAT 2.0 (branch `Ruby`)

อัปเดต 2026-11-24 · อ้างอิง **`Uroboros\handoff\Aquadat2\SOP_Aquadat2_Read_Write_Remark.docx`** (24 พ.ย. 2569)
gate ด้วย env `AQUADAT_API` — ค่าปริยาย `v1` (ของเดิม ไม่กระทบ). `AQUADAT_API=v2` → ใช้ AquaDAT 2.0 ทั้ง login/อ่าน/เขียน/หมายเหตุ

## สถานะเทียบ SOP
| งาน | endpoint | ก่อน (6e137b9) | ตอนนี้ |
|---|---|---|---|
| Login | ADFS 6 ขั้น → `/api/Authen/Saml/loginbypass` | plain `/api/Authen/Login` (ไม่ verify) | ✅ ADFS ตาม SOP (เติม `water.mwa\` ให้เอง); `AQUADAT2_LOGIN=plain` สำรอง |
| ต่ออายุ token | `/api/Authen/verify-refresh-token` | ไม่มี | ✅ อัตโนมัติเมื่อ 401 / messageCode 401,402,407 (cookie เดิมใช้ต่อผ่าน alias) |
| อ่านค่า | `PMisStationList` → `PTransRemPatternList` → `PTransGetNestedheadersPattern` | throw "ไม่พร้อม" | ✅ คืนแถวรูปแบบเดิม `{trans_type,configparam_id,plant_id,trans_dtm,trans_time,trans_value}` |
| บันทึก | `PTransJsonUpdate` | มี แต่ date ใส่เวลา (24:00 → ISO ผิด), statusCode ไม่บังคับ | ✅ date = `yyyy-MM-ddT00:00:00`, trans_type ตัวเล็ก, ต้อง `success && statusCode==='C'` |
| อ่านหมายเหตุ | `PREM0101TransRemarkList` | ส่ง `yyyyMMdd` ดิบ, ไม่ตรวจ success | ✅ แปลงเป็น ISO (ท้ายวัน 23:59:59), วันที่ตอบกลับ → `yyyy-MM-dd HH:mm:ss` |
| เขียนหมายเหตุ | — | throw | ⛔ ยังไม่อยู่ใน SOP → throw ข้อความชัดเจน |

กฎจาก SOP ที่บังคับในโค้ด: ตรวจ `success===true` ทุก call · วันที่ request เป็น ค.ศ. เสมอ (`ceDate` แปลง พ.ศ.→ค.ศ.) ·
login ครั้งเดียว (แก้ `auth.js` ไม่ให้ fallback ยิงซ้ำใต้ v2 — เดิมรหัสผิด 1 ครั้ง = AD fail 2 ครั้ง) ·
ตัด `00:00` ที่ `className:"yesterday"` · ตัดซ้ำ (วัน,_id,_time) · ข้าม pattern `isFormula` · cache สถานี/pattern 6 ชม. + จำกัด concurrency 3

## ไฟล์
- `server/services/aquadat2.js` — ไคลเอนต์ใหม่ทั้งไฟล์ (ADFS, refresh, read 3 ขั้น, write, remark, debug print)
- `server/services/aquadat.js` — comment + export `USE_V2`
- `server/routes/auth.js` — v2: login ครั้งเดียว ไม่ fallback
- `server/tests/aquadat2.test.js` — unit 16 ข้อ (รวมข้อมูลจริงจาก kit 2 ชุด ถ้ามีไฟล์บนเครื่อง)
- `server/scripts/e2e_aquadat2_test.js` — E2E 20 ข้อ: server จริง + mock AquaDAT 2.0/ADFS
- `server/scripts/probe_aquadat2_login.js` — probe ที่ไซต์: login ADFS 1 ครั้ง + อ่านค่า + อ่านหมายเหตุ (read-only)
- `server/.env.example`, `server/package.json` (`test:aq2`, `e2e:aq2`)

## Debug print
`AQUADAT2_DEBUG=1` → `[aq2]` ทุก request: route, body (ตัด key ลับ), status, ขนาด, ms, success/messageCode, จำนวน data/items,
ขั้น ADFS (status/location host/ชื่อ cookie) · token แสดงแค่ 6 ตัวแรก+ความยาว · E2E ตรวจว่าไม่รั่ว password/JWT/refreshToken

## ทดสอบ
```powershell
cd server; npm run test:aq2     # 16/16
cd server; npm run e2e:aq2      # 20/20 (+ debug print ของ server และ request ที่ mock ได้รับ)
```
ยังไม่ได้ยิง PROD จาก Node (เครื่องนี้อยู่นอก intranet) — ADFS/อ่าน/เขียน/หมายเหตุ ถูกยืนยันกับ PROD แล้วโดย SOP (C# kit)

## ที่ไซต์ (ขั้นถัดไป)
1. `$env:AQ2_USER='water.mwa\<รหัส>'; $env:AQ2_PASS='<รหัส AD>'; $env:AQUADAT2_DEBUG='1'; node scripts/probe_aquadat2_login.js`
2. เทียบ `readData` 1 วัน 1 stationtype กับ v1 (ค่าต้องตรง)
3. ตั้ง `AQUADAT_API=v2` บนเครื่อง deploy → login หน้าเว็บ → บันทึก 1 ช่องที่แก้คืนได้ → ตรวจหน้าเว็บ aquadat2 + `PLogsTransList`
4. หมายเหตุ: v2 ไม่มี `file_datas` (ไฟล์แนบ = `fileDataList`, ยังไม่ map) และยังเขียนหมายเหตุไม่ได้
