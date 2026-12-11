// Lancamentos dos estudantes do associado (so leitura): os pagamentos das suas pessoas.
import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Loader2 } from 'lucide-react';
import api from '../../lib/api';
import { dateLabel, errMsg, monthLabel, mzn, Td, Th } from './shared';

type Row = {
  id: string; date: string | null; period: string; description: string | null; type: string; category: string | null;
  revenue: number; expense: number; vatAmount: number; paymentMethod: string | null;
  student: { id: string; code: string; name: string } | null;
  commission: number | null; defenseCommission: number | null;
};

export default function FinanceMyLedger() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [period, setPeriod] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => { api.get<Row[]>('/finance/my-entries').then(({ data }) => setRows(data)).catch((e) => { toast.error(errMsg(e)); setRows([]); }); }, []);
  const periods = useMemo(() => [...new Set((rows || []).map((r) => r.period))].sort().reverse(), [rows]);
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows || []).filter((r) => (!period || r.period === period)
      && (!t || `${r.student?.code || ''} ${r.student?.name || ''} ${r.description || ''}`.toLowerCase().includes(t)));
  }, [rows, period, q]);
  if (!rows) return <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div>;
  const hasVat = list.some((r) => r.vatAmount);
  const hasCom = list.some((r) => r.commission !== null || r.defenseCommission !== null);
  const sum = (f: (r: Row) => number) => list.reduce((a, r) => a + (f(r) || 0), 0);
  const value = (r: Row) => (r.type === 'DESPESA' ? -r.expense : r.revenue);
  const com = (r: Row) => (r.commission || 0) + (r.defenseCommission || 0);
  return (
    <div className="card p-4 overflow-x-auto space-y-3">
      <div>
        <h3 className="font-semibold text-sm">Lançamentos dos meus estudantes</h3>
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Os pagamentos dos estudantes que são teus. Só para ver: para corrigir algum, fala com o administrador.</p>
      </div>
      <div className="flex gap-2 flex-wrap">
        <select className="input-base text-xs" style={{ width: 'auto' }} value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Mês">
          <option value="">Todos os meses</option>
          {periods.map((p) => <option key={p} value={p}>{monthLabel(p)}</option>)}
        </select>
        <input className="input-base text-xs" style={{ width: 220 }} placeholder="Procurar estudante ou descrição" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {list.length === 0 ? (
        <p className="text-sm py-6 text-center" style={{ color: 'var(--text-muted)' }}>{rows.length ? 'Nenhum lançamento com estes filtros.' : 'Ainda não há lançamentos dos teus estudantes.'}</p>
      ) : (
        <table className="w-full">
          <thead><tr>
            <Th>Data</Th><Th>Estudante</Th><Th>Descrição</Th><Th>Forma</Th><Th right>Valor</Th>{hasVat && <Th right>IVA</Th>}{hasCom && <Th right>A minha comissão</Th>}
          </tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <Td>{dateLabel(r.date)}</Td>
                <Td>{r.student ? `${r.student.code} · ${r.student.name}` : '—'}</Td>
                <Td>{r.description || r.category || '—'}</Td>
                <Td>{r.paymentMethod || '—'}</Td>
                <Td right>{mzn(value(r))}</Td>
                {hasVat && <Td right>{r.vatAmount ? mzn(r.vatAmount) : '—'}</Td>}
                {hasCom && <Td right>{r.commission === null && r.defenseCommission === null ? '—' : mzn(com(r))}</Td>}
              </tr>
            ))}
            <tr style={{ fontWeight: 600 }}>
              <Td>Total</Td><Td>{list.length} lançamento(s)</Td><Td>{''}</Td><Td>{''}</Td>
              <Td right>{mzn(sum(value))}</Td>
              {hasVat && <Td right>{mzn(sum((r) => r.vatAmount))}</Td>}
              {hasCom && <Td right>{mzn(sum(com))}</Td>}
            </tr>
          </tbody>
        </table>
      )}
    </div>
  );
}
