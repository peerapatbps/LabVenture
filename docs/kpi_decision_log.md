# KPI / Outcome — บันทึกการทำงานและการตัดสินใจ

ที่มา: `รวมร่าง\OPA\CAR_Lean_Proposal.pptx` (สไลด์ 2, 13): วัด Outcome 3 ตัว ได้แก่ ① % ค่าหลุดเกณฑ์ที่ลามเป็นสีแดง ↓ ② เวลาจากค่าหลุดเกณฑ์ถึงปิด CAR ↓ ③ % บันทึกผลตรงเวลา ↑
นอกจากนี้มี Outcome ที่ต้องพิสูจน์ (ภาระการตามงาน ครั้ง/ปี และบาท/ปี, ปัญหาที่ถูกแก้ก่อนกลายเป็นสีแดง) และ Output (CAR อยู่ในระบบ, ทุกจอใช้เกณฑ์ชุดเดียว, ข้อมูลพร้อมทำสถิติ)

ทำเมื่อ 17 พ.ย. 2569 บน branch `car-workflow` (LabVenture) และ BellBeast (ยังไม่ commit ทั้งสองที่)

---

## โครงสร้าง: 3 ชั้น

```
L1 Event (append-only)            L2 Fact (สร้างใหม่ได้เสมอ)          L3 Metric (snapshot)
car_steps (+actor, at_th)    ─┐   kpi_exceedance_episodes        ─┐   kpi_metric_definitions
car_log (soft delete)         ├─▶ kpi_car_facts                   ├─▶ kpi_metric_values
record_first_seen             │   kpi_slot_expectations          ─┘   kpi_runs (ประวัติการคำนวณ)
node_record_log               │   kpi_episode_car_links (ผูกด้วยมือ)
notification_log             ─┘   kpi_baseline_records / kpi_baseline_cars (ข้อมูลก่อนใช้ระบบ)
scenario_periods (มีอยู่แล้ว)
```

| ไฟล์ | หน้าที่ |
|---|---|
| `server/services/kpi/schema.js` | DDL ทั้งหมด + trigger (เรียกจาก `initDb()`) |
| `server/services/kpi/events.js` | helper ชั้น L1: `logCarStep`, `logNotification`, `stampRecordLog`, `markSyncedFirstSeen` |
| `server/services/kpi/facts.js` | สร้าง L2: episode / CAR / รอบบันทึก |
| `server/services/kpi/definitions.js` | นิยามตัวชี้วัด 11 ตัว |
| `server/services/kpi/metrics.js` | คำนวณ L3 + `summarize()` สำหรับช่วงใดก็ได้ |
| `server/services/kpi/baseline.js` | นำเข้า baseline (DailyLab Excel, ทะเบียน CAR กระดาษ, ค่าที่กรอกเอง) |
| `server/services/kpi/index.js` | job คำนวณ (ตอนเปิด server และทุก 60 นาที) |
| `server/routes/kpi.js` | `/api/kpi/*` |
| BellBeast `Pages/KpiQuery.cshtml`, `wwwroot/js/kpiquery.js` | หน้าสืบค้น ข้างแท็บ DailyReport |

---

## สิ่งที่ทำ (ตาม phase)

### Phase 0 — แก้ช่องโหว่ข้อมูล (L1)
1. **car_steps**: เพิ่มคอลัมน์ `from_status`, `to_status`, `actor`, `at_th` ทุกจุดที่เปลี่ยนสถานะ (ออกใบ, ตอบ, อนุมัติ, ส่งต่อ, ปลดล็อก, ย้อนขั้น, แก้ส่วนที่ 1, ลบ) เปลี่ยนมาบันทึกผ่าน `logCarStep()` เดียวกัน ตอนออก CAR ก็เพิ่มแถว `10` ด้วย (เดิมไม่มี)
2. **ลบ CAR = soft delete**: ตั้ง `deleted_at/by/reason` แล้วย้าย `car_number` ไปไว้ที่ `deleted_car_number` ทุก query ของหน้า CAR, ทะเบียน สบค-09, analytics, chem-lab และ event-class กรอง `deleted_at IS NULL` แล้ว ข้อความใน dialog เปลี่ยนจาก "ลบถาวร" เป็น "ลบ"
3. **record_first_seen + node_record_log**: ใช้ trigger บน `node_records` และ `aquadat_snapshots` เพื่อจดเวลาแรกที่ระบบเห็นค่า และประวัติทุกครั้งที่ค่าเปลี่ยน `/api/write/nodes` ใส่ชื่อผู้บันทึกในแถว log ให้ ส่วน `/api/aquadat/sync` ติดป้ายแหล่งที่มาเป็น aquadat
4. **notification_log**: `pushCarMessage()` จดทุกการส่ง (auto/resend, สำเร็จ/ล้มเหลว/ไม่ได้ตั้งค่า) และเพิ่ม `POST /api/kpi/chase` ไว้บันทึกการตามงานนอกระบบ ในแผง CAR มีปุ่ม "+ บันทึกการตามงาน" (เลือกช่องทาง, ระบุนาที, หมายเหตุ) พร้อมรายการการตามงานที่ผ่านมา
5. `car_log.source`: แยกใบที่ออกจากหน้า CAR (`system`) กับที่ alarmWatcher ออกอัตโนมัติ (`event`)

