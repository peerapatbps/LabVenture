# Handoff 24 พ.ย. 2569 — LabVenture ↔ AquaDAT 2.0 (branch `Ruby`)

> session นี้: patch ฝั่ง AquaDAT 2.0 ตาม SOP → unit/E2E test → ทดสอบสดกับ PROD ผ่านหน้า LabVenture → เจอ WAF →
> ไล่ปัญหารายงานประจำวัน (debug-miss) → แก้ 2 บั๊ก → commit `4205c5b` → deploy ไป `Fullscale_V3`
> ต่อจาก [Handoff_Ruby.md](Handoff_Ruby.md) (commit `6e137b9`/`c811afa`) · patch notes ฉบับย่อ: [aquadat2_write_patch.md](aquadat2_write_patch.md)
> รายละเอียดโค้ดทั้งหมดอยู่ใน commit `4205c5b` (`git show 4205c5b`) — เอกสารนี้เน้น "สิ่งที่ไม่อยู่ใน diff": การตัดสินใจ หลักฐาน สถานะสด และงานค้าง

---

## 0. TL;DR สำหรับ session ถัดไป

| เรื่อง | สถานะ |
|---|---|
| โค้ด v2 (login ADFS / อ่าน / บันทึก / หมายเหตุ / refresh) | ✅ commit `4205c5b` บน `Ruby` · **ยังไม่ push, ยังไม่ PR, ยังไม่ merge master** |
| ทดสอบ | unit 18/18 (`npm run test:aq2`), E2E 20/20 (`npm run e2e:aq2`), สดกับ PROD (อ่านอย่างเดียว) ผ่าน |
| **WAF บล็อก client Node** | ⛔ `aquadat2.mwa.co.th/apibackend/*` จาก Node ได้ **403 `{"supportID": …}`** ตลอด (browser เครื่องเดียวกันผ่าน) → **v2 ใช้ใน production ไม่ได้จนกว่าผู้ดูแลจะปลด/whitelist** |
| รายงานประจำวัน | ✅ แก้ 2 บั๊ก (pattern DPS 258 ถูกข้าม · ยอดคงเหลือสารเคมีช้า 1 วัน) — พิสูจน์ด้วยข้อมูลจริง 22–23 พ.ย. |
| Deploy | ✅ copy/merge เข้า `Fullscale_V3\DEPLOY_LabVenture\server` (backup ไว้) · **deploy ยังไม่ได้ restart** (ตอน deploy ไม่ได้รันอยู่) · `.env` ของ deploy ยัง v1 |
| การบันทึกจริงลง PROD (PTransJsonUpdate) | ⏸ ยังไม่ยิงจาก LabVenture เลย — รอผู้ใช้เลือกช่องที่แก้คืนได้ |

---

## 1. อ้างอิง (อ่านก่อนทำต่อ)

- **SOP หลัก:** `C:\Users\peera\OneDrive\Desktop\Uroboros\Uroboros\Uroboros\handoff\Aquadat2\SOP_Aquadat2_Read_Write_Remark.docx` (+ `.pdf`)
  — endpoint/body/response ทั้งหมด, ข้อควรจำ (ตรวจ `success`, วันที่ ค.ศ., login ครั้งเดียว)
- handoff ฝั่ง Uroboros (ถอด API): `...\handoff\Aquadat2\01_login_flow.md` (ADFS 6 ขั้น), `06_read_findings.md` (ผลอ่านที่ไซต์)
- C# อ้างอิง: `Uroboros\Aquadat2LoginProbe.cs` (SAML), `Aquadat2TransReader.cs` (flatten grid)
- **field kit captures (ข้อมูลจริง ใช้เป็น fixture):** `...\handoff\Aquadat2\kit\results\20261124_080421_X\001_X_200.txt` (pattern 20 วันที่ 23),
  `20261124_091517_X\001_X_200.txt` (หมายเหตุ 62 รายการ) — test อ่านไฟล์พวกนี้ถ้ามี (ข้ามถ้าไม่มี; override path ด้วย `AQ2_KIT_RESULTS`)

---

## 2. สิ่งที่เปลี่ยนในโค้ด (commit `4205c5b`)

ดู diff เต็มด้วย `git show 4205c5b`. สรุปเหตุผลที่ไม่เห็นใน diff:

