# Handoff 25 พ.ย. 2569 — LabVenture ใช้ AquaDAT 1 + 2 พร้อมกัน (branch `Ruby`)

> ต่อจาก [handoff2411.md](handoff2411.md) (โค้ด AquaDAT 2.0 ตาม SOP, WAF, รายงานประจำวัน) และ [Handoff_Ruby.md](Handoff_Ruby.md)
> **งานทั้งหมดของ session นี้ยังไม่ commit** (working tree บน `Ruby` เปลี่ยนไป 38 รายการ รวม handoff นี้ — ดูด้วย `git status` / `git diff`)
> **อัปเดต 26 พ.ย. 2569:** ผู้ใช้ตัดสินงานค้างข้อ 4 แล้ว (ดู §1.1) — ไม่มีการแก้โค้ด แก้แค่ note ใน `server/config/aquadat_configs.json`, `CLAUDE.md`, เอกสารนี้ · ข้อ 1–3 (ตรวจ deploy / WAF / ทดสอบจริง) ยังไม่ได้ทำ
> สรุปกลไกสั้น ๆ อยู่ใน `CLAUDE.md` หัวข้อ "AquaDAT 1 + 2 together" แล้ว — เอกสารนี้เน้นการตัดสินใจ หลักฐานจากระบบจริง สถานะ deploy และงานค้าง

---

## 0. TL;DR

| เรื่อง | สถานะ |
|---|---|
| Login 2 กล่อง (AquaDAT 1 / 2) + ปุ่ม "เข้าสู่ระบบ" | ✅ ทำแล้ว ลองใน browser กับ mock แล้ว |
| ปุ่ม persona ใต้ "LabVenture" + URL `?aq=1\|2` | ✅ |
| บันทึก 1 ครั้ง → ยิงทุกระบบที่ login, คิวแยก `aquadat_queue.target` | ✅ |
| OP บันทึก (`/op-record`) อ่านตามโหมด (`v2_pattern_ids`) | ✅ mapping มาจากการ track aquadat2 จริง |
| Sci บันทึก (`/record`) Sync + แสดงค่าตามโหมด (`aquadat2_records`) | ✅ |
| ทดสอบ | unit 20/20 (`npm run test:aq2`), E2E 41/41 (`npm run e2e:aq2`) — **mock ทั้งหมด** ยังไม่เคยดึงจริงผ่าน LabVenture |
| Deploy `Fullscale_V3` | ✅ copy ครบ 3 รอบ · **ตอนเขียน handoff: port 8889 ไม่ได้รัน** (ผู้ใช้กำลัง restart ผ่าน `start.bat`) → ต้องตรวจหลัง start |
| WAF บล็อก Node → `aquadat2.mwa.co.th/apibackend/*` | ⛔ ยังไม่ได้เช็คใหม่ (สถานะเดิมจาก 24 พ.ย.) |
| commit / push / PR | ⏸ ยังไม่ทำ |
| อ่าน v2 ด้วย patternID | ⚠ **ผู้ใช้ยืนยัน (26 พ.ย.) ว่าเป็นวิธีผิด** ใช้ชั่วคราว — รอ API doc จาก feb |

---

## 1. การตัดสินใจ (ผู้ใช้ไม่ได้ตอบ → ใช้ค่าที่ผมเสนอ ยังเปลี่ยนได้)

1. ตัวตน (ชื่อ/role/whitelist/CAR) = token v1 ก่อน ไม่มีค่อย v2 (`services/actor.js` `identityOf`)
2. ส่งได้บางระบบ = สำเร็จ + เตือน + ระบบที่ล้มเข้าคิวของตัวเอง
3. เขียนหมายเหตุ = ลง v1 เท่านั้น (SOP v2 ไม่มี endpoint) แม้ persona = v2; login แค่ v2 → 409
4. offline bypass (v1) → ไม่ยิง แต่เข้าคิว v1 เหมือนพฤติกรรมเดิม
5. GraphQL-only paths (`aquadatHistory.js` ของ stream รายงานประจำวัน, operator `aquadat-read` / `graphql-proxy`, `aquadatProcess /fetch`) = v1 เท่านั้น; persona v2 จะไม่แสดง v1 ปน (รายงานประจำวันใต้ v2 ใช้ readData REST แทน)
6. `node_records` = ข้อมูลหลักของ LabVenture (รายงาน/Excel/CAR) — Sync v2 **ไม่เขียนทับ** ไปลง `aquadat2_records` แทน
7. ปุ่ม persona ล้าง cache ด้วย `resetQueries` (ยกเว้น `me`) — ยังไม่ได้ทำ persona-in-queryKey ทั้งแอป (ทำแค่ Record `node-values` และ OpRecord history)

