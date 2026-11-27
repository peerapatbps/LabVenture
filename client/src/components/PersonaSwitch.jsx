import React, { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { PERSONAS, usePersona, setPersona } from '../persona.js';

// ?aq=1 | ?aq=2 ใน URL ↔ persona (เช่น /op-record?station=CHEM2&aq=2) — link/bookmark ระบุโหมดได้
const toAq = p => (p === 'v2' ? '2' : '1');
const fromAq = v => (v === '2' || v === 'v2' ? 'v2' : v === '1' || v === 'v1' ? 'v1' : null);

// ปุ่มเลือก 1 ระบบ (AquaDAT 1 | AquaDAT 2) ใต้คำว่า LabVenture — เลือกระบบที่ใช้อ่าน/แสดงผลทั้งแอป
// ระบบที่ยังไม่ได้ login กดไม่ได้ · การบันทึกยิงทุกระบบที่ login อยู่ (ไม่ขึ้นกับปุ่มนี้)
export default function PersonaSwitch({ me }) {
  const qc = useQueryClient();
  const stored = usePersona();
  const [params, setParams] = useSearchParams();
  const systems = me?.systems || {};
  // ระบบที่ใช้จริง: ที่เลือกไว้ถ้า login อยู่ (เปลี่ยนทันทีที่กด) ไม่งั้นตามที่ server ตกไปใช้
  const active = systems[stored]?.ok ? stored : (me?.persona || stored);
  const lastActive = useRef(active);

  // ข้อมูลทุกหน้ามาจากระบบใหม่: ล้าง cache แล้วโหลดใหม่ (me แค่ refetch กันหน้ากระพริบ)
  function apply(p) {
    setPersona(p);
    qc.resetQueries({ predicate: q => q.queryKey[0] !== 'me' });
    qc.invalidateQueries({ queryKey: ['me'] });
  }

  // ที่เลือกไว้ไม่ได้ login (เช่น login แค่ AquaDAT 2) → ปุ่มตามระบบที่ใช้จริง
  useEffect(() => {
    if (me?.persona && me.persona !== stored && !systems[stored]?.ok) setPersona(me.persona);
  }, [me?.persona, stored, systems]);

  // sync URL ↔ persona
  //  - เปิด link ที่มี aq ต่างจากโหมดปัจจุบัน (persona ไม่ได้เพิ่งเปลี่ยน) → สลับโหมดตาม link ถ้าระบบนั้น login อยู่
  //  - กดปุ่มสลับ / link ไม่มี aq / aq ใช้ไม่ได้ → เขียน aq ของโหมดที่ใช้จริงลง URL (replace ไม่เพิ่ม history)
  useEffect(() => {
    if (!me) return;
    const want = fromAq(params.get('aq'));
    const personaChanged = lastActive.current !== active;
    lastActive.current = active;
    if (want && want !== active && !personaChanged && systems[want]?.ok) { apply(want); return; }
    if (params.get('aq') !== toAq(active)) {
      const next = new URLSearchParams(params);
      next.set('aq', toAq(active));
      setParams(next, { replace: true });
    }
  }, [params, active, me]); // eslint-disable-line react-hooks/exhaustive-deps

  function choose(p) {
    if (p === active || !systems[p]?.ok) return;
    apply(p);
  }

  return (
    <div role="radiogroup" aria-label="ระบบ AquaDAT ที่แสดงผล"
      className="inline-flex rounded-md border border-earth-border overflow-hidden text-[10px] leading-none">
      {PERSONAS.map(({ id, label }) => {
        const ok = !!systems[id]?.ok;
        const on = active === id;
        return (
          <button key={id} type="button" role="radio" aria-checked={on} disabled={!ok}
            onClick={() => choose(id)}
            title={ok ? (systems[id]?.bypass ? `${label} (ออฟไลน์)` : `แสดงผลจาก ${label}`) : `${label}: ยังไม่ได้ login`}
            className={`px-2 py-1 font-semibold transition-colors whitespace-nowrap
              ${on ? 'bg-brand text-white' : ok ? 'bg-white/60 text-earth-ink2 hover:bg-earth-DEFAULT' : 'bg-white/30 text-earth-ink3/60 cursor-not-allowed line-through'}`}>
            {label}
          </button>
        );
      })}
    </div>
  );
}
