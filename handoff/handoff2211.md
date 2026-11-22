# Handoff 22 พ.ย. 2026 — กรณีที่ 4: ผู้บันทึกรายผลัดตอนออฟไลน์ (bypass)

Branch `car-workflow` · commit **`153f6e0`** (ยังไม่ push) — รายละเอียดการแก้ดูจาก commit message และ `git show 153f6e0`

## ที่มา
จากเอกสาร `LabVenture_Scientist_Workflow_CAR.docx` กรณีที่ 1 (ออฟไลน์→ออนไลน์): ถ้าออฟไลน์ทั้งวัน ทุกคนเข้าแบบ bypass
ซึ่งไม่มีตัวตนจริง หน้า `/record` เดิมส่ง `recorder_name = me.name` → `slot_recorders` ได้ชื่อรวม
"นักวิทยาศาสตร์ (Offline)" ทุกผลัด → DailyLab ระบุผู้บันทึกจริงไม่ได้

## Concept ที่ผู้ใช้กำหนด (ตกลงแล้ว — อย่าเปลี่ยน)
- แก้เฉพาะโหมดออฟไลน์ (login จาก stage 0 → bypass): dropdown ผู้บันทึกจาก **Whitelist CAR กลุ่ม 1** (นักวิทย์) — ไม่เลือกบันทึกไม่ได้
- ตำแหน่ง dropdown: **หัว "เลือกรอบเวลา" ต่อจากคำว่า ออฟไลน์** (ผู้ใช้สั่งย้ายมาจากเหนือปุ่มบันทึก)
- กลับ stage 1 → บังคับ login; หลัง login dropdown = username ผู้ login (ล็อก)
- DailyLab: **username ผู้ login = first priority** ในผลัด 8 ชม.; ใช้ค่า dropdown เฉพาะเมื่อทั้งผลัดเป็น bypass
- เขียนเป็น **กรณีที่ 4** ในเอกสาร docx แล้ว (ต่อท้ายกรณีที่ 3)

## สถานะ
- โค้ด + เอกสาร commit แล้ว (`153f6e0`): `client/src/pages/Record.jsx`, `server/routes/write.js`, `server/services/db.js`, `LabVenture_Scientist_Workflow_CAR.docx`
- Deploy บนเครื่องนี้แล้ว: `client/dist` build ใหม่ (dist ถูก gitignore) — `localhost:443/labventure/record` แสดง dropdown แล้ว; node :8889 (ลูกของ `LabVenture.exe`) รันโค้ด server ใหม่อยู่ (restart 14:56)
- ทดสอบแล้ว: กฎ priority 9 สถานการณ์ (SQL upsert บน node-sqlite3-wasm) ผ่าน · API bypass ไม่ส่งผู้บันทึก → 400 · UI ออฟไลน์ desktop + mobile
- **อัปเดตท้าย session:** stage 0→1 ระหว่าง bypass ไม่พาไปหน้า /login แล้ว — เปลี่ยนเป็น popup login กลางจอ พื้นหลังเบลอ (`client/src/components/ReloginModal.jsx`) ค่าที่กรอกค้างไม่หาย ปิดเองไม่ได้ หายเองถ้ากลับออฟไลน์
- e2e: `server/scripts/e2e_excel_test.js` ส่วน 6 (กรณีที่ 4) ผ่าน 7/7 รวมชื่อลง DailyLab export · 1d/3a fail มาก่อนกรณีที่ 4 แล้ว (ยืนยันบน 674d3ee)
- Browser e2e บน server แยก (DB สำเนา + `LV_EXCEL_DIR`/`LV_LOCAL_DATA` ชั่วคราว + AquaDAT/BellBeast ชี้ `127.0.0.1:9`) ผ่าน: ออฟไลน์ → ปุ่มบันทึกล็อก → เลือก → บันทึก → DailyLab; popup stage 1
- **ยังไม่ได้ทดสอบกับ AquaDAT จริง:** login ผ่าน popup (ใน browser e2e จำลอง `/api/auth/login` + `/api/auth/me`) — ต้องลองบนเครื่องที่ AquaDAT ออนไลน์
- ไม่ใช่งานนี้ ยังไม่ commit (ปล่อยไว้): `server/services/stageMonitor.js` (แก้ค้างก่อน session), `LabVenture_Executive_Summary.docx`, `diagram/`

## จุดที่รู้แล้วแต่ยังไม่แก้ (ถามผู้ใช้ก่อน)
- ผลัด (`serverTimeShiftRange()` ใน write.js) คิดจาก **เวลากดบันทึก** ไม่ใช่เวลาของ slot → กรอกย้อนหลังลงชื่อผลัดปัจจุบัน (ระบุเป็นข้อจำกัดในเอกสารแล้ว)
- เอกสารกรณีที่ 1 ยังมีประโยค "ชื่อผู้กรอกจริงรายผลัด…จึงไม่สูญหาย" — กรณีที่ 4 อธิบายแย้งไว้แล้ว แต่ข้อความเดิมยังไม่ได้แก้
- superadmin bypass ก็ต้องเลือกผู้บันทึกเช่นกัน (server ตัดสินจาก token ลงท้าย `.bypass`) แต่ไม่ถูกบังคับ logout ตอน stage 1

## วิธีทดสอบแบบไม่แตะข้อมูลจริง
- สำเนา `server/labventure.db` ไป scratch แล้วรัน server ด้วย env `PORT=3002` + `LV_DB_PATH=<สำเนา>` คู่กับ launch config `LabVenture Client (verify 5174)` (proxy ไป 3002)
- เข้า bypass: `POST /api/auth/bypass {role:'scientist'}` (stage 0 ใช้ role `scientist` ได้; `scientist_bypass` ถูกปฏิเสธที่ endpoint นี้)
- ระวัง: กดบันทึกจริงจะเขียน DailyLab Excel ใน `server/data` แม้ใช้ DB สำเนา

## Suggested skills
- `scrutinize` / `code-review` — รีวิว `153f6e0` ก่อน push/PR
- `anthropic-skills:docx` — ถ้าต้องแก้ข้อความกรณีที่ 1 หรือปรับกรณีที่ 4 (เครื่องนี้ไม่มี LibreOffice/pandoc — validate ด้วย `scripts/office/validate.py`, ตั้ง `PYTHONIOENCODING=utf-8`)
- `anthropic-skills:built-in-browser` — ทดสอบหน้า `/labventure/record`
