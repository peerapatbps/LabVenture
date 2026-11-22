# Handoff 22 พ.ย. 2026 — กรณีที่ 4: ผู้บันทึกรายผลัดตอนออฟไลน์ (bypass)

Branch `car-workflow` (ยังไม่ push) — 3 commit ของงานนี้ รายละเอียดดู commit message / `git show`:

| commit | เรื่อง |
|---|---|
| `153f6e0` | dropdown ผู้บันทึก (whitelist กลุ่ม 1) ตอน bypass · `slot_recorders.source` + กฎ login มาก่อน · กรณีที่ 4 ใน docx |
| `2c58e43` | popup login กลางจอ (แทนพาไป /login) · e2e ส่วน 6 · `import_test_xlsx.py` ส่งผู้บันทึก · log `[CALENDAR]` เป็น console.log |
| `c185aa2` | popup 2 กรณี + ปุ่ม "ใช้ต่อในนาม …" (เก็บ token จริงใน cookie `aquadat_saved`) · dropdown เลือกชื่อคนเดิมให้ · e2e ส่วน 7 · อัปเดตกรณีที่ 4 ใน docx |

## ที่มา
เอกสาร `LabVenture_Scientist_Workflow_CAR.docx` กรณีที่ 1: ถ้าออฟไลน์ทั้งวัน ทุกคนเข้าแบบ bypass ซึ่งไม่มีตัวตนจริง
หน้า `/record` เดิมส่ง `recorder_name = me.name` → `slot_recorders` ได้ "นักวิทยาศาสตร์ (Offline)" ทุกผลัด → DailyLab ระบุผู้บันทึกจริงไม่ได้

## Concept ที่ผู้ใช้กำหนด (ตกลงแล้ว — อย่าเปลี่ยน)
- แก้เฉพาะโหมดออฟไลน์: dropdown ผู้บันทึกจาก **Whitelist CAR กลุ่ม 1** ที่ **หัว "เลือกรอบเวลา" ต่อจากคำว่า ออฟไลน์** — ไม่เลือกบันทึกไม่ได้ (server ตอบ 400 ด้วย)
- DailyLab: **username ผู้ login = first priority** ในผลัด 8 ชม. (ตามนาฬิกา server ตอนกดบันทึก); ใช้ค่า dropdown เฉพาะเมื่อทั้งผลัดเป็น bypass
- กลับ stage 1 ระหว่าง bypass → **popup กลางจอ พื้นหลังเบลอ** (ผู้ใช้ขอแบบ modern) ปิดเองไม่ได้ ค่าที่กรอกค้างไม่หาย
  1. ยังไม่เคย login / token เดิมใช้ไม่ได้ → ฟอร์ม login อย่างเดียว (บังคับ)
  2. เคย login แล้ว token ยังใช้ได้ → ปุ่ม **"ใช้ต่อในนาม [ชื่อ]"** + เวลาหมดอายุ และฟอร์ม login สำหรับคนอื่น (ผู้ใช้เสนอเอง — ให้คนยืนยันเอง ไม่คืนสิทธิ์อัตโนมัติ)
- ออฟไลน์รอบถัดไป dropdown **เลือกชื่อคนที่ login ไว้ให้ก่อน** (เปลี่ยนได้)

## กลไกหลัก (ไฟล์)
- `server/routes/write.js` — `GET /api/write/recorders`, ตรวจผู้บันทึกตอน bypass, upsert `slot_recorders` ตาม `source`
- `server/services/db.js` — migration คอลัมน์ `source` (แถวเก่าที่ชื่อลงท้าย "(Offline)"/"(Dev)" → bypass)
- `server/routes/auth.js` — `stashRealToken()` ก่อนออก bypass ทุกทาง (`/bypass`, `/login` auto-bypass) · `GET /api/auth/saved` (ไม่ส่ง token) · `POST /api/auth/resume` (ต้อง stage 1 + ตรวจ `fetchUserProfile` กับ AquaDAT) · login ใหม่/logout ล้าง `aquadat_saved` · ชื่อของ token จำไว้ใน memory (`profileNameByToken`) ตอน `/me` → server restart แล้วชื่อหาย ปุ่มแสดง "บัญชีที่เข้าสู่ระบบไว้ก่อนหน้า" แต่ยัง resume ได้
- `client/src/components/ReloginModal.jsx` — popup · map 401 ('Unauthorized' จาก `api.js`) เป็นข้อความไทย
- `client/src/pages/Record.jsx` — dropdown, `needRelogin`, preselect (query `['auth-saved', isBypass]` ใช้ `gcTime: 0` + รอ `isFetching` — เคยบั๊กอ่าน cache เก่าแล้วไม่ preselect)

