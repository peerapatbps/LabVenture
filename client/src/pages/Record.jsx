import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { getPersona, usePersona } from '../persona.js';
import { get, post } from '../api.js';
import { isSuperadmin, canOpenPage } from '../config/pageAccess.js';
import { initRefDate, setRefDate, confirmNonToday } from '../utils/refDate.js';
import DateSyncBar from '../components/DateSyncBar.jsx';
import ReloginModal from '../components/ReloginModal.jsx';
import ExportBar, { DosingSyncButton, SendToMgmtButton } from '../components/PrintReport.jsx';

const SLOTS_2H = ['01:00','03:00','05:00','07:00','09:00','11:00','13:00','15:00','17:00','19:00','21:00','23:00'];
const SLOTS_4H = new Set(['01:00','05:00','09:00','13:00','17:00','21:00']);
const SLOTS_12H = new Set(['09:00','21:00']);

// Returns { slot, date } based on current clock time.
// Logic: the even hour between two odd slots is the boundary.
// If minutes past that even hour > 0  → pick the higher odd slot (same day)
// If minutes past that even hour <= 0 → pick the lower  odd slot
// Edge case: lower odd = -1 (i.e., at 00:00) → slot 23:00 of previous day
function getCurrentSlotAndDate() {
  const now = new Date();
  const h = now.getHours(), m = now.getMinutes();
  const evenHour = h % 2 === 0 ? h : h + 1;
  const minutesPastEven = (h - evenHour) * 60 + m;

  let slotHour;
  let dateOffset = 0;
  if (minutesPastEven > 0) {
    slotHour = evenHour + 1;
  } else {
    slotHour = evenHour - 1;
    if (slotHour < 0) { slotHour = 23; dateOffset = -1; }
  }

  const d = new Date(now);
  if (dateOffset !== 0) d.setDate(d.getDate() + dateOffset);
  return {
    slot: `${String(slotHour).padStart(2, '0')}:00`,
    date: d.toISOString().split('T')[0],
  };
}

const DAILY_SLOT = 'daily';
const WEEKLY_SLOT = 'weekly';

// param รายวันที่ตั้ง inSlot (OC ของ CW/FW) → บันทึกในปุ่มเวลา fixedTime แทนแท็บวันละ 1 ครั้ง
// (Jar Test ก็มี fixedTime 05:00 แต่ไม่มี inSlot → อยู่แท็บรายวันตามเดิม)
function slotMatchesParam(slot, p) {
  if (p.inSlot && p.frequency === 'daily' && SLOTS_2H.includes(p.fixedTime)) return slot === p.fixedTime;
  return slotMatchesFreq(slot, p.frequency);
}

function slotMatchesFreq(slot, freq) {
  if (slot === WEEKLY_SLOT) return freq === 'weekly';
  if (slot === DAILY_SLOT) return freq === 'daily';
  if (freq === 'daily' || freq === 'weekly') return false;
  if (freq === '2h') return true;
  if (freq === '4h') return SLOTS_4H.has(slot);
  if (freq === '12h') return SLOTS_12H.has(slot);
  return false;
}

// แปลง error ดิบจาก excel_writer (stderr) เป็นข้อความที่ผู้ใช้อ่านเข้าใจ
function excelErrorText(err) {
  if (!err) return '';
  if (/ถูกเปิดค้าง|read-only/.test(err)) return 'ไฟล์ Excel ถูกเปิดค้างอยู่ (อาจเป็นที่เครื่องอื่น) — กรุณาปิดไฟล์ก่อน';
  if (/verify:/.test(err)) return 'บันทึกไฟล์แล้วแต่ค่าในไฟล์ไม่ตรงกับที่ส่งไป';
  if (/push to|No such file|WinError|ENOENT|network/i.test(err)) return 'เข้าถึงโฟลเดอร์ Excel ปลายทางไม่ได้ (เครือข่าย/สิทธิ์)';
  return err.trim().split(/\r?\n/).filter(Boolean).pop();
}

const FREQ_LABEL = { '2h': '2ชม.', '4h': '4ชม.', '12h': '12ชม.', 'daily': 'รายวัน', 'weekly': 'รายสัปดาห์' };
const COLS = 4;

// Per-node color palette: [nodeHeader, subgroupEven, subgroupOdd, cellEven, cellOdd, border]
const NODE_PALETTE = {
  RW:        ['bg-emerald-700 text-white',  'bg-emerald-100', 'bg-emerald-50',  'bg-emerald-50',  'bg-earth-DEFAULT',        'border-emerald-100'],
  Incoming:  ['bg-teal-700 text-white',     'bg-teal-100',    'bg-teal-50',     'bg-teal-50',     'bg-earth-DEFAULT',        'border-teal-100'],
  JarTest:   ['bg-violet-700 text-white',   'bg-violet-100',  'bg-violet-50',   'bg-violet-50',   'bg-earth-DEFAULT',        'border-violet-100'],
  JarTestSummary: ['bg-fuchsia-700 text-white', 'bg-fuchsia-100', 'bg-fuchsia-50', 'bg-fuchsia-50', 'bg-earth-DEFAULT', 'border-fuchsia-100'],
  CW_Phase1: ['bg-blue-800 text-white',     'bg-blue-200',    'bg-blue-100',    'bg-blue-50',     'bg-earth-DEFAULT',        'border-blue-100'],
  CW_Phase2: ['bg-indigo-800 text-white',   'bg-indigo-200',  'bg-indigo-100',  'bg-indigo-50',   'bg-earth-DEFAULT',        'border-indigo-100'],
  CW_Phase3: ['bg-sky-800 text-white',      'bg-sky-200',     'bg-sky-100',     'bg-sky-50',      'bg-earth-DEFAULT',        'border-sky-100'],
  CW_Phase4: ['bg-cyan-800 text-white',     'bg-cyan-200',    'bg-cyan-100',    'bg-cyan-50',     'bg-earth-DEFAULT',        'border-cyan-100'],
  TW12:      ['bg-orange-700 text-white',   'bg-orange-100',  'bg-orange-50',   'bg-orange-50',   'bg-earth-DEFAULT',        'border-orange-100'],
  TW34:      ['bg-amber-700 text-white',    'bg-amber-100',   'bg-amber-50',    'bg-amber-50',    'bg-earth-DEFAULT',        'border-amber-100'],
};
const DEFAULT_PALETTE = ['bg-gray-700 text-white', 'bg-gray-100', 'bg-earth-DEFAULT', 'bg-earth-DEFAULT', 'bg-earth-DEFAULT', 'border-earth-border'];

function groupBySubgroup(params) {
  const order = [];
  const map = {};
  for (const p of params) {
    const key = p.subgroup ?? '__flat__';
    if (!map[key]) { map[key] = []; order.push(key); }
    map[key].push(p);
  }
  return order.map(k => ({ subgroup: k === '__flat__' ? null : k, params: map[k] }));
}

