import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { get, post } from '../api.js';
import { setPersona } from '../persona.js';
import { mhxViewUrl } from '../utils/mhxView.js';

// สถานะต่อกล่อง: idle | loading | ok | error
const EMPTY = { status: 'idle', name: null, exp: null, error: '' };

const SYSTEM_INFO = {
  v1: { title: 'AquaDAT 1', sub: 'aquadat.mwa.co.th', hint: 'AD username/password ของโรงงาน', placeholder: 'username' },
  v2: { title: 'AquaDAT 2', sub: 'aquadat2.mwa.co.th (ADFS)', hint: 'รหัสพนักงาน — เติม water.mwa\\ ให้เอง · ใส่ผิดซ้ำระวัง AD ล็อก', placeholder: 'รหัสพนักงาน' },
};

function fmtExp(exp) {
  if (!exp) return '';
  return new Date(exp * 1000).toLocaleTimeString('th-TH-u-ca-gregory', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });
}

// กล่อง login ของระบบเดียว — login อย่างเดียว ไม่พาเข้าระบบ (ปุ่ม "เข้าสู่ระบบ" ด้านล่างทำ)
function SystemBox({ sys, state, onLogin, onReset }) {
  const info = SYSTEM_INFO[sys];
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const busy = state.status === 'loading';
  const ok = state.status === 'ok';

  function submit(e) {
    e.preventDefault();
    if (busy) return;
    onLogin(sys, username, password).then(success => { if (success) setPassword(''); });
  }

  return (
    <form onSubmit={submit} data-system={sys}
      className={`flex-1 rounded-xl border p-5 space-y-3 bg-white/60 transition-colors ${ok ? 'border-teal-400 ring-1 ring-teal-300' : 'border-earth-border'}`}>
      <div className="text-center">
        <h2 className="text-lg font-bold text-brand">{info.title}</h2>
        <p className="text-xs text-earth-ink3">{info.sub}</p>
      </div>

      {ok ? (
        <div className="space-y-3">
          <div role="status" className="bg-teal-50 border border-teal-200 text-teal-800 rounded-lg px-3 py-3 text-sm">
            <p className="font-semibold">✅ Login สำเร็จ</p>
            {state.name && <p className="text-xs mt-0.5">{state.name}</p>}
            {state.exp && <p className="text-xs text-teal-600 mt-0.5">token ใช้ได้ถึง {fmtExp(state.exp)} น.</p>}
          </div>
          <button type="button" onClick={() => onReset(sys)}
            className="w-full text-xs border border-earth-border text-earth-ink2 hover:bg-earth-card py-2 rounded-lg transition-colors">
            ออกจาก {info.title} / เปลี่ยนบัญชี
          </button>
        </div>
      ) : (
        <>
          <div>
            <label className="block text-sm font-medium text-earth-ink mb-1">Username</label>
            <input type="text" value={username} onChange={e => setUsername(e.target.value)}
              className="w-full border border-earth-border rounded-lg px-4 py-2.5 text-base focus:outline-none focus:ring-2 focus:ring-brand touch-target"
              placeholder={info.placeholder} autoCapitalize="none" autoCorrect="off" required disabled={busy} />
          </div>
          <div>
            <label className="block text-sm font-medium text-earth-ink mb-1">Password</label>
            <input type="password" value={password} onChange={e => setPassword(e.target.value)}
              className="w-full border border-earth-border rounded-lg px-4 py-2.5 text-base focus:outline-none focus:ring-2 focus:ring-brand touch-target"
              placeholder="••••••••" required disabled={busy} />
          </div>

          {state.status === 'error' && (
            <div role="alert" className="bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2.5 text-sm">
              <p className="font-semibold">❌ Login ไม่สำเร็จ</p>
              <p className="text-xs mt-0.5 break-words">{state.error}</p>
            </div>
          )}

          <button type="submit" disabled={busy}
            className="w-full border-2 border-brand text-brand hover:bg-sky-50 disabled:opacity-50 font-semibold py-2.5 rounded-lg touch-target transition-colors">
            {busy ? 'กำลัง login...' : `Login ${info.title}`}
          </button>
          <p className="text-center text-[11px] text-earth-ink3">{info.hint}</p>
        </>
      )}
    </form>
  );
}

