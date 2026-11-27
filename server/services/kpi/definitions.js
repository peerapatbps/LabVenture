// นิยามตัวชี้วัด (seed ลง kpi_metric_definitions ทุกครั้งที่ job รัน) — ตรงกับ CAR_Lean_Proposal สไลด์ 2 และ 13
// เพิ่มตัวชี้วัด: เพิ่ม object ที่นี่ + ตัวคำนวณใน metrics.js (EMITTERS) → ไม่ต้องแก้ schema
// tier: outcome = 3 ตัวหลัก (North Star) · outcome_proof = Outcome ที่ต้องพิสูจน์ · output = ผลผลิต
// agg: ratio = ตัวตั้ง/ตัวหาร×100 · mean = ผลรวม/จำนวน (มี median/p90 ใน extra) · sum = ผลรวม
const DEFINITIONS = [
  {
    code: 'breach_escalation_pct', tier: 'outcome', sort: 1, direction: 'down', agg: 'ratio', unit: '%',
    name_th: '% ค่าหลุดเกณฑ์ที่ลามเป็นสีแดง',
    description: 'เหตุการณ์หลุดเกณฑ์ที่เกินติดกันตั้งแต่ 2 ตัวอย่างขึ้นไป ÷ เหตุการณ์หลุดเกณฑ์ทั้งหมด (นับตามวันที่เริ่มเกิน, ไม่รวมช่วงทดสอบ)',
  },
  {
    code: 'breach_to_close_h', tier: 'outcome', sort: 2, direction: 'down', agg: 'mean', unit: 'ชม.',
    name_th: 'เวลาจากค่าหลุดเกณฑ์ถึงปิด CAR',
    description: 'เฉลี่ยชั่วโมงจากเวลาที่พบ (ตัวอย่างแรกที่เกิน หรือวันที่-เวลาที่พบในใบ CAR) ถึงสถานะ 60 ปิดแล้ว · นับตามวันที่ปิด · ใบที่ถูกลบ/ตีกลับไม่นับ',
  },
  {
    code: 'on_time_pct', tier: 'outcome', sort: 3, direction: 'up', agg: 'ratio', unit: '%',
    name_th: '% บันทึกผลตรงเวลา',
    description: 'รอบที่ระบบเห็นค่าภายในกำหนด (สิ้นสุดช่วงรอบ + grace) ÷ (ตรงเวลา + ช้า + ขาด) · ไม่นับรอบที่ไม่ทราบเวลาจริง และรอบที่ยังไม่ถึงกำหนด',
  },
  {
    code: 'chase_count', tier: 'outcome_proof', sort: 10, direction: 'down', agg: 'sum', unit: 'ครั้ง',
    name_th: 'จำนวนครั้งที่ต้องตามงาน',
    description: 'กดส่ง LINE ซ้ำ + บันทึกการตามงานนอกระบบ (โทร/เดินไปตาม) · baseline จากแบบสำรวจ/ทะเบียนเดิม',
  },
  {
    code: 'chase_cost_thb', tier: 'outcome_proof', sort: 11, direction: 'down', agg: 'sum', unit: 'บาท',
    name_th: 'ต้นทุนเวลาการตามงาน',
    description: 'นาทีที่ใช้ตามงาน × อัตราค่าแรง (app_settings.kpi.labor_rate_thb_per_hour) · ไม่คำนวณถ้ายังไม่ตั้งอัตรา',
  },
  {
    code: 'blue_contained_count', tier: 'outcome_proof', sort: 12, direction: 'up', agg: 'sum', unit: 'เหตุการณ์',
    name_th: 'ปัญหาที่ถูกแก้ก่อนลุกลามเป็นสีแดง',
    description: 'เหตุการณ์ที่เกินครั้งเดียว (น้ำเงิน) แล้วตัวอย่างถัดไปกลับเข้าเกณฑ์',
  },
  {
    code: 'red_with_car_pct', tier: 'output', sort: 20, direction: 'up', agg: 'ratio', unit: '%',
    name_th: '% เหตุการณ์สีแดงที่มี CAR ในระบบ',
    description: 'ผลผลิต "CAR ทุกใบอยู่ในระบบ" — เหตุการณ์สีแดงที่จับคู่กับ CAR ได้ (อัตโนมัติหรือผูกด้วยมือ) ÷ เหตุการณ์สีแดงทั้งหมด',
  },
  {
    code: 'car_issued_count', tier: 'output', sort: 21, direction: 'info', agg: 'sum', unit: 'ใบ',
    name_th: 'จำนวน CAR ที่ออก',
    description: 'ตามวันที่ออกใบ (ไม่รวมใบที่ถูกลบ) — ใช้ประกอบเท่านั้น: CAR มาก ≠ ระบบดี, CAR น้อย ≠ ระบบแย่',
  },
  {
    code: 'car_on_time_close_pct', tier: 'output', sort: 22, direction: 'up', agg: 'ratio', unit: '%',
    name_th: '% CAR ปิดทันกำหนด',
    description: 'ใบที่ครบกำหนดในช่วงนั้นและปิด (60) ภายในวันครบกำหนด ÷ ใบที่ครบกำหนดทั้งหมด',
  },
  {
    code: 'record_completeness_pct', tier: 'output', sort: 23, direction: 'up', agg: 'ratio', unit: '%',
    name_th: '% ข้อมูลครบ (พร้อมทำสถิติ)',
    description: 'รอบที่มีค่า (ไม่สนเวลา) ÷ รอบที่ครบกำหนดทั้งหมด',
  },
  {
    code: 'threshold_sync_ok_pct', tier: 'output', sort: 24, direction: 'up', agg: 'ratio', unit: '%',
    name_th: '% การเปลี่ยนเกณฑ์ที่ส่งถึงทุกจอสำเร็จ',
    description: 'ผลผลิต "เกณฑ์ชุดเดียวทุกจอ" — การเปลี่ยนสถานการณ์ที่ sync ไป Uroboros/BellBeast สำเร็จ ÷ การเปลี่ยนที่มีผล sync',
  },
];

module.exports = { DEFINITIONS };
