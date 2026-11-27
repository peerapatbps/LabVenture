# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**LabVenture** is a water treatment plant lab data recording system for MWA (Metropolitan Waterworks Authority). It integrates with **AquaDAT** (MWA's SCADA/telemetry platform) to record, validate, and report water quality parameters across multiple stations (RWS, CDS, CWS, FWS, TPS, DPS, QWS).

The UI is bilingual but Thai-dominant. The codebase has two distinct dashboards — **Scientist** (full access, data entry) and **Operator** (shift-based monitoring with widget layout).

---

## Development Commands

### Server (Express + Node)
```bash
cd server
npm run dev        # node --watch index.js  (auto-restart on change)
npm start          # production start
```

### Client (React + Vite)
```bash
cd client
npm run dev        # Vite dev server on localhost:5173
npm run build      # build → client/dist/
```

In development, Vite proxies API calls to the server on port 8889. In production the React build is served by Express under `/labventure/` and all API calls are prefixed with `/labventure` automatically (see `client/src/api.js`).

---

## Architecture

### Stack
- **Server**: Node.js + Express (CommonJS), `node-sqlite3-wasm` (SQLite), `exceljs`, `node-fetch`
- **Client**: React 18, Vite, Tailwind CSS, TanStack Query v5, Recharts, `@nivo/sankey`, `react-grid-layout`
- **External**: AquaDAT REST API (read sensor data) + AquaDAT GraphQL API (write remarks/records)

### Key Directories
```
server/
  index.js              — app entry; route mounting; serves client/dist in prod
  services/db.js        — SQLite init, all table DDL, runtime migrations
  services/aquadat.js   — AquaDAT REST (read) + GraphQL (write) client
  services/aquadatHistory.js — polling historical AquaDAT data into aquadat_snapshots
  services/stageMonitor.js   — polls BellBeast proxy for stage number (1 = normal)
  services/dailyReport.js    — computes daily production summary from node_records
  services/dailyValidator_*.js — per-station validation logic (RWS, TPS, FWS, CWS, CHEM)
  services/excelWriter.js    — writes node_records to the Excel template files
  services/line.js           — LINE Notify push for CAR alerts
  config/
    app_settings.json   — runtime toggles (epidemic mode, marquee text, chem costs, etc.)
    aquadat_patterns.json — param patterns for scraping AquaDAT data
    schedule_overrides.json — manual overrides for recording schedule
    scenario_*.json     — threshold sets for each water quality scenario

client/src/
  api.js                — fetch wrapper (get/post/put/patch/del); BASE prefix logic
  App.jsx               — route definitions + role-based access guard (RequireAuth)
  pages/Dashboard.jsx   — Scientist dashboard (node groups, aquadat stations, streak charts)
  pages/Record.jsx      — Scientist data entry form
  pages/OpDashboard.jsx — Operator dashboard (shift calendar, station tiles, widget grid)
  pages/OpRecord.jsx    — Operator data entry form
  pages/CARLog.jsx      — Corrective Action Report log + status workflow
  pages/ChemIntake.jsx  — Chem lab QC tabs: board · receive bottles · mix (many composites per sample, overlapping) · analysis (final per composite, changeable, tagged) · external lab · สคบ-14 (pick composites) · cases · operator offset; every step undoable with reason; parts in pages/chemlab/
  pages/Report.jsx      — Daily production report viewer
  pages/ConfigEditor.jsx — Admin config editor for app_settings.json
  config/chartConfig.js — Chart thresholds, mini-chart filter definitions
```

### Data Flow
1. **Read path**: Server fetches AquaDAT sensor data via REST → stored in `aquadat_snapshots` table → served to client via `/api/aquadat/*` and `/api/data/*`.
2. **Write path**: Scientist/Operator submits form → `node_records` table → server writes to AquaDAT GraphQL and queues Excel write → failure queues (`aquadat_queue`, `excel_queue`) retry automatically.
3. **Progress tracking**: `/api/progress` computes slot completion status from `node_records` against the recording schedule (2-hourly slots + daily). Client renders dot indicators per parameter group.
4. **CAR system**: Out-of-threshold values trigger CAR entries in `car_log` with a numeric `status_code` workflow (10=issued → 20=responded → 30=approved → 50=validated → 60=closed).

### Role System
Roles: `scientist`, `operator`, `executive_3a`, `executive_3b`, `observer`, `superadmin`. Defined in `App.jsx`:`ROLE_PAGES`. Cookie-based auth (`/api/auth/me`). Superadmin name is set via `SUPERADMIN_NAME` env var.

### Scenarios
The active threshold scenario is read from `scenarios` table. Changing the active scenario switches which `scenario_*.json` file provides alert thresholds for CAR auto-generation.

---

## Environment Variables (`.env` in `server/`)

| Variable | Purpose |
|---|---|
| `PORT` | Server port (default 8889) |
| `AQUADAT_REST_BASE` | AquaDAT REST API base URL |
| `AQUADAT_GRAPHQL_URL` | AquaDAT GraphQL endpoint |
| `AQUADAT_USER` / `AQUADAT_PASS` | AquaDAT credentials |
| `SUPERADMIN_NAME` | Thai name string of the permanent superadmin |
| `BELLBEAST_STAGE_URL` | BellBeast proxy stage endpoint |
| `LINE_NOTIFY_TOKEN` | LINE Notify token for CAR push alerts |

