# ครอบไฟล์ DailyLab ให้เหลือเฉพาะส่วนรายงาน (+ ท้ายลายเซ็น) ก่อนส่งขึ้นระบบผู้บริหาร
# theme พก "พื้นที่ทำงาน" ติดมา: ตาราง Water Quantity (คอลัมน์ขวา) + LIST dropdown + ข้อมูลตัวอย่างค้าง
# → ตัดคอลัมน์/แถวนอกเขต print area (เผื่อแถวลายเซ็นใต้รายงาน) ให้เหมือนไฟล์ที่คนอัปโหลดในงานปกติ
# เขตรายงานอ่านจาก print_area ของแต่ละชีท (DailyLab = A1:AA79) → crop cols→AA, rows→79+FOOTER_ROWS
# ปลอดภัย: สูตรในเขตรายงานไม่อ้างถึงพื้นที่นอกเขต (ตรวจแล้ว) จึงไม่เกิด #REF!
import sys
import openpyxl
from openpyxl.utils import range_boundaries
from openpyxl.worksheet.datavalidation import DataValidationList

FOOTER_ROWS = 11   # แถวใต้ print area ที่เก็บไว้ (บล็อกผู้รายงาน/ผู้ตรวจ/ผู้อนุมัติ) — 79+11 = 90 ตรงกับไฟล์งานจริง

def crop_sheet(ws):
    pa = ws.print_area  # e.g. "'20'!$A$1:$AA$79" (list ใน openpyxl รุ่นใหม่)
    if isinstance(pa, (list, tuple)):
        pa = pa[0] if pa else None
    if not pa:
        return  # ไม่มี print area → ไม่ครอบ (กันพลาด)
    ref = pa.split('!')[-1].replace('$', '')
    min_col, min_row, max_col, max_row = range_boundaries(ref)
    keep_col, keep_row = max_col, max_row + FOOTER_ROWS

    for mr in [m for m in list(ws.merged_cells.ranges) if m.max_col > keep_col or m.max_row > keep_row]:
        ws.unmerge_cells(str(mr))
    if ws.max_column > keep_col:
        ws.delete_cols(keep_col + 1, ws.max_column - keep_col)
    if ws.max_row > keep_row:
        ws.delete_rows(keep_row + 1, ws.max_row - keep_row)
    ws.data_validations = DataValidationList()   # ตัด dropdown ที่ชี้ไป LIST ที่ลบออกแล้ว

def main(inp, outp):
    wb = openpyxl.load_workbook(inp)
    for ws in wb.worksheets:
        crop_sheet(ws)
    wb.save(outp)

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
