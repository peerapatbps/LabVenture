# LabVenture — patch เขียนลง aquadat2 (branch `Ruby`)

วันที่ 2026-11-23 · แตกจาก `master` · อ้างอิง handoff ฝั่ง Uroboros:
`C:\Users\peera\OneDrive\Desktop\Uroboros\Uroboros\Uroboros\handoff\Aquadat2` (step1–5)

## สิ่งที่ทำ
พอร์ต "ฝั่งเขียน" ของ LabVenture ให้รองรับ aquadat2 (REST/JWT) โดย **gate ด้วย env `AQUADAT_API`**
ค่าปริยาย `v1` (ของเดิม ไม่กระทบระบบที่ใช้งานอยู่). ตั้ง `AQUADAT_API=v2` เพื่อสลับไป aquadat2.

- **ใหม่** [server/services/aquadat2.js](../server/services/aquadat2.js) — ไคลเอนต์ aquadat2:
  - `login(user,pass)` → `POST /api/Authen/Login` (plain non-AD, ต่อผู้ใช้) → JWT; cache โปรไฟล์ไว้ให้ `/me`
  - `writeData(token,records)` → `POST /apibackend/api/Trans/PTransJsonUpdate`
    body `{transUpdateItems:[{date(ISO),time,value(str),configparam_id(num),trans_type,flag_value:"0"}],apiPlantId:0}`
    สำเร็จเมื่อ `success===true && data.statusCode==='C'`
  - `readRemarks(token,{...})` → `POST /apibackend/api/REM/PREM0101TransRemarkList` (map camelCase→snake_case)
  - `readData` / `writeRemark` → **throw** ข้อความชัดเจน (ยังไม่พร้อม — ดูด้านล่าง)
- **แก้** [server/services/aquadat.js](../server/services/aquadat.js) — เพิ่ม dispatcher บนสุด (`USE_V2`) แล้ว
  delegate `restLogin/graphqlLogin/writeData/readData/readRemarks/writeRemark/fetchUserProfile` ไป v2 เมื่อเปิด.
  **call site ทั้ง 11 ที่ไม่ต้องแก้** (ยัง `require('./aquadat')` เหมือนเดิม).
- **แก้** [server/.env.example](../server/.env.example) — เพิ่ม `AQUADAT_API` + `AQUADAT2_BASE`

## ยังไม่ทำ / ติดอยู่
- ⛔ **อ่าน REST (readData)** — รอ Fab ปล่อย doc. การถอด `PDim01RawDataList` ต้อง rebuild `aqtable.db`
  + แก้ปัญหา `tagId ↔ configparam_id` (ฝั่ง Uroboros ทำแล้ว แต่หนักเกินกว่าจะพอร์ตมา LabVenture ตอนนี้).
  **เปิด v2 แล้วการอ่านจะพัง** → เปิดเฉพาะตอนทดสอบ "เขียน".
- ⛔ **เขียน remark (writeRemark)** — handoff ถอดเฉพาะ "อ่าน" remark; endpoint เขียนยังไม่ถูกถอด.
- ⚠ **`/api/Authen/Login` ยังไม่ verify จริง** — handoff step1 บอกว่า non-AD login "มีอยู่" แต่ยังไม่ทดสอบ.
  ถ้า endpoint นี้ไม่รับ service account/บัญชีผู้ใช้ปกติ ต้องเปลี่ยนไปใช้ ADFS SAML (พอร์ตจาก Uroboros).
- ⚠ **AD lockout** — ถ้า aquadat2 ผูก AD, การ login ผิดนับเข้า lockout. ควรกันจำนวนครั้ง login ก่อน prod.

## ทดสอบแล้ว
- `node -c` ผ่านทั้งสองไฟล์; v1 (ปริยาย) เขียนผ่าน GraphQL เหมือนเดิม (ไม่ regress).
- Shape test v2 `writeData`: payload/URL/Bearer ตรงสเปก handoff step3; parse success → `return_status:true`.
- v2 `readData`/`writeRemark` throw ข้อความบอกเหตุชัดเจน.
- ❗ **ยังไม่ยิง PROD จริง** — ต้อง login ด้วยบัญชีจริง 1 ครั้ง + เขียนค่าที่ revert ได้ ก่อนใช้งานจริง.

## วิธีเปิดใช้ (ตอนทดสอบเขียน)
```powershell
# server/.env
AQUADAT_API=v2
# (ออปชัน) AQUADAT2_BASE=https://aquadat2.mwa.co.th
```
แล้ว login ผ่านหน้าเว็บด้วยบัญชีผู้ใช้ปกติ → ลองบันทึกค่า 1 ช่องที่ย้อนได้.
