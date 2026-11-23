# Handoff — LabVenture branch `Ruby` (aquadat2 migration)

วันที่ 2026-11-23 · branch `Ruby` (แตกจาก `master`) · repo LabVenture

## เป้าหมาย
พอร์ต LabVenture ให้เขียนลง **aquadat2** (AquaDAT เวอร์ชัน 2 — React SPA + ASP.NET Core, REST/JWT)
โดยอิง handoff ฝั่ง Uroboros ที่แกะ API ไว้แล้ว:
`C:\Users\peera\OneDrive\Desktop\Uroboros\Uroboros\Uroboros\handoff\Aquadat2` (step1–5)
— การ "เขียน" ถอดเสร็จแล้ว, การ "อ่าน REST" ยังรอ Fab ปล่อย doc.

## ทำเสร็จในเซสชันนี้ (commit `6e137b9`)
รายละเอียดเต็มอยู่ใน [handoff/aquadat2_write_patch.md](aquadat2_write_patch.md) — อย่าทำซ้ำ. สรุป:
- **ใหม่** `server/services/aquadat2.js` — login (plain `POST /api/Authen/Login` ต่อผู้ใช้),
  `writeData` (`POST /apibackend/api/Trans/PTransJsonUpdate`), `readRemarks` (`PREM0101TransRemarkList`).
  `readData`/`writeRemark` ยัง throw "ไม่พร้อม".
- **แก้** `server/services/aquadat.js` — dispatcher `USE_V2` บนสุด, delegate ไป v2 เมื่อ
  `AQUADAT_API=v2`; **call site ทั้ง 11 ที่ไม่ต้องแก้**. ปริยาย v1 (ไม่ regress).
- **แก้** `server/.env.example` — เพิ่ม `AQUADAT_API` + `AQUADAT2_BASE`.
- **ใหม่** `server/scripts/probe_aquadat2_login.js` — probe login ปลอดภัย (ยิงครั้งเดียว กัน AD lockout).
- git: patch commit แล้ว; **ยังไม่ push, ยังไม่เปิด PR**.

## การตัดสินใจที่ทำไปแล้ว
- **Auth model = Plain Login ต่อผู้ใช้** (ผู้ใช้เลือกเอง) — ไม่พอร์ต ADFS SAML มา Node, ไม่ใช้ service account เดียว.
- **v2 gate OFF เป็นปริยาย** — เพราะเปิด v2 แล้วการ "อ่าน" จะพัง (REST read ยังไม่พร้อม). เปิดเฉพาะทดสอบเขียน.

## ทดสอบแล้ว / ยังไม่ได้ทดสอบ
- ✅ `node -c` ผ่าน; v1 เขียนผ่าน GraphQL เหมือนเดิม; shape test v2 `writeData` ตรงสเปก handoff step3.
- ❌ **ยังไม่ได้ทดสอบ login จริง** — เครื่องนี้อยู่ **นอกไซต์**, `aquadat2.mwa.co.th` resolve ไม่ได้
  (ยืนยันด้วย nslookup/curl). ทั้งเบราว์เซอร์และ LabVenture server บนเครื่องนี้เข้า intranet ไม่ได้.
  หมายเหตุ: รัน LabVenture นอกไซต์ stageMonitor ต่อไม่ติด → `/api/auth/login` เข้า auto-bypass (stage 0/2)
  ไม่เรียก aquadat2.

## สิ่งที่ต้องทำต่อ (ต้องอยู่ในเน็ตเวิร์ก MWA)
1. **ทดสอบ login จริง** — ทางเลือก:
   - เร็วสุด: `$env:AQ2_USER='<u>'; $env:AQ2_PASS='<p>'; node scripts/probe_aquadat2_login.js`
     → ยืนยันว่า `POST /api/Authen/Login` มีจริงและรับบัญชีผู้ใช้ปกติไหม (ข้อสงสัยหลักที่ยังค้าง).
   - ผ่านแอป: ตั้ง `AQUADAT_API=v2` บนเครื่อง deploy แล้ว login หน้าเว็บด้วยบัญชีจริง (ผู้ใช้กรอกรหัสเอง).
2. ถ้า plain Login **ใช้ไม่ได้** → ต้องพอร์ต ADFS SAML 6 ขั้นจาก Uroboros `01_login_flow.md` มา Node.
3. **ทดสอบ writeData จริง 1 ค่าที่ revert ได้** ก่อนใช้งานจริง (เหมือน Uroboros gate `AQ2_WRITE`).
4. ยัง **ไม่มี** ฝั่งอ่าน REST (รอ Fab) และ **ไม่มี** endpoint เขียน remark (ยังไม่ถอด).
5. ระวัง **AD lockout** ถ้า aquadat2 ผูก AD — จำกัดจำนวน login ที่ผิด.

## Suggested skills (เซสชันถัดไป)
- **`run`** — รัน LabVenture (server+client) เพื่อทดสอบ login/write ผ่านแอปจริงเมื่ออยู่ในไซต์.
- **`code-review`** (level `medium`) — review diff ของ `Ruby` ก่อน merge เข้า `master`.
- **`handoff:handoff`** — snapshot ความคืบหน้าอีกครั้งหลังทดสอบ login จริง.

## อ้างอิง
- Patch notes: [handoff/aquadat2_write_patch.md](aquadat2_write_patch.md)
- Uroboros handoff (API ที่แกะไว้): `...\Uroboros\handoff\Aquadat2\{00_handoff_step1..5, 01_login_flow, 02_data_endpoints, 03_trans_update}.md`
- Commit: `6e137b9` บน branch `Ruby`
