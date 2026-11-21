# Handoff — 21 พ.ย. 2569 — แก้ stage/aquadat.ping init + save workflow

สรุป session นี้: review + แก้ปัญหา workflow ที่ init จาก `aquadat.ping` (stage) ตามที่ผู้ใช้กังวล 2 เคสหลัก แล้วรัน e2e ยังไม่ commit

Branch: `car-workflow` (ต่อยอดจาก handoff ก่อนหน้า [handoff1811.md](../handoff/handoff1811.md))

---

## เคสที่ผู้ใช้ตั้งโจทย์
1. **stage = 0 ตั้งแต่เริ่ม** — workflow ไม่รองรับการบันทึก + auto-transfer เข้า AquaDAT
2. **stage = 1 แต่ aquadat.ping ไม่เสถียร** — ส่ง 1,0 สลับ ทำให้กดยืนยันบันทึกแล้วล้ม workflow ไม่ต่อเนื่อง
3. เคสอื่นๆ ให้หาเพิ่ม

## ผล review (code-review medium) — 8 findings
รายละเอียดอยู่ใน tool report ของ session (ReportFindings) ไม่ซ้ำที่นี่ สรุปหัวข้อ:
1. `getStage()` คืน default 1 เมื่อ stage unknown → data path เข้าใจผิดว่า AquaDAT live **(ราก เคส 1)**
2. operator `/record` เด้ง stage 0 → route ไป Uroboros ไม่ requeue → หลุดจาก AquaDAT **(เคส 2)**
3. operator `/record` เด้ง stage 2 → 503 ทิ้ง ไม่ retry **(เคส 2)**
4. ไม่มี debounce — ทุก poll apply ทันที **(ราก เคส 2, altitude)**
5. `auth/login` auto-bypass ใช้ `getStage()` แทน `getLoginStage()` **(เคส 1)**
6. client `canRecord` บล็อก bypass user เมื่อ stage ไม่ใช่ 0 → **จงใจไม่แก้** (policy; flap แก้ที่ server แล้ว)
7. client `stage` default 1 + poll 30s → ช่วง assume online ผิด
8. `onStageChange` dead code

---

## สิ่งที่แก้ (ก่อน → หลัง)

### 1) [server/services/stageMonitor.js](../server/services/stageMonitor.js) — เขียนใหม่ (ราก)
| หัวข้อ | ก่อน | หลัง |
|---|---|---|
| `getStage()` เมื่อ stage unknown | คืน `_stage` (ค้าง default **1** = live) | คืน `_known ? _stage : **0**` (offline) |
| ติดต่อ BellBeast ไม่ได้ (`_fetchStage`=null) | `_stage` คงค่าเดิม, แต่ `getStage` ยังคืน 1 | ถือเป็น unknown → `getStage`=0 |
| การเปลี่ยน stage | apply ทันทีทุก poll | **debounce** ต้องอ่านซ้ำ `STABLE_POLLS=2` รอบติดกันถึง commit |
| ping เด้ง 1,0,1,0 | เด้งทะลุไปทุก endpoint | ไม่ accumulate → คา "offline" ไว้ (ปลอดภัย) |
| `POLL_INTERVAL_MS` | 30s | **15s** (ชดเชย debounce → react ~30s) |
| `onStageChange`/`_listeners`/`_notify` | มีแต่ไม่มีใครใช้ | **ลบออก** |

