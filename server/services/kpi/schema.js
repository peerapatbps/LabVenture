// KPI / Outcome measurement schema (CAR Lean proposal, พ.ย. 2569) — เรียกจาก initDb() ทุกครั้งที่ server เปิด
// 3 ชั้น:  L1 Event (append-only ห้ามแก้/ลบ) → L2 Fact (สร้างใหม่จาก L1 ได้เสมอ) → L3 Metric (snapshot ตามช่วงเวลา)
// ทุก DDL เป็น IF NOT EXISTS / เพิ่มคอลัมน์ที่ขาด → รันซ้ำได้ ไม่ทำลายข้อมูลเดิม
// เหตุผลของการออกแบบแต่ละข้อ: docs/kpi_decision_log.md

function cols(db, table) {
  return db.all(`PRAGMA table_info(${table})`).map(c => c.name);
}
function addCols(db, table, defs) {
  const have = cols(db, table);
  for (const [col, def] of defs) if (!have.includes(col)) db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

function initKpiSchema(db) {
  // ══ L1 Event ══════════════════════════════════════════════════════════════

  // car_steps: เดิมมีแค่ step + updated_at (UTC จาก datetime('now')) และไม่เคยบันทึกผู้ทำ
  // เพิ่มแบบไม่แตะคอลัมน์เดิม (หน้า CAR ยังอ่าน updated_at แบบเดิม) — at_th = เวลาไทย ISO, actor = ผู้ทำ
  addCols(db, 'car_steps', [
    ['from_status', 'INTEGER'],
    ['to_status', 'INTEGER'],
    ['actor', 'TEXT'],
    ['at_th', 'TEXT'],
  ]);
  db.run('CREATE INDEX IF NOT EXISTS ix_car_steps_car ON car_steps (car_id, id)');

  // car_log: ลบแบบ soft delete (ตัวหารของตัวชี้วัดไม่หาย) + แหล่งที่มา
  //   deleted_car_number: เลขเดิมของใบที่ถูกลบ (car_number ถูกตั้งเป็น NULL เพื่อให้เลขนั้นออกใหม่ได้เหมือนการลบแบบเดิม)
  //   source: system = ออกในระบบ · event = จาก Event Class/alarm · chemlab = จาก Chem lab
  addCols(db, 'car_log', [
    ['deleted_at', 'TEXT'],
    ['deleted_by', 'TEXT'],
    ['deleted_reason', 'TEXT'],
    ['deleted_car_number', 'TEXT'],
    ['source', "TEXT DEFAULT 'system'"],
  ]);

  // เวลาแรกที่ระบบเห็นค่าของแต่ละรอบ (ใช้วัด "บันทึกผลตรงเวลา") — node_records เขียนทับ recorded_at ทุกครั้งที่แก้ จึงต้องแยกเก็บ
  db.run(`
    CREATE TABLE IF NOT EXISTS record_first_seen (
      param_key    TEXT NOT NULL,
      trans_dtm    TEXT NOT NULL,
      trans_time   TEXT NOT NULL,
      first_value  TEXT,
      first_at     TEXT NOT NULL,
      first_source TEXT NOT NULL,          -- labventure | aquadat | backfill
      PRIMARY KEY (param_key, trans_dtm, trans_time)
    )
  `);

  // ประวัติการบันทึก/แก้ค่า (ลงแถวใหม่เฉพาะเมื่อค่าเปลี่ยน) — audit trail ของทุกค่า
  db.run(`
    CREATE TABLE IF NOT EXISTS node_record_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      param_key   TEXT NOT NULL,
      trans_dtm   TEXT NOT NULL,
      trans_time  TEXT NOT NULL,
      trans_value TEXT,
      at          TEXT NOT NULL,
      source      TEXT NOT NULL DEFAULT 'labventure',   -- labventure | form | aquadat_fill | aquadat_process
      actor       TEXT
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS ix_node_record_log_key ON node_record_log (param_key, trans_dtm, trans_time, id)');
  db.run('CREATE INDEX IF NOT EXISTS ix_node_record_log_at ON node_record_log (at)');

  // trigger แทนการแก้ทุกจุดที่เขียน node_records (มี 3 ที่ + script) — เขียนที่ไหนก็ถูกจด
  // INSERT OR REPLACE = ลบแล้วใส่ใหม่ → AFTER INSERT ทำงานทุกครั้ง; ลง log เฉพาะเมื่อค่าต่างจาก log ล่าสุด
  // ⚠ conflict policy ของคำสั่งภายนอก (OR REPLACE) ทับ policy ใน trigger → ห้ามพึ่ง OR IGNORE ใน trigger
  //   ใช้ WHERE NOT EXISTS แทน (ไม่ชน PK เลย) · สร้างใหม่ทุกครั้งที่เปิด server เพื่อให้ตัวแก้ล่าสุดมีผลเสมอ
  db.run('DROP TRIGGER IF EXISTS trg_node_records_kpi');
  db.run('DROP TRIGGER IF EXISTS trg_aquadat_snapshots_kpi');
  db.run(`
    CREATE TRIGGER trg_node_records_kpi AFTER INSERT ON node_records
    BEGIN
      INSERT INTO record_first_seen (param_key, trans_dtm, trans_time, first_value, first_at, first_source)
        SELECT NEW.param_key, NEW.trans_dtm, NEW.trans_time, NEW.trans_value,
               COALESCE(NEW.recorded_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'labventure'
        WHERE NOT EXISTS (SELECT 1 FROM record_first_seen f
                           WHERE f.param_key = NEW.param_key AND f.trans_dtm = NEW.trans_dtm AND f.trans_time = NEW.trans_time);
      INSERT INTO node_record_log (param_key, trans_dtm, trans_time, trans_value, at)
        SELECT NEW.param_key, NEW.trans_dtm, NEW.trans_time, NEW.trans_value,
               COALESCE(NEW.recorded_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        WHERE COALESCE((SELECT l.trans_value FROM node_record_log l
                         WHERE l.param_key = NEW.param_key AND l.trans_dtm = NEW.trans_dtm AND l.trans_time = NEW.trans_time
                         ORDER BY l.id DESC LIMIT 1), char(1)) IS NOT COALESCE(NEW.trans_value, '');
    END
  `);
  db.run(`
    CREATE TRIGGER trg_aquadat_snapshots_kpi AFTER INSERT ON aquadat_snapshots
    BEGIN
      INSERT INTO record_first_seen (param_key, trans_dtm, trans_time, first_value, first_at, first_source)
        SELECT NEW.param_key, NEW.trans_dtm, NEW.trans_time, NEW.trans_value, NEW.fetched_at, 'aquadat'
        WHERE NOT EXISTS (SELECT 1 FROM record_first_seen f
                           WHERE f.param_key = NEW.param_key AND f.trans_dtm = NEW.trans_dtm AND f.trans_time = NEW.trans_time);
    END
  `);
  // ครั้งแรก: ค่าที่มีอยู่ก่อนเริ่มวัด → เวลาจริงไม่รู้ (recorded_at อาจถูกเขียนทับแล้ว) — ติดป้าย backfill ไม่นับในตัวชี้วัดตรงเวลา
  db.run(`INSERT OR IGNORE INTO record_first_seen (param_key, trans_dtm, trans_time, first_value, first_at, first_source)
          SELECT param_key, trans_dtm, trans_time, trans_value, COALESCE(recorded_at, ''), 'backfill' FROM node_records`);
  db.run(`INSERT OR IGNORE INTO record_first_seen (param_key, trans_dtm, trans_time, first_value, first_at, first_source)
          SELECT param_key, trans_dtm, trans_time, trans_value, fetched_at, 'backfill' FROM aquadat_snapshots`);

  // การแจ้งเตือน / การตามงาน ทุกครั้ง (เดิม car_log.line_sent_at เก็บได้แค่ครั้งล่าสุด)
  //   channel: line | iot | phone | walk | other
  //   kind: auto (ระบบส่งตามสถานะ) | resend (กดส่งซ้ำ = ตามงาน) | chase (บันทึกการตามงานนอกระบบ)
  db.run(`
    CREATE TABLE IF NOT EXISTS notification_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,
      channel     TEXT NOT NULL,
      kind        TEXT NOT NULL,
      target_type TEXT NOT NULL,            -- car | episode | slot | other
      target_id   TEXT,
      status_code INTEGER,
      recipient   TEXT,
      actor       TEXT,
      minutes     REAL,                     -- เวลาที่ใช้ตามงาน (นาที) — ใช้คิดบาท/ปี
      ok          INTEGER NOT NULL DEFAULT 1,
      error       TEXT,
      note        TEXT
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS ix_notification_log_target ON notification_log (target_type, target_id)');
  db.run('CREATE INDEX IF NOT EXISTS ix_notification_log_at ON notification_log (at)');

  // ══ L2 Fact (ลบแล้วสร้างใหม่ได้ทุกเมื่อ — services/kpi/facts.js) ═══════════

  // 1 แถว = 1 เหตุการณ์หลุดเกณฑ์ (ค่าที่เกินติดกันของพารามิเตอร์เดียว ตามกติกาสีเดียวกับหน้าจอ)
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_exceedance_episodes (
      episode_key     TEXT PRIMARY KEY,     -- <source>|<param>|<date>|<slot> ของตัวอย่างแรกที่เกิน
      source          TEXT NOT NULL,        -- live | baseline
      param_key       TEXT NOT NULL,
      node_id         TEXT,
      configparam_id  INTEGER,
      start_date      TEXT NOT NULL,
      start_slot      TEXT NOT NULL,
      first_breach_at TEXT NOT NULL,        -- เวลาตัวอย่าง (ISO +07:00)
      first_value     REAL,
      direction       TEXT,                 -- above | below
      lcl             REAL,
      ucl             REAL,
      period_id       INTEGER,
      scenario_id     INTEGER,
      rev             INTEGER,
      scenario_changed INTEGER NOT NULL DEFAULT 0,
      n_breach        INTEGER NOT NULL,
      max_level       TEXT NOT NULL,        -- blue | red
      red_at          TEXT,
      last_breach_at  TEXT NOT NULL,
      recovered_at    TEXT,
      recovered_value REAL,
      status          TEXT NOT NULL,        -- open | recovered
      first_seen_at   TEXT,                 -- ระบบเห็นค่าที่เกินครั้งแรกเมื่อไร
      car_id          INTEGER,
      car_link        TEXT,                 -- auto | manual
      is_test         INTEGER NOT NULL DEFAULT 0,
      def_version     INTEGER NOT NULL,
      computed_at     TEXT NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS ix_kpi_epi_start ON kpi_exceedance_episodes (source, start_date)');
  db.run('CREATE INDEX IF NOT EXISTS ix_kpi_epi_param ON kpi_exceedance_episodes (param_key, start_date)');

  // ผูก episode ↔ CAR ด้วยมือ (คงอยู่ข้ามการ rebuild)
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_episode_car_links (
      episode_key TEXT PRIMARY KEY,
      car_id      INTEGER,                  -- NULL = ยืนยันว่าไม่มี CAR (ไม่ต้องจับคู่อัตโนมัติ)
      actor       TEXT,
      at          TEXT NOT NULL,
      note        TEXT
    )
  `);

  // 1 แถว = 1 CAR (เวลาแต่ละขั้นปรับเป็นเวลาไทยแล้ว)
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_car_facts (
      car_id         INTEGER PRIMARY KEY,
      source         TEXT NOT NULL,         -- live | baseline
      car_number     TEXT,
      car_type       TEXT,
      prefix         TEXT,
      system_type    TEXT,
      issue_type     TEXT,
      found_at       TEXT,                  -- ค่าหลุดเกณฑ์/พบปัญหา (record_datetime หรือ first_breach_at ของ episode ที่ผูก)
      issued_at      TEXT,
      responded_at   TEXT,
      approved_at    TEXT,
      validated_at   TEXT,
      closed_at      TEXT,
      rejected_at    TEXT,
      deadline_at    TEXT,
      final_status   INTEGER,
      is_closed      INTEGER NOT NULL DEFAULT 0,
      lead_time_h    REAL,                  -- found → closed
      response_h     REAL,                  -- issued → ตอบ (20)
      overdue        INTEGER NOT NULL DEFAULT 0,
      n_forwards     INTEGER NOT NULL DEFAULT 0,
      n_reverts      INTEGER NOT NULL DEFAULT 0,
      n_resend       INTEGER NOT NULL DEFAULT 0,
      n_chase        INTEGER NOT NULL DEFAULT 0,
      chase_minutes  REAL NOT NULL DEFAULT 0,
      receiver_dept  TEXT,
      deleted        INTEGER NOT NULL DEFAULT 0,
      def_version    INTEGER NOT NULL,
      computed_at    TEXT NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS ix_kpi_car_found ON kpi_car_facts (found_at)');

  // 1 แถว = 1 รอบที่ต้องบันทึก (snapshot ตารางเวลา ณ วันนั้น)
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_slot_expectations (
      trans_dtm     TEXT NOT NULL,
      param_key     TEXT NOT NULL,
      slot          TEXT NOT NULL,
      node_id       TEXT,
      frequency     TEXT,
      due_at        TEXT NOT NULL,
      first_seen_at TEXT,
      first_source  TEXT,
      status        TEXT NOT NULL,          -- on_time | late | missing | unknown | pending
      late_min      REAL,
      def_version   INTEGER NOT NULL,
      computed_at   TEXT NOT NULL,
      PRIMARY KEY (trans_dtm, param_key, slot)
    )
  `);

  // ══ Baseline (ข้อมูลก่อนเริ่มใช้ระบบ — แยกจากข้อมูลจริง ไม่ปนกับ node_records / car_log) ══
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_baseline_records (
      param_key   TEXT NOT NULL,
      trans_dtm   TEXT NOT NULL,
      trans_time  TEXT NOT NULL,
      trans_value TEXT,
      source_file TEXT,
      imported_at TEXT NOT NULL,
      PRIMARY KEY (param_key, trans_dtm, trans_time)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_baseline_cars (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      car_number  TEXT,
      car_type    TEXT DEFAULT 'CAR',
      system_type TEXT,
      subject     TEXT,
      found_at    TEXT,
      issued_at   TEXT,
      closed_at   TEXT,
      final_status INTEGER,
      n_chase     INTEGER,
      note        TEXT,
      imported_at TEXT NOT NULL,
      imported_by TEXT
    )
  `);

  // ══ L3 Metric ═════════════════════════════════════════════════════════════
  // นิยามตัวชี้วัด (seed จาก services/kpi/definitions.js) — เพิ่มตัวชี้วัดใหม่ = เพิ่มแถว ไม่ต้องแก้ schema
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_metric_definitions (
      code        TEXT PRIMARY KEY,
      def_version INTEGER NOT NULL,
      tier        TEXT NOT NULL,            -- outcome | outcome_proof | output
      name_th     TEXT NOT NULL,
      unit        TEXT,
      direction   TEXT NOT NULL,            -- down | up | info
      agg         TEXT NOT NULL,            -- ratio (num/den×100) | mean (num/den) | sum (num)
      description TEXT,
      target      REAL,
      sort        INTEGER,
      updated_at  TEXT NOT NULL
    )
  `);
  // เก็บตัวตั้ง/ตัวหารแยก (รวมรายวัน → รายเดือน/ปีงบได้ถูกต้อง) + def_version (เปลี่ยนนิยามแล้วคำนวณใหม่ได้โดยไม่ทับของเดิม)
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_metric_values (
      metric_code  TEXT NOT NULL,
      def_version  INTEGER NOT NULL,
      period_type  TEXT NOT NULL,           -- day | month | fiscal_year
      period_start TEXT NOT NULL,           -- YYYY-MM-DD
      dim_type     TEXT NOT NULL DEFAULT 'all',
      dim_value    TEXT NOT NULL DEFAULT '',
      source       TEXT NOT NULL,           -- live | baseline | baseline_manual
      numerator    REAL,
      denominator  REAL,
      value        REAL,
      extra        TEXT,                    -- JSON เช่น median/p90
      note         TEXT,
      computed_at  TEXT NOT NULL,
      PRIMARY KEY (metric_code, def_version, period_type, period_start, dim_type, dim_value, source)
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS ix_kpi_values_period ON kpi_metric_values (period_type, period_start)');

  // ประวัติการรัน job คำนวณ (ตรวจย้อนหลังได้ว่าตัวเลขชุดไหนคำนวณเมื่อไร ด้วยนิยามไหน)
  db.run(`
    CREATE TABLE IF NOT EXISTS kpi_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at  TEXT NOT NULL,
      finished_at TEXT,
      trigger     TEXT,                     -- schedule | manual | startup | import
      actor       TEXT,
      from_date   TEXT,
      to_date     TEXT,
      ok          INTEGER,
      summary     TEXT,
      error       TEXT
    )
  `);
}

module.exports = { initKpiSchema };