### 2.1 `server/services/aquadat2.js` (เขียนใหม่ทั้งไฟล์)
- **Login = ADFS SAML 6 ขั้น** (ไม่ใช่ plain `/api/Authen/Login` แบบ commit ก่อน — plain ไม่เคยยืนยันว่าใช้ได้; SOP ยืนยัน ADFS)
  - cookie jar ทำเองต่อ host (`redirect:'manual'`) · ต้องส่ง cookie `Saml2.<RelayState>` กลับตอน ACS · one-time token อยู่ใน **body** ของ ACS (ไม่ใช่ Location)
  - เติม `water.mwa\` ให้อัตโนมัติถ้าผู้ใช้พิมพ์แค่รหัส (`AQUADAT2_AD_DOMAIN`) · `AQUADAT2_LOGIN=plain` = ทางสำรอง
  - **ยิงครั้งเดียว ไม่ลองรหัสซ้ำ** (AD lockout)
- **Refresh token:** เมื่อ 401 หรือ `messageCode` 401/402/407 → `POST /api/Authen/verify-refresh-token` แล้ว retry 1 ครั้ง; เก็บ alias token เก่า→ใหม่ใน memory เพราะ cookie ของผู้ใช้ยังถือ token เก่า (session/alias หายเมื่อ restart server → ผู้ใช้ต้อง login ใหม่หลัง 12 ชม.)
- **readData:** `PMisStationList` → `PTransRemPatternList` → `PTransGetNestedheadersPattern` (pattern × วัน), cache สถานี/pattern 6 ชม., concurrency 3 (`AQUADAT2_READ_CONCURRENCY`), แปลง พ.ศ.→ค.ศ. ทุกวันที่ (`ceDate`), ตัด `className:"yesterday"`, ตัดซ้ำ (วัน,_id,_time) โดย **ตัวแรกชนะ**
- **การเลือก pattern (`selectPatterns`) — ต่างจาก SOP โดยตั้งใจ:** SOP บอก "isFormula == false" แต่ข้อมูลจริงพบ
  - (ก) `"<ชื่อ> (Formula)"` ที่มีคู่ปกติชื่อเดียวกัน เช่น 348↔20, 350↔6, 367↔354 → **ข้าม**
  - (ข) isFormula ที่ **ไม่มีคู่** เช่น **DPS 258 "1-FLOW, PRESSURE, POWER, SPEED (ทุก 1 ชั่วโมง)"** ถือค่าจริง 873/875/876/878 → **ต้องอ่าน**
  - เรียง pattern ปกติก่อน → ค่าจาก pattern ปกติชนะเมื่อซ้ำ
- **writeData:** `date = yyyy-MM-ddT00:00:00` (เดิมใส่เวลาช่อง → `T24:00:00` เป็น ISO ผิด), `trans_type` ตัวเล็ก, สำเร็จเมื่อ `success===true && data.statusCode==='C'`, 4xx แสดง `errors` (RFC 9110)
- **readRemarks:** caller ส่ง `yyyyMMdd` → แปลงเป็น `yyyy-MM-ddT00:00:00` .. `T23:59:59`; อ่าน `items[]` ทุกหน้า; วันที่ `MM/dd/yyyy HH:mm:ss` → `yyyy-MM-dd HH:mm:ss`; `fileDataList` (ไฟล์แนบ) **ยังไม่ map**
- **writeRemark:** throw "ยังไม่อยู่ใน SOP" (ไม่มี endpoint เขียนหมายเหตุใน SOP)
- **Debug print:** `AQUADAT2_DEBUG=1` → `[aq2]` ทุก request (route, body ที่ตัด key ลับ, status, ขนาด, ms, success/messageCode, data[n]/items[n], ขั้น ADFS + ชื่อ cookie). token แสดง 6 ตัวแรก+ความยาวเท่านั้น
- **diagnose()** + `GET /api/data/aq2/diagnose?plant_id=2&date=…&ids=873,875` (v2 เท่านั้น): ไล่ทุก pattern ของโรงงาน (รวม formula) ว่า cfg อยู่ pattern ไหน มีค่า/ว่าง/yesterday — ⚠ **ยิงหลาย call ติดกัน** ใช้อย่างระวัง (ตอนเรียกครั้งแรกคือช่วงที่โดน WAF)

### 2.2 อื่น ๆ
- `services/aquadat.js`: export `USE_V2`; dispatcher เดิม
- `routes/auth.js`: ใต้ v2 **login ครั้งเดียว** (เดิม restLogin ล้ม → graphqlLogin = AD fail 2 ครั้งต่อการกด)
- `services/dailyReport.js` + `routes/dailyReport.js` → ดูข้อ 5
- `index.js`: `express.json({ limit: '5mb' })` (debug-miss รับแถวทั้งวัน)
- `scripts/probe_aquadat2_login.js`: probe ที่ไซต์ — login ADFS 1 ครั้ง + readData + readRemarks (read-only)
- `tests/aquadat2.test.js` (18) · `scripts/e2e_aquadat2_test.js` (20: server จริง port 3997 + mock AquaDAT2/ADFS port 3998, DB สำเนา) · `package.json`: `test:aq2`, `e2e:aq2`
- `.env.example`: `AQUADAT_API`, `AQUADAT2_BASE`, `AQUADAT2_AD_DOMAIN`, `AQUADAT2_LOGIN`, `AQUADAT2_READ_CONCURRENCY`, `AQUADAT2_DEBUG`

---

## 3. ทดสอบสดกับ PROD (ผ่านหน้า LabVenture, อ่านอย่างเดียว)

ตั้งค่า (เก็บไว้ใน `.claude/launch.json` — gitignored): config **"AQ2 live fake stage 3010"** (ตอบ `{stage:1,source:'ping'}` เพราะ BellBeast ไม่รันบนเครื่อง dev → ไม่งั้นหน้า login โชว์แต่ bypass) +
**"AQ2 live server v2 3002"** (`AQUADAT_API=v2`, `AQUADAT2_DEBUG=1`, DB สำเนาที่ล้าง `aquadat_queue`/`excel_queue` แล้ว, Excel/LINE ปิด) + **"LabVenture Client (verify 5174)"**.
⚠ path DB/fake_stage ใน launch.json ชี้ scratchpad ของ session เก่า (`...\b2a1a447-...\scratchpad\`) — อาจถูกล้าง ต้องสร้างใหม่ถ้าจะใช้

ผลที่ผ่าน (ผู้ใช้ login AD จริงผ่านหน้า LabVenture):
| Feature | ผล |
|---|---|
| ADFS 6 ขั้น | ✅ 303→ADFS form→302(MSISAuth)→SAMLResponse→ACS 200 (token 220 ตัว)→loginbypass (JWT 512, refresh มี, tokenTimeoutMins 718) |
| `/api/auth/me` | ✅ ชื่อ/ตำแหน่งจริง, `is_superadmin:true` |
| `/api/data/read` RWS 23 พ.ย. | ✅ 1,515 แถว / 154 cfg / 1.2 s · cfg5 02:00–10:00 = 100 ตรงตาราง SOP |
| CDS/CWS/FWS/TPS/DPS/QWS/CTS | ✅ ทุกตัว 0.2–4.5 s · วันที่ พ.ศ. 2569 → ค.ศ. ✅ · ช่วง 2 วัน ✅ |
| `/api/progress/init` | ✅ map 224/224 |
| หมายเหตุบน Dashboard | ✅ ขึ้นถูกสถานี (CWS#2, CDS#1) — หมายเหตุของ station 21 (CTS ควบคุมโรงงาน) ไม่มีแท็บใน UI (ดีไซน์เดิม) |
| `/api/daily-report/fetch-all` | ✅ คำนวณได้ 22 s แต่ DPS/CWT/alum บางค่า null → ข้อ 5 |
| บันทึก `/api/write` | ⏸ ไม่ได้ยิง |
| หน้า Record / CAR / Report / OpDashboard / OpRecord | ⏸ ไม่ได้ไล่ (โดน WAF ก่อน) |

---

## 4. WAF (F5) — สถานะและหลักฐาน

- เหตุการณ์: เรียก `diagnose` (ยิง pattern ทั้งโรงงานต่อเนื่อง) → call ที่ 11 (`PTransGetNestedheadersPattern` pattern 111) ได้ **403 `{"supportID": "…"}`** (38 B, หน้าปฏิเสธของ WAF ไม่ใช่ envelope ของ AquaDAT) → จากนั้น **ทุก call จาก Node 403** แม้ `PMisStationList`
- ก่อนหน้านั้นยิงไปหลายร้อย call (concurrency 3) ไม่มีปัญหา · **ผู้ใช้แจ้งว่าช่วงนั้น Fab ทดสอบระบบแบบ test on production** → น่าจะไม่ได้เกิดจากเรา
- ทดสอบแบบนุ่มนวล (ไม่ใช้ token): **Node → 403**, **browser เครื่อง/IP เดียวกัน → 401** (ผ่าน WAF ถึง app) ⇒ บล็อกตาม "ลักษณะ client" ไม่ใช่ IP/ความถี่
- browser ดึง 124 call (เว้น 1.2 s) ไม่โดนบล็อก
- ⛔ **ห้ามลองหลบ WAF** (ปลอม User-Agent ฯลฯ) — ถูกระบบ permission ปฏิเสธ และไม่ควรทำ
- เช็คสถานะล่าสุด (11:0x น.): Node ยัง 403
- supportID ที่บันทึกไว้ (ส่งผู้ดูแล/Fab): `16699930115730584914`, `14776614426431969317`, `14776614426432102937`, `14776614426432616507`
- **ผลกระทบ:** ถ้าเปิด `AQUADAT_API=v2` ที่เครื่อง deploy ตอนนี้ — login ADFS อาจผ่าน (ไม่ได้ทดสอบหลังโดนบล็อก) แต่ `/apibackend/*` จะ 403 ทั้งหมด
- ข้อเสนอ (ยังไม่ทำ): ขอ whitelist server-to-server; เพิ่ม throttle (ยิงทีละ call + เว้นระยะ), cache ผลอ่าน (วันอดีตนาน/วันนี้สั้น), circuit breaker เมื่อเจอ 403+supportID

---

## 5. รายงานประจำวัน — สาเหตุ null และการแก้

### 5.1 เครื่องมือ debug ใหม่
- `GET /api/daily-report/debug-miss?date=YYYY-MM-DD` — ใช้ `historyCache` (ต้องเรียก `/fetch-all` ก่อน; cache อยู่ใน memory)
- `POST /api/daily-report/debug-miss {date, rows[]}` — rows = แถวรูปแบบ aquaDATService/Data (วัน date-1..date) → **คำนวณโดยไม่เรียก AquaDAT** (ใช้ป้อนข้อมูลที่ browser ดึงมาได้ตอน Node โดน WAF)
- คืน: `report` ทั้งชุด, `misses[]` {fn, station, configparam_id, **name** (จาก `config/operator_nodes.json`), time, **reason** `cfg_not_in_data|slot_missing|not_numeric|no_historyMap`, available_slots, value_at_slot}, `by_reason`, `nulls` (ฟิลด์ที่ null ต่อ card), `raw_rows_of_missed`; server log `[daily-report/miss] …`
- implementation: `computeDailyReportWithMisses()` ใน `services/dailyReport.js` (ตัวบันทึก miss ใน `getValueAt`/`getMinMax` — ไม่เปลี่ยนผลคำนวณ)

### 5.2 บั๊กที่ 1 — pattern DPS 258 ถูกข้าม (v2)
- cfg 873/875 (TOTALIZER line A/B → card3), 876 (CWT SUCTION LEVEL → card2), 878 (pressure → card4) อยู่ใน **258 ที่ `isFormula=true`** → กฎ SOP ตัดทิ้ง → `cfg_not_in_data`
- แก้: `selectPatterns` (ข้อ 2.1) · ผลจริง 23 พ.ย.: dps_lineA 303,300 (`873@24:00`=3033×100), lineB 171,800, pressure 7.4–30.2, cwt_at24 2.85 m, summary ต้นทุนกลับมา

### 5.3 บั๊กที่ 2 — ยอดคงเหลือสารเคมีช้า 1 วัน (มีมาตั้งแต่ v1)
- `Vn(id, sid, '00:00')` ตั้งใจ = 00:00 วัน+1 (= 24:00 วันนี้) แต่ historyMap **ไม่มีมิติวันที่**: slot `'00:00'` = 24:00 ของ**เมื่อวาน** (restRowsToHistoryMap map `(prev,24:00)→'00:00'`) → card13 (สารส้ม/PACl/คลอรีนคงเหลือ, วันพอใช้) ช้าไป 1 วัน
- 6972/6973 (ถังคลอรีนคงคลัง) ไม่อยู่ใน `DR_CONFIGIDS` → ไม่เคยถูกโหลด → `?? 0` ทุกวัน
- แก้: `Vn('00:00')` = `V('24:00')` ก่อน แล้ว fallback node_records วัน+1 (ไม่ส่ง h) — แบบเดียวกับ `getDelta`; เพิ่ม 6972→CHEM1, 6973→CHEM2
- ผล: คลอรีน CHEM1 31.875 ตัน (127+128@24:00 = 3,875 kg + 28 หลอด) — โค้ดเดิมได้ 7.18 (ค่าวันที่ 22, ถัง 0)
- ⚠ `config/dr_aquadat_configs.json` (ที่ BellBeast/Uroboros ใช้) **ยังไม่ได้เพิ่ม 6972/6973** — ถ้าเส้นทาง stage-0/BellBeast ต้องใช้ ให้เพิ่มด้วย

### 5.4 เรื่อง 00:00 / 24:00 (สมมุติฐานของผู้ใช้) — ตรวจแล้ว
- grid มีเวลา 00:00…24:00; ทุกช่อง 00:00 มี `className:"yesterday"` และ **เท่ากับ 24:00 ของวันก่อนทุกค่า** (DPS 258: 22@24:00 = 3175/1782/241/0.69 = 23@00:00[yesterday]) → readData ตัดทิ้งถูกต้อง
- pattern รายชั่วโมง (258) มี 01:00–24:00; รายสองชั่วโมงมี 02:00–24:00; cfg 873/875 เป็น totalizer ที่ **รีเซ็ตตอนเที่ยงคืน** (01:00=58 หลัง 24:00=3175)
- ปัญหาการตีความจริงอยู่ที่ฝั่ง dailyReport (`Vn`) ตามข้อ 5.3

### 5.5 ที่ยังว่าง (ข้อมูลจริงไม่มี — ไม่ใช่บั๊ก) วันที่ 23
- 89/92 ALUM DOSING RATE, 8037 ALUM INCOME (ว่างทั้งวัน; ไม่ได้ใช้สารส้ม) → card14 alum_* null (ใช้ default 20 ใน `doseAL`)
- 4333/4334/4339/4340 คลอรีนรับเข้า/ส่งคืน: มีแค่ `00:00[yesterday]` (=24:00 วันที่ 22: 7/6) → `slot_missing@24:00` → RCV=0 ✓

### 5.6 วิธีที่ใช้พิสูจน์ (ทำซ้ำได้)
browser แท็บ aquadat2 (ผู้ใช้ login เว็บ) → JS ใช้ `sessionStorage.authToken` ดึงทุก pattern ของสถานีรายงาน (13,14,15,62,18,19,17,64,16,63) วันที่ 22–23 **ทีละ call เว้น 1.2 s** (124 call ~2.5 นาที) เก็บความคืบหน้าใน `sessionStorage['lv_dr_job']` (resume ได้ถ้าหน้า reload — ครั้งแรกงานหายเพราะมีคลิกในแท็บ) → POST เข้า `http://localhost:3002/api/daily-report/debug-miss` เทียบกฎเดิม/ใหม่: miss 15 → 9 → (หลังแก้ Vn) 7

---

## 6. Deploy → `C:\Users\peera\OneDrive\Desktop\Fullscale_V3\DEPLOY_LabVenture`

- **deploy ไม่ใช่ branch เดียว:** มีงานจาก `car-workflow` (`getServiceToken`, `fetchAuthenUsers` ใน `services/aquadat.js`, `routes/kpi.js`/`services/kpi.js` ใน `index.js`) ที่ `Ruby` ไม่มี → **ห้าม copy ทับทั้งไฟล์**
- วิธีที่ทำ: `index.js` (base `c811afa`), `services/aquadat.js` + `.env.example` (base `fee9999`) ใช้ `git merge-file` 3 ทางกับไฟล์ deploy; conflict เดียวคือ `module.exports` → รวมเป็น `{ USE_V2, …, getServiceToken, fetchAuthenUsers, … }`; ไฟล์ที่ deploy == HEAD (ต่างแค่ CRLF) copy ตรง: `routes/auth.js`, `routes/dailyReport.js`, `routes/data.js`, `services/dailyReport.js`, `package.json`; ไฟล์ใหม่: `services/aquadat2.js`, `scripts/probe_aquadat2_login.js`, `scripts/e2e_aquadat2_test.js`, `tests/aquadat2.test.js`
- **backup:** `Fullscale_V3\_backup\labventure_before_ruby_aq2_20261124_111354\` (8 ไฟล์เดิม)
- ไม่แตะ: `.env`, `labventure.db`, `config/*`, `scenarios/*`, `client/dist` (session นี้ไม่ได้แก้ client)
- ตรวจแล้ว: `node -c` ทุกไฟล์, export ครบ, unit 18/18 ในโฟลเดอร์ deploy, boot บน DB สำเนา port 3996 → `/api/health/db` 200, `/api/kpi/definitions` 200, `POST /api/daily-report/debug-miss` 200, `/api/data/aq2/diagnose` 400 (v1) ✓
- **LabVenture deploy (8889) ไม่ได้รันตอน deploy → ยังไม่ได้ start ใหม่** — การแก้ dailyReport (Vn/6972) มีผลกับ v1 ด้วยเมื่อ start
- `.env` deploy: `PORT=8889`, ไม่มี `AQUADAT_API` (= v1) — **อย่าเปิด v2 จนกว่า WAF จะปลด**

---

## 7. งานค้าง / ขั้นต่อไป (เรียงตามความสำคัญ)

1. **WAF:** ส่ง supportID ให้ Fab/ผู้ดูแล ขอให้ client server (Node, IP เครื่อง deploy) เรียก `/apibackend/*` ได้ · ตรวจสถานะด้วย 1 call ไม่ใช้ token: ได้ 401 = ผ่าน, 403+supportID = ยังบล็อก
2. **throttle + cache + circuit breaker** ใน `aquadat2.js` (ข้อเสนอข้อ 4) — ผู้ใช้ยังไม่ได้ตัดสินใจ; readData ต่อ stationtype/วัน = หลายสิบ call
3. **ทดสอบบันทึกจริง** 1 ช่องที่แก้คืนได้ (ผู้ใช้ต้องเลือก cfg/เวลา/ค่า) → ตรวจหน้าเว็บ aquadat2 + `PLogsTransList`
4. ไล่หน้า Record/CAR/Report/OpDashboard/OpRecord ใต้ v2 (หลัง WAF ปลด)
5. เทียบ readData v2 กับ v1 1 วัน 1 stationtype (ค่าต้องตรง) — SOP บอกผู้จัดทำตรวจแล้ว แต่ LabVenture ยังไม่ได้เทียบเอง
6. เพิ่ม 6972/6973 ใน `config/dr_aquadat_configs.json` ถ้าเส้นทาง BellBeast ต้องใช้
7. map `fileDataList` ของหมายเหตุ; endpoint เขียนหมายเหตุ (ไม่มีใน SOP)
8. push `Ruby` + PR เข้า master (ระวัง: master/`car-workflow` มีงานที่ deploy ใช้อยู่ → ต้อง merge ให้ `aquadat.js`/`index.js` รวม getServiceToken/kpi แบบที่ทำใน deploy)
9. restart LabVenture ใน Fullscale_V3 (`start.bat`) เมื่อพร้อม — แล้วเช็ค card13/card2–4 ของรายงานประจำวัน

---

## 8. สภาพแวดล้อม ณ ปิด session

- process ทดสอบที่อาจยังรัน (ของ session นี้ ปิดได้): fake stage :3010, LabVenture v2 :3002 (DB สำเนา), Vite :5174 — ปิดผ่าน preview_stop หรือ Task Manager (อย่าใช้ `stop.bat` ของ deploy ถ้าไม่จำเป็น — มันฆ่า node ทุกตัวรวม mcp-uroboros)
- Browser pane: แท็บ aquadat2 (ผู้ใช้ login เว็บไว้; `sessionStorage['lv_dr_job']` มีข้อมูลดิบ 22–23 พ.ย.), แท็บ LabVenture :5174
- ไฟล์ untracked ของผู้ใช้ `server/config/mgmt_upload.json` — ไม่ได้แตะ/ไม่ได้ commit
- เครื่องนี้ locale th-TH ปฏิทินพุทธ — ทุกวันที่ใช้ ISO/`ceDate` (มีอยู่แล้ว)

---

## 9. Suggested skills (session ถัดไป)

- **`run`** — รัน LabVenture (server+client) ทดสอบ v2 ผ่านหน้าเว็บเมื่อ WAF ปลด
- **`anthropic-skills:built-in-browser`** — ก่อนใช้ Browser pane (login AD / ดึงข้อมูลผ่าน session หน้าเว็บ aquadat2)
- **`code-review`** (level `medium`) — review `Ruby` (`fee9999..4205c5b`) ก่อน PR เข้า master
- **`handoff:handoff`** — สรุปความคืบหน้าอีกครั้งหลังแก้ WAF/throttle หรือทดสอบบันทึกจริง
