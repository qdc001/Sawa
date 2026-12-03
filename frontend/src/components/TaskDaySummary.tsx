import { useEffect, useState } from 'react';
import { CalendarCheck, Loader2, Users } from 'lucide-react';
import api from '../lib/api';
import { useTaskOptions } from '../lib/taskOptions';

type Person = { userId: string; name: string; today: Record<string, number>; overdue: Record<string, number>; todayTotal: number; overdueTotal: number };

// "2 entregas", "3 follow-ups", "1 sessão"
const PLURAL: Record<string, [string, string]> = {
  DELIVERY: ['entrega', 'entregas'], MEETING: ['reunião', 'reuniões'], ONBOARDING: ['onboarding', 'onboardings'],
  FOLLOW_UP: ['follow-up', 'follow-ups'], SESSION: ['sessão', 'sessões'], CALL: ['chamada', 'chamadas'], EMAIL: ['email', 'emails'],
};
// Ordem: entregas primeiro.
const ORDER = ['DELIVERY', 'SESSION', 'MEETING', 'ONBOARDING', 'FOLLOW_UP'];

function Chips({ counts, onPick }: { counts: Record<string, number>; onPick?: (type: string) => void }) {
  const { lookupType } = useTaskOptions();
  const keys = Object.keys(counts).sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
  return (
    <span className="flex flex-wrap gap-1.5">
      {keys.map((k) => {
        const n = counts[k];
        const opt = lookupType(k);
        const word = PLURAL[k] ? PLURAL[k][n === 1 ? 0 : 1] : (opt.label || k).toLowerCase();
        const red = k === 'DELIVERY';
        return (
          <button key={k} type="button" onClick={() => onPick?.(k)} disabled={!onPick} className="text-xs px-2 py-1 rounded font-semibold"
            style={{ background: red ? '#DC2626' : 'var(--surface-3)', color: red ? '#fff' : 'var(--text-primary)', borderLeft: red ? undefined : `3px solid ${opt.color || '#94A3B8'}` }}>
            {n} {word}
          </button>
        );
      })}
    </span>
  );
}

// Resumo do dia no topo das Tarefas: "Hoje tens 2 entregas, 3 follow-ups, 3 sessões". Por defeito as minhas;
// segue o filtro de responsavel e tem a vista de toda a equipa.
export default function TaskDaySummary({ userId, isMe, refreshKey, onPickType }: {
  userId: string; isMe: boolean; refreshKey: unknown; onPickType?: (type: string) => void;
}) {
  const [team, setTeam] = useState(false);
  const [data, setData] = useState<Person[] | null>(null);
  useEffect(() => {
    if (!userId && !team) return;
    const t = setTimeout(() => {
      api.get<{ people: Person[] }>('/tasks/summary', { params: team ? { all: 1 } : { userId } })
        .then(({ data: d }) => setData(d.people)).catch(() => setData([]));
    }, 300);
    return () => clearTimeout(t);
  }, [userId, team, refreshKey]);

  const me = data && !team ? data[0] : null;
  return (
    <div className="px-4 py-2.5 flex items-start gap-3 flex-wrap" style={{ borderBottom: '1px solid var(--border)', background: 'var(--surface-2)' }}>
      <CalendarCheck size={16} style={{ color: 'var(--primary)', marginTop: 4 }} />
      <div className="flex-1 min-w-0 space-y-1.5">
        {data === null ? <Loader2 size={14} className="animate-spin" /> : team ? (
          data.length === 0 ? <p className="text-sm">Ninguém tem tarefas para hoje nem atrasadas.</p> : data.map((p) => (
            <div key={p.userId} className="flex items-center gap-2 flex-wrap text-sm">
              <b style={{ minWidth: 120 }}>{p.name}</b>
              {p.todayTotal ? <Chips counts={p.today} /> : <span className="text-xs" style={{ color: 'var(--text-muted)' }}>nada para hoje</span>}
              {p.overdueTotal > 0 && <span className="text-xs font-medium" style={{ color: '#991B1B' }}>· {p.overdueTotal} atrasada{p.overdueTotal === 1 ? '' : 's'}</span>}
            </div>
          ))
        ) : me && (
          <>
            <div className="flex items-center gap-2 flex-wrap text-sm">
              <span className="font-semibold">{isMe ? 'Hoje tens:' : `${me.name} tem hoje:`}</span>
              {me.todayTotal ? <Chips counts={me.today} onPick={onPickType} /> : <span className="text-xs" style={{ color: 'var(--text-muted)' }}>nenhuma tarefa para hoje</span>}
            </div>
            {me.overdueTotal > 0 && (
              <div className="flex items-center gap-2 flex-wrap text-sm">
                <span className="font-medium" style={{ color: '#991B1B' }}>Atrasadas:</span>
                <Chips counts={me.overdue} />
              </div>
            )}
          </>
        )}
      </div>
      <button type="button" onClick={() => setTeam((v) => !v)} className="text-xs px-2 py-1 rounded font-medium flex items-center gap-1"
        style={{ background: team ? 'var(--primary)' : 'var(--surface-3)', color: team ? '#fff' : 'var(--text-secondary)' }}>
        <Users size={12} /> {team ? 'Ver só um' : 'Toda a equipa'}
      </button>
    </div>
  );
}