---

## Important Patterns

- **DB access**: always import `getDb()` from `server/services/db.js`; never create a new Database instance. Schema migrations run inline in `initDb()`.
- **Time**: server always uses Thai time (GMT+7). Use `nowTH()` from `db.js` for `created_at` / timestamp columns.
- **AquaDAT 1 + 2 together**: login page has one box per system (`/api/auth/login/v1|v2`, cookies `aquadat_token` / `aquadat2_token`). The persona switch under "LabVenture" (`client/src/persona.js`, header `X-AquaDAT-Persona`) picks which system is **read/displayed**; `services/aqSession.js` resolves it per request (`req.aq`, `aqToken(req)`, AsyncLocalStorage → `services/aquadat.js` dispatches v1/v2). **Writes go to every logged-in system** via `services/aqWrite.js`, regardless of persona — every save page (OP `/api/operator/record`, Sci `/api/write/nodes`, `/api/write`) takes cfg from its own recording table (`operator_nodes.json` / `aquadat_configs.json` param_key), never from v2 patterns; only AquaDAT 1 failures are queued (`aquadat_queue.target='v1'`, `QUEUE_TARGETS` in `aqWrite.js`); AquaDAT 2 is a parallel test run — a v2 failure is only logged + warned (`systems.v2.queued=false`, "ไม่ส่งซ้ำ"), never retried, and leftover pending v2 rows are set `dead` when `queueWorker` starts. OP stage 0 (v1 offline) → Uroboros for v1 + direct write to v2 if logged in. Identity (name/role/CAR) = v1 first, else v2. URL carries the mode as `?aq=1|2` (synced in `PersonaSwitch.jsx`). OP บันทึก history (`/api/operator/history`) follows persona: v1 = GraphQL `pattern_id`, v2 = `v2_pattern_ids` in `config/aquadat_patterns.json` (same pattern numbers; v1's "(Formula)" patterns → v2 reads the plain pattern first, then the Formula one for cfg only it has, e.g. flow 1,2/39,40). Sci บันทึก Sync (`/api/aquadat/sync`) also follows persona: v1 = BellBeast process server, v2 = `aquadat_configs.json` `v2.pattern_ids` (QWS stationId 20) via `aquadat2.readPatternsHistory`; v2 sync writes `aquadat2_records` (never `node_records`), and `GET /api/write/nodes` in v2 mode serves AquaDAT-sourced params from `aquadat2_records` (saves that reach v2 are mirrored there). In v2 some QWS patterns have empty `transType` — `selectPatterns` inherits the station's type. Rule: a cfg is independent of pattern and of recording time — writes target `configparam_id` with the AquaDAT 1 slot time; v2 reads by pattern ID are a stop-gap (known wrong) until the feb API doc arrives — don't extend them. Other GraphQL-pattern paths (`aquadatHistory.js`, operator graphql-proxy, `aquadatProcess`) are v1-only. Never read `req.cookies.aquadat_token` directly.
- **API client**: client uses `get/post/put/patch/del` from `src/api.js` — never raw `fetch`. These automatically prefix `/labventure` in production.
- **TanStack Query**: all data fetching on the client goes through `useQuery` / `useMutation`. Cache invalidation is intentional — check `queryClient.invalidateQueries` calls when adding write endpoints.
- **Form templates** (blank `.xlsx`/`.docx` forms the exporters fill, e.g. `*_theme.xlsx`, `MH_report_theme.xlsx`, สคบ/สบค forms) live in `server/templates/`. `server/data/` is for working data only (monthly DailyLab files, Algae2569.xlsx; `pm_files` is leftover data from the removed แผนงาน page).
- **Excel template**: `excelWriter.js` writes into a shared Excel file. Failures enqueue to `excel_queue` for retry, not crash.
- **Chem lab**: `/api/chem-lab/*` (`routes/chemLab.js`) proxies to Uroboros `/api/chemlab/*` at `http://localhost:8888` (Uroboros port; :443 is BellBeast). LAB_* tables live in `chemlab.db` beside `Uroboros.exe` — never in `data.db` (replaced from Drive) or `chem.db` (file-swapped, read-only; active file resolved via `media\chem.current.txt`). `services.json` `chem_lab.mock=true` → in-process `services/chemLabMock.js`. Contract: `handoff/chem_lab_backend_spec.md`.
- **KPI / Outcome (CAR Lean)**: `services/kpi/*` + `/api/kpi/*`, 3 layers — L1 event (`car_steps.actor/at_th`, `notification_log`, `record_first_seen` + `node_record_log` via triggers on `node_records`/`aquadat_snapshots`), L2 fact (`kpi_*` rebuilt by job hourly + at startup), L3 `kpi_metric_values`. CAR delete is soft (`deleted_at`) — every car_log list query must filter `deleted_at IS NULL`. Change CAR status via `logCarStep()`, never a raw `INSERT INTO car_steps`. Viewer: BellBeast `/KpiQuery`. Decisions: `docs/kpi_decision_log.md`.
- **Config hot-reload**: `app_settings.json` and scenario JSON files are read from disk on each request (no restart needed for config changes).