export default function Login() {
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [stage, setStage] = useState(null); // null = fetching
  const [showSuper, setShowSuper] = useState(false); // Ctrl+Shift+F12 reveals Super Admin bypass
  const [systems, setSystems] = useState({ v1: EMPTY, v2: EMPTY });
  const navigate = useNavigate();
  const qc = useQueryClient();
  const offline = stage === 0 || stage === 2; // AquaDAT unavailable → bypass mode
  const anyOk = systems.v1.status === 'ok' || systems.v2.status === 'ok';

  useEffect(() => {
    // login_stage = 0 when the stage is unknown (Aquadat.ping not running / BellBeast unreachable) → offline + bypass
    get('/api/operator/stage')
      .then(d => setStage(d.login_stage ?? d.stage))
      .catch(() => setStage(0));
    // ระบบที่ login ค้างไว้ (cookie ยังไม่หมดอายุ) → แสดงสำเร็จในกล่องนั้นเลย
    get('/api/auth/status').then(d => {
      const next = {};
      for (const sys of ['v1', 'v2']) {
        const st = d?.systems?.[sys];
        next[sys] = st?.ok && !st.bypass ? { status: 'ok', name: st.name, exp: st.exp, error: '' } : EMPTY;
      }
      setSystems(next);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    function onKey(e) {
      if (e.ctrlKey && e.shiftKey && e.key === 'F12') {
        e.preventDefault();
        setShowSuper(true);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const setSys = (sys, v) => setSystems(prev => ({ ...prev, [sys]: v }));

  // login ระบบเดียว → ผลสำเร็จ/ล้มเหลวของกล่องนั้น (ไม่ redirect)
  async function loginSystem(sys, username, password) {
    setSys(sys, { ...EMPTY, status: 'loading' });
    try {
      const d = await post(`/api/auth/login/${sys}`, { username, password });
      setSys(sys, { status: 'ok', name: d.name || d.username, exp: d.exp, error: '' });
      return true;
    } catch (err) {
      const msg = err.detail || (err.message === 'Unauthorized' ? 'username หรือ password ไม่ถูกต้อง' : (err.message || 'เข้าสู่ระบบไม่สำเร็จ'));
      setSys(sys, { ...EMPTY, status: 'error', error: msg });
      return false;
    }
  }

  async function resetSystem(sys) {
    await post(`/api/auth/logout/${sys}`).catch(() => {});
    setSys(sys, EMPTY);
  }

  // ปุ่ม "เข้าสู่ระบบ" — เปิดเมื่อ AquaDAT 1 หรือ/และ 2 login สำเร็จ; persona เริ่มที่ AquaDAT 1 ถ้ามี
  function enter() {
    if (!anyOk) return;
    setPersona(systems.v1.status === 'ok' ? 'v1' : 'v2');
    qc.removeQueries();
    navigate('/dashboard');
  }

  // stage=0 only: Scientist / Operator bypass
  const bypassButtons = [
    { role: 'scientist', label: 'Scientist', desc: 'ทุกหน้า · ออกใบ/ติดตาม CAR', color: 'border-sky-300 text-sky-700 hover:bg-sky-50' },
    { role: 'operator',  label: 'Operator',  desc: 'รับสารเคมี/รายงาน/CAR · ตอบใบ CAR', color: 'border-green-300 text-green-700 hover:bg-green-50' },
  ];
  const superButton = { role: 'superadmin', label: 'Super Admin', desc: 'ทุกหน้า · ทุกสิทธิ์', color: 'border-red-300 text-red-700 hover:bg-red-50' };

  function bypassButton({ role, label, desc, color }) {
    return (
      <button
        key={role}
        type="button"
        onClick={() => handleBypass(role)}
        disabled={loading}
        className={`w-full border ${color} disabled:opacity-50 text-xs py-2 px-3 rounded-lg touch-target transition-colors flex items-center justify-between`}
      >
        <span className="font-medium">{label}</span>
        <span className="text-earth-ink3">{desc}</span>
      </button>
    );
  }

  async function handleBypass(role) {
    setLoading(true);
    setError('');
    try {
      await post('/api/auth/bypass', { role });
      setPersona('v1');
      qc.removeQueries();
      navigate('/dashboard');
    } catch {
      setError('Bypass ไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-white flex items-center justify-center p-4">
      <div className={`bg-earth-DEFAULT rounded-2xl shadow-2xl w-full p-8 ${stage !== null && !offline ? 'max-w-3xl' : 'max-w-sm'}`}>
        <div className="text-center mb-8">
          <div className="text-4xl mb-2">💧</div>
          <h1 className="text-2xl font-bold text-brand">LabVenture</h1>
          <p className="text-earth-ink2 text-sm mt-1">AquaDAT Scientist Recorder</p>
        </div>
        <a
          href={mhxViewUrl()}
          className="-mt-5 mb-6 mx-auto flex w-fit items-center gap-1 rounded-lg border border-earth-border px-3 py-1 text-xs font-medium text-earth-ink2 hover:bg-earth-card transition-colors"
        >↩ กลับไปหน้า MHxView</a>

        {/* stage=null: loading placeholder */}
        {stage === null && (
          <div className="text-center text-earth-ink3 text-sm py-4">กำลังตรวจสอบการเชื่อมต่อ...</div>
        )}

        {/* stage=0/2: offline — show bypass only */}
        {offline && (
          <div className="space-y-3">
            <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-center">
              <p className="text-red-700 font-semibold text-sm">⚠️ ระบบออฟไลน์</p>
              <p className="text-red-500 text-xs mt-0.5">AquaDAT ไม่พร้อมใช้งาน — เลือกบทบาทเพื่อเข้าใช้งาน</p>
            </div>
            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 rounded-lg px-4 py-3 text-sm">
                {error}
              </div>
            )}
            <div className="space-y-2">
              {bypassButtons.map(bypassButton)}
            </div>
          </div>
        )}

        {/* stage=1: 2 กล่อง login แยกระบบ + ปุ่ม "เข้าสู่ระบบ" กึ่งกลางด้านล่าง */}
        {stage !== null && !offline && (
          <>
            <div className="flex flex-col md:flex-row gap-4">
              <SystemBox sys="v1" state={systems.v1} onLogin={loginSystem} onReset={resetSystem} />
              <SystemBox sys="v2" state={systems.v2} onLogin={loginSystem} onReset={resetSystem} />
            </div>

            <div className="flex flex-col items-center mt-6">
              <button
                type="button"
                onClick={enter}
                disabled={!anyOk}
                className="w-full max-w-xs bg-brand hover:bg-sky-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold py-3 rounded-lg touch-target transition-colors"
              >
                เข้าสู่ระบบ
              </button>
              <p className="text-center text-xs text-earth-ink3 mt-2">
                {anyOk
                  ? `บันทึกข้อมูลจะส่งเข้า: ${['v1', 'v2'].filter(k => systems[k].status === 'ok').map(k => SYSTEM_INFO[k].title).join(' + ')}`
                  : 'login AquaDAT 1 หรือ AquaDAT 2 (หรือทั้งคู่) ก่อน'}
              </p>
            </div>
          </>
        )}

        {showSuper && (
          <div className="mt-4 pt-4 border-t border-dashed border-earth-border space-y-2">
            {bypassButton(superButton)}
          </div>
        )}
      </div>
    </div>
  );
}