// Langelier Saturation Index = pH − pHs  (สูตรเดียวกับ master form เช่น J62)
// pHs = (9.3 + (log10(Conduct×0.67) − 1)/10 + (−13.12·log10(Temp+273) + 34.55)) − (log10(Hardness) − 0.4 + log10(Alk))
const LANGELIER_STATIONS = ['TW1', 'TW2'];
const LANGELIER_INPUTS = ['pH', 'Conduct', 'Temp', 'Hardness', 'alk'];
function calcLangelier(pH, conduct, temp, hardness, alk) {
  const [p, c, t, h, a] = [pH, conduct, temp, hardness, alk].map(v => (v === '' || v == null ? NaN : Number(v)));
  if (![p, c, t, h, a].every(Number.isFinite) || c <= 0 || h <= 0 || a <= 0) return null;
  const pHs = (9.3 + (Math.log10(c * 0.67) - 1) / 10 + (-13.12 * Math.log10(t + 273) + 34.55))
    - (Math.log10(h) - 0.4 + Math.log10(a));
  return p - pHs;
}
const isAutoParam = paramKey => /^TW\d\.Langelier$/.test(paramKey);

function isTextParam(paramKey) {
  return /RecommendDose/.test(paramKey);
}

function isBacteriaParam(paramKey) {
  return /^Bacteria\./.test(paramKey);
}

const STATIONS = ['RW', 'CW1', 'CW2', 'CW3', 'CW4', 'TW1', 'TW2'];

function isFC(category) { return !!category?.includes('FC'); }
const DIVISIONS = [
  'Division Bacillariophyceae',
  'Division Chlorophyta',
  'Division Cyanophyta',
  'Division Euglenophyta',
  'Division Cryptophyta',
  'Division Pyrrhophyta',
  'Division Chrysophyta',
];