### 1.1 ผู้ใช้ตัดสิน 26 พ.ย. 2569

1. **cfg 4334 อยู่ RW** → `RW.TSS` = 4334 ถูกต้อง ไม่แก้ mapping (ข้อสงสัยใน §2 ปิดแล้ว; v2 แค่วาง cfg นี้ไว้ใน pattern ยอดคลอรีน CHEM1 346/113)
2. **cfg แยกจากเวลาที่ต้องบันทึก** — หน้าที่ LabVenture คือยิงข้อมูลให้ถูก cfg โดย **ยึดเวลา (slot) ของ AquaDAT 1 เป็นหลัก**
   - ฝั่งเขียนทำตามหลักนี้อยู่แล้ว: `aqWrite.writeAll` → `aquadat2.writeData` → `PTransJsonUpdate` ด้วย `configparam_id` + `time` (จาก slot ของ v1) ไม่อ้าง pattern
   - ดังนั้น cfg ที่ไม่พบใน pattern ใดของ v2 (894–899, 1051, 1060, 4345) และ `RWS1|Temperature` **ยังยิงเข้า v2 ตาม cfg ตามปกติ** — ยังไม่เคยยืนยันกับ v2 จริงว่ารับ cfg ที่ไม่อยู่ใน pattern (ตรวจตอนทดสอบจริงข้อ 3)
3. **การเรียกข้อมูลด้วย patternID = วิธีที่ผิด** — รอ API doc จาก feb แล้วเปลี่ยนเป็นอ่านตาม cfg
   - จุดที่ต้องเปลี่ยนเมื่อได้ doc: `aquadat2.readPatternsHistory` / `readData` (`services/aquadat2.js`), `readV2AsCsvShape` + `syncV2` (`routes/aquadatProcess.js`), `fetchAquadatHistory` v2 (`routes/operator.js`), `v2_pattern_ids` (`config/aquadat_patterns.json`), `v2.pattern_ids` (`config/aquadat_configs.json`)
   - ระหว่างรอ: **อย่าขยายวิธี pattern** (เช่นสแกนทั้งโรงงานหา cfg) · ตอนอ่านด้วย pattern ค่าที่ได้ใช้เวลาตามตารางของ v2 — เมื่อเปลี่ยนวิธีแล้วต้องจัดเข้า slot ของ v1 (daily ใช้ `isAcceptedDailyTime` / `fixedTime` ของ v1)

---

## 2. หลักฐานจาก aquadat2 จริง (track ผ่าน browser pane, อ่านอย่างเดียว, เว้น 1.2 s/call)

- token อยู่ที่ `localStorage.authToken` ของ `https://aquadat2.mwa.co.th` (ไม่ใช่ sessionStorage แล้ว)
- หน้า UI ของ v2: `/cds/cds01` (เคมี), `/rws/rws01`, `/cfs/cws01`, `/tds/tps01`, `/aqw/qws01` ฯลฯ → เรียก `PTransRemPatternList` แล้ว `PTransGetNestedheadersPattern` ทีละ pattern
- stationId โรงงาน 2: RWS1=13, RWS2=14, CHEM1=15, CHEM2=62, CWS1=16, CWS2=63, FWS1=17, FWS2=64, TPS=18, DPS=19, QWS=20, CTS=21 (เก็บใน `aquadat_patterns.json` → `v2.station_ids`)
- **เลข pattern ชุดเดียวกับ v1** แต่ config v1 ชี้ pattern "(Formula)" 8 ตัว: 348→20, 349→24, 350→6, 367→354, 351→7, 323→8, 366→355, 352→9
  - ค่าที่ซ้อนกันเท่ากันทุกช่อง; Formula มีช่อง `=...` แทนค่าคำนวณ; pattern ปกติของ PACl/สารส้ม CHEM2/คลอรีน CHEM2 **ไม่มี cfg 1,2 / 39,40** (flow) ที่หน้า CHEM ใช้ → v2 อ่าน `[ปกติ, Formula]` ค่าแรกชนะ
