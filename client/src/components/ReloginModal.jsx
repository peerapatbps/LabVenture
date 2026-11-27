import React, { useState, useEffect, useRef } from 'react';
import { get, post } from '../api.js';

// กรณีที่ 4: ระบบกลับมา stage 1 ระหว่างใช้ bypass → popup กลางจอ (พื้นหลังเบลอ)
//   ยังไม่เคย login / token เดิมหมดอายุ → ฟอร์ม login อย่างเดียว (บังคับ login)
//   เคย login แล้ว token ยังใช้ได้ → ปุ่ม "ใช้ต่อในนาม …" (server ตรวจ token กับ AquaDAT ก่อนคืนสิทธิ์) + ฟอร์ม login สำหรับคนอื่น
// ปิดเองไม่ได้ — หายไปเมื่อเข้าสู่ระบบสำเร็จ หรือระบบกลับไปออฟไลน์ (parent ไม่ render)
// ค่าที่กรอกค้างบนหน้ายังอยู่ เพราะไม่ได้เปลี่ยนหน้า
function fmtExp(exp) {
  const d = new Date(exp * 1000 + 7 * 3600 * 1000);   // เวลาไทย ไม่พึ่ง locale ของเครื่อง (deploy ตั้ง พ.ศ.)
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} น.`;
}

export default function ReloginModal({ offlineRecorder, onSuccess }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [shown, setShown] = useState(false);
  const [saved, setSaved] = useState(null);       // { available, name, exp } จาก /api/auth/saved
  const [resuming, setResuming] = useState(false);
  const userRef = useRef(null);

  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(true));
    let cancelled = false;
    get('/api/auth/saved')
      .then(s => { if (!cancelled) setSaved(s); })
      .catch(() => { if (!cancelled) setSaved({ available: false }); });
    return () => { cancelled = true; cancelAnimationFrame(id); };
  }, []);

  const canResume = !!saved?.available;
  // มีปุ่มใช้ต่อ → ไม่แย่ง focus ไปช่อง username (ให้เห็นชื่อก่อน); ไม่มี → focus ช่อง username
  useEffect(() => {
    if (saved && !canResume) userRef.current?.focus();
  }, [saved, canResume]);

  async function handleResume() {
    setResuming(true);
    setError('');
    try {
      await post('/api/auth/resume');
      onSuccess?.();
    } catch (err) {
      // api.js แปลง 401 เป็น 'Unauthorized' เสมอ → ข้อความไทยที่บอกว่าต้องทำอะไรต่อ
      setError(!err.message || err.message === 'Unauthorized'
        ? 'การเข้าสู่ระบบเดิมใช้ไม่ได้แล้ว (หมดอายุหรือถูกยกเลิก) — กรุณาเข้าสู่ระบบใหม่'
        : err.message);
      setSaved({ available: false });
    } finally {
      setResuming(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      await post('/api/auth/login', { username, password });
      setPassword('');
      onSuccess?.();
    } catch (err) {
      setError(!err.message || err.message === 'Unauthorized'
        ? 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง'
        : err.message);
    } finally {
      setLoading(false);
    }
  }

  const input = 'w-full rounded-xl border border-earth-border bg-white/80 px-4 py-3 text-base text-earth-ink placeholder:text-earth-ink3 focus:outline-none focus:ring-2 focus:ring-brand focus:border-transparent transition touch-target';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="relogin-title"
      className={`fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-900/30 backdrop-blur-md transition-opacity duration-300 ${shown ? 'opacity-100' : 'opacity-0'}`}
    >
      <div
        className={`w-full max-w-sm overflow-hidden rounded-3xl bg-earth shadow-2xl ring-1 ring-black/5 transition-all duration-300 ease-out ${shown ? 'opacity-100 translate-y-0 scale-100' : 'opacity-0 translate-y-3 scale-95'}`}
      >
        <div className="relative bg-gradient-to-br from-sky-500 to-emerald-500 px-6 pt-6 pb-5 text-white">
          <div className="flex items-center gap-2 text-xs font-medium text-white/90">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white/70" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-white" />
            </span>
            AquaDAT กลับมาออนไลน์แล้ว
          </div>
          <h2 id="relogin-title" className="mt-2 text-xl font-bold">{canResume ? 'ยืนยันผู้บันทึกเพื่อบันทึกต่อ' : 'เข้าสู่ระบบเพื่อบันทึกต่อ'}</h2>
          <p className="mt-1 text-sm text-white/85">โหมดออฟไลน์สิ้นสุดแล้ว — ชื่อผู้เข้าสู่ระบบจะเป็นผู้บันทึกของผลัดนี้</p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          {offlineRecorder && (
            <div className="rounded-xl bg-earth-DEFAULT px-3 py-2 text-xs text-earth-ink2">
              ช่วงออฟไลน์บันทึกในนาม <span className="font-semibold text-earth-ink">{offlineRecorder}</span>
            </div>
          )}

          {saved === null && (
            <div className="h-14 animate-pulse rounded-2xl bg-earth-DEFAULT" aria-hidden="true" />
          )}

          {canResume && (
            <>
              <button type="button" onClick={handleResume} disabled={resuming || loading}
                className="group w-full rounded-2xl bg-gradient-to-r from-emerald-500 to-sky-500 px-4 py-3 text-left text-white shadow-lg shadow-emerald-500/25 transition hover:brightness-105 disabled:opacity-60 touch-target">
                <span className="block text-xs text-white/85">{resuming ? 'กำลังตรวจสอบกับ AquaDAT…' : 'ใช้การเข้าสู่ระบบเดิม'}</span>
                <span className="mt-0.5 flex items-center justify-between gap-2">
                  <span className="text-base font-bold">ใช้ต่อในนาม {saved.name || 'บัญชีที่เข้าสู่ระบบไว้ก่อนหน้า'}</span>
                  <span aria-hidden="true" className="text-lg transition group-hover:translate-x-0.5">→</span>
                </span>
                <span className="mt-0.5 block text-[11px] text-white/80">ใช้ได้ถึง {fmtExp(saved.exp)} · ถ้าไม่ใช่คุณ ให้เข้าสู่ระบบด้านล่าง</span>
              </button>
              <div className="flex items-center gap-3 text-xs text-earth-ink3">
                <span className="h-px flex-1 bg-earth-border" />หรือเข้าสู่ระบบด้วยบัญชีอื่น<span className="h-px flex-1 bg-earth-border" />
              </div>
            </>
          )}
          <div>
            <label htmlFor="relogin-user" className="mb-1 block text-sm font-medium text-earth-ink">AD Username</label>
            <input id="relogin-user" ref={userRef} type="text" value={username} onChange={e => setUsername(e.target.value)}
              className={input} placeholder="username" autoCapitalize="none" autoCorrect="off" autoComplete="username" required />
          </div>
          <div>
            <label htmlFor="relogin-pass" className="mb-1 block text-sm font-medium text-earth-ink">Password</label>
            <input id="relogin-pass" type="password" value={password} onChange={e => setPassword(e.target.value)}
              className={input} placeholder="password" autoComplete="current-password" required />
          </div>

          {error && (
            <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
          )}

          <button type="submit" disabled={loading || resuming}
            className={`w-full rounded-xl py-3 font-semibold transition disabled:opacity-50 touch-target ${canResume
              ? 'border border-earth-border bg-earth-DEFAULT text-earth-ink hover:bg-earth-card'
              : 'bg-brand text-white shadow-lg shadow-sky-500/20 hover:bg-sky-700'}`}>
            {loading ? 'กำลังเข้าสู่ระบบ...' : 'เข้าสู่ระบบ'}
          </button>
          <p className="text-center text-xs text-earth-ink3">ค่าที่กรอกค้างไว้บนหน้านี้ยังอยู่ ไม่ต้องกรอกใหม่</p>
        </form>
      </div>
    </div>
  );
}
