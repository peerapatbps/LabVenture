import React, { useState, useEffect, useRef } from 'react';
import { post } from '../api.js';

// กรณีที่ 4: ระบบกลับมา stage 1 ระหว่างใช้ bypass → บังคับ login AquaDAT จริงด้วย popup กลางจอ (พื้นหลังเบลอ)
// ปิดเองไม่ได้ — หายไปเมื่อ login สำเร็จ หรือระบบกลับไปออฟไลน์ (parent ไม่ render)
// ค่าที่กรอกค้างบนหน้ายังอยู่ เพราะไม่ได้เปลี่ยนหน้า
export default function ReloginModal({ offlineRecorder, onSuccess }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [shown, setShown] = useState(false);
  const userRef = useRef(null);

  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(true));
    const t = setTimeout(() => userRef.current?.focus(), 150);
    return () => { cancelAnimationFrame(id); clearTimeout(t); };
  }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      await post('/api/auth/login', { username, password });
      setPassword('');
      onSuccess?.();
    } catch (err) {
      setError(err.message || 'เข้าสู่ระบบไม่สำเร็จ');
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
          <h2 id="relogin-title" className="mt-2 text-xl font-bold">เข้าสู่ระบบเพื่อบันทึกต่อ</h2>
          <p className="mt-1 text-sm text-white/85">โหมดออฟไลน์สิ้นสุดแล้ว — ใช้บัญชี AD ของคุณ ชื่อผู้ login จะเป็นผู้บันทึกของผลัดนี้</p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          {offlineRecorder && (
            <div className="rounded-xl bg-earth-DEFAULT px-3 py-2 text-xs text-earth-ink2">
              ช่วงออฟไลน์บันทึกในนาม <span className="font-semibold text-earth-ink">{offlineRecorder}</span>
            </div>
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

          <button type="submit" disabled={loading}
            className="w-full rounded-xl bg-brand py-3 font-semibold text-white shadow-lg shadow-sky-500/20 transition hover:bg-sky-700 disabled:opacity-50 touch-target">
            {loading ? 'กำลังเข้าสู่ระบบ...' : 'เข้าสู่ระบบ'}
          </button>
          <p className="text-center text-xs text-earth-ink3">ค่าที่กรอกค้างไว้บนหน้านี้ยังอยู่ ไม่ต้องกรอกใหม่</p>
        </form>
      </div>
    </div>
  );
}