- coverage OP: 44/45 topic ครบ; `RWS1|Temperature` (cfg 6376,6385,6394,6403,6412) ไม่อยู่ใน pattern ใดของ RWS1 ทั้ง v1/v2 → ปัญหา `operator_nodes.json` เดิม
- QWS (stationId 20) มี 8 pattern: 549, 551, 556, 557, 558, 559, 560, 561 — **6 ตัว transType ว่าง** (มีแค่ 556/561 = "QWS") → แก้ `selectPatterns` ให้รับประเภทของสถานี
- coverage Sci (176 cfg ใน `aquadat_configs.json`): 166 พบใน QWS; สแกนทั้งโรงงาน (68 pattern) แล้ว **ไม่พบใน v2**: 894–899 (Incoming ท่าม่วง/บางเลน), 1051/1060 (TW1/TW2 Langelier), 4345 (TW1.Temp)
- ⚠ `RW.TSS` map ไว้ที่ cfg 4334 ซึ่งใน v2 อยู่ใน pattern ยอดคลอรีน CHEM1 (346/113) — น่าจะผิด; pattern 560 "TSS" มี 2 cfg ที่ไม่ได้ใช้ → ✅ **ผู้ใช้ยืนยัน 26 พ.ย.: 4334 อยู่ RW ถูกต้อง** (§1.1)

---

## 3. Deploy → `C:\Users\peera\OneDrive\Desktop\Fullscale_V3\DEPLOY_LabVenture`

- deploy = `car-workflow@9fce6fd` (18 พ.ย.) + งาน Ruby — **ห้าม copy ทับทั้งไฟล์** (CAR/KPI/LINE/EHR/testMode/`getServiceToken` จะหาย)
- deploy ยังไม่มีงาน `car-workflow` หลัง 18 พ.ย. (`153f6e0` dropdown ผู้บันทึกออฟไลน์, `/api/mgmt-upload`) — มีมาก่อน session นี้
- วิธีที่ใช้ (สคริปต์อยู่ใน scratchpad session เก่า อาจถูกล้าง — สร้างใหม่ตามนี้):
  - ไฟล์ที่ 9fce6fd == HEAD หรือมีแค่ใน Ruby → copy ตรง (แปลง LF→CRLF)
  - ไฟล์ที่ car-workflow แก้ด้วย → `prev = merge-file(ours=deploy, base=9fce6fd, theirs=HEAD)` แล้ว `final = merge-file(ours=deploy, base=prev, theirs=working)` = ใส่เฉพาะ diff รอบนั้น (กัน conflict ซ้ำ)
  - client: `git archive 9fce6fd client server/shared` → 3-way กับไฟล์ client ที่แก้ (base HEAD) → junction `node_modules` → `vite build` → `robocopy /MIR` ไป `client/dist`
- backup ต่อรอบ: `Fullscale_V3\_backup\labventure_before_dual_aquadat_20261125_193029`, `..._201639`, `labventure_before_sci_v2_20261125_204335`, `labventure_before_sci_records_20261125_205414`
- ตรวจแล้วในโฟลเดอร์ deploy (รอบสุดท้าย): unit 20/20, E2E 41/41, smoke บน DB สำเนา port 3996 (`/api/health/db`, `/api/kpi/definitions`, `/api/auth/status` 200)
- **restart:** server รันด้วยสิทธิ์ Administrator (`start.bat` → cmd → node) — Claude หยุด process ไม่ได้ (Access denied) ผู้ใช้ต้อง restart เอง · **ห้ามใช้ `stop.bat`** (ฆ่า node ทุกตัวรวม mcp-uroboros)
- ไม่แตะ: `.env`, `labventure.db`, config อื่นนอกจาก `aquadat_patterns.json` / `aquadat_configs.json`
- migration ที่จะรันเองตอน start: `aquadat_queue.target`, ตาราง `aquadat2_snapshots`, `aquadat2_records`

---

## 4. งานค้าง (เรียงตามความสำคัญ)