## สถานะ / ทดสอบ
- `server/scripts/e2e_excel_test.js`: 33/35 — ส่วน 6 (7 ข้อ) และ 7 (6 ข้อ) ผ่านครบ · **1d / 3a fail มาก่อนกรณีที่ 4** (รันบน `674d3ee` ได้ผลเดียวกันทุกค่า) — ยังไม่มีใครแก้
- Browser e2e ครบลำดับ 0→1→0→1 ด้วย AquaDAT/BellBeast ปลอม (login จริง ไม่ mock หน้าเว็บ): bypass A → popup ไม่มีปุ่ม → รหัสผิด → login B (ทับ A) → ออฟไลน์ dropdown เลือก B ให้ → ปุ่ม "ใช้ต่อในนาม B" เข้าได้ → token ถูกยกเลิก ปุ่มหายบังคับ login → login C → DailyLab (ไฟล์ปลายทาง + ไฟล์พิมพ์) P78 = "ชินวัฒน์ / นว.5"
- `client/dist` build ล่าสุดแล้ว · **node :8889 ยังรัน `auth.js` เก่า** (`/api/auth/saved` = 404) → ต้องปิด-เปิด `LabVenture.exe` ใหม่ ระหว่างนี้ popup ใช้ได้แต่ไม่มีปุ่มใช้ต่อ
- **ยังไม่ได้ทดสอบกับ AquaDAT จริง** — ควรลองบนเครื่อง deploy: login ผ่าน popup และปุ่มใช้ต่อ (อายุ token จริงของ AquaDAT ไม่รู้ ถ้าไม่มี `exp` ใน JWT ระบบถือ 24 ชม. แล้วให้ `/resume` ตรวจกับ AquaDAT อีกชั้น)
- ไม่ใช่งานนี้ ยังไม่ commit (ปล่อยไว้): `server/services/stageMonitor.js` (แก้ค้างก่อน session), `LabVenture_Executive_Summary.docx`, `diagram/`

## จุดที่รู้แล้วแต่ยังไม่แก้ (ถามผู้ใช้ก่อน)
- ผลัด (`serverTimeShiftRange()` ใน write.js) คิดจาก **เวลากดบันทึก** ไม่ใช่เวลาของ slot → กรอกย้อนหลังลงชื่อผลัดปัจจุบัน (ระบุในเอกสารแล้ว)
- เอกสารกรณีที่ 1 ยังมีประโยค "ชื่อผู้กรอกจริงรายผลัด…จึงไม่สูญหาย" — กรณีที่ 4 อธิบายแย้งไว้ แต่ข้อความเดิมยังไม่ได้แก้
- `excel_writer.py` `_TITLE_PREFIXES` ไม่มี "น.ส." → DailyLab ได้ "น.ส.กุลธิดา" แทน "กุลธิดา" (พฤติกรรมเดิม)
- superadmin bypass ต้องเลือกผู้บันทึกเหมือนกัน แต่ไม่ขึ้น popup ตอน stage 1 (`bypassRole` ไม่รวม superadmin)
- เครื่องใช้ร่วม: ถ้าคนใหม่กด "ใช้ต่อในนาม …" โดยไม่อ่านชื่อ ผลัดจะลงชื่อคนเดิม — ป้องกันด้วยโค้ดไม่ได้

## วิธีทดสอบแบบไม่แตะข้อมูลจริง
- server แยก: env `PORT=3002`, `LV_DB_PATH=<สำเนา labventure.db>`, `LV_EXCEL_DIR` + `LV_LOCAL_DATA` = โฟลเดอร์ชั่วคราว (ไม่งั้นกดบันทึกจะเขียน DailyLab จริงใน `server/data`), `AQUADAT_*` + `BELLBEAST_STAGE_URL` ชี้ fake/ที่อยู่ว่าง, `AQUADAT_SVC_USER/PASS` ว่าง — คู่กับ launch config `LabVenture Client (verify 5174)` (proxy ไป 3002) · ใส่ไฟล์ปลายทาง `11DailyLab_Nov69.xlsx` (copy ชีท `theme` → ตั้งชื่อเป็นวันที่) ในโฟลเดอร์ชั่วคราว
- AquaDAT/BellBeast ปลอม (เขียนไว้ใน scratch ของ session — อาจหายแล้ว เขียนใหม่ได้ ~60 บรรทัด): `GET /api/stage` → `{stage, source:'ping'}` สลับด้วย `POST /__stage?s=0|1` · `POST /api/aquaDATService/Enroll` → `{results:{token}}` สำหรับบัญชีทดสอบ · `POST /graphql` `get_user_info` ตาม Bearer token (ชื่อต้องตรง whitelist กลุ่ม 1) · `POST /__expire?user=` จำลอง token ถูกยกเลิก · stage 0 → ตัด connection
- stage เปลี่ยนช้า: stageMonitor poll 30 วิ + debounce 2 รอบ (~45–65 วิ) และหน้าเว็บ poll อีก ≤30 วิ
- เข้า bypass: `POST /api/auth/bypass {role:'scientist'}` (stage 0 ใช้ `scientist` ได้; `scientist_bypass` ถูกปฏิเสธที่ endpoint นี้)
- อย่าลบ git worktree ที่ junction `node_modules` ไปของจริงด้วย `Remove-Item -Recurse` — ใช้ `cmd /c rmdir <junction>` ก่อน

## Suggested skills
- `scrutinize` / `code-review` — รีวิว `153f6e0..c185aa2` ก่อน push/PR (โดยเฉพาะ `auth.js` เรื่อง cookie/token)
- `anthropic-skills:docx` — แก้ข้อความกรณีที่ 1 หรือปรับกรณีที่ 4 (เครื่องนี้ไม่มี LibreOffice/pandoc — validate ด้วย `scripts/office/validate.py`, ตั้ง `PYTHONIOENCODING=utf-8`)
- `anthropic-skills:built-in-browser` — browser e2e หน้า `/labventure/record`