function AlgaeSpeciesPanel({ selectedDate, onSpeciesChange, canRecord = true }) {
  const [station, setStation] = useState('RW');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState({}); // { [station]: [{species_id, species_name, division, category, count}] }
  const [showAddForm, setShowAddForm] = useState(false);
  const [addForm, setAddForm] = useState({ division: '', species_name: '', category: '' });
  const [saveStatus, setSaveStatus] = useState(null);
  const qc = useQueryClient();

  const { data: searchResults = [] } = useQuery({
    queryKey: ['algae-species-search', query],
    queryFn: () => get(`/api/algae/species?q=${encodeURIComponent(query)}`),
    staleTime: 5000,
  });

  const { data: existingRecords } = useQuery({
    queryKey: ['algae-records', selectedDate, station],
    queryFn: () => get(`/api/algae/records?date=${selectedDate}&station=${station}`),
  });

  // Pre-fill from DB when switching station or date
  useEffect(() => {
    if (!existingRecords || existingRecords.length === 0) return;
    setSelected(prev => {
      if (prev[station]?.length > 0) return prev; // don't overwrite in-progress edits
      return {
        ...prev,
        [station]: existingRecords.map(r => ({ species_id: r.species_id, species_name: r.species_name, division: r.division, category: r.category, count: r.count ?? '' })),
      };
    });
  }, [existingRecords, station]);

  useEffect(() => { onSpeciesChange?.(selected); }, [selected]);

  const stationSelected = selected[station] ?? [];
  const selectedIds = new Set(stationSelected.map(s => s.species_id));

  function addSpecies(sp) {
    if (selectedIds.has(sp.id)) return;
    setSelected(prev => ({
      ...prev,
      [station]: [...(prev[station] ?? []), { species_id: sp.id, species_name: sp.species_name, division: sp.division, category: sp.category, count: '' }],
    }));
  }

  function removeSpecies(species_id) {
    setSelected(prev => ({ ...prev, [station]: (prev[station] ?? []).filter(s => s.species_id !== species_id) }));
  }

  function setCount(species_id, val) {
    setSelected(prev => ({
      ...prev,
      [station]: (prev[station] ?? []).map(s => s.species_id === species_id ? { ...s, count: val } : s),
    }));
  }

  async function handleSave() {
    if (!confirmNonToday(selectedDate)) return;
    setSaveStatus('saving');
    const items = stationSelected.map(s => ({ species_id: s.species_id, count: s.count === '' ? null : Number(s.count) }));
    try {
      await post('/api/algae/records', { date: selectedDate, station, items });
      qc.invalidateQueries(['algae-records', selectedDate, station]);
      setSaveStatus('ok');
      setTimeout(() => setSaveStatus(null), 2000);
    } catch {
      setSaveStatus('error');
    }
  }

  async function handleAddSpecies() {
    if (!addForm.species_name.trim()) return;
    try {
      const newSp = await post('/api/algae/species', addForm);
      qc.invalidateQueries(['algae-species-search']);
      addSpecies(newSp);
      setAddForm({ division: '', species_name: '', category: '' });
      setShowAddForm(false);
    } catch (e) {
      alert(e.message || 'เกิดข้อผิดพลาด');
    }
  }

  return (
    <div className="rounded-xl shadow-sm border border-rose-200 overflow-hidden">
      {/* Header */}
      <div className="bg-rose-700 text-white px-4 py-2.5 flex items-center justify-between">
        <span className="text-sm font-bold">บันทึกชนิดสาหร่าย</span>
        <button
          onClick={() => setShowAddForm(v => !v)}
          className="text-xs bg-rose-500 hover:bg-rose-400 px-2.5 py-1 rounded-lg transition-colors"
        >
          + เพิ่มสาหร่ายใหม่
        </button>
      </div>

      {/* Add species form */}
      {showAddForm && (
        <div className="bg-rose-50 border-b border-rose-200 px-4 py-3 space-y-2">
          <p className="text-xs font-bold text-rose-800">เพิ่มชนิดสาหร่ายใหม่</p>
          <select
            value={addForm.division}
            onChange={e => setAddForm(f => ({ ...f, division: e.target.value }))}
            className="w-full border border-rose-200 rounded-lg px-3 py-1.5 text-sm"
          >
            <option value="">— เลือก Division —</option>
            {DIVISIONS.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
          <input
            placeholder="ชื่อสาหร่าย (เช่น Navicula sp.)"
            value={addForm.species_name}
            onChange={e => setAddForm(f => ({ ...f, species_name: e.target.value }))}
            className="w-full border border-rose-200 rounded-lg px-3 py-1.5 text-sm"
          />
          <input
            placeholder="หมวด (FC Algae, PW Algae, TOX Algae, ...)"
            value={addForm.category}
            onChange={e => setAddForm(f => ({ ...f, category: e.target.value }))}
            className="w-full border border-rose-200 rounded-lg px-3 py-1.5 text-sm"
          />
          <div className="flex gap-2">
            <button onClick={handleAddSpecies} className="bg-rose-700 text-white text-sm px-4 py-1.5 rounded-lg hover:bg-rose-600">บันทึก</button>
            <button onClick={() => setShowAddForm(false)} className="text-sm px-4 py-1.5 rounded-lg border border-rose-200 hover:bg-rose-100">ยกเลิก</button>
          </div>
        </div>
      )}

      <div className="p-3 space-y-3">
        {/* Station tabs */}
        <div className="flex gap-2">
          {STATIONS.map(st => (
            <button
              key={st}
              onClick={() => setStation(st)}
              className={`px-4 py-1.5 rounded-lg text-sm font-medium border transition-colors
                ${station === st ? 'bg-rose-700 text-white border-rose-700' : 'bg-earth-DEFAULT text-rose-700 border-rose-200 hover:border-rose-500'}`}
            >
              {st}
            </button>
          ))}
        </div>

        {/* Search */}
        <input
          type="text"
          placeholder="ค้นหาชนิดสาหร่าย..."
          value={query}
          onChange={e => setQuery(e.target.value)}
          className="w-full border border-earth-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-rose-300"
        />

        {/* Search results */}
        {searchResults.length > 0 && (
          <div className="border border-earth-border rounded-lg max-h-48 overflow-y-auto divide-y divide-earth-border">
            {searchResults.map(sp => {
              const already = selectedIds.has(sp.id);
              return (
                <button
                  key={sp.id}
                  onClick={() => addSpecies(sp)}
                  disabled={already}
                  className={`w-full text-left px-3 py-2 text-sm hover:bg-rose-50 transition-colors flex items-center justify-between
                    ${already ? 'opacity-40 cursor-not-allowed' : ''}`}
                >
                  <span>
                    <span className="font-medium">{sp.species_name}</span>
                    {sp.category && <span className="ml-2 text-xs text-earth-ink3">{sp.category}</span>}
                  </span>
                  {already ? <span className="text-xs text-green-600">✓</span> : <span className="text-xs text-rose-400">+ เลือก</span>}
                </button>
              );
            })}
          </div>
        )}

        {/* Selected species */}
        {stationSelected.length > 0 ? (
          <div className="space-y-1">
            <p className="text-xs font-bold text-earth-ink2">รายการที่เลือก ({station})</p>
            {stationSelected.map(sp => (
              <div key={sp.species_id} className="flex items-center gap-2 bg-rose-50 border border-rose-100 rounded-lg px-3 py-1.5">
                <span className="flex-1 text-sm font-medium text-earth-ink">{sp.species_name}</span>
                <input
                  type="number"
                  step="any"
                  inputMode="decimal"
                  value={sp.count}
                  onChange={e => setCount(sp.species_id, e.target.value)}
                  placeholder="—"
                  className="w-28 border border-rose-200 rounded-md px-2 py-1 text-sm text-center font-semibold focus:outline-none focus:ring-2 focus:ring-rose-300 bg-earth-DEFAULT"
                />
                <span className="text-xs text-earth-ink3 whitespace-nowrap">cells/100mL</span>
                <button onClick={() => removeSpecies(sp.species_id)} className="text-rose-400 hover:text-rose-600 text-base leading-none">×</button>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-center text-earth-ink3 text-sm py-2">ยังไม่มีรายการ — ค้นหาและเลือกสาหร่าย</p>
        )}

        {/* Save button */}
        <button
          onClick={handleSave}
          disabled={stationSelected.length === 0 || saveStatus === 'saving' || !canRecord}
          title={!canRecord ? 'ปิดการบันทึกเมื่ออยู่ใน Bypass Mode' : undefined}
          className="w-full bg-rose-700 hover:bg-rose-600 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold py-3 rounded-xl transition-colors text-sm"
        >
          {saveStatus === 'saving' ? 'กำลังบันทึก...' : saveStatus === 'ok' ? '✅ บันทึกสำเร็จ' : `บันทึกสาหร่าย ${station} (${stationSelected.length} ชนิด)`}
        </button>
        {saveStatus === 'error' && <p className="text-red-600 text-sm text-center">เกิดข้อผิดพลาด กรุณาลองใหม่</p>}

      </div>
    </div>
  );
}

export default function Record() {
  const [selectedDate, setSelectedDate] = useState(() =>
    initRefDate(new URLSearchParams(window.location.search).get('date'))
  );
  const [selectedSlot, setSelectedSlot] = useState(() => {
    const urlSlot = new URLSearchParams(window.location.search).get('slot');
    return urlSlot || getCurrentSlotAndDate().slot;
  });
  const [values, setValues] = useState({});
  const [submitted, setSubmitted] = useState(false);
  const [saveWarnings, setSaveWarnings] = useState(null); // { aquadat, excel } จาก /api/write/nodes
  const [saveSystems, setSaveSystems] = useState(null);   // { v1: {ok}, v2: {ok,error} } ผลส่งแยกระบบ
  const [excelFail, setExcelFail] = useState(null);       // popup: { error, retried, done }
  const [carPrompts, setCarPrompts] = useState([]);
  const [algaeSpecies, setAlgaeSpecies] = useState({});
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);
  const qc = useQueryClient();
  const [stage, setStage] = useState(null); // null = ยังไม่รู้ (รอ /stage ครั้งแรก) — อย่า assume ว่าออนไลน์
  const autoSwitchFiredRef = useRef(false);
  // true เมื่อ user เลือกหลักเวลาเอง (หรือมาจาก ?slot=) → หยุด auto-follow นาฬิกา
  // reset เองเมื่อ F5 หรือออกไปหน้าอื่นแล้วกลับมา (component remount)
  const userPickedSlotRef = useRef(!!new URLSearchParams(window.location.search).get('slot'));

  const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().split('T')[0];

  async function syncDateToDb(date) {
    const result = await post('/api/aquadat/sync', { date });
    qc.invalidateQueries({ queryKey: ['progress-nodes', date] });
    qc.invalidateQueries({ queryKey: ['progress-nodes-today', date] });
    return result;
  }

  async function handleSync() {
    setSyncing(true); setSyncMsg(null);
    try {
      const result = await syncDateToDb(selectedDate);
      const inserted = result.inserted ?? 0;
      const src = result.source === 'aquadat2' ? 'AquaDAT 2' : 'AquaDAT 1';   // sync ตามโหมดที่เลือก (ปุ่มใต้ LabVenture)
      setSyncMsg(inserted === 0 ? `${src} ไม่มีข้อมูลวันนี้` : `อัปเดตจาก ${src} ${inserted} รายการ`);
    } catch (e) {
      setSyncMsg(`เชื่อมต่อ ${getPersona() === 'v2' ? 'AquaDAT 2' : 'AquaDAT 1'} ไม่ได้${e?.message && e.message !== 'Unauthorized' ? ` — ${e.message.slice(0, 60)}` : ''}`);
    } finally {
      setSyncing(false);
      setTimeout(() => setSyncMsg(null), 3000);
    }
  }

  function handleDateChange(newDate) {
    setSelectedDate(newDate);
    setRefDate(newDate);
    setValues({});
    setSubmitted(false);
    setCarPrompts([]);
    syncDateToDb(newDate).catch(() => {});
  }

  // Auto-update slot every minute based on wall clock — only when viewing today
  useEffect(() => {
    if (selectedDate !== today) return;
    const tick = () => {
      if (userPickedSlotRef.current) return;
      const { slot } = getCurrentSlotAndDate();
      setSelectedSlot(prev => {
        if (prev !== slot) { setValues({}); setSubmitted(false); setCarPrompts([]); }
        return slot;
      });
    };
    const id = setInterval(tick, 60_000);
    return () => clearInterval(id);
  }, [selectedDate, today]);

  // Poll AquaDAT stage every 30s
  useEffect(() => {
    let cancelled = false;
    async function fetchStage() {
      try {
        const { stage: s } = await get('/api/operator/stage');
        if (!cancelled) setStage(s);
      } catch {}
    }
    fetchStage();
    const id = setInterval(fetchStage, 30_000);
    return () => { cancelled = true; clearInterval(id); };
  }, []);

  const { data: progress } = useQuery({
    queryKey: ['progress-nodes', selectedDate],
    queryFn: () => get(`/api/progress/nodes-today?date=${selectedDate}`),
    refetchInterval: selectedDate === today ? 30000 : false,
  });

  // slot → { anyDue, allDone } across ALL params
  const slotStatus = useMemo(() => {
    const map = {};
    for (const node of progress?.nodes ?? []) {
      for (const param of node.params) {
        if (param.skip_progress) continue;
        for (const s of param.slots) {
          if (!map[s.slot]) map[s.slot] = { anyDue: false, allDone: true };
          if (s.due) map[s.slot].anyDue = true;
          if (s.due && !s.done) map[s.slot].allDone = false;
        }
      }
    }
    return map;
  }, [progress]);

  const { data: nodesConfig } = useQuery({ queryKey: ['nodes-config'], queryFn: () => get('/api/config/nodes') });
  // เกณฑ์ ณ วัน/รอบที่เลือก (scenario_periods) — ดูย้อนหลังข้ามวันที่เปลี่ยนสถานการณ์ก็ได้เกณฑ์ของตอนนั้น
  const { data: scenario } = useQuery({
    queryKey: ['active-scenario', 'at', selectedDate, selectedSlot],
    queryFn: () => get(`/api/scenarios/at?date=${selectedDate}&slot=${encodeURIComponent(selectedSlot)}`),
    enabled: !!selectedDate && !!selectedSlot,
  });
  // ครั้งที่เกินเกณฑ์ติดกันก่อนรอบนี้ → เกินครั้งแรก = น้ำเงิน, เกินต่อเนื่อง = แดง (กติกาเดียวกับ Dashboard / MHxView)
  const { data: streaks } = useQuery({
    queryKey: ['streaks', selectedDate, selectedSlot],
    queryFn: () => get(`/api/scenarios/streaks?date=${selectedDate}&slot=${encodeURIComponent(selectedSlot)}`),
    enabled: !!selectedDate && !!selectedSlot,
  });

  // Pre-fill from DB whenever date, slot or AquaDAT mode changes
  // โหมด AquaDAT 2: param ที่มาจาก AquaDAT แสดงค่าจาก AquaDAT 2 (server เลือกตาม persona → existingValues.source)
  const persona = usePersona();
  const { data: existingValues } = useQuery({
    queryKey: ['node-values', persona, selectedDate, selectedSlot],
    queryFn: () => get(`/api/write/nodes?date=${selectedDate}&slot=${encodeURIComponent(selectedSlot)}`),
    enabled: !!selectedDate && !!selectedSlot,
  });
  useEffect(() => {
    if (existingValues?.values) setValues(existingValues.values);
  }, [existingValues]);

  // Auto-fill Biological Analysis values from algae species counts
  useEffect(() => {
    if (selectedSlot !== WEEKLY_SLOT) return;
    setValues(prev => {
      const next = { ...prev };
      for (const st of STATIONS) {
        const species = algaeSpecies[st] ?? [];
        const total = species.reduce((s, sp) => s + (Number(sp.count) || 0), 0);
        const fc = species.filter(sp => isFC(sp.category)).reduce((s, sp) => s + (Number(sp.count) || 0), 0);
        next[`Algae.${st}.Total`] = total > 0 ? String(total) : '';
        next[`Algae.${st}.ClogFilter`] = fc > 0 ? String(fc) : '';
      }
      return next;
    });
  }, [algaeSpecies, selectedSlot]);

  // Langelier ของ TW1/TW2 (รอบ 09:00, 21:00) คำนวณจากสูตรเดียวกับ master form — ไม่ให้กรอกเอง
  const langelierDeps = LANGELIER_STATIONS.flatMap(st => LANGELIER_INPUTS.map(f => values[`${st}.${f}`])).join('|');
  useEffect(() => {
    setValues(prev => {
      let changed = false;
      const next = { ...prev };
      for (const st of LANGELIER_STATIONS) {
        const key = `${st}.Langelier`;
        const v = calcLangelier(prev[`${st}.pH`], prev[`${st}.Conduct`], prev[`${st}.Temp`], prev[`${st}.Hardness`], prev[`${st}.alk`]);
        const s = v === null ? '' : v.toFixed(2);
        if ((prev[key] ?? '') !== s) { next[key] = s; changed = true; }
      }
      return changed ? next : prev;
    });
  }, [langelierDeps]); // eslint-disable-line

  const thresholdMap = useMemo(() => {
    const map = {};
    for (const t of scenario?.thresholds ?? []) map[t.param_key] = t;
    return map;
  }, [scenario]);

  // Nodes with only params relevant to selected slot
  const visibleNodes = useMemo(() => {
    if (!nodesConfig?.nodes) return [];
    return nodesConfig.nodes
      .map(node => ({
        ...node,
        params: node.parameters.filter(p => slotMatchesParam(selectedSlot, p)),
      }))
      .filter(node => node.params.length > 0)
      .sort((a, b) => a.sort - b.sort);
  }, [nodesConfig, selectedSlot]);

  const allParamKeys = useMemo(() => visibleNodes.flatMap(n => n.params.map(p => p.param_key)), [visibleNodes]);

  function isOutOfRange(param_key, value) {
    const t = thresholdMap[param_key];
    if (!t || value === '' || value === undefined) return false;
    const v = parseFloat(value);
    if (isNaN(v)) return false;
    if (t.max !== null && t.max !== undefined && v > t.max) return true;
    if (t.min !== null && t.min !== undefined && v < t.min) return true;
    return false;
  }

  // null = ในเกณฑ์ · 'first' = เกินครั้งแรก (น้ำเงิน) · 'repeat' = เกินต่อจากรอบก่อน (แดง)
  function breachLevel(param_key, value) {
    if (!isOutOfRange(param_key, value)) return null;
    return (streaks?.[param_key]?.streak || 0) >= 1 ? 'repeat' : 'first';
  }

  function getThresholdLabel(param_key) {
    const t = thresholdMap[param_key];
    if (!t) return null;
    const parts = [];
    if (t.min !== null && t.min !== undefined) parts.push(`≥${t.min}`);
    if (t.max !== null && t.max !== undefined) parts.push(`≤${t.max}`);
    return parts.join(' – ') || null;
  }

  const filledKeys = allParamKeys.filter(k => values[k] !== '' && values[k] !== undefined);
  const canSubmit = allParamKeys.length > 0 && filledKeys.length > 0;

  const isRetroactive = selectedDate < today;

  // Load snapshots for past dates (to detect changes)
  const { data: snapshots } = useQuery({
    queryKey: ['snapshots', selectedDate],
    queryFn: () => get(`/api/progress/snapshots?date=${selectedDate}`),
    enabled: isRetroactive,
  });

  const [confirmDialog, setConfirmDialog] = useState({ open: false, diffs: [], keysToSubmit: [] });

  const { data: queueStatus } = useQuery({
    queryKey: ['aquadat-queue'],
    queryFn: () => get('/api/write/queue'),
    refetchInterval: 30000,
  });
  const queueCount = queueStatus?.count ?? 0;
  const excelQueueCount = queueStatus?.excel_count ?? 0;

  const retryMutation = useMutation({
    mutationFn: () => post('/api/write/queue/retry'),
    onSettled: () => qc.invalidateQueries({ queryKey: ['aquadat-queue'] }),
  });

  const excelRetryMutation = useMutation({
    mutationFn: () => post('/api/write/queue/retry-excel'),
    onSuccess: (r) => {
      if (r?.ok) setExcelFail({ error: null, retried: true, done: true });
      else setExcelFail(f => ({ ...f, error: r?.last_error ?? f?.error, retried: true, done: false }));
    },
    onError: (e) => setExcelFail(f => ({ ...f, error: e.message, retried: true, done: false })),
    onSettled: () => qc.invalidateQueries({ queryKey: ['aquadat-queue'] }),
  });

  const { data: meData } = useQuery({ queryKey: ['me'], queryFn: () => get('/api/auth/me') });
  const me = meData;
  const bypassRole = (me?.bypass && me?.role && !isSuperadmin(me)) ? me.role : null;
  const canRecord = !bypassRole || stage === 0;

  // Auto-switch real scientist login → bypass when stage drops to 0.
  // Placed after `me` declaration so deps array evaluates without TDZ error.
  // Fires when either `stage` or `me` resolves, handling the initial-load race.
  useEffect(() => {
    if (stage !== 0) { autoSwitchFiredRef.current = false; return; }
    if (autoSwitchFiredRef.current) return;
    if (!me || me.bypass) return;
    if (me.role !== 'scientist') return;
    autoSwitchFiredRef.current = true;
    post('/api/auth/bypass', { role: 'scientist' })
      .then(() => qc.invalidateQueries({ queryKey: ['me'] }))
      .catch(() => { autoSwitchFiredRef.current = false; });
  }, [stage, me?.bypass, me?.role, qc]); // eslint-disable-line

  // ── กรณีที่ 4: ผู้บันทึกรายผลัด ──
  // ออฟไลน์ (bypass) → ต้องเลือกชื่อจาก whitelist กลุ่ม 1 ก่อนบันทึก
  // ออนไลน์ (login จริง) → dropdown ล็อกเป็นชื่อผู้ login (server ให้ชื่อ login มาก่อนชื่อที่เลือกในผลัดเดียวกัน)
  const isBypass = !!me?.bypass;
  const { data: recorderList = [] } = useQuery({
    queryKey: ['write-recorders'],
    queryFn: () => get('/api/write/recorders'),
    enabled: isBypass,
  });
  const [recorderPick, setRecorderPick] = useState(() => {
    try { return sessionStorage.getItem('record.recorderPick') || ''; } catch { return ''; }
  });
  function pickRecorder(name) {
    setRecorderPick(name);
    try { sessionStorage.setItem('record.recorderPick', name); } catch {}
  }
  // ออฟไลน์รอบถัดไปหลังเคย login จริง → เลือกชื่อคนที่ login ไว้ให้ก่อน (เปลี่ยนได้) — ทำครั้งเดียวต่อช่วงออฟไลน์
  // gcTime 0 + รอ isFetching จบ: กันอ่านผลเก่าที่ cache ไว้จากช่วงออฟไลน์ก่อน (ตอนนั้นยังไม่มีคน login) แล้วตัดสินผิด
  const { data: savedLogin, isFetching: savedFetching } = useQuery({
    queryKey: ['auth-saved', isBypass],
    queryFn: () => get('/api/auth/saved'),
    enabled: isBypass,
    gcTime: 0,
  });
  const preselectDoneRef = useRef(false);
  useEffect(() => {
    if (!isBypass) { preselectDoneRef.current = false; return; }
    if (preselectDoneRef.current || !savedLogin || savedFetching || recorderList.length === 0) return;
    preselectDoneRef.current = true;
    const name = savedLogin.available ? savedLogin.name : null;
    if (!recorderPick && name && recorderList.some(p => p.name === name)) pickRecorder(name);
  }, [isBypass, savedLogin, savedFetching, recorderList]); // eslint-disable-line

  // ชื่อที่เลือกไว้ต้องยังอยู่ใน whitelist (กันค่าค้างจาก session ก่อน)
  const pickValid = recorderList.some(p => p.name === recorderPick);
  const recorderName = isBypass ? (pickValid ? recorderPick : '') : (me?.name ?? '');
  const needRecorder = isBypass && !recorderName;

  // ระบบกลับมา stage 1 ระหว่างใช้ bypass → บังคับ login ใหม่ด้วย popup กลางจอ (ชื่อผู้ login จะแทน dropdown)
  // ไม่เปลี่ยนหน้า → ค่าที่กรอกค้างไว้ไม่หาย; ถ้าระบบกลับไปออฟไลน์ระหว่างนั้น popup หายเอง
  const needRelogin = stage === 1 && !!bypassRole;
  function handleRelogin() {
    try { sessionStorage.removeItem('record.recorderPick'); } catch {}
    setRecorderPick('');
    qc.invalidateQueries({ queryKey: ['me'] });
    qc.invalidateQueries({ queryKey: ['auth-saved'] });
  }

  const mutation = useMutation({
    mutationFn: async (keysToSubmit) => {
      const records = keysToSubmit.map(k => ({
        param_key: k,
        trans_dtm: selectedDate,
        trans_time: selectedSlot,
        trans_value: String(values[k]),
      }));
      return post('/api/write/nodes', { records, plant_id: nodesConfig.plant_id, recorder_name: recorderName || null });
    },
    onSuccess: (data) => {
      const oor = allParamKeys.filter(k => isOutOfRange(k, values[k]));
      setCarPrompts(oor);
      setSubmitted(true);
      setSaveWarnings(data?.warnings ?? null);
      setSaveSystems(data?.aquadatSystems ?? null);
      if (data?.warnings?.excel) setExcelFail({ error: data.warnings.excel, retried: false, done: false });
      qc.invalidateQueries({ queryKey: ['progress-nodes', selectedDate] });
      qc.invalidateQueries({ queryKey: ['progress-nodes-today', selectedDate] });
      qc.invalidateQueries({ queryKey: ['aquadat-queue'] });
      qc.invalidateQueries({ queryKey: ['streaks'] });
    },
  });

  function handleSubmit() {
    if (!canRecord || needRecorder) return;
    if (!confirmNonToday(selectedDate)) return;
    setSubmitted(false);
    setCarPrompts([]);

    if (isRetroactive && snapshots && Object.keys(snapshots).length > 0) {
      // Build diff list: filled params where value differs from snapshot
      const diffs = [];
      const keysToSubmit = [];
      for (const k of filledKeys) {
        const snapKey = `${k}|${selectedSlot}`;
        const snapshotVal = snapshots[snapKey] ?? null;
        const myVal = String(values[k]);
        if (snapshotVal === null || myVal !== snapshotVal) {
          const node = visibleNodes.find(n => n.params.some(p => p.param_key === k));
          const param = node?.params.find(p => p.param_key === k);
          diffs.push({ key: k, label: param?.label ?? k, unit: param?.unit ?? '', snapshotVal, myVal });
          keysToSubmit.push(k);
        }
      }
      if (diffs.length === 0) {
        // All values match snapshot — nothing changed, but still allow save
        mutation.mutate(filledKeys);
        return;
      }
      setConfirmDialog({ open: true, diffs, keysToSubmit });
      return;
    }

    mutation.mutate(filledKeys);
  }

  function handleConfirm() {
    if (!canRecord || needRecorder) { setConfirmDialog(d => ({ ...d, open: false })); return; }
    setConfirmDialog(d => ({ ...d, open: false }));
    mutation.mutate(confirmDialog.keysToSubmit);
  }

  function handleSlotChange(slot) {
    userPickedSlotRef.current = true;
    setSelectedSlot(slot);
    setValues({});
    setSubmitted(false);
    setCarPrompts([]);
  }

  const currentSlot = getCurrentSlotAndDate().slot;

  return (
    <div className="w-full space-y-4">
      {needRelogin && <ReloginModal offlineRecorder={recorderName || null} onSuccess={handleRelogin} />}
      {/* Retroactive confirm modal */}
      {excelFail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
          <div className="bg-earth rounded-2xl shadow-xl max-w-md w-full p-6 space-y-4">
            {excelFail.done ? (
              <>
                <h2 className="text-base font-bold text-emerald-700">✅ เขียน Excel สำเร็จแล้ว</h2>
                <p className="text-sm text-earth-ink2">ข้อมูลที่ค้างอยู่ถูกเขียนลงไฟล์ Excel เรียบร้อย</p>
              </>
            ) : (
              <>
                <h2 className="text-base font-bold text-red-700">⚠️ บันทึก Excel ไม่สำเร็จ</h2>
                <p className="text-sm text-earth-ink2">
                  ข้อมูลถูกบันทึกในระบบแล้ว แต่ยังไม่ได้เขียนลงไฟล์ Excel
                </p>
                <div className="text-sm px-3 py-2 bg-red-50 border border-red-200 rounded-lg text-red-700">
                  {excelErrorText(excelFail.error)}
                </div>
                {excelFail.retried && !excelRetryMutation.isPending && (
                  <p className="text-sm text-amber-700">ลองใหม่แล้วยังไม่สำเร็จ</p>
                )}
                <p className="text-xs text-earth-ink3">
                  ถ้ากดปิด ข้อมูลยังอยู่ในคิว — ระบบจะลองเขียนใหม่อัตโนมัติในรอบถัดไป (ทุก 5 นาที)
                </p>
              </>
            )}
            <div className="flex gap-3">
              <button
                onClick={() => setExcelFail(null)}
                className="flex-1 px-4 py-2.5 rounded-xl border border-earth-border text-sm text-earth-ink2 hover:bg-earth-DEFAULT transition-colors"
              >
                ปิด
              </button>
              {!excelFail.done && (
                <button
                  onClick={() => excelRetryMutation.mutate()}
                  disabled={excelRetryMutation.isPending}
                  className="flex-1 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-semibold transition-colors"
                >
                  {excelRetryMutation.isPending ? 'กำลังลองใหม่...' : 'Retry'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {confirmDialog.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
          <div className="bg-earth rounded-2xl shadow-xl max-w-md w-full p-6 space-y-4">
            <h2 className="text-base font-bold text-earth-ink">ยืนยันการบันทึกย้อนหลัง</h2>
            <p className="text-sm text-earth-ink2">ค่าต่อไปนี้ต่างจากข้อมูล AquaDAT — จะบันทึกเฉพาะค่าที่มีการเปลี่ยนแปลง:</p>
            <div className="max-h-60 overflow-y-auto space-y-1.5">
              {confirmDialog.diffs.map(d => (
                <div key={d.key} className="flex justify-between text-sm px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg">
                  <span className="font-medium text-earth-ink">{d.label}</span>
                  <span className="text-earth-ink2">
                    {d.snapshotVal !== null
                      ? <><span className="text-earth-ink3">{d.snapshotVal}</span>{' → '}<span className="text-amber-700 font-semibold">{d.myVal}</span></>
                      : <span className="text-blue-700 font-semibold">{d.myVal} (ใหม่)</span>
                    }
                    {d.unit && <span className="ml-1 text-earth-ink3">{d.unit}</span>}
                  </span>
                </div>
              ))}
            </div>
            <div className="flex gap-3">
              <button
                onClick={() => setConfirmDialog(d => ({ ...d, open: false }))}
                className="flex-1 px-4 py-2.5 rounded-xl border border-earth-border text-sm text-earth-ink2 hover:bg-earth-DEFAULT transition-colors"
              >
                ยกเลิก
              </button>
              <button
                onClick={handleConfirm}
                disabled={!canRecord || needRecorder}
                className="flex-1 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-semibold transition-colors"
              >
                ยืนยันบันทึก {confirmDialog.keysToSubmit.length} ค่า
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-2xl font-bold text-earth-ink">
          บันทึกข้อมูล
          {isRetroactive && (
            <span className="ml-2 text-sm font-normal text-amber-600 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200">
              ย้อนหลัง
            </span>
          )}
        </h1>
        <DateSyncBar
          date={selectedDate}
          onDateChange={handleDateChange}
          onSync={handleSync}
          syncing={syncing}
          syncMsg={syncMsg}
          maxDate={today}
        />
      </div>

      {/* Time slot selector */}
      <div className="bg-earth-DEFAULT rounded-xl p-4 shadow-sm border border-earth-border space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-earth-ink3 whitespace-nowrap">เลือกรอบเวลา</p>
          <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
            <span className={`flex items-center gap-1 text-xs font-medium whitespace-nowrap ${
              stage == null ? 'text-earth-ink3' : stage === 0 ? 'text-red-500' : stage === 2 ? 'text-amber-500' : 'text-emerald-600'
            }`}>
              <span className={`inline-block w-2 h-2 rounded-full ${
                stage == null ? 'bg-gray-300' : stage === 0 ? 'bg-red-500' : stage === 2 ? 'bg-amber-400' : 'bg-emerald-500'
              }`} />
              {stage == null ? '…' : stage === 0 ? 'ออฟไลน์' : stage === 2 ? 'ซิงค์' : (existingValues?.source === 'aquadat2' ? 'AquaDAT 2' : 'AquaDAT 1')}
            </span>
            {/* กรณีที่ 4: ผู้บันทึก — ออฟไลน์เลือกจาก whitelist กลุ่ม 1 / ออนไลน์ล็อกเป็นชื่อผู้ login */}
            {isBypass ? (
              <select
                id="recorder-pick"
                aria-label="ผู้บันทึก"
                value={pickValid ? recorderPick : ''}
                onChange={e => pickRecorder(e.target.value)}
                className={`max-w-[220px] border rounded-lg px-2 py-1 text-xs text-earth-ink focus:outline-none focus:ring-2 focus:ring-brand ${needRecorder ? 'border-red-400 bg-red-50' : 'border-earth-border bg-earth-DEFAULT'}`}
              >
                <option value="">— เลือกผู้บันทึก —</option>
                {recorderList.map(p => (
                  <option key={p.name} value={p.name}>{p.name}{p.position_label ? ` · ${p.position_label}` : ''}</option>
                ))}
              </select>
            ) : recorderName ? (
              <select id="recorder-pick" aria-label="ผู้บันทึก" value={recorderName} disabled
                className="max-w-[220px] border border-earth-border rounded-lg px-2 py-1 text-xs bg-earth-DEFAULT text-earth-ink2 cursor-not-allowed">
                <option value={recorderName}>{recorderName}</option>
              </select>
            ) : null}
            {(queueCount > 0 || excelQueueCount > 0) && (
              <button
                onClick={() => retryMutation.mutate()}
                disabled={retryMutation.isPending}
                className="flex items-center gap-1.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white text-xs font-semibold px-3 py-1.5 rounded-lg transition-colors"
              >
                {retryMutation.isPending ? 'กำลังส่ง...' : `⚠️ ค้าง ${[queueCount > 0 && `AquaDAT ${queueCount}`, excelQueueCount > 0 && `Excel ${excelQueueCount}`].filter(Boolean).join(' · ')} รายการ — ส่งใหม่`}
              </button>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {SLOTS_2H.map(slot => {
            const isActive = slot === selectedSlot;
            const isCurrent = slot === currentSlot;
            const st = slotStatus[slot];
            const color = !st?.anyDue ? 'none' : st.allDone ? 'green' : 'red';
            return (
              <button
                key={slot}
                onClick={() => handleSlotChange(slot)}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors touch-target
                  ${isActive
                    ? 'bg-brand text-white border-brand'
                    : color === 'green'
                    ? 'bg-green-100 border-green-400 text-green-800 hover:bg-green-200'
                    : color === 'red'
                    ? 'bg-red-100 border-red-400 text-red-800 hover:bg-red-200'
                    : 'bg-earth-DEFAULT text-earth-ink2 border-earth-border hover:border-brand hover:text-brand'
                  }`}
              >
                {slot}
                {isCurrent && !isActive && <span className="ml-1 text-xs opacity-60">←</span>}
              </button>
            );
          })}
          {(() => {
            const st = slotStatus['daily'];
            const color = !st?.anyDue ? 'none' : st.allDone ? 'green' : 'red';
            const isActive = selectedSlot === DAILY_SLOT;
            return (
              <button
                onClick={() => handleSlotChange(DAILY_SLOT)}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors touch-target
                  ${isActive
                    ? 'bg-purple-600 text-white border-purple-600'
                    : color === 'green'
                    ? 'bg-green-100 border-green-400 text-green-800 hover:bg-green-200'
                    : color === 'red'
                    ? 'bg-red-100 border-red-400 text-red-800 hover:bg-red-200'
                    : 'bg-earth-DEFAULT text-purple-600 border-purple-200 hover:border-purple-600'
                  }`}
              >
                วันละ 1 ครั้ง
              </button>
            );
          })()}
          {(() => {
            const isActive = selectedSlot === WEEKLY_SLOT;
            return (
              <button
                onClick={() => handleSlotChange(WEEKLY_SLOT)}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors touch-target
                  ${isActive
                    ? 'bg-rose-700 text-white border-rose-700'
                    : 'bg-earth-DEFAULT text-rose-700 border-rose-200 hover:border-rose-700 hover:text-rose-700'
                  }`}
              >
                สัปดาห์ละ 1 ครั้ง
              </button>
            );
          })()}
          <DosingSyncButton key={'dose' + selectedDate} date={selectedDate} className="ml-auto" />
          <ExportBar key={selectedDate} date={selectedDate} weekly={selectedSlot === WEEKLY_SLOT} />
          <SendToMgmtButton key={'send' + selectedDate} date={selectedDate} weekly={selectedSlot === WEEKLY_SLOT} />
        </div>
        {scenario && (
          <p className="text-xs text-blue-600">เกณฑ์: <strong>{scenario.name}</strong>{scenario.epidemic && ' + โหมดโรคระบาด'}{scenario.rev > 1 && ` (rev ${scenario.rev})`}</p>
        )}
      </div>

      {/* Node sections */}
      {selectedSlot === WEEKLY_SLOT && (
        <AlgaeSpeciesPanel selectedDate={selectedDate} onSpeciesChange={setAlgaeSpecies} canRecord={canRecord} />
      )}

      {visibleNodes.length === 0 ? (
        <div className="text-center text-earth-ink3 py-8">ไม่มีพารามิเตอร์สำหรับรอบนี้</div>
      ) : (
        <div className="space-y-3">
          {visibleNodes.map(node => {
            const pal = NODE_PALETTE[node.id] ?? DEFAULT_PALETTE;
            const [hdrCls, sgEven, sgOdd, cellEven, cellOdd, borderCls] = pal;
            const groups = groupBySubgroup(node.params);
            return (
            <div key={node.id} className={`rounded-xl shadow-sm border overflow-hidden ${borderCls}`}>
              {/* Node header */}
              <div className={`flex items-center justify-between px-4 py-2.5 ${hdrCls}`}>
                <span className="text-sm font-bold">{node.label}</span>
                <span className="text-xs opacity-70">{node.params.length} ค่า</span>
              </div>

              {/* Sub-group rows */}
              {groups.map(({ subgroup, params: sgParams }, sgIdx) => {
                const isEven = sgIdx % 2 === 0;
                const sgBg = subgroup ? (isEven ? sgEven : sgOdd) : 'bg-earth-DEFAULT';
                const cellBg = isEven ? cellEven : cellOdd;
                return (
                <div key={subgroup ?? 'flat'}>
                  {subgroup && (
                    <div className={`px-3 py-1 border-t ${borderCls} ${sgBg}`}>
                      <span className="text-xs font-bold tracking-wide opacity-80">{subgroup}</span>
                    </div>
                  )}
                  <div
                    className={`grid border-t ${borderCls}`}
                    style={{ gridTemplateColumns: `repeat(${COLS}, minmax(0, 1fr))` }}
                  >
                    {sgParams.map((p, idx) => {
                      const val = values[p.param_key] ?? '';
                      const breach = breachLevel(p.param_key, val);
                      const oor = !!breach;
                      const threshold = getThresholdLabel(p.param_key);
                      const prev = streaks?.[p.param_key];
                      return (
                        <div
                          key={p.param_key}
                          className={`p-2.5 ${idx % COLS > 0 ? `border-l ${borderCls}` : ''} ${breach === 'repeat' ? 'bg-red-50' : breach === 'first' ? 'bg-blue-50' : cellBg}`}
                          title={prev?.last ? `รอบก่อน ${prev.last.date} ${prev.last.slot}: ${prev.last.value}${prev.streak ? ` (เกินเกณฑ์ติดกัน ${prev.streak} ครั้ง)` : ''}` : undefined}
                        >
                          {/* Inline label row */}
                          <div className="flex flex-wrap items-baseline gap-x-1 mb-1.5 leading-tight">
                            <span className="text-xs font-bold text-earth-ink">{p.label}</span>
                            {p.unit && <span className="text-xs text-earth-ink3">({p.unit})</span>}
                            {isAutoParam(p.param_key) && <span className="text-xs text-emerald-700">คำนวณอัตโนมัติ</span>}
                            {threshold && (
                              <span className="text-xs font-semibold text-blue-600">{threshold}</span>
                            )}
                            {breach === 'first' && <span className="text-xs font-bold text-blue-700">เกินครั้งที่ 1</span>}
                            {breach === 'repeat' && <span className="text-xs font-bold text-red-700">เกินต่อเนื่อง {(prev?.streak || 0) + 1} ครั้ง</span>}
                            {!breach && prev?.streak > 0 && <span className="text-xs text-amber-700">รอบก่อนเกินเกณฑ์</span>}
                          </div>
                          {isBacteriaParam(p.param_key) ? (
                            <select
                              data-param={p.param_key}
                              value={val}
                              onChange={e => setValues(v => ({ ...v, [p.param_key]: e.target.value }))}
                              className={`w-full border rounded-md px-2 py-1.5 text-base font-semibold text-center focus:outline-none focus:ring-2 bg-earth-DEFAULT
                                ${val === 'found' ? 'border-red-300 text-red-700 focus:ring-red-300' : 'border-earth-border focus:ring-brand'}`}
                            >
                              <option value="">—</option>
                              <option value="none">none</option>
                              <option value="found">found</option>
                            </select>
                          ) : (
                            <input
                              data-param={p.param_key}
                              type={isTextParam(p.param_key) ? 'text' : 'number'}
                              step={isTextParam(p.param_key) ? undefined : 'any'}
                              inputMode={isTextParam(p.param_key) ? 'text' : 'decimal'}
                              value={val}
                              readOnly={isAutoParam(p.param_key)}
                              title={isAutoParam(p.param_key) ? 'คำนวณอัตโนมัติจาก pH, Conduct, Temp, Hardness, Alk' : undefined}
                              onChange={e => setValues(v => ({ ...v, [p.param_key]: e.target.value }))}
                              placeholder={isAutoParam(p.param_key) ? 'อัตโนมัติ' : '—'}
                              className={`w-full border rounded-md px-2 py-1.5 text-base font-semibold text-center focus:outline-none focus:ring-2 bg-earth-DEFAULT
                                ${breach === 'repeat'
                                  ? 'border-red-300 text-red-700 focus:ring-red-300'
                                  : breach === 'first'
                                    ? 'border-blue-300 text-blue-700 focus:ring-blue-300'
                                    : 'border-earth-border focus:ring-brand'
                                }`}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                );
              })}
            </div>
            );
          })}

          {needRecorder && (
            <p className="text-xs text-red-600 text-center">
              {recorderList.length === 0
                ? 'ไม่มีรายชื่อใน Whitelist CAR กลุ่ม 1 — เพิ่มได้ที่หน้า Config › Whitelist'
                : 'โหมดออฟไลน์: เลือกผู้บันทึกที่หัว “เลือกรอบเวลา” ก่อนจึงจะบันทึกได้'}
            </p>
          )}

          <button
            onClick={handleSubmit}
            disabled={mutation.isPending || !canSubmit || !canRecord || needRecorder}
            title={!canRecord ? 'ปิดการบันทึกเมื่ออยู่ใน Bypass Mode' : needRecorder ? 'เลือกผู้บันทึกก่อน' : undefined}
            className="w-full bg-brand hover:bg-sky-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold py-4 rounded-xl touch-target transition-colors text-base"
          >
            {mutation.isPending ? 'กำลังบันทึก...' : `บันทึก ${allParamKeys.length} ค่า — รอบ ${selectedSlot}`}
          </button>

          {mutation.isError && (
            <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-sm">
              เกิดข้อผิดพลาด: {mutation.error?.message}
            </div>
          )}

          {submitted && (
            <div className="bg-green-50 border border-green-200 text-green-800 rounded-xl px-4 py-4 text-sm space-y-2">
              <p className="font-semibold">✅ บันทึกสำเร็จ — รอบ {selectedSlot}</p>
              {saveWarnings?.excel && (
                <p className="text-amber-700">⚠️ Excel ยังไม่ถูกเขียน (ไฟล์อาจเปิดค้างอยู่) — เข้าคิวแล้ว ระบบจะลองใหม่ทุก 5 นาที</p>
              )}
              {/* ผลส่งแยกระบบ (ยิงทุกระบบที่ login อยู่) */}
              {saveSystems && Object.keys(saveSystems).length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {Object.entries(saveSystems).map(([sys, r]) => (
                    <span key={sys} title={r.ok ? '' : r.error}
                      className={`text-xs px-2 py-0.5 rounded-full border ${r.ok ? 'border-green-300 bg-white text-green-700' : 'border-amber-300 bg-amber-50 text-amber-700'}`}>
                      {r.ok ? '✓' : r.queued === false ? '✕' : '⏳'} {sys === 'v2' ? 'AquaDAT 2' : 'AquaDAT 1'}{r.ok ? ' ส่งแล้ว' : r.queued === false ? ' ไม่สำเร็จ (ไม่ส่งซ้ำ)' : ' เข้าคิว'}
                    </span>
                  ))}
                </div>
              )}
              {saveWarnings?.aquadat && (
                <p className="text-amber-700">⚠️ ยังส่ง AquaDAT ไม่สำเร็จ ({saveWarnings.aquadat}){Object.values(saveSystems || {}).some(r => r.queued) ? ' — ระบบที่เข้าคิวจะส่งใหม่อัตโนมัติเมื่อระบบพร้อม' : ''}</p>
              )}
              {carPrompts.length > 0 && (
                <div className="space-y-1">
                  <p className="font-medium text-red-700">พบค่าเกินเกณฑ์:</p>
                  {carPrompts.map(k => {
                    const node = visibleNodes.find(n => n.params.some(p => p.param_key === k));
                    const param = node?.params.find(p => p.param_key === k);
                    return (
                      <p key={k} className="text-red-600">• {param?.label ?? k}: {values[k]} {param?.unit}</p>
                    );
                  })}
                  {canOpenPage(me, 'car') && (
                    <Link to="/car" className="inline-block mt-2 bg-red-600 text-white px-4 py-2 rounded-lg text-sm font-medium">
                      ไปออก CAR
                    </Link>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
