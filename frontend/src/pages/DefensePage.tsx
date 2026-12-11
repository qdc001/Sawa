import { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { ArrowDown, ArrowUp, CalendarClock, Check, ChevronLeft, ChevronRight, FileText, Globe, Loader2, Lock, LogIn, LogOut, MessageSquare, Paperclip, Plus, Settings, Trash2, X } from 'lucide-react';
import api from '../lib/api';
import { useAuthStore } from '../store';
import { getSocket } from '../lib/socket';
import { isMetaWorkspace } from '../lib/useFinanceAccess';
import ChatPreviewModal from '../components/ChatPreviewModal';
import { addDays, errMsg, Field, maputoToday, Modal, mondayOf } from '../components/finance/shared';
import { balanceBlock, blockAt, nextBlockDays, presenterAt, DaySchedule, DefenseConfig, DefenseSession, isOnlineRoom, PersonRule, TimeBlock, hourLabel, hoursFor, roomLabel, sessionTitle, shortDay, weekdayName, WEEKDAYS } from '../components/defense/types';
import SessionDetail from '../components/defense/SessionDetail';
import { openSlides, SLIDES_ACCEPT, uploadSlides } from '../components/defense/slides';

export type StudentLite = { id: string; code: string; name: string; project: string | null; whatsapp: string | null; contactId: string | null; associate?: { id: string } | null };
type ContactLite = { id: string; firstName: string; lastName: string | null; whatsapp: string | null; phone: string | null };
const contactName = (c: ContactLite) => [c.firstName, c.lastName].filter(Boolean).join(' ');

// Escolha obrigatoria de um contacto que ja existe (para abrir o chat a partir da agenda).
function ContactPicker({ value, onChange, hint }: { value: ContactLite | null; onChange: (c: ContactLite | null) => void; hint: string }) {
  const [q, setQ] = useState(hint);
  const [list, setList] = useState<ContactLite[] | null>(null);
  useEffect(() => setQ(hint), [hint]);
  useEffect(() => {
    if (value) return;
    const term = q.trim();
    if (term.length < 2) { setList([]); return; }
    const t = setTimeout(() => {
      api.get<{ contacts: ContactLite[] }>('/contacts', { params: { search: term, limit: 10 } })
        .then(({ data }) => setList(data.contacts || [])).catch(() => setList([]));
    }, 300);
    return () => clearTimeout(t);
  }, [q, value]);
  if (value) {
    return (
      <div className="flex items-center gap-2 text-sm p-2 rounded" style={{ background: 'var(--surface-2)' }}>
        <span className="flex-1"><b>{contactName(value)}</b>{value.whatsapp || value.phone ? <span style={{ color: 'var(--text-muted)' }}> · {value.whatsapp || value.phone}</span> : null}</span>
        <button onClick={() => onChange(null)} aria-label="Mudar contacto"><X size={14} /></button>
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <input className="input-base" placeholder="Procurar contacto por nome ou número" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="rounded" style={{ border: '1px solid var(--border)', maxHeight: 160, overflowY: 'auto' }}>
        {list === null ? <p className="text-xs p-2" style={{ color: 'var(--text-muted)' }}>A procurar...</p> : list.length === 0 ? (
          <p className="text-xs p-2" style={{ color: 'var(--text-muted)' }}>{q.trim().length < 2 ? 'Escreve pelo menos 2 letras.' : 'Nenhum contacto encontrado. Procura de outra forma (nome ou número).'}</p>
        ) : list.map((c) => (
          <button key={c.id} className="w-full text-left text-sm px-2 py-1.5 hover:bg-slate-100" onClick={() => onChange(c)}>
            {contactName(c)}<span style={{ color: 'var(--text-muted)' }}>{c.whatsapp || c.phone ? ` · ${c.whatsapp || c.phone}` : ''}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// Exportado: o popup de escolha das sessoes tambem abre esta janela para criar uma sessao.
export function SessionModal({ cfg, initial, session, students, onClose, onSaved }: {
  cfg: DefenseConfig; initial: { day: string; hour: number; room: number }; session: DefenseSession | null; students: StudentLite[];
  onClose: () => void; onSaved: () => void;
}) {
  const [f, setF] = useState({ ...initial, studentId: session?.studentId || '', notes: session?.notes || '', associateId: session?.associateId || '' });
  const [slides, setSlides] = useState<{ slidesUrl: string; slidesName: string } | null>(session?.slidesUrl ? { slidesUrl: session.slidesUrl, slidesName: session.slidesName || 'Slides' } : null);
  const [uploading, setUploading] = useState(false);
  // Numero da sessao (por defeito o seguinte do estudante) e slides vindos da sessao anterior.
  const [number, setNumber] = useState(session?.number ? String(session.number) : '');
  const [slidesFromPrev, setSlidesFromPrev] = useState(false);
  const [slidesRemoved, setSlidesRemoved] = useState(false);
  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try { setSlides(await uploadSlides(file)); setSlidesFromPrev(false); } catch (e) { toast.error(errMsg(e, 'Não foi possível enviar o ficheiro')); } finally { setUploading(false); }
  };
  const [contact, setContact] = useState<ContactLite | null>(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [addUser, setAddUser] = useState('');
  const set = (k: keyof typeof f, v: any) => setF((p) => ({ ...p, [k]: v }));
  const chosen = students.find((s) => s.id === f.studentId) || (session?.student && session.student.id === f.studentId ? { ...session.student, contactId: session.contactId } as StudentLite : undefined);
  // Contacto ja ligado ao estudante (ou a sessao): mostra-o; senao fica por escolher.
  const linkedId = chosen ? (session && session.studentId === chosen.id ? session.contactId : null) || chosen.contactId : null;
  useEffect(() => {
    setContact(null);
    if (!linkedId) return;
    api.get<ContactLite>(`/contacts/${linkedId}`).then(({ data }) => setContact(data)).catch(() => setContact(null));
  }, [linkedId]);
  // Ao escolher o estudante, o responsavel passa a ser o associado dele (pode mudar-se).
  const pickStudent = (st: StudentLite) => {
    setF((p) => ({ ...p, studentId: st.id, associateId: st.associate?.id || p.associateId }));
    if (session) return;
    api.get<{ number: number; slidesUrl: string | null; slidesName: string | null }>(`/defense/students/${st.id}/next`).then(({ data }) => {
      setNumber(String(data.number));
      if (data.slidesUrl) {
        setSlides((cur) => cur || { slidesUrl: data.slidesUrl!, slidesName: data.slidesName || 'Slides' });
        setSlidesFromPrev(true);
        setSlidesRemoved(false);
      }
    }).catch(() => {});
  };
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return students.filter((x) => !s || `${x.code} ${x.name}`.toLowerCase().includes(s)).slice(0, 60);
  }, [students, q]);

  const save = async () => {
    if (!f.studentId) { toast.error('Escolhe o estudante'); return; }
    if (!contact) { toast.error('Associa o estudante a um contacto'); return; }
    setBusy(true);
    try {
      const body = {
        day: f.day, hour: f.hour, room: f.room, studentId: f.studentId, notes: f.notes, contactId: contact.id, associateId: f.associateId || null,
        slidesUrl: slides?.slidesUrl || null, slidesName: slides?.slidesName || null,
        number: number ? Number(number) : null,
        // Sessao nova sem slides de proposito: nao puxa os da sessao anterior.
        ...(!session && !slides && slidesRemoved ? { noSlides: true } : {}),
      };
      const { data } = session ? await api.patch(`/defense/sessions/${session.id}`, body) : await api.post('/defense/sessions', body);
      toast.success('Sessão guardada');
      if (data?.responsibleNote) toast(data.responsibleNote, { duration: 7000 });
      onSaved();
      onClose();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!session || !window.confirm('Apagar esta sessão? Quem a tinha escolhido deixa de a ter.')) return;
    try { await api.delete(`/defense/sessions/${session.id}`); toast.success('Sessão apagada'); onSaved(); onClose(); } catch (e) { toast.error(errMsg(e)); }
  };
  const participant = async (userId: string, add: boolean) => {
    if (!session) return;
    try {
      if (add) await api.post(`/defense/sessions/${session.id}/join`, { userId });
      else await api.delete(`/defense/sessions/${session.id}/join`, { params: { userId } });
      onSaved();
    } catch (e) { toast.error(errMsg(e)); }
  };

  return (
    <Modal title={session ? 'Sessão de preparação' : 'Nova sessão de preparação'} onClose={onClose}>
      <div className="space-y-3">
        <div className="grid grid-cols-3 gap-2">
          <Field label="Dia"><input className="input-base" type="date" value={f.day} onChange={(e) => set('day', e.target.value)} /></Field>
          <Field label="Hora">
            <select className="input-base" value={f.hour} onChange={(e) => set('hour', Number(e.target.value))}>
              {[...new Set([...hoursFor(f.day, cfg.schedule).filter((h) => !blockAt(cfg, f.day, h)), ...(session && session.day === f.day ? [session.hour] : [])])].sort((a, b) => a - b)
                .map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
              {!hoursFor(f.day, cfg.schedule).length && <option value="">Sem sessões neste dia</option>}
            </select>
          </Field>
          <Field label="Sala">
            <select className="input-base" value={f.room} onChange={(e) => set('room', Number(e.target.value))}>
              {Array.from({ length: cfg.rooms }, (_, i) => i + 1).map((r) => <option key={r} value={r}>{roomLabel(cfg, r)}{isOnlineRoom(cfg, r) ? ' (online)' : ''}</option>)}
            </select>
          </Field>
        </div>
        {blockAt(cfg, f.day, f.hour) && !(session && session.day === f.day && session.hour === f.hour) && (
          <p className="text-xs" style={{ color: '#DC2626' }}>Esta hora está trancada{blockAt(cfg, f.day, f.hour)!.label ? ` (${blockAt(cfg, f.day, f.hour)!.label})` : ''}. Escolhe outra hora.</p>
        )}
        <Field label="Estudante">
          {chosen ? (
            <div className="flex items-center gap-2 text-sm p-2 rounded" style={{ background: 'var(--surface-2)' }}>
              <span className="flex-1">{chosen.code} · <b>{chosen.name}</b>{chosen.project ? ` · ${chosen.project}` : ''}</span>
              <button onClick={() => set('studentId', '')} aria-label="Mudar estudante"><X size={14} /></button>
            </div>
          ) : (
            <div className="space-y-1">
              <input className="input-base" placeholder="Procurar por nome ou ID" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
              <div className="rounded" style={{ border: '1px solid var(--border)', maxHeight: 180, overflowY: 'auto' }}>
                {list.map((s) => (
                  <button key={s.id} className="w-full text-left text-sm px-2 py-1.5 hover:bg-slate-100" onClick={() => pickStudent(s)}>
                    {s.code} · {s.name}{s.project ? <span style={{ color: 'var(--text-muted)' }}> · {s.project}</span> : null}
                  </button>
                ))}
                {!list.length && <p className="text-xs p-2" style={{ color: 'var(--text-muted)' }}>Nenhum estudante encontrado</p>}
              </div>
            </div>
          )}
        </Field>
        {chosen && (
          <Field label="Contacto do estudante (obrigatório)">
            <ContactPicker value={contact} onChange={setContact} hint={chosen.whatsapp ? chosen.whatsapp.replace(/\D/g, '').slice(-9) : chosen.name} />
          </Field>
        )}
        {chosen && <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>A ligação fica gravada na ficha do estudante e serve para abrir o chat a partir da agenda e do popup.</p>}
        <Field label="Nº da sessão">
          <input className="input-base" type="number" min={1} max={999} style={{ maxWidth: 120 }} value={number} placeholder="Automático"
            onChange={(e) => setNumber(e.target.value)} />
        </Field>
        <Field label="Associado responsável pelo estudante">
          <select className="input-base" value={f.associateId} onChange={(e) => set('associateId', e.target.value)}>
            <option value="">Sem responsável</option>
            {cfg.associates.map((a) => <option key={a.id} value={a.id}>{a.name}{a.userId ? '' : ' (sem conta no CRM)'}</option>)}
          </select>
        </Field>
        <p className="text-[11px] -mt-2" style={{ color: 'var(--text-muted)' }}>Entra na sessão automaticamente e é quem tem de anexar os slides (o aviso pede-lhos se faltarem).</p>
        <Field label="Slides (opcional agora)">
          {slides ? (
            <div className="flex items-center gap-2 text-sm p-2 rounded" style={{ background: 'var(--surface-2)' }}>
              <FileText size={14} />
              <button className="flex-1 text-left underline truncate" onClick={() => openSlides(slides.slidesUrl, slides.slidesName)}>{slides.slidesName}</button>
              {slidesFromPrev && <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>da sessão anterior</span>}
              <button onClick={() => { setSlides(null); setSlidesFromPrev(false); setSlidesRemoved(true); }} aria-label="Tirar os slides"><X size={14} /></button>
            </div>
          ) : (
            <label className="btn btn-outline cursor-pointer" style={{ display: 'inline-flex' }}>
              {uploading ? <Loader2 size={14} className="animate-spin" /> : <Paperclip size={14} />} Anexar slides
              <input type="file" accept={SLIDES_ACCEPT} className="hidden" disabled={uploading} onChange={(e) => pickFile(e.target.files?.[0])} />
            </label>
          )}
        </Field>
        <Field label="Notas (opcional)"><textarea className="input-base" rows={2} value={f.notes} onChange={(e) => set('notes', e.target.value)} /></Field>
        {session && cfg.canManage && (
          <div className="space-y-1.5">
            <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Participantes</p>
            {session.participants.length === 0 && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Ainda ninguém.</p>}
            {session.participants.map((p) => (
              <div key={p.userId} className="flex items-center justify-between text-sm">
                <span>{p.name}</span>
                <button onClick={() => participant(p.userId, false)} aria-label={`Tirar ${p.name}`}><X size={13} /></button>
              </div>
            ))}
            <div className="flex gap-2">
              <select className="input-base" value={addUser} onChange={(e) => setAddUser(e.target.value)}>
                <option value="">Pôr alguém nesta sessão</option>
                {cfg.users.filter((u) => !session.participants.some((p) => p.userId === u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
              <button className="btn btn-outline" disabled={!addUser} onClick={() => { participant(addUser, true); setAddUser(''); }}>Pôr</button>
            </div>
          </div>
        )}
        <div className="flex gap-2">
          <button className="btn btn-primary flex-1 justify-center" disabled={busy || uploading || !f.studentId || !contact} onClick={save}>{busy && <Loader2 size={14} className="animate-spin" />} Guardar</button>
          {session && cfg.canManage && <button className="btn btn-outline" onClick={remove} style={{ color: '#EF4444' }}><Trash2 size={14} /> Apagar</button>}
        </div>
      </div>
    </Modal>
  );
}

const MAX_ROOMS = 20;
// Ordem de segunda a domingo (o servidor guarda 0 = domingo).
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const HOURS_24 = Array.from({ length: 25 }, (_, i) => i);

// Proximas apresentacoes de cada horario trancado com apresentacao rotativa.
function PresenterCalendar({ cfg, myId }: { cfg: DefenseConfig; myId?: string }) {
  const rot = cfg.blocks.filter((b) => b.presenters?.length && b.start);
  if (!rot.length) return null;
  const today = maputoToday();
  const name = (id: string | null) => (id ? cfg.users.find((u) => u.id === id)?.name || '—' : '—');
  return (
    <div className="card p-3 space-y-2">
      {rot.map((b, i) => {
        const from = b.start! > today ? b.start! : today;
        const next = nextBlockDays(b, from, 6);
        return (
          <div key={i}>
            <h3 className="text-sm font-semibold flex items-center gap-1.5"><CalendarClock size={14} /> {b.label || 'Horário trancado'} · quem apresenta</h3>
            <div className="flex flex-wrap gap-1.5 mt-1.5">
              {next.map((d, j) => {
                const who = presenterAt(b, d);
                return (
                  <span key={d} className="text-xs px-2 py-1 rounded" style={{ background: j === 0 ? 'var(--primary-light)' : 'var(--surface-2)', border: `1px solid ${who === myId ? 'var(--primary)' : 'var(--border)'}` }}>
                    {weekdayName(d)} {shortDay(d)} · {String(b.from).padStart(2, '0')}h: <b>{name(who)}</b>{who === myId ? ' (tu)' : ''}
                  </span>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Lista de quem apresenta neste horario trancado, por ordem, e o dia da primeira apresentacao.
function RotationEditor({ block, users, onChange }: { block: TimeBlock; users: { id: string; name: string }[]; onChange: (p: Partial<TimeBlock>) => void }) {
  const list = block.presenters || [];
  const name = (id: string) => users.find((u) => u.id === id)?.name || '—';
  const move = (i: number, dir: -1 | 1) => {
    const l = [...list]; const j = i + dir;
    if (j < 0 || j >= l.length) return;
    [l[i], l[j]] = [l[j], l[i]];
    onChange({ presenters: l });
  };
  const add = (id: string) => {
    if (!id || list.includes(id)) return;
    const patch: Partial<TimeBlock> = { presenters: [...list, id] };
    if (!block.start) patch.start = nextBlockDays(block, maputoToday(), 1)[0] || maputoToday();
    onChange(patch);
  };
  return (
    <div className="text-xs space-y-1 pt-1" style={{ borderTop: '1px dashed var(--border)' }}>
      <p style={{ color: 'var(--text-secondary)' }}>
        Apresentação rotativa (opcional): quem apresenta, por ordem. Cada dia deste horário passa para o seguinte da lista e, no fim, volta ao primeiro.
      </p>
      {list.map((id, i) => (
        <div key={id} className="flex items-center gap-2">
          <span style={{ width: 18, color: 'var(--text-muted)' }}>{i + 1}.</span>
          <span className="flex-1">{name(id)}</span>
          <button onClick={() => move(i, -1)} disabled={i === 0} aria-label="Subir"><ArrowUp size={12} /></button>
          <button onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label="Descer"><ArrowDown size={12} /></button>
          <button onClick={() => onChange({ presenters: list.filter((x) => x !== id) })} aria-label={`Tirar ${name(id)}`} style={{ color: '#EF4444' }}><X size={12} /></button>
        </div>
      ))}
      <div className="flex items-center gap-2 flex-wrap">
        <select className="input-base" style={{ width: 'auto', padding: '3px 8px' }} value="" onChange={(e) => add(e.target.value)} aria-label="Juntar quem apresenta">
          <option value="">+ Juntar quem apresenta</option>
          {users.filter((u) => !list.includes(u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        {list.length > 0 && (
          <label className="flex items-center gap-1.5">
            Primeira apresentação ({name(list[0])}) a
            <input type="date" className="input-base" style={{ width: 'auto', padding: '3px 8px' }} value={block.start || ''} onChange={(e) => onChange({ start: e.target.value || null })} />
          </label>
        )}
      </div>
    </div>
  );
}

function SettingsBox({ cfg, onSaved }: { cfg: DefenseConfig; onSaved: () => void }) {
  const [rooms, setRooms] = useState(cfg.rooms);
  const [max, setMax] = useState(cfg.maxPerSession);
  const [parts, setParts] = useState<Set<string>>(new Set(cfg.participants));
  const [schedule, setSchedule] = useState<DaySchedule[]>(cfg.schedule);
  const [gateEnabled, setGateEnabled] = useState(cfg.gateEnabled);
  const [gateTime, setGateTime] = useState(cfg.gateTime);
  const [minChoices, setMinChoices] = useState(cfg.minChoices);
  const [gateMode, setGateMode] = useState(cfg.gateMode);
  const [roomNames, setRoomNames] = useState<string[]>(Array.from({ length: MAX_ROOMS }, (_, i) => cfg.roomNames[i] || ''));
  const [fillMin, setFillMin] = useState(cfg.fillMin);
  const [rules, setRules] = useState(cfg.gateRules);
  const [people, setPeople] = useState<Record<string, PersonRule>>(cfg.people || {});
  const [online, setOnline] = useState<Set<number>>(new Set(cfg.onlineRooms || []));
  const [blocks, setBlocks] = useState<TimeBlock[]>(cfg.blocks || []);
  const setBlock = (i: number, patch: Partial<TimeBlock>) => setBlocks((l) => l.map((b, j) => (j === i ? { ...b, ...patch } : b)));
  const setPerson = (id: string, k: keyof PersonRule, v: string) => setPeople((p) => ({
    ...p, [id]: { ...(p[id] || { minChoices: null, from: null, to: null }), [k]: v === '' ? null : Number(v) },
  }));
  const setRule = (d: number, k: 'daysBefore' | 'time', v: any) => setRules((r) => r.map((x, i) => (i === d ? { ...x, [k]: v } : x)));
  const [busy, setBusy] = useState(false);
  const setDay = (d: number, k: keyof DaySchedule, v: any) => setSchedule((s) => s.map((x, i) => (i === d ? { ...x, [k]: v } : x)));
  const copyWeekdays = () => setSchedule((s) => s.map((x, i) => (i >= 1 && i <= 5 ? { ...s[1] } : x)));

  const save = async () => {
    const badPerson = cfg.users.find((u) => parts.has(u.id) && people[u.id]?.from != null && people[u.id]?.to != null && people[u.id].to! <= people[u.id].from!);
    if (badPerson) { toast.error(`${badPerson.name}: o fim do horário tem de ser depois do início`); return; }
    const badBlock = blocks.findIndex((b) => !b.days.length || b.to <= b.from);
    if (badBlock >= 0) { toast.error(`Horário trancado ${badBlock + 1}: escolhe os dias e um fim depois do início`); return; }
    const bad = schedule.findIndex((d) => d.on && d.end <= d.start);
    if (bad >= 0) { toast.error(`${WEEKDAYS[bad]}: a hora de fim tem de ser depois da de início`); return; }
    setBusy(true);
    try {
      const { data } = await api.put<{ outside: number }>('/defense/config', {
        rooms, maxPerSession: max, participants: [...parts], schedule, gateEnabled, gateTime, minChoices, gateMode, roomNames: roomNames.slice(0, rooms), fillMin, people,
        onlineRooms: [...online].filter((r) => r <= rooms), blocks,
        // Hora igual a do aviso fica "null" (segue a hora do aviso se esta mudar).
        gateRules: rules.map((r) => ({ daysBefore: r.daysBefore, time: r.time && r.time !== gateTime ? r.time : null })),
      });
      toast.success('Definições guardadas');
      if (data.outside) toast(`${data.outside} sessão(ões) já marcada(s) ficam fora do novo horário. Continuam na agenda; mude-as se for preciso.`, { duration: 7000 });
      onSaved();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };

  const section = (title: string, hint?: string) => (
    <div className="mb-2">
      <h4 className="text-sm font-semibold">{title}</h4>
      {hint && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{hint}</p>}
    </div>
  );

  return (
    <div className="card p-4 space-y-5">
      <div>
        {section('Dias e horários', 'Sessões de 1 hora. Desmarque os dias sem sessões. "Até" é a hora em que termina a última sessão.')}
        <div className="space-y-1.5">
          {WEEK_ORDER.map((d) => (
            <div key={d} className="flex items-center gap-2 flex-wrap text-sm">
              <label className="flex items-center gap-2 w-28 cursor-pointer">
                <input type="checkbox" checked={schedule[d].on} onChange={(e) => setDay(d, 'on', e.target.checked)} /> {WEEKDAYS[d]}
              </label>
              {schedule[d].on ? (
                <>
                  <span style={{ color: 'var(--text-muted)' }}>das</span>
                  <select className="input-base" style={{ width: 'auto', padding: '4px 8px' }} value={schedule[d].start} onChange={(e) => setDay(d, 'start', Number(e.target.value))}>
                    {HOURS_24.slice(0, 24).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                  </select>
                  <span style={{ color: 'var(--text-muted)' }}>até</span>
                  <select className="input-base" style={{ width: 'auto', padding: '4px 8px' }} value={schedule[d].end} onChange={(e) => setDay(d, 'end', Number(e.target.value))}>
                    {HOURS_24.slice(1).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                  </select>
                  <span className="text-xs" style={{ color: schedule[d].end > schedule[d].start ? 'var(--text-muted)' : '#DC2626' }}>
                    {schedule[d].end > schedule[d].start ? `${schedule[d].end - schedule[d].start} sessões por sala` : 'o fim tem de ser depois do início'}
                  </span>
                  {d === 1 && <button className="text-xs underline" style={{ color: 'var(--primary)' }} onClick={copyWeekdays}>Copiar para terça a sexta</button>}
                </>
              ) : <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Sem sessões</span>}
            </div>
          ))}
        </div>
      </div>

      <div>
        {section('Salas', fillMin ? `Equilíbrio: enquanto houver sessões do dia com menos de ${fillMin} ${fillMin === 1 ? 'associado' : 'associados'}, só se entra nas que têm menos gente.` : undefined)}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Field label="Número de salas">
            <select className="input-base" value={rooms} onChange={(e) => setRooms(Number(e.target.value))}>
              {Array.from({ length: MAX_ROOMS }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </Field>
          <Field label="Máximo de pessoas por sessão">
            <select className="input-base" value={max} onChange={(e) => setMax(Number(e.target.value))}>
              <option value={0}>Sem limite</option>{[1, 2, 3, 4, 5, 6, 8, 10].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </Field>
          <Field label="Equilíbrio entre sessões">
            <select className="input-base" value={fillMin} onChange={(e) => setFillMin(Number(e.target.value))}>
              <option value={0}>Desligado (escolha livre)</option>
              {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>Encher todas até {n}</option>)}
            </select>
          </Field>
          {Array.from({ length: rooms }, (_, i) => (
            <Field key={i} label={`Nome da sala ${i + 1}`}>
              <input className="input-base" maxLength={40} placeholder={`Sala ${i + 1}`} value={roomNames[i]} onChange={(e) => setRoomNames((r) => r.map((x, j) => (j === i ? e.target.value : x)))} />
              <label className="flex items-center gap-1.5 text-xs mt-1 cursor-pointer" style={{ color: 'var(--text-secondary)' }}>
                <input type="checkbox" checked={online.has(i + 1)} onChange={(e) => setOnline((o) => { const n = new Set(o); if (e.target.checked) n.add(i + 1); else n.delete(i + 1); return n; })} />
                Online (várias sessões à mesma hora)
              </label>
            </Field>
          ))}
        </div>
        <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>Para ter uma sala online, aumente o número de salas e marque essa sala como online.</p>
      </div>

      <div>
        {section('Horários trancados', 'Nestes dias e horas não se marca nenhuma sessão (ex.: almoço de segunda a sexta das 12h às 13h; sessão média à quinta).')}
        <div className="space-y-2">
          {blocks.length === 0 && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Nenhum horário trancado.</p>}
          {blocks.map((b, i) => (
            <div key={i} className="rounded p-2 space-y-1.5" style={{ border: '1px solid var(--border)' }}>
              <div className="flex items-center gap-2 flex-wrap text-sm">
                <Lock size={13} />
                <input className="input-base" style={{ width: 180, padding: '4px 8px' }} maxLength={40} placeholder="Nome (ex.: Almoço)" value={b.label} onChange={(e) => setBlock(i, { label: e.target.value })} />
                <span style={{ color: 'var(--text-muted)' }}>das</span>
                <select className="input-base" style={{ width: 'auto', padding: '4px 8px' }} value={b.from} onChange={(e) => setBlock(i, { from: Number(e.target.value) })}>
                  {HOURS_24.slice(0, 24).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                </select>
                <span style={{ color: 'var(--text-muted)' }}>às</span>
                <select className="input-base" style={{ width: 'auto', padding: '4px 8px' }} value={b.to} onChange={(e) => setBlock(i, { to: Number(e.target.value) })}>
                  {HOURS_24.slice(1).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                </select>
                <button className="ml-auto" onClick={() => setBlocks((l) => l.filter((_, j) => j !== i))} aria-label="Tirar este horário trancado" style={{ color: '#EF4444' }}><Trash2 size={14} /></button>
              </div>
              <div className="flex items-center gap-3 flex-wrap text-xs">
                {WEEK_ORDER.map((d) => (
                  <label key={d} className="flex items-center gap-1 cursor-pointer">
                    <input type="checkbox" checked={b.days.includes(d)} onChange={(e) => setBlock(i, { days: e.target.checked ? [...b.days, d] : b.days.filter((x) => x !== d) })} /> {WEEKDAYS[d]}
                  </label>
                ))}
                <button className="underline" style={{ color: 'var(--primary)' }} onClick={() => setBlock(i, { days: [1, 2, 3, 4, 5] })}>Segunda a sexta</button>
                {b.to <= b.from && <span style={{ color: '#DC2626' }}>o fim tem de ser depois do início</span>}
              </div>
              <RotationEditor block={b} users={cfg.users} onChange={(patch) => setBlock(i, patch)} />
            </div>
          ))}
          <button className="btn btn-outline" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => setBlocks((l) => [...l, { days: [1, 2, 3, 4, 5], from: 12, to: 13, label: '' }])}>
            <Plus size={13} /> Trancar um horário
          </button>
        </div>
      </div>

      <div>
        {section('Aviso para escolher sessões', 'Quem está na lista abaixo recebe o aviso a partir desta hora e tem de escolher sessões do dia seguinte.')}
        <label className="flex items-center gap-2 text-sm cursor-pointer mb-2">
          <input type="checkbox" checked={gateEnabled} onChange={(e) => setGateEnabled(e.target.checked)} /> Mostrar o aviso
        </label>
        {gateEnabled && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <Field label="A partir das">
              <input className="input-base" type="time" value={gateTime} onChange={(e) => e.target.value && setGateTime(e.target.value)} />
            </Field>
            <Field label="Mínimo de sessões a escolher">
              <select className="input-base" value={minChoices} onChange={(e) => setMinChoices(Number(e.target.value))}>
                {[1, 2, 3, 4, 5, 6, 8, 10, 12].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </Field>
            <Field label="Tipo de aviso">
              <select className="input-base" value={gateMode} onChange={(e) => setGateMode(e.target.value as 'block' | 'remind')}>
                <option value="block">Bloqueia o CRM até escolher</option>
                <option value="remind">Só lembra (pode adiar 30 min)</option>
              </select>
            </Field>
          </div>
        )}
        {gateEnabled && (
          <div className="mt-3 space-y-1.5">
            <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Quando se escolhem as sessões de cada dia</p>
            {WEEK_ORDER.map((d) => {
              const r = rules[d];
              const pickDay = WEEKDAYS[(d - r.daysBefore + 7) % 7];
              return (
                <div key={d} className="flex items-center gap-2 flex-wrap text-sm">
                  <span className="w-36">Sessões de {WEEKDAYS[d].toLowerCase()}</span>
                  <select className="input-base" style={{ width: 'auto', padding: '4px 8px' }} value={r.daysBefore} onChange={(e) => setRule(d, 'daysBefore', Number(e.target.value))}>
                    {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n === 1 ? 'na véspera' : `${n} dias antes`}</option>)}
                  </select>
                  <span style={{ color: 'var(--text-muted)' }}>a partir das</span>
                  <input className="input-base" type="time" style={{ width: 'auto', padding: '4px 8px' }} value={r.time || gateTime} onChange={(e) => e.target.value && setRule(d, 'time', e.target.value)} />
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>({pickDay.toLowerCase()})</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div>
        {section('Quem participa', `Estas pessoas recebem o aviso${gateEnabled ? ` a partir das ${gateTime}` : ''} e podem entrar nas sessões.`)}
        <p className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
          Para cada pessoa pode definir o seu mínimo de sessões e o horário em que pode participar (ex.: só à tarde).
          As sessões fora do horário não contam para o mínimo dela e não as pode marcar.
        </p>
        <div className="space-y-1">
          {cfg.users.map((u) => {
            const r = people[u.id] || { minChoices: null, from: null, to: null };
            const on = parts.has(u.id);
            const sel = { width: 'auto', padding: '2px 6px', fontSize: 12 } as const;
            return (
              <div key={u.id} className="flex items-center gap-2 flex-wrap text-sm">
                <label className="flex items-center gap-2 cursor-pointer w-48">
                  <input type="checkbox" checked={on} onChange={(e) => setParts((p) => { const n = new Set(p); if (e.target.checked) n.add(u.id); else n.delete(u.id); return n; })} />
                  {u.name}
                </label>
                {on && (
                  <>
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>mínimo</span>
                    <select className="input-base" style={sel} value={r.minChoices ?? ''} onChange={(e) => setPerson(u.id, 'minChoices', e.target.value)}>
                      <option value="">geral ({minChoices})</option>
                      {[0, 1, 2, 3, 4, 5, 6, 8, 10, 12].map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>disponível das</span>
                    <select className="input-base" style={sel} value={r.from ?? ''} onChange={(e) => setPerson(u.id, 'from', e.target.value)}>
                      <option value="">início</option>
                      {HOURS_24.slice(0, 24).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                    </select>
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>às</span>
                    <select className="input-base" style={sel} value={r.to ?? ''} onChange={(e) => setPerson(u.id, 'to', e.target.value)}>
                      <option value="">fim</option>
                      {HOURS_24.slice(1).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                    </select>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <button className="btn btn-primary" disabled={busy} onClick={save}>{busy && <Loader2 size={14} className="animate-spin" />} Guardar definições</button>
    </div>
  );
}

export default function DefensePage() {
  const { user, workspace } = useAuthStore();
  const [start, setStart] = useState(() => mondayOf(maputoToday()));
  const [cfg, setCfg] = useState<DefenseConfig | null>(null);
  const [sessions, setSessions] = useState<DefenseSession[] | null>(null);
  const [today, setToday] = useState(maputoToday());
  const [students, setStudents] = useState<StudentLite[]>([]);
  const [editing, setEditing] = useState<{ initial: { day: string; hour: number; room: number }; session: DefenseSession | null } | null>(null);
  const [chat, setChat] = useState<DefenseSession | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const loadCfg = useCallback(() => { api.get<DefenseConfig>('/defense/config').then(({ data }) => setCfg(data)).catch((e) => toast.error(errMsg(e))); }, []);
  const loadWeek = useCallback(() => {
    api.get<{ start: string; today: string; sessions: DefenseSession[] }>('/defense/week', { params: { start } })
      .then(({ data }) => { setSessions(data.sessions); setToday(data.today); }).catch((e) => toast.error(errMsg(e)));
  }, [start]);
  useEffect(loadCfg, [loadCfg]);
  useEffect(() => {
    loadWeek();
    const socket = getSocket();
    const onChange = () => loadWeek();
    socket?.on('defense:changed', onChange);
    // Comentario novo: atualiza o contador na agenda.
    socket?.on('defense:comment', onChange);
    const t = setInterval(() => { if (document.visibilityState === 'visible') loadWeek(); }, 30000);
    return () => { socket?.off('defense:changed', onChange); socket?.off('defense:comment', onChange); clearInterval(t); };
  }, [loadWeek]);
  // Estudantes para marcar sessoes (o associado ve os seus).
  useEffect(() => {
    if (!cfg?.canCreate) return;
    api.get<StudentLite[]>('/finance/students').then(({ data }) => setStudents(data)).catch(() => {});
  }, [cfg?.canCreate]);
  const [attaching, setAttaching] = useState<string | null>(null);
  const attach = async (s: DefenseSession, file: File | undefined) => {
    if (!file) return;
    setAttaching(s.id);
    try {
      await api.put(`/defense/sessions/${s.id}/slides`, await uploadSlides(file));
      toast.success('Slides anexados');
      loadWeek();
    } catch (e) { toast.error(errMsg(e)); } finally { setAttaching(null); }
  };

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(start, i)), [start]);
  // Linhas da grelha: todas as horas com sessoes em algum dia desta semana (e sessoes antigas fora do horario).
  const gridHours = useMemo(() => {
    if (!cfg) return [];
    const set = new Set<number>();
    for (const d of days) for (const h of hoursFor(d, cfg.schedule)) set.add(h);
    for (const x of sessions || []) set.add(x.hour);
    return [...set].sort((a, b) => a - b);
  }, [cfg, days, sessions]);
  // Sessoes por dia, hora e sala (a sala online pode ter varias).
  const bySlot = useMemo(() => {
    const m = new Map<string, DefenseSession[]>();
    for (const s of sessions || []) { const k = `${s.day}|${s.hour}|${s.room}`; m.set(k, [...(m.get(k) || []), s]); }
    return m;
  }, [sessions]);
  // Para ver se a distribuicao e equitativa: quantas sessoes cada pessoa escolheu nesta semana.
  const fairness = useMemo(() => {
    if (!cfg || !sessions) return [];
    const count = new Map<string, number>();
    for (const s of sessions) for (const p of s.participants) count.set(p.userId, (count.get(p.userId) || 0) + 1);
    return cfg.users.filter((u) => cfg.participants.includes(u.id) || count.has(u.id)).map((u) => ({ name: u.name, n: count.get(u.id) || 0 })).sort((a, b) => b.n - a.n);
  }, [cfg, sessions]);

  if (!isMetaWorkspace(workspace?.name)) return <Navigate to="/" replace />;

  const canJoin = !!cfg && (cfg.canManage || cfg.isParticipant);
  const toggleJoin = async (s: DefenseSession, joined: boolean) => {
    // Quem nao e administrador fica na sessao: so um administrador o tira.
    if (!joined && !cfg?.canManage && !window.confirm(`Entrar na sessão ${sessionTitle(s)} (${weekdayName(s.day)} ${hourLabel(s.hour)})?\n\nDepois de entrares não podes sair: só um administrador te pode tirar.`)) return;
    setBusy(s.id);
    try {
      if (joined) await api.delete(`/defense/sessions/${s.id}/join`);
      else await api.post(`/defense/sessions/${s.id}/join`, {});
      loadWeek();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  return (
    <div className="p-4 lg:p-6 space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-xl font-bold flex items-center gap-2" style={{ fontFamily: 'Manrope, sans-serif' }}><CalendarClock size={20} /> Preparação para defesa</h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
            Simulações por sala, em sessões de 1 hora.
            {cfg?.gateEnabled ? ` A partir das ${cfg.gateTime}, cada pessoa da lista escolhe pelo menos ${cfg.minChoices} ${cfg.minChoices === 1 ? 'sessão' : 'sessões'} do dia seguinte` : ''}
            {cfg?.gateEnabled && cfg.gateRules.some((r) => r.daysBefore !== 1 || r.time) ? ` (${cfg.gateRules.map((r, d) => (r.daysBefore !== 1 || r.time ? `as de ${WEEKDAYS[d].toLowerCase()} ${r.daysBefore === 1 ? 'na véspera' : `${[0, 6].includes((d - r.daysBefore + 7) % 7) ? 'no' : 'na'} ${WEEKDAYS[(d - r.daysBefore + 7) % 7].toLowerCase()}`} às ${r.time || cfg.gateTime}` : '')).filter(Boolean).join('; ')})` : ''}
            {cfg?.gateEnabled ? '.' : ''}
          </p>
        </div>
        {cfg?.canManage && <button className="btn btn-outline" onClick={() => setShowSettings((v) => !v)}><Settings size={14} /> Definições</button>}
      </div>
      {showSettings && cfg && <SettingsBox key={JSON.stringify(cfg)} cfg={cfg} onSaved={() => { loadCfg(); loadWeek(); }} />}

      <div className="flex items-center gap-2 flex-wrap">
        <button className="btn btn-outline" style={{ padding: '4px 8px' }} aria-label="Semana anterior" onClick={() => setStart(addDays(start, -7))}><ChevronLeft size={14} /></button>
        <span className="text-sm font-medium">{shortDay(days[0])} a {shortDay(days[6])} de {days[6].slice(0, 4)}</span>
        <button className="btn btn-outline" style={{ padding: '4px 8px' }} aria-label="Semana seguinte" onClick={() => setStart(addDays(start, 7))}><ChevronRight size={14} /></button>
        <button className="btn btn-outline" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => setStart(mondayOf(maputoToday()))}>Esta semana</button>
        {fairness.length > 0 && (
          <span className="text-xs ml-auto flex flex-wrap gap-x-3" style={{ color: 'var(--text-secondary)' }}>
            Sessões escolhidas nesta semana: {fairness.map((f) => <span key={f.name}><b>{f.name}</b> {f.n}</span>)}
          </span>
        )}
      </div>

      {cfg && <PresenterCalendar cfg={cfg} myId={user?.id} />}

      {!cfg || !sessions ? <div className="flex justify-center py-10"><Loader2 size={20} className="animate-spin" /></div> : (
        Array.from({ length: cfg.rooms }, (_, i) => i + 1).map((room) => (
          <div key={room} className="card p-3 overflow-x-auto">
            <h3 className="font-semibold text-sm mb-2 flex items-center gap-1.5">
              {roomLabel(cfg, room)}
              {isOnlineRoom(cfg, room) && <span className="text-[11px] font-normal flex items-center gap-1 px-1.5 rounded" style={{ background: 'var(--primary-light)', color: 'var(--primary)' }}><Globe size={11} /> Online · várias sessões à mesma hora</span>}
            </h3>
            <table className="w-full" style={{ borderCollapse: 'separate', borderSpacing: 3, minWidth: 900 }}>
              <thead>
                <tr>
                  <th style={{ width: 92 }} />
                  {days.map((d) => (
                    <th key={d} className="text-xs font-semibold text-left px-1" style={{ color: d === today ? 'var(--primary)' : 'var(--text-secondary)' }}>
                      {weekdayName(d)} {shortDay(d)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {gridHours.map((h) => (
                  <tr key={h}>
                    <td className="text-[11px] whitespace-nowrap pr-1" style={{ color: 'var(--text-muted)' }}>{hourLabel(h)}</td>
                    {days.map((d) => {
                      const list = bySlot.get(`${d}|${h}|${room}`) || [];
                      if (!hoursFor(d, cfg.schedule).includes(h) && !list.length) return <td key={d} style={{ background: 'var(--surface-3)', opacity: 0.35, borderRadius: 4 }} />;
                      const past = d < today;
                      const blk = blockAt(cfg, d, h);
                      if (blk && !list.length) {
                        const who = presenterAt(blk, d);
                        const whoName = who ? cfg.users.find((u) => u.id === who)?.name || '—' : null;
                        return (
                          <td key={d} className="text-[10px] text-center" title={`Horário trancado${blk.label ? `: ${blk.label}` : ''}${whoName ? ` · apresenta ${whoName}` : ''}`}
                            style={{ background: 'repeating-linear-gradient(45deg, var(--surface-3), var(--surface-3) 4px, var(--surface-2) 4px, var(--surface-2) 8px)', borderRadius: 4, height: 34, color: 'var(--text-muted)' }}>
                            <span className="inline-flex items-center gap-1"><Lock size={10} /> {blk.label || 'Trancado'}</span>
                            {whoName && <div className="font-semibold" style={{ color: who === user?.id ? 'var(--primary)' : 'var(--text-primary)' }}>Apresenta: {whoName}</div>}
                          </td>
                        );
                      }
                      const online = isOnlineRoom(cfg, room);
                      const addBtn = cfg.canCreate && !past && !blk && (online || !list.length) ? (
                        <button className={`w-full flex items-center justify-center opacity-40 hover:opacity-100 ${list.length ? 'mt-1' : 'h-full'}`} aria-label={`Marcar sessão ${weekdayName(d)} ${hourLabel(h)} ${roomLabel(cfg, room)}`}
                          title={list.length ? 'Marcar outra sessão a esta hora (sala online)' : 'Marcar sessão'}
                          onClick={() => setEditing({ initial: { day: d, hour: h, room }, session: null })}><Plus size={13} /></button>
                      ) : null;
                      if (!list.length) return <td key={d} style={{ border: '1px dashed var(--border)', borderRadius: 4, height: 34 }}>{addBtn}</td>;
                      return (
                        <td key={d} className="align-top" style={{ padding: 0 }}>
                          <div className="space-y-1">
                            {list.map((s) => {
                              const joined = s.participants.some((p) => p.userId === user?.id);
                              const full = !!cfg.maxPerSession && s.participants.length >= cfg.maxPerSession && !joined;
                              const blocked = !joined && !cfg.canManage ? balanceBlock(s, (sessions || []).filter((x) => x.day === d), user?.id, new Set(), cfg.fillMin, cfg.maxPerSession, user?.id ? cfg.people[user.id] : undefined) : null;
                              const canAttach = cfg.canManage || (!!user?.id && s.associate?.userId === user.id);
                              const border = s.status === 'done' ? '#059669' : s.status === 'not_done' ? '#DC2626' : joined ? 'var(--primary)' : 'var(--border)';
                              return (
                                <div key={s.id} className="p-1.5 text-[11px]" style={{ background: joined ? 'var(--primary-light)' : 'var(--surface-2)', border: `1px solid ${border}`, borderRadius: 4, opacity: past && !s.status ? 0.6 : 1 }}>
                                  <button className="font-semibold text-left w-full truncate flex items-center gap-1" style={{ fontSize: 12 }}
                                    onClick={() => setDetail(s.id)} title={s.notes || `${sessionTitle(s)} · abrir detalhes e comentários`}>
                                    {s.status === 'done' && <Check size={12} style={{ color: '#059669', flexShrink: 0 }} />}
                                    {s.status === 'not_done' && <X size={12} style={{ color: '#DC2626', flexShrink: 0 }} />}
                                    <span className="truncate">{sessionTitle(s)}</span>
                                  </button>
                                  <div className="truncate" style={{ color: 'var(--text-muted)' }}>
                                    {s.participants.length ? s.participants.map((p) => p.name.split(' ')[0]).join(', ') : 'Ninguém ainda'}
                                    {cfg.maxPerSession ? ` (${s.participants.length}/${cfg.maxPerSession})` : ''}
                                  </div>
                                  {s.associate && <div className="truncate" style={{ color: 'var(--text-muted)' }}>Resp.: {s.associate.name.split(' ')[0]}</div>}
                                  <div className="flex gap-1.5 mt-1 flex-wrap items-center">
                                    {s.contactId && <button onClick={() => setChat(s)} title="Ver chat com o estudante" aria-label="Ver chat"><MessageSquare size={12} /></button>}
                                    {s.slidesUrl ? (
                                      <button onClick={() => openSlides(s.slidesUrl!, s.slidesName)} title={`Slides: ${s.slidesName || ''}`} aria-label="Ver slides" style={{ color: '#059669' }}><FileText size={12} /></button>
                                    ) : canAttach && !past ? (
                                      <label className="cursor-pointer flex items-center" title="Anexar os slides" style={{ color: '#D97706' }}>
                                        {attaching === s.id ? <Loader2 size={12} className="animate-spin" /> : <Paperclip size={12} />}
                                        <input type="file" accept={SLIDES_ACCEPT} className="hidden" disabled={attaching === s.id} onChange={(e) => attach(s, e.target.files?.[0])} />
                                      </label>
                                    ) : null}
                                    {s.commentCount > 0 && (
                                      <button onClick={() => setDetail(s.id)} className="flex items-center gap-0.5" title={`${s.commentCount} comentário(s)`} style={{ color: 'var(--primary)' }}>
                                        <MessageSquare size={11} fill="currentColor" /> {s.commentCount}
                                      </button>
                                    )}
                                    {canJoin && !past && !joined && (
                                      <button disabled={busy === s.id || full || !!blocked} onClick={() => toggleJoin(s, false)} title={full ? 'Sessão cheia' : blocked || 'Participar nesta sessão'}
                                        className="flex items-center gap-0.5" style={{ color: 'var(--primary)', opacity: full || blocked ? 0.4 : 1 }}>
                                        <LogIn size={12} /> Participar
                                      </button>
                                    )}
                                    {cfg.canManage && !past && joined && (
                                      <button disabled={busy === s.id} onClick={() => toggleJoin(s, true)} title="Sair desta sessão" className="flex items-center gap-0.5" style={{ color: '#B91C1C' }}>
                                        <LogOut size={12} /> Sair
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                            {addBtn}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))
      )}
      {editing && cfg && (
        <SessionModal cfg={cfg} initial={editing.initial} session={editing.session && (sessions || []).find((x) => x.id === editing.session!.id) || editing.session}
          students={students} onClose={() => setEditing(null)} onSaved={loadWeek} />
      )}
      {detail && cfg && (() => {
        const s = (sessions || []).find((x) => x.id === detail);
        if (!s) return null;
        return (
          <SessionDetail cfg={cfg} session={s} today={today} onClose={() => setDetail(null)} onChanged={loadWeek}
            onEdit={() => { setDetail(null); setEditing({ initial: { day: s.day, hour: s.hour, room: s.room }, session: s }); }}
            onChat={() => setChat(s)} />
        );
      })()}
      {chat && <ChatPreviewModal contactId={chat.contactId} contactName={chat.title} onClose={() => setChat(null)} />}
    </div>
  );
}