> หมายเหตุ: หลังแก้ `getStage()` == `getLoginStage()` ทุกกรณี (ทั้งคู่ `_known ? _stage : 0`) — จึง**ไม่ต้องแก้ `auth.js`** เพราะ `getStage()`=0 เมื่อ unknown ทำให้ auto-bypass ที่ `auth.js:28` (`stage===0||stage===2`) ทำงานเอง (finding #5 ปิดโดยอ้อม)

### 2) [server/routes/operator.js](../server/routes/operator.js) `/record` — แนว A (พึ่ง Uroboros เป็น buffer)
| สถานการณ์ | ก่อน | หลัง |
|---|---|---|
| stage 2 | **503 ทิ้ง** "กำลัง sync" | buffer ไป Uroboros ตอบ ok |
| real token + AquaDAT เขียนล้ม | **502** (ข้อมูลหาย ต้องกดใหม่) | fallback ไป Uroboros (ไม่หาย) |
| stage 0 / bypass token | Uroboros | Uroboros (คงเดิม) |
| ไม่มี token | 401 เฉพาะ branch stage 1 | 401 เสมอ (ย้ายขึ้นต้น) |
| 502 เกิดเมื่อ | Uroboros ล้ม | **ทั้ง** AquaDAT และ Uroboros ไม่ตอบ |

เหตุผลเลือกแนว A (ไม่เพิ่ม aquadat_queue): ตรง architecture เดิม — Uroboros เป็นที่พัก offline แล้ว sync เข้า AquaDAT ตอน stage 2; operator path ไม่มี node_records/queue local อยู่แล้ว

### 3) client — ไม่ assume online ก่อนรู้ค่า
- [client/src/pages/Record.jsx:367](../client/src/pages/Record.jsx) `useState(1)` → `useState(null)` + ไฟสถานะโชว์ "…" ตอน `stage == null`
- [client/src/pages/OpRecord.jsx:2969](../client/src/pages/OpRecord.jsx) `useState(1)` → `useState(null)`
- **ไม่แตะ** `canRecord` (finding #6 จงใจคงไว้)

---

## การทดสอบ

### node --check
`stageMonitor.js` + `operator.js` ผ่าน (no syntax error)

### e2e ([server/scripts/e2e_excel_test.js](../server/scripts/e2e_excel_test.js)) — **20/22 PASS**
รัน: `cd server && node scripts/e2e_excel_test.js` (spawn server test ที่ port 3999, DB สำเนา, BellBeast ชี้ที่ว่าง, ต้องมี python+openpyxl+xlwings+Excel)

FAIL 2 ข้อ **ยืนยันว่าไม่เกี่ยวกับการแก้ session นี้**:
| FAIL | endpoint | ทำไมไม่เกี่ยว |
|---|---|---|
| 1d progress OC (คาด RW 09:00+21:00 ได้ 09:00) | `/api/progress/nodes-today` | `progress.js` **ไม่ import getStage/stageMonitor** และไม่ถูกแก้ |
| 3a DailyLab export (M21 exp=50.25 got=null) | `/api/write/export.xlsx` | `write.js` **ไม่ import getStage/stageMonitor** และไม่ถูกแก้ |

- ชุด retry/queue (2a–2f) ซึ่งเป็น write-path หลัก **ผ่านครบ**
- ข้อควรรู้: ในเทสต์นี้ก่อนแก้ `getStage()` คืน **1** (ค้าง default), หลังแก้คืน **0** — แต่ 2 เทสต์ที่ fail ไม่แตะ path นั้น จึงไม่ใช่ regression
- **ยังไม่ได้รัน baseline เทียบ** (ยืนยันได้แค่ว่าโค้ดที่แก้ไม่แตะ code path ของ 2 เทสต์นี้ แต่ไม่ยืนยันว่ามันเคยผ่านก่อนแก้)

---

## งานค้าง / ขั้นต่อไป
1. **ยังไม่ commit** — ถ้า OK ให้ commit ชุด stage/ping บน `car-workflow` (ลงท้าย message ตาม attribution ของ repo)
2. (ถ้าต้องการชัวร์) รัน baseline e2e เทียบ FAIL 1d/3a ว่าเป็น pre-existing จริง — สงสัยว่าเป็น config/fixture ของเทสต์เอง (RW OC schedule 21:00, cell map M21) ไม่ใช่โค้ดจริง
3. ถ้าผู้ใช้ต้องการให้ bypass user บันทึกได้ตลอด (ไม่ใช่เฉพาะ stage 0) → ค่อยพิจารณาแก้ `canRecord` (finding #6) เป็น policy change แยก
4. ตรวจ `dailyReport.js` / `queueWorker.js` ว่าพฤติกรรมใหม่ (unknown→offline) ถูกต้องในการ deploy จริง (เครื่อง deploy BellBeast ควรตอบ stage ได้ → `_known=true`)

## ไฟล์ที่แก้ (uncommitted)
- `server/services/stageMonitor.js`
- `server/routes/operator.js`
- `client/src/pages/Record.jsx`
- `client/src/pages/OpRecord.jsx`
- (+ ไฟล์ที่ค้างมาก่อน session นี้: ดู git status ตอนเริ่ม — PrintReport.jsx, ConfigEditor.jsx, mgmtUpload ฯลฯ ไม่เกี่ยวกับงาน stage)

## Suggested skills
- `/code-review` — review diff stage/ping ก่อน commit (หรือ `ultra` ถ้าต้องการลึก)
- `/simplify` — ถ้าอยาก clean up เพิ่มหลังแก้
- `handoff:handoff` — เมื่อจบ session ถัดไป