### Phase 1 — Fact (L2)
- `kpi_exceedance_episodes`: 1 แถวต่อ 1 เหตุการณ์หลุดเกณฑ์ ใช้กติกาเดียวกับสีบนจอ ทดสอบแล้วผลตรงกับ `breachMarks` 100% (ข้อมูล baseline 20,012 ค่า: first 338 = episode 338, repeat 1,218 = 1,218)
- `kpi_car_facts`: เวลาของแต่ละขั้นแปลงเป็นเวลาไทยแล้ว พร้อม lead time, ความช้าของการตอบ, เกินกำหนดหรือไม่, จำนวนครั้งที่ส่งต่อ/ย้อนขั้น/ส่งซ้ำ/ตามงาน
- `kpi_slot_expectations`: 1 แถวต่อ 1 รอบที่ต้องบันทึก สถานะเป็น on_time / late / missing / unknown / pending

### Phase 2 — Metric (L3) + baseline
- ตัวชี้วัด 11 ตัว (ดูตารางด้านล่าง) คำนวณรายวัน รายเดือน และรายปีงบ แยกตามมิติ all / node / prefix
- นำเข้า baseline ได้ 3 แบบ: ไฟล์ DailyLab (`POST /api/kpi/baseline/dailylab`), ทะเบียน CAR กระดาษเป็น CSV/JSON (`POST /api/kpi/baseline/cars`), และค่าที่กรอกเอง (`POST /api/kpi/baseline/metric`)
- ค่าตั้งอยู่ใน `config/app_settings.json` → `kpi` (hot-reload)

### Phase 3 — หน้าสืบค้น (BellBeast)
- `/KpiQuery` ในแถบเมนูอยู่ถัดจาก DailyReport เปิดดูได้โดยไม่ต้อง login (เหมือน DailyReport) ข้อมูลมาจาก `/labventure/api/kpi/*`
- มีการ์ด Outcome หลัก 3 ตัว, Outcome ที่ต้องพิสูจน์ 3 ตัว และ Output 5 ตัว แต่ละการ์ดเทียบกับ baseline และบอกว่า ▲/▼ ดีขึ้นหรือแย่ลงเป็นข้อความด้วย (ไม่ใช้สีอย่างเดียว)
- กราฟแนวโน้มของตัวชี้วัดที่คลิก (รายวัน/รายเดือน/รายปีงบ) มีเส้นประ baseline และ tooltip
- แท็บ: เหตุการณ์หลุดเกณฑ์ / CAR (ลิงก์ไปเปิดใบใน LabVenture) / บันทึกตรงเวลา (สรุปต่อสถานีและรายการที่ช้าหรือขาด) / นิยาม + ปุ่มคำนวณใหม่ (Admin)

---

## การตัดสินใจ (D-xx)

