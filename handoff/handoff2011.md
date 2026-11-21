# Handoff — 20 พ.ย. 2569 — ปุ่ม "ส่งรายงาน" ขึ้นระบบรายงานผู้บริหาร (172.16.198.150)

Branch: `car-workflow` · ยัง **ไม่ commit** (ทุกไฟล์ด้านล่างอยู่ใน working tree)

## เป้าหมาย
เพิ่มปุ่มในหน้า `/record` (ถัดจากปุ่มพิมพ์รายงาน) เพื่อส่งไฟล์รายงาน (DailyLab→Daily Report, สาหร่าย→Algae Report)
ขึ้นระบบรายงานผู้บริหารที่ `http://172.16.198.150/` ตาม workflow รายงานผู้บริหาร

## ระบบปลายทาง (แกะแล้ว — ASP.NET WebForms)
- `GET /login` → ขูด `__VIEWSTATE` / `__VIEWSTATEGENERATOR` / `__EVENTVALIDATION` (เปลี่ยนทุกครั้ง) + เก็บ cookie
- `POST /login` (`x-www-form-urlencoded`): hidden 3 ตัว + `login_username` / `login_password` / `Button1=Login to System`
- `GET /management/labmanagement` (ด้วย cookie) → ขูด token ของหน้านี้
- `POST /management/labmanagement` (`multipart/form-data`): hidden (+`__LASTFOCUS`) + `ctl00$MainContent$tbReportDate` (YYYY-MM-DD) +
  `ctl00$MainContent$DropDownListReportType` (`Daily Report`/`Algae Report`/`Other`) + `ctl00$MainContent$tbOtherInput` (เฉพาะ Other) +
  `ctl00$MainContent$FileUpload1` (ไฟล์) + `ctl00$MainContent$btnAdd=Upload`
- postback เต็มหน้า (ไม่มี UpdatePanel/async) · ระบบเปลี่ยนชื่อไฟล์ให้เองตามวัน+ประเภท

## ไฟล์ที่เพิ่ม/แก้
| ไฟล์ | สิ่งที่ทำ |
|---|---|
| `server/services/mgmtUpload.js` | **ใหม่** — login/scrape/upload + cookie jar + multipart builder เอง (node-fetch v2 ไม่เก็บ cookie); `readCfg/writeCfg/login/upload/checkConnection` |
| `server/routes/mgmtUpload.js` | **ใหม่** — `/api/mgmt-upload`: `POST /send {type,date}` (นักวิทย์), `GET/PUT /config` + `POST /check` (admin). `/send` ดึงไฟล์จาก `/api/write/export.xlsx` หรือ `/api/algae/export.xlsx` ภายใน (byte เดียวกับปุ่มพิมพ์) แล้ว proxy ขึ้นระบบ |
| `server/index.js` | mount `/api/mgmt-upload` |
| `server/config/mgmt_upload.json` | **ใหม่** — `base_url/username/password/enabled` · **อยู่ใน .gitignore** (มี credential ของ `lab` — รหัสผ่าน **[REDACTED]**) |
| `.gitignore` | เพิ่ม `server/config/mgmt_upload.json` |
| `server/scripts/crop_report.py` | **ใหม่** — ครอบ DailyLab เหลือเฉพาะส่วนรายงาน (ดูด้านล่าง) |
| `server/services/excelWriter.js` | เพิ่ม `cropDailyLab(buffer)` (spawn `crop_report.py`), export เพิ่ม |
| `client/src/components/PrintReport.jsx` | เพิ่ม `SendToMgmtButton` + `SendModal` (popup: เลือกเอกสาร → ยืนยัน → `POST /api/mgmt-upload/send`); reuse `DOCS` + `AlgaeCalendar` |
| `client/src/pages/Record.jsx` | import + วาง `<SendToMgmtButton>` ถัดจาก `<ExportBar>` (บรรทัด ~879) |
| `client/src/pages/ConfigEditor.jsx` | เพิ่ม `<MgmtUploadSettings>` ในแท็บ `report-settings` ("📊 รายงานประจำวัน") — ช่องแก้ URL/username/password/เปิดใช้งาน + ปุ่มทดสอบการเชื่อมต่อ (admin เท่านั้น ผ่าน `/api/mgmt-upload/config` + `/check`) |