1. **ตรวจหลัง restart** — port 8889 ขึ้น, start time ใหม่กว่าไฟล์ (≥ 20:54 25 พ.ย.), `GET /api/auth/status` 200, หน้า login 2 กล่อง, ตาราง `aquadat2_records` ถูกสร้าง
2. **WAF** — เช็คด้วย 1 call ไม่ใช้ token จาก Node: 401 = ผ่าน, 403 `{supportID}` = ยังบล็อก (supportID ใน handoff2411.md)
3. **ทดสอบจริง** (ต้องอยู่ในเน็ต MWA + WAF ผ่าน): login 2 กล่อง → OP บันทึก CHEM2 `?aq=2` → Sci Sync โหมด v2 → บันทึก 1 ช่องที่แก้คืนได้ (ผู้ใช้เลือก) แล้วตรวจทั้ง 2 ระบบ
4. ~~ผู้ใช้ตัดสิน~~ **ตัดสินแล้ว 26 พ.ย.:**
   - 4334 = `RW.TSS` ถูกต้อง (cfg อยู่ RW; v2 แค่วางไว้ใน pattern CHEM1) — ไม่แก้ mapping
   - **หลัก: cfg แยกจากเวลาที่ต้องบันทึก** — หน้าที่เราคือยิงให้ถูก cfg โดยยึดเวลา (slot) ตาม AquaDAT 1 เป็นหลัก · ฝั่งเขียน (`aqWrite` → `PTransJsonUpdate` ด้วย `configparam_id` + `time`) ทำตามหลักนี้อยู่แล้ว ไม่ขึ้นกับ pattern → cfg 894–899, 1051, 1060, 4345, `RWS1|Temperature` ยังยิงเข้า v2 ตาม cfg ได้ตามปกติ
   - **การอ่านด้วย patternID (`readPatternsHistory`, `v2_pattern_ids`, `aquadat_configs.json v2.pattern_ids`) = วิธีผิด ใช้ชั่วคราว** — รอ API doc จาก feb แล้วเปลี่ยนเป็นอ่านตาม cfg; อย่าลงแรงขยายวิธี pattern (เช่นสแกนทั้งโรงงานหา cfg)
5. progress dots (`/api/progress/nodes-today`) ยังนับจาก `node_records` ไม่แยกโหมด
6. commit บน `Ruby` → merge `car-workflow` เข้า `Ruby` (ไฟล์ `write.js`/`db.js`/`aquadat.js`/`index.js`/`car.js` ชนกัน) → PR เข้า master
7. ค้างจาก handoff2411: throttle/cache/circuit breaker ใน `aquadat2.js`, map `fileDataList`, endpoint เขียนหมายเหตุ v2
8. **เมื่อได้ API doc จาก feb** → เปลี่ยนการอ่าน v2 จาก patternID เป็นตาม cfg + จัดเข้า slot ของ v1 (รายการไฟล์ใน §1.1 ข้อ 3)

---

## 5. สภาพแวดล้อม ณ ปิด session

- `.claude/launch.json` (gitignored) มี config ใหม่: **"LabVenture mock AQ1+AQ2 3997"** (E2E ใน HOLD mode — server จริง + mock AquaDAT 1/2, ไม่ยิงออก production) + **"LabVenture Client (mock 5175)"** — ใช้ลองหน้าเว็บ; ค่า login ทดสอบอยู่ใน `server/scripts/e2e_aquadat2_test.js`
- Browser pane: แท็บ `aquadat2.mwa.co.th` ผู้ใช้ login ค้าง — ข้อมูล track อยู่ใน `sessionStorage` ของแท็บนั้น (`lv_pat_job` = pattern ทุกสถานี, `lv_cov`, `lv_qws`, `lv_miss`) หายเมื่อปิดแท็บ
- untracked ของผู้ใช้ `server/config/mgmt_upload.json` — ไม่ได้แตะ
- หน่วยความจำ: เครื่อง deploy ปฏิทิน พ.ศ. (ใช้ ISO / `ceDate`), ตอบเป็นภาษาไทย

---

## 6. Suggested skills (session ถัดไป)

- **`anthropic-skills:built-in-browser`** — ก่อนใช้ browser pane (track aquadat2 ต่อ / ตรวจหน้า LabVenture ที่ deploy)
- **`run`** — รัน LabVenture + mock เพื่อลอง flow login 2 กล่อง / persona
- **`code-review`** (level `medium`) — review working tree ก่อน commit (งานใหญ่ 36 ไฟล์ ยังไม่มีใคร review)
- **`handoff:handoff`** — สรุปอีกครั้งหลังทดสอบกับระบบจริงหรือหลัง merge `car-workflow`