| # | เรื่อง | ทางเลือก | เลือก | เหตุผล |
|---|---|---|---|---|
| D-01 | จะเก็บตาราง KPI ไว้ที่ไหน | DB แยก (`kpi.db`) / `labventure.db` | `labventure.db` + prefix `kpi_` | fact ต้อง join กับ car_log และ node_records บ่อย ถ้าแยก DB จะ join ไม่ได้ ส่วน dbHealth ซ่อมตารางที่หายด้วย initDb อยู่แล้ว |
| D-02 | จดเวลาแรกที่เห็นค่าอย่างไร | แก้ทุกจุดที่เขียน node_records (3 route + script) / trigger | **trigger** | ครอบทุกจุดที่เขียนรวมถึงจุดในอนาคต จึงไม่มีทางลืม ⚠ conflict policy ของคำสั่งภายนอก (`INSERT OR REPLACE`) ทับ `OR IGNORE` ใน trigger (พบตอนทดสอบ: ค่าแรกถูกทับ) จึงเปลี่ยนไปใช้ `WHERE NOT EXISTS` และสร้าง trigger ใหม่ทุกครั้งที่เปิด server |
| D-03 | ค่าที่มีอยู่ก่อนเริ่มวัด | ใช้ `recorded_at` เดิม / ติดป้าย `backfill` | `backfill` → สถานะ unknown ไม่นับในตัวชี้วัด ③ | `recorded_at` เดิมอาจถูกเขียนทับไปแล้วจากการแก้ค่า ถ้าใช้จะได้ตัวเลขที่ผิด |
| D-04 | เวลาใน DB มี 3 รูปแบบ | แก้คอลัมน์เดิมให้เป็นเวลาไทย / แปลงตอนสร้าง fact | **แปลงตอนสร้าง fact** (`config.toMs`) | `issued_at` และ `updated_at` เป็น UTC จาก `datetime('now')` และหน้า CAR อ่านแบบนั้นอยู่ (`+ 'Z'`) ถ้าแก้คอลัมน์เดิมหน้าเดิมจะพัง จึงใช้กติกา: `'YYYY-MM-DD HH:MM:SS'` = UTC, `'YYYY-MM-DDTHH:MM'` ไม่มี offset = เวลาไทย (record_datetime), มี offset = ตามที่ระบุ คอลัมน์ใหม่ทั้งหมดใช้ `nowTH()` |
| D-05 | car_steps เพิ่มผู้ทำ | เปลี่ยน `updated_at` เป็นเวลาไทย / เพิ่ม `at_th` | **เพิ่มคอลัมน์** (เขียน `updated_by` ด้วย) | ไม่กระทบโค้ดที่อ่าน `updated_at` อยู่ |
| D-06 | ลบ CAR | ลบจริง / soft delete คงเลขไว้ / soft delete คืนเลข | **soft delete + คืนเลข** (`deleted_car_number`) | ตัวหารของตัวชี้วัดไม่หาย และเลขใบออกใหม่ได้เหมือนพฤติกรรมเดิม (ข้อกำหนด "ไม่ซ้ำ ไม่ข้าม") |
| D-07 | นิยาม "เกินซ้ำ" (สีแดง) | ภายใน N ชม. / ตัวอย่างถัดไป | **ตัวอย่างถัดไปที่เป็นตัวเลข** (เหมือน `breachMarks`) | ตัวเลข KPI ต้องตรงกับสีที่คนเห็นบนจอ Record/Dashboard และสีในไฟล์ DailyLab ค่าที่ไม่ใช่ตัวเลขข้ามไป ส่วนรอบที่ไม่มีเกณฑ์ถือว่าจบ episode |
| D-08 | เกณฑ์เปลี่ยนกลาง episode | ตัด episode ใหม่ / นับต่อ | **นับต่อ** + ธง `scenario_changed` | ตรงกับกติกาสีบนจอ และยังกรองดูทีหลังได้ |
| D-09 | เกณฑ์ ณ เวลา | `scenarioHistory.makeResolver` (query ทุกแถว) / resolver ใหม่ที่โหลดช่วงทั้งหมดครั้งเดียวแล้ว binary search | **resolver ใหม่** ใน facts.js | ข้อมูล 1 ปีมีราว 5 แสนค่า ถ้า query ทุกแถวจะช้ามาก วิธีนี้ให้ผลเท่ากัน (ตรวจแล้วตรงกับ breachMarks) |
| D-10 | ช่วงข้อมูลก่อนมี `scenario_periods` | ไม่คิด / ใช้ช่วงแรกสุด | **ใช้ช่วงแรกสุด** (เหมือน `periodAt`) | baseline จากไฟล์เก่าจะได้มีเกณฑ์ให้เทียบ ช่วงที่ย้ายมาจาก log เดิมมี `source='migrated'` |
| D-11 | จับคู่ episode ↔ CAR | ให้คนผูกทั้งหมด / อัตโนมัติ + แก้ด้วยมือ | **อัตโนมัติ + ผูกด้วยมือได้** (`kpi_episode_car_links` คงอยู่ข้ามการคำนวณใหม่) | อัตโนมัติจับคู่เมื่อ `configparam_id` ตรงกันหรือ alarm ของ Event Class พารามิเตอร์เดียวกันออก CAR ภายใน −3 ชม. ถึง +48 ชม. ไม่จับคู่จากชื่อในข้อความ (เดาผิดง่าย) ⚠ CAR ที่ออกจากหน้า CAR ส่วนใหญ่ไม่มี configparam_id จึงต้องผูกด้วยมือผ่าน `POST /api/kpi/episodes/link` |
| D-12 | เวลาที่ "พบ" ของ CAR (ตัวชี้วัด ②) | record_datetime / first_breach_at | **ค่าที่เร็วกว่า** | ถ้าผูกกับ episode ได้จะใช้เวลาตัวอย่างแรกที่เกินจริง ถ้าไม่ได้ใช้ "วันที่-เวลาที่พบ" ในใบ |
| D-13 | ใบที่ตีกลับ (70) ในตัวชี้วัด ② | นับ / ไม่นับ | **ไม่นับ** ใน lead time แต่ยังนับใน "จำนวน CAR ที่ออก" | 70 = ต้องออกใบใหม่ ปัญหายังไม่ถูกปิด |
| D-14 | กำหนดเวลา "ตรงเวลา" | เวลารอบ / สิ้นสุดช่วงรอบ + grace | **สิ้นสุดช่วงรอบ (+1 ชม.) + 60 นาที** (ตั้งได้) | รอบ 13:00 = ช่วง 12:00–14:00 ตามกติกาเลขคี่ของแอป รายวันที่ไม่มีเวลา = สิ้นวัน + grace |
| D-15 | ค่าที่ระบบเห็นครั้งแรกจาก AquaDAT | นับ late ตามจริง / unknown ถ้าเห็นช้ากว่ากำหนดเกิน 24 ชม. | **unknown** (ตั้งได้: `aquadat_unknown_after_h`) | REST ของ AquaDAT ไม่มีเวลาที่บันทึกจริง การดึงย้อนหลังจะทำให้ดูเหมือนช้าทั้งที่อาจไม่ได้ช้า |
| D-16 | ขอบเขตของ "บันทึกตรงเวลา" | ทุกหน้าบันทึก / เฉพาะ `nodes.json` (นักวิทย์) | **nodes.json** ไม่รวม weekly, `skip_progress` และพารามิเตอร์ที่ไม่มีความถี่ | ใช้กติกาเดียวกับ dot progress ที่ทีมเห็นอยู่ ส่วน operator ใช้ `operator_nodes.json` และ flow คนละแบบ เพิ่มทีหลังได้ |
| D-17 | วันเริ่มนับรอบ | ทุกวันในช่วง / ตั้งแต่ `kpi.start_date` หรือวันแรกที่มีข้อมูล | **ตั้งแต่วันเริ่ม** | ถ้าไม่ตัด ทุกรอบก่อนเริ่มใช้ระบบจะกลายเป็น "ขาด" (พบตอนทดสอบ: % ข้อมูลครบตกจาก 46% เหลือ 5%) |
| D-18 | ภาระการตามงาน | นับเฉพาะ LINE ซ้ำ / LINE ซ้ำ + บันทึกเอง | **ทั้งสองแบบ** | การตามงานจริงส่วนใหญ่ (โทร/เดินไปตาม) เกิดนอกระบบ ถ้าไม่บันทึกจะวัดไม่ได้ ถ้าไม่ระบุนาที คิดครั้งละ 10 นาที (ตั้งได้) |
| D-19 | อัตราค่าแรง (บาท/ปี) | ใส่ตัวเลขสมมติ / เว้นไว้ | **เว้นไว้ (null)** ตัวชี้วัดบาทจะว่างจนกว่าจะตั้ง | ไม่อยากให้ตัวเลขสมมติไปอยู่ในรายงานผู้บริหาร |
| D-20 | baseline เก็บที่ไหน | ใส่ใน node_records/car_log / ตารางแยก | **ตารางแยก** (`kpi_baseline_*`) | ถ้าใส่ใน car_log ใบกระดาษจะไปโผล่ในหน้า CAR และทะเบียน ถ้าใส่ใน node_records ค่าเก่าจะไปปนกับ progress/Excel |
| D-21 | ช่วงของ baseline DailyLab | ทุกไฟล์ / ก่อน `start_date` | **ก่อน `start_date`** (ไม่ตั้ง = ถึงเมื่อวาน) | ไฟล์ DailyLab เดือนที่ระบบใช้แล้ว (parallel run) จะซ้อนกับข้อมูลจริง |
| D-22 | เก็บค่า metric | เก็บเฉพาะ % / ตัวตั้ง+ตัวหาร | **ตัวตั้ง+ตัวหาร** + `def_version` | รวมรายวันเป็นรายเดือนหรือรายปีได้ถูกต้อง และเมื่อเปลี่ยนนิยามก็คำนวณใหม่ได้โดยไม่ทับค่าเดิม |
| D-23 | การคำนวณ L3 | incremental / คำนวณใหม่ทั้งหมดทุกรอบ | **episode/รอบบันทึก = incremental 8 วัน, CAR + metric = ทั้งหมด** | episode และรอบบันทึกมีจำนวนมาก ส่วน CAR และ metric มีน้อย (ทดสอบแล้วใช้เวลาไม่ถึง 300 ms) ตอนเปิด server คำนวณเต็มช่วงหนึ่งครั้ง |
| D-24 | ตัวชี้วัดนับแบบ "ยิ่งมากยิ่งดี" (ปัญหาถูกแก้ก่อนลาม) | เทียบต่อปีแล้วบอกดี/แย่ / ไม่ตัดสิน | **ไม่ตัดสิน** (แสดงตัวเลขเฉย ๆ) | จำนวนนี้ขึ้นกับจำนวนเหตุการณ์ทั้งหมด ถ้าค่าหลุดเกณฑ์น้อยลงตัวเลขนี้ก็ลดตาม จึงอ่านว่า "แย่ลง" ไม่ได้ ใช้ ① เป็นตัวตัดสินแทน |
| D-25 | "CAR ทุกใบอยู่ในระบบ" วัดอย่างไร | นับใบในระบบ ÷ ใบกระดาษ / % เหตุการณ์สีแดงที่มี CAR | **% เหตุการณ์สีแดงที่มี CAR** | หลังมติจะไม่มีใบกระดาษให้เทียบ แต่เหตุการณ์สีแดงคือสิ่งที่ควรมี CAR และวัดได้ทุกวัน |
| D-26 | "เกณฑ์ชุดเดียวทุกจอ" วัดอย่างไร | วัดเวลาส่งถึงจอ (1.5 นาที) / ผล sync | **% การเปลี่ยนที่ sync สำเร็จ** (`scenario_periods.sync_result`) | ยังไม่มีการยืนยันรับจากจอ/IoT จึงวัดเวลาจริงไม่ได้ ถ้าจะวัด 1.5 นาทีต้องเพิ่ม ack จาก BellBeast/IoT ลง `notification_log` |
| D-27 | สิทธิ์ใช้ API | ต้อง login ทุก endpoint / GET เปิด | **GET เปิด, POST ต้อง login, คำนวณใหม่/นำเข้า/ผูก CAR = Admin** | หน้า BellBeast เปิดได้โดยไม่ต้อง login เหมือน DailyReport และตรงกับหลักความโปร่งใสในสไลด์ 9 |
| D-28 | หน้าสืบค้นอยู่ที่ไหน | หน้าใน LabVenture / หน้าใน BellBeast | **BellBeast `/KpiQuery`** ตามที่สั่ง (ข้างแท็บ DailyReport) | LabVenture มีแค่ API กับปุ่มบันทึกการตามงานในแผง CAR ไม่ได้ทำหน้า KPI ซ้ำ |
| D-29 | หน้าที่สั่งว่า "สืบค้น" สืบค้นอะไร | ข้อมูลแลปทั่วไป / ตัวชี้วัดตาม proposal | **ตัวชี้วัด + เหตุการณ์ + CAR + รอบบันทึก** | คำสั่งมาในงานเดียวกับแผนวัด output/outcome ⚠ ถ้าตั้งใจให้เป็นหน้าสืบค้นแบบอื่น แจ้งได้ |