### Label ปัจจุบัน (ยืนยันกับ user แล้ว)
ปุ่ม = "📤 ส่งรายงาน" · header popup = "Upload รายงาน" · แถว "ปลายทาง" = `http://172.16.198.150/`

## การครอบ Daily Report (ประเด็นสำคัญของ session)
theme `server/templates/DailyLab_theme.xlsx` พก "พื้นที่ทำงาน" ติดมานอก print area (`A1:AA79`):
ตาราง Water Quantity (คอลัมน์ขวา AD+) ที่มี**ข้อมูลตัวอย่างค้าง** + LIST dropdown (BD+) ยาวถึง BK96.
ไฟล์ที่คนอัปโหลดในงานปกติ "ครอบเฉพาะส่วนรายงาน" (เหลือ ~B1:AQ90 = รายงาน + บล็อกลายเซ็น).
- `crop_report.py`: อ่าน `print_area` ของแต่ละชีท → keep คอลัมน์ถึง max_col, แถวถึง `max_row + FOOTER_ROWS(11)` (79+11=90),
  unmerge ช่วงที่ล้นออก, `delete_cols/delete_rows`, ล้าง data validations. **ปลอดภัย: สูตรในเขต A1:AA79 ไม่อ้างถึงนอกเขต (ตรวจแล้ว)**
- เรียกเฉพาะ `type==='daily'` ใน `routes/mgmtUpload.js` (สาหร่ายคนละ theme — ไม่ครอบ)
- ผลทดสอบ: ไฟล์เรา 30212 → 21809 bytes, `B1:AA90` merged 85 → ตรงโครงสร้างไฟล์คน, ค่าในรายงานครบ

## สถานะการทดสอบ
- ✅ login + ขูด token + เข้าหน้า labmanagement (authenticated) ผ่าน server จริง (`checkConnection`)
- ✅ upload จริง (user ทดสอบผ่าน UI แล้ว — "ทำงานได้โอเค")
- ✅ ครอบไฟล์ (เทียบ `~/Downloads/DailyReport_20112026.xlsx` [ของเรา] vs `DailyReport_19112026.xlsx` [ของคน]) + user ยืนยัน upload ที่ครอบแล้ว "เยี่ยมมาก"
- ✅ `client npm run build` ผ่าน
- วันที่ที่ LabVenture เลือก = ค่าใน `tbReportDate` ตรงกันเป๊ะ (YYYY-MM-DD, ไม่แปลง tz); สาหร่ายใช้วันเก็บตัวอย่าง

## ยังไม่ได้ทำ / งานต่อ
1. **commit** — ทั้งหมดยังอยู่ใน working tree (branch `car-workflow`)
2. deploy: เครื่อง production ต้อง restart server เพื่อโหลด route ใหม่ + ต้องมีไฟล์ `server/config/mgmt_upload.json` (gitignored → สร้างเองบนเครื่อง deploy หรือตั้งผ่านหน้า Config) + python + openpyxl (3.1.5) สำหรับ `crop_report.py`
3. (ทำแล้ว) หน้า Config ฝั่ง admin — อยู่ในแท็บ "📊 รายงานประจำวัน" การ์ด "ส่งรายงานขึ้นระบบผู้บริหาร"

## หมายเหตุสถาปัตยกรรม
- proxy ต้องทำฝั่ง server (CORS + ต้องถือ session/cookie ข้าม request) — ยิงจาก client ตรงไม่ได้
- `/send` ใช้ internal fetch `http://127.0.0.1:${PORT}` (PORT=8889) ไปยัง export endpoint เดิม → รับประกัน byte ตรงกับปุ่มพิมพ์
- credential ไม่เคยส่งกลับ client (`publicCfg` ตัด password; ส่งแค่ `has_password`)

## Suggested skills (สำหรับ session ถัดไป)
- `/code-review` — review diff ของ session นี้ก่อน commit (โฟกัส: การ replay ASP.NET, multipart, การครอบ)
- `init` / ไม่จำเป็น
- ทำหน้า Config: แก้ `client/src/pages/ConfigEditor.jsx` (ดู pattern section เดิม เช่น report-settings) — ไม่ต้องใช้ skill เฉพาะ
