import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { ChevronLeft, ChevronRight, FileDown, Loader2 } from 'lucide-react';
import api from '../../lib/api';
import { addDays, dateLabel, downloadFile, errMsg, inputSm, maputoToday, monthLabel, Th } from './shared';

type Row = {
  id: string; day: string; studentCode: string | null; studentName: string | null; associate: string | null;
  workLabel: string; ict: number | null; ictReason: string | null; sentByName: string | null; attachmentName: string | null; scheduled: boolean;
};

const monthEnd = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return addDays(mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, '0')}-01`, -1);
};
const ictColor = (v: number) => (v >= 75 ? '#059669' : v >= 50 ? '#D97706' : '#DC2626');

type Person = { key: string; name: string; associateId: string | null; userId: string | null };
const WEEKDAYS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const START_KEY = 'klaru.weekReportStart';
const dow = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
// A ultima semana completa (ou a que acaba hoje): 7 dias, do dia `start` ao dia antes dele (por defeito quinta a quarta).
const lastWeek = (start: number) => {
  const today = maputoToday();
  const end = (start + 6) % 7;
  const to = addDays(today, -((dow(today) - end + 7) % 7));
  return { from: addDays(to, -6), to };
};

// Relatorio semanal de uma pessoa, em Word ou PDF.
function WeekReport() {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [who, setWho] = useState('');
  const [start, setStart] = useState(() => { const v = Number(localStorage.getItem(START_KEY)); return Number.isInteger(v) && v >= 0 && v <= 6 && localStorage.getItem(START_KEY) !== null ? v : 4; });
  const [range, setRange] = useState(() => lastWeek(start));
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    api.get<Person[]>('/finance/work/reports/person/people').then(({ data }) => {
      setPeople(data);
      if (data.length === 1) setWho(data[0].key);
    }).catch((e) => { toast.error(errMsg(e)); setPeople([]); });
  }, []);

  const pickStart = (v: number) => { setStart(v); localStorage.setItem(START_KEY, String(v)); setRange(lastWeek(v)); };
  const shift = (k: number) => setRange((r) => ({ from: addDays(r.from, 7 * k), to: addDays(r.to, 7 * k) }));
  const download = async (format: 'docx' | 'pdf') => {
    if (!who) { toast.error('Escolhe o colaborador'); return; }
    if (range.to < range.from) { toast.error('A data de término é antes da de início'); return; }
    const name = people?.find((p) => p.key === who)?.name || 'colaborador';
    setBusy(format);
    try {
      await downloadFile('/finance/work/reports/person', { who, from: range.from, to: range.to, format }, `Relatório semanal - ${name} - ${dateLabel(range.from).replace(/\//g, '-')}.${format}`);
    } catch (e) { toast.error(errMsg(e)); }
    setBusy(null);
  };

  return (
    <div className="card p-3 space-y-2">
      <div className="flex items-center gap-2"><FileDown size={16} /><p className="text-sm font-semibold">Relatório semanal</p></div>
      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
        Texto na primeira pessoa: entregas e ICT médio, sessões previstas e participadas, estudantes recebidos e a tabela dos trabalhos enviados. As sessões de onboarding ficam com um espaço em branco para preencher.
      </p>
      <div className="flex items-center gap-2 flex-wrap">
        <select className="input-base" style={{ ...inputSm, width: 220 }} value={who} onChange={(e) => setWho(e.target.value)} disabled={!people} aria-label="Colaborador">
          {people && people.length !== 1 && <option value="">{people.length ? 'Escolher colaborador / associado' : 'Sem colaboradores'}</option>}
          {people?.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
        </select>
        <label className="text-xs flex items-center gap-1">A semana começa à
          <select className="input-base" style={{ ...inputSm, width: 110 }} value={start} onChange={(e) => pickStart(Number(e.target.value))}>
            {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
          </select>
        </label>
        <span className="flex items-center gap-1">
          <button className="btn btn-outline" style={{ padding: '4px 6px' }} aria-label="Semana anterior" onClick={() => shift(-1)}><ChevronLeft size={14} /></button>
          <input className="input-base" style={{ ...inputSm, width: 140 }} type="date" value={range.from} onChange={(e) => e.target.value && setRange((r) => ({ ...r, from: e.target.value }))} aria-label="Data de início" />
          <span className="text-xs">a</span>
          <input className="input-base" style={{ ...inputSm, width: 140 }} type="date" value={range.to} onChange={(e) => e.target.value && setRange((r) => ({ ...r, to: e.target.value }))} aria-label="Data de término" />
          <button className="btn btn-outline" style={{ padding: '4px 6px' }} aria-label="Semana seguinte" onClick={() => shift(1)}><ChevronRight size={14} /></button>
        </span>
        <button className="btn btn-primary" style={inputSm} disabled={!!busy} onClick={() => download('docx')}>{busy === 'docx' ? <Loader2 size={13} className="animate-spin" /> : 'Baixar Word'}</button>
        <button className="btn btn-outline" style={inputSm} disabled={!!busy} onClick={() => download('pdf')}>{busy === 'pdf' ? <Loader2 size={13} className="animate-spin" /> : 'Baixar PDF'}</button>
      </div>
    </div>
  );
}

// Quadro de todos os trabalhos enviados pelo "Estou a entregar", com o ICT e o motivo.
export default function FinanceDeliveries() {
  const [month, setMonth] = useState(() => maputoToday().slice(0, 7));
  const [rows, setRows] = useState<Row[] | null>(null);
  const [q, setQ] = useState('');
  const [onlyNoIct, setOnlyNoIct] = useState(false);

  useEffect(() => {
    setRows(null);
    api.get<Row[]>('/finance/work/deliveries', { params: { from: `${month}-01`, to: monthEnd(month) } })
      .then(({ data }) => setRows(data)).catch((e) => { toast.error(errMsg(e)); setRows([]); });
  }, [month]);

  const shift = (n: number) => {
    const [y, m] = month.split('-').map(Number);
    setMonth(new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7));
  };
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows || []).filter((r) => (!onlyNoIct || r.ict === null)
      && (!t || `${r.studentCode} ${r.studentName} ${r.workLabel} ${r.ictReason} ${r.sentByName}`.toLowerCase().includes(t)));
  }, [rows, q, onlyNoIct]);
  const withIct = list.filter((r) => r.ict !== null);
  const avg = withIct.length ? Math.round(withIct.reduce((a, r) => a + r.ict!, 0) / withIct.length) : null;

  return (
    <div className="space-y-3">
      <WeekReport />
      <div className="card p-3 flex items-center gap-2 flex-wrap">
        <span className="flex items-center gap-1">
          <button className="btn btn-outline" style={{ padding: '4px 6px' }} aria-label="Mês anterior" onClick={() => shift(-1)}><ChevronLeft size={14} /></button>
          <input className="input-base" style={{ ...inputSm, width: 150 }} type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Mês" />
          <button className="btn btn-outline" style={{ padding: '4px 6px' }} aria-label="Mês seguinte" onClick={() => shift(1)}><ChevronRight size={14} /></button>
        </span>
        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{monthLabel(month)}</span>
        <input className="input-base" style={{ ...inputSm, width: 220 }} placeholder="Procurar estudante, tipo, motivo..." value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="text-xs flex items-center gap-1.5"><input type="checkbox" checked={onlyNoIct} onChange={(e) => setOnlyNoIct(e.target.checked)} /> Só sem ICT</label>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {[
          ['Trabalhos enviados', String(list.length)],
          ['Com ICT', String(withIct.length)],
          ['Sem ICT', String(list.length - withIct.length)],
          ['ICT médio', avg === null ? '—' : String(avg)],
        ].map(([l, v]) => (
          <div key={l} className="card p-3"><p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{l}</p><p className="text-lg font-bold">{v}</p></div>
        ))}
      </div>

      <div className="card p-3 overflow-x-auto">
        <p className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
          Cada trabalho enviado pelo "Estou a entregar" fica aqui, com o ICT (Índice de Conformidade do Trabalho, 0 a 100) e o motivo. Também entra nos relatórios semanal e mensal.
        </p>
        {rows === null ? <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div>
          : list.length === 0 ? <p className="text-sm py-4 text-center" style={{ color: 'var(--text-muted)' }}>Nenhum envio{rows.length ? ' com estes filtros' : ' neste mês'}.</p> : (
          <table className="w-full">
            <thead><tr><Th>Data de envio</Th><Th>Nº estudante</Th><Th>Estudante</Th><Th>Tipo de trabalho</Th><Th right>ICT</Th><Th>Motivo</Th><Th>Enviado por</Th></tr></thead>
            <tbody>{list.map((r) => (
              <tr key={r.id}>
                <td className="py-1.5 px-2 text-sm whitespace-nowrap align-top" style={{ borderBottom: '1px solid var(--border)' }}>{dateLabel(r.day)}{r.scheduled && <span className="text-[10px] ml-1" style={{ color: 'var(--text-muted)' }}>(agendado)</span>}</td>
                <td className="py-1.5 px-2 text-sm align-top" style={{ borderBottom: '1px solid var(--border)' }}>{r.studentCode || '—'}</td>
                <td className="py-1.5 px-2 text-sm align-top" style={{ borderBottom: '1px solid var(--border)' }}>{r.studentName || '—'}{r.associate && <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{r.associate}</div>}</td>
                <td className="py-1.5 px-2 text-sm align-top" style={{ borderBottom: '1px solid var(--border)' }}>{r.workLabel}</td>
                <td className="py-1.5 px-2 text-sm text-right align-top font-semibold" style={{ borderBottom: '1px solid var(--border)', color: r.ict === null ? 'var(--text-muted)' : ictColor(r.ict) }}>{r.ict === null ? 'Sem ICT' : r.ict}</td>
                <td className="py-1.5 px-2 text-sm align-top" style={{ borderBottom: '1px solid var(--border)', maxWidth: 360 }}>{r.ictReason || '—'}</td>
                <td className="py-1.5 px-2 text-sm align-top whitespace-nowrap" style={{ borderBottom: '1px solid var(--border)' }}>{r.sentByName || '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </div>
  );
}