---

## ตัวชี้วัด (def_version 1)

| tier | code | ทิศ | สูตร |
|---|---|---|---|
| outcome | `breach_escalation_pct` | ↓ | episode สีแดง ÷ episode ทั้งหมด (ตามวันที่เริ่ม, ไม่รวม is_test) |
| outcome | `breach_to_close_h` | ↓ | เฉลี่ย (ปิด − พบ) ชั่วโมง ของใบที่ปิด (60) ตามวันที่ปิด + median/p90 |
| outcome | `on_time_pct` | ↑ | ตรงเวลา ÷ (ตรงเวลา + ช้า + ขาด) |
| outcome_proof | `chase_count` | ↓ | LINE ซ้ำ + บันทึกการตามงาน |
| outcome_proof | `chase_cost_thb` | ↓ | นาทีที่ใช้ตามงาน × อัตราค่าแรง ÷ 60 |
| outcome_proof | `blue_contained_count` | ↑ | episode สีน้ำเงินที่กลับเข้าเกณฑ์ |
| output | `red_with_car_pct` | ↑ | episode สีแดงที่มี CAR ÷ episode สีแดง |
| output | `car_issued_count` | · | จำนวนใบที่ออก (ใช้ประกอบเท่านั้น) |
| output | `car_on_time_close_pct` | ↑ | ปิดทันวันครบกำหนด ÷ ใบที่ครบกำหนดแล้ว |
| output | `record_completeness_pct` | ↑ | รอบที่มีค่า ÷ รอบที่ครบกำหนด |
| output | `threshold_sync_ok_pct` | ↑ | การเปลี่ยนสถานการณ์ที่ sync สำเร็จ ÷ การเปลี่ยนที่มีผล sync |

