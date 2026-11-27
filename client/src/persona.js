// Persona = ระบบ AquaDAT ที่ใช้ "อ่าน/แสดงผล" ทั้งแอป ('v1' = AquaDAT 1, 'v2' = AquaDAT 2)
// - เก็บใน localStorage (ค่าปริยาย v1) · api.js แนบเป็น header X-AquaDAT-Persona ทุก request
// - server ใช้ระบบนี้ถ้า login อยู่ ไม่งั้นใช้ระบบที่ login อยู่ (ดู /api/auth/me → persona ที่ใช้จริง)
// - การบันทึกไม่ขึ้นกับ persona: ยิงทุกระบบที่ login อยู่
import { useSyncExternalStore } from 'react';

const KEY = 'lv_aquadat_persona';
const listeners = new Set();

export const PERSONAS = [
  { id: 'v1', label: 'AquaDAT 1' },
  { id: 'v2', label: 'AquaDAT 2' },
];

export function getPersona() {
  try { return localStorage.getItem(KEY) === 'v2' ? 'v2' : 'v1'; } catch { return 'v1'; }
}

export function setPersona(p) {
  const v = p === 'v2' ? 'v2' : 'v1';
  if (v === getPersona()) return;
  try { localStorage.setItem(KEY, v); } catch {}
  listeners.forEach(fn => fn());
}

function subscribe(fn) {
  listeners.add(fn);
  const onStorage = e => { if (e.key === KEY) fn(); };   // แท็บอื่นสลับ → แท็บนี้ตาม
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(fn); window.removeEventListener('storage', onStorage); };
}

export function usePersona() {
  return useSyncExternalStore(subscribe, getPersona, () => 'v1');
}

// header ให้ fetch ตรง ๆ (SSE / PUT helper) — api.js แนบให้อยู่แล้ว
export const personaHeaders = () => ({ 'X-AquaDAT-Persona': getPersona() });

export const personaLabel = p => PERSONAS.find(x => x.id === p)?.label || p;
