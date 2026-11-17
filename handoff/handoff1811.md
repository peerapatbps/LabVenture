# Handoff 18 พ.ย. 2569 — KPI/Outcome (CAR Lean) + BellBeast /KpiQuery

ตอบผู้ใช้เป็นภาษาไทยเสมอ (ดู memory `feedback_reply_thai.md`)

## งานนี้คืออะไร
ทำระบบวัด Output/Outcome ตาม `C:\Users\peera\OneDrive\Desktop\รวมร่าง\OPA\CAR_Lean_Proposal.pptx` ครบ 4 phase แล้ว (17 พ.ย. 2569) แบ่งเป็น 3 ชั้น
- **L1 Event** (append-only): ผู้ทำและเวลาของแต่ละขั้น CAR, LINE/การตามงาน, เวลาแรกที่ระบบเห็นค่า
- **L2 Fact** (rebuild ได้): episode หลุดเกณฑ์, CAR facts, รอบบันทึก
- **L3 Metric** (snapshot): ค่าวัด 11 ตัว เทียบ baseline

หน้าสืบค้นอยู่ที่ BellBeast เมนู **KpiQuery** ถัดจาก DailyReport

**อ่านก่อนแตะ `server/services/kpi/*`:** [docs/kpi_decision_log.md](../docs/kpi_decision_log.md)
- log งานแต่ละ phase
- การตัดสินใจ D-01..D-29 (ทางเลือก, สิ่งที่เลือก, เหตุผล)
- ตารางนิยามตัวชี้วัด
- ตัวอย่างเรียก API
- สิ่งที่ทดสอบแล้ว และสิ่งที่ยังค้าง

ไม่ต้องอธิบายซ้ำในไฟล์นี้

## สถานะ commit
- **LabVenture:** branch `car-workflow` (commit ที่ตามหลัง `143eeaa`, ข้อความขึ้นต้น `feat(kpi)`)
- **BellBeast:** `C:\Users\peera\OneDrive\Desktop\BellBeast\BellBeast`, branch `Crystal`
- ยังไม่ push ทั้งสอง repo ให้ push เมื่อผู้ใช้สั่งเท่านั้น
- ดูไฟล์ที่เปลี่ยนด้วย `git show --stat HEAD` ในแต่ละ repo

## แผนที่ไฟล์ (ย่อ)

**LabVenture**
- `server/services/kpi/`
  - `schema.js` — DDL, trigger, migration
  - `events.js` — `logCarStep`, `logNotification`, `stampRecordLog`
  - `facts.js` — episodes, car facts, slot facts
  - `definitions.js`, `metrics.js` — ตัวชี้วัด 11 ตัว และ `summarize`
  - `baseline.js` — นำเข้า DailyLab / CSV CAR กระดาษ / ค่ากรอกเอง
  - `index.js` — `runKpi`, scheduler
  - `config.js`
- `server/routes/kpi.js` → `/api/kpi/*`
- `client/src/pages/CARLog.jsx` — component `ChaseLog` (ปุ่ม "+ บันทึกการตามงาน" ในแผง CAR)

**BellBeast**
- `BellBeast/Pages/KpiQuery.cshtml(.cs)`
- `BellBeast/wwwroot/js/kpiquery.js`
- `_Layout.cshtml`, `Program.cs` — เพิ่ม `AllowAnonymousToPage("/KpiQuery")`

## กติกาใหม่ที่ต้องรักษา (มีใน CLAUDE.md แล้ว)
- ลบ CAR เป็น soft delete ทุก query ที่ list `car_log` ต้องมี `deleted_at IS NULL`
- เปลี่ยนสถานะ CAR ผ่าน `logCarStep()` เท่านั้น ห้าม `INSERT INTO car_steps` ตรงๆ
- trigger ใช้ `WHERE NOT EXISTS` ไม่ใช้ `OR IGNORE` เพราะ `INSERT OR REPLACE` ของ statement ภายนอกจะทับ (D-02 ใน log)

## ยังไม่ได้ verify
- ยังไม่ได้รันกับ LabVenture (:8889) และ BellBeast (:443) ตัวจริง ทดสอบแค่ harness กับสำเนา DB ใน `%TEMP%\claude\kpitest`
- ตัว deploy จริงรันจาก `Fullscale_V2` ซึ่งไม่ได้แตะ
- ยังไม่ได้ดูปุ่ม ChaseLog ในแผง CAR บนจอจริง ผ่านแค่ `vite build`

## งานถัดไปที่เป็นไปได้ (ผู้ใช้ยังไม่ได้สั่ง)
1. รันของจริงแล้วเปิด `/KpiQuery` ตรวจว่า proxy `/labventure/api/kpi/*` ทำงาน (job KPI รันครั้งแรก 30 วินาทีหลังสตาร์ต)
2. UI นำเข้า baseline (ตอนนี้มีแค่ API `POST /api/kpi/baseline/{dailylab,cars,metric}`) และ UI ผูก CAR↔episode ด้วยมือ (`POST/DELETE /api/kpi/episodes/link`)
   - D-11: CAR จากหน้า CAR มักไม่มี `configparam_id` ทำให้ % red-with-CAR ต่ำ
3. ack จากจอ เพื่อวัด "1.5 นาที" ตาม proposal (ยังไม่มี event ให้วัด)
4. on-time % ยังไม่ครอบคลุม node ของ Operator

**สิ่งที่ผู้ใช้ต้องตั้งเอง** (`server/config/app_settings.json` → `kpi`)
- `start_date` — วันได้มติ
- `labor_rate_thb_per_hour` — เว้น null ไว้โดยเจตนา ห้ามใส่ตัวเลขสมมติ

## ข้อควรระวัง
- D-29: ตีความ "หน้าสืบค้น" ว่าเป็นหน้าสืบค้นตัวชี้วัดของ proposal นี้ ถ้าผู้ใช้หมายถึงอย่างอื่นให้ถามก่อน
- เครื่อง deploy ตั้งปฏิทิน พ.ศ. ฝั่ง C# ใช้ `CultureInfo.InvariantCulture` ฝั่ง JS ใช้ `toISOString` เสมอ
- ถ้าเครื่อง deploy ขาดข้อมูล ให้เติมข้อมูลผ่าน browser ไม่ใช่แก้โค้ด (memory `feedback_data_fix_not_code.md`)
- harness ทดสอบเก่าใน `%TEMP%\claude\kpitest` ใช้พอร์ต 8897/8898 ปิดหมดแล้ว ปิด LINE env ไว้กันส่งจริง

## Suggested skills
- `run` — เปิด LabVenture/BellBeast ตัวจริงเพื่อ verify ข้อ 1
- `code-review` (medium) — รีวิว commit `feat(kpi)` ก่อน merge เข้า master
- `dataviz` — ถ้าแก้กราฟแนวโน้มหรือ tile ใน `kpiquery.js`
- `frontend-design` — ถ้าทำ UI นำเข้า baseline / ผูก CAR
- `grill-me` — ถ้าผู้ใช้อยากทบทวนนิยามตัวชี้วัดก่อนเสนอ ผอ.ฝ่าย