เพิ่มตัวชี้วัดใหม่: เพิ่ม object ใน `definitions.js` และเพิ่ม emitter ใน `metrics.js` `EMITTERS` โดยไม่ต้องแก้ schema ถ้าเปลี่ยนสูตรของตัวเดิม ให้เพิ่ม `DEF_VERSION` ใน `config.js`

---

## วิธีใช้งาน

1. **วันที่ได้มติ**: ตั้ง `app_settings.json → kpi.start_date` เป็นวันเริ่มวัดผล
2. **นำเข้า baseline** (Admin, หลัง login LabVenture):
   ```
   POST /api/kpi/baseline/dailylab   {"dir": "C:\\...\\โฟลเดอร์ไฟล์ DailyLab"}    (ไม่ใส่ dir = paths.json excel_data_dir)
   POST /api/kpi/baseline/cars       {"csv": "car_number,subject,found_at,issued_at,closed_at,final_status,n_chase,note\n...", "replace": true}
   POST /api/kpi/baseline/metric     {"metric_code": "on_time_pct", "value": 72.5, "period_start": "2025-10-01", "note": "สุ่มตรวจ"}
   ```
   ค่าที่กรอกเองของตัวชี้วัดแบบนับ (เช่น `chase_count`) ให้กรอกเป็น **ค่าต่อปี**
3. **ตั้งอัตราค่าแรง**: `kpi.labor_rate_thb_per_hour` (ถ้าต้องการคิดเป็นบาท/ปี)
4. **ผูก CAR ที่จับคู่อัตโนมัติไม่ได้**: `POST /api/kpi/episodes/link {"episode_key": "...", "car_id": 12}`
5. **ดูผล**: BellBeast → KpiQuery

## ทดสอบแล้ว
- pipeline ครบ (DB สำเนา): trigger, episode, CAR fact (เวลา UTC→ไทยถูกต้อง: ออกใบ 12:16Z = 19:16 ตรงกับ record_datetime), slot, metric
- ทุก endpoint ผ่าน harness แยก (ไม่มี worker ไม่ส่ง LINE): ไม่ login → 401, chase, baseline CSV, baseline manual, DailyLab 4 ไฟล์ 20,012 ค่าใน 2 วินาที, soft delete → GET 404
- episode ตรงกับ `breachMarks` 100%
- `scripts/test_scenario_history.js` ผ่าน 12/12 (มี trigger แล้ว)
- client `vite build` ผ่าน, BellBeast `dotnet build` ผ่าน 0 error
- หน้า KpiQuery (markup + script จริง, API จริงบน DB สำเนา): ทุกแท็บโหลดได้, ไม่มี console error, ปุ่มคำนวณใหม่ตอนไม่ได้ login ขึ้นข้อความถูกต้อง, จอมือถือ 375px ไม่มี scroll แนวนอน

## ยังไม่ได้ทำ / ต้องตัดสินใจต่อ
- ยังไม่ได้รัน LabVenture จริงหรือ BellBeast ตัว deploy (ทดสอบผ่าน harness และ build เท่านั้น) และยังไม่ได้ดูปุ่ม "บันทึกการตามงาน" ในแผง CAR บนหน้าจอจริง
- ยังไม่มีหน้าสำหรับนำเข้า baseline หรือผูก CAR ด้วยมือ (ตอนนี้ใช้ผ่าน API)
- ยังวัดเวลาที่ทุกจอรับรู้เกณฑ์ใหม่ (ราว 1.5 นาที) ไม่ได้ ต้องให้ BellBeast/IoT ส่ง ack กลับมา (D-26)
- ฝั่ง operator (`operator_nodes.json`) ยังไม่อยู่ในตัวชี้วัด ③ (D-16)
