import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { ArrowDown, ArrowUp, Loader2, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import api from '../../lib/api';
import { Badge, CHART_GRID, CHART_TICK, dateLabel, errMsg, Field, FixedSalary, inputSm, Kpi, Modal, monthLabel, monthShort, mzn, num, Phase, reloadPhases, setPhasesCache, Settings, Summary, Td, Th, today, tooltipStyle, usePhases, WALLETS, PACKAGE_TIERS, DEFAULT_DEFENSE_SHARES } from './shared';
import { PHASE_STATES } from './FinanceStudents';
import { usePayInfos } from './FinancePayInfo';

// ---------- Programa (Painel + Associados + Estatisticas) ----------
type Academic = {
  total: number; averagePhase: number; deliveredF7: number; active: number; alerts: number; phaseCounts: number[];
  groups?: { early: string; middle: string; final: string };
  states: Record<string, number>;
  byAssociate: { id: string; code: string; name: string; whatsapp: string | null; userId: string | null; total: number; early: number; middle: number; final: number; alerts: number; completed: number }[];
  byProject: { name: string; count: number; value: number }[]; byOrigin: { name: string; count: number; value: number }[];
};
type AppUser = { id: string; name: string };

function useAcademic() {
  const [data, setData] = useState<Academic | null>(null);
  const load = useCallback(() => {
    api.get('/finance/academic').then(({ data: d }) => setData(d)).catch((e) => toast.error(errMsg(e)));
  }, []);
  useEffect(load, [load]);
  return { data, load };
}

function SimpleBars({ title, data, dataKey, money }: { title: string; data: any[]; dataKey: string; money?: boolean }) {
  return (
    <div className="card p-4">
      <h3 className="font-semibold text-sm mb-3">{title}</h3>
      <ResponsiveContainer width="100%" height={240}>
        <BarChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
          <XAxis dataKey="name" tick={CHART_TICK} axisLine={false} tickLine={false} interval={0} />
          <YAxis tick={CHART_TICK} axisLine={false} tickLine={false} width={50} tickFormatter={money ? (v) => `${Math.round(v / 1000)}k` : undefined} />
          <Tooltip contentStyle={tooltipStyle} formatter={(v: any) => (money ? mzn(Number(v)) : num(Number(v)))} />
          <Bar dataKey={dataKey} fill="#6366F1" radius={[4, 4, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function AssociateModal({ associate, users, onClose, onSaved }: { associate: Academic['byAssociate'][number] | null; users: AppUser[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(associate?.name || '');
  const [whatsapp, setWhatsapp] = useState(associate?.whatsapp || '');
  const [userId, setUserId] = useState(associate?.userId || '');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const body = { name, whatsapp, userId: userId || null };
      if (associate) await api.patch(`/finance/associates/${associate.id}`, body);
      else await api.post('/finance/associates', body);
      toast.success('Guardado');
      onSaved();
      onClose();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={associate ? `Associado ${associate.code}` : 'Novo associado'} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Nome"><input className="input-base" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="WhatsApp"><input className="input-base" value={whatsapp} onChange={(e) => setWhatsapp(e.target.value)} /></Field>
        <Field label="Utilizador do CRM">
          <select className="input-base" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">Sem ligação</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </Field>
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Com a ligação, esta pessoa vê a sua comissão e os seus estudantes em Finanças.</p>
        <button className="btn btn-primary w-full justify-center" disabled={busy} onClick={save}>Guardar</button>
      </div>
    </Modal>
  );
}

export function FinanceProgram({ canEdit, onChanged }: { canEdit: boolean; onChanged: () => void }) {
  const { data, load } = useAcademic();
  const phases = usePhases();
  const [users, setUsers] = useState<AppUser[]>([]);
  const [edit, setEdit] = useState<{ a: Academic['byAssociate'][number] | null } | null>(null);
  useEffect(() => {
    if (canEdit) api.get('/users').then(({ data: d }) => setUsers(Array.isArray(d) ? d : d.users || [])).catch(() => {});
  }, [canEdit]);
  if (!data || !phases) return <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div>;
  const phaseData = phases.map((p, i) => ({ name: `F${i + 1}`, full: p.name, estudantes: data.phaseCounts[i] ?? 0 }));
  const g = data.groups || { early: 'F1-F3', middle: 'F4-F6', final: 'F7' };
  const totalStates = Object.values(data.states).reduce((a, b) => a + b, 0);
  const changed = () => { load(); onChanged(); };
  const remove = async (id: string) => {
    if (!window.confirm('Eliminar este associado?')) return;
    try {
      await api.delete(`/finance/associates/${id}`);
      toast.success('Eliminado');
      changed();
    } catch (e) { toast.error(errMsg(e)); }
  };
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <Kpi label="Total de estudantes" value={num(data.total)} />
        <Kpi label="Fase média" value={num(data.averagePhase)} />
        <Kpi label={`Entregues na ${g.final}`} value={num(data.deliveredF7)} />
        <Kpi label="Activos" value={num(data.active)} />
        <Kpi label="Alertas (+14 dias)" value={num(data.alerts)} color={data.alerts ? '#EF4444' : undefined} />
      </div>
      <div className="card p-4 overflow-x-auto">
        <div className="flex items-center justify-between mb-2">
          <h3 className="font-semibold text-sm">Associados</h3>
          {canEdit && <button className="btn btn-primary" onClick={() => setEdit({ a: null })}><Plus size={14} /> Novo associado</button>}
        </div>
        <table className="w-full">
          <thead><tr>{['Código', 'Nome', 'Estudantes', g.early, g.middle, g.final, 'Concluídos', 'Alertas', 'WhatsApp', ''].map((h, i) => <Th key={i} right={i >= 2 && i <= 7}>{h}</Th>)}</tr></thead>
          <tbody>
            {data.byAssociate.map((a) => (
              <tr key={a.id}>
                <Td>{a.code}</Td><Td bold>{a.name}</Td><Td right>{a.total}</Td><Td right>{a.early}</Td><Td right>{a.middle}</Td><Td right>{a.final}</Td><Td right>{a.completed}</Td>
                <Td right color={a.alerts ? '#EF4444' : undefined}>{a.alerts}</Td><Td>{a.whatsapp || '—'}</Td>
                <Td>{canEdit && (
                  <span className="flex gap-2">
                    <button onClick={() => setEdit({ a })} aria-label="Editar"><Pencil size={13} /></button>
                    <button onClick={() => remove(a.id)} aria-label="Eliminar"><Trash2 size={13} style={{ color: '#EF4444' }} /></button>
                  </span>
                )}</Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SimpleBars title="Estudantes por fase actual" data={phaseData} dataKey="estudantes" />
        <div className="card p-4 space-y-3">
          <div>
            <h3 className="font-semibold text-sm mb-2">Fases do programa</h3>
            <table className="w-full"><tbody>{phases.map((p, i) => <tr key={p.id}><Td>F{i + 1} · {p.name}</Td><Td right>{data.phaseCounts[i] ?? 0}</Td></tr>)}</tbody></table>
          </div>
          <div>
            <h3 className="font-semibold text-sm mb-2">Distribuição de estados</h3>
            <table className="w-full"><tbody>{PHASE_STATES.map((s) => (
              <tr key={s}><Td>{s}</Td><Td right>{data.states[s]}</Td><Td right>{totalStates ? `${Math.round((data.states[s] / totalStates) * 100)}%` : '—'}</Td></tr>
            ))}</tbody></table>
          </div>
        </div>
      </div>
      {edit && <AssociateModal associate={edit.a} users={users} onClose={() => setEdit(null)} onSaved={changed} />}
    </div>
  );
}

export function FinanceDistribution() {
  const { data } = useAcademic();
  if (!data) return <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div>;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SimpleBars title="Número de clientes por serviço" data={data.byProject} dataKey="count" />
        <SimpleBars title="Valor recebido por serviço" data={data.byProject} dataKey="value" money />
        <SimpleBars title="Origem dos clientes" data={data.byOrigin} dataKey="count" />
        <div className="card p-4 overflow-x-auto">
          <h3 className="font-semibold text-sm mb-2">Distribuição dos clientes por serviço</h3>
          <table className="w-full">
            <thead><tr><Th>Serviço</Th><Th right>Clientes</Th><Th right>Valor</Th></tr></thead>
            <tbody>{data.byProject.map((p) => <tr key={p.name}><Td>{p.name}</Td><Td right>{p.count}</Td><Td right>{num(p.value)}</Td></tr>)}</tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---------- Investimentos ----------
type Investment = { id: string; date: string | null; description: string | null; investment: number; returnAmount: number; potentialReturn: number; paymentMethod: string | null; notes: string | null; fund: string | null };
const FUND_OPTIONS = [['Dono', 'Dono'], ['Previdencia', 'Previdência'], ['Oportunidade', 'Oportunidade'], ['Expansao', 'Expansão'], ['Empresa', 'Empresa']];

function InvestmentModal({ item, onClose, onSaved }: { item: Investment | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    date: item?.date?.slice(0, 10) || today(), description: item?.description || '', investment: item?.investment ? String(item.investment) : '',
    returnAmount: item?.returnAmount ? String(item.returnAmount) : '', potentialReturn: item?.potentialReturn ? String(item.potentialReturn) : '',
    paymentMethod: WALLETS.find((w) => w === item?.paymentMethod) || '', notes: item?.notes || '', fund: item?.fund || '',
  });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f, v: string) => setF((p) => ({ ...p, [k]: v }));
  const save = async () => {
    if (!f.paymentMethod) { toast.error('Escolhe a forma de pagamento'); return; }
    setBusy(true);
    try {
      if (item) await api.patch(`/finance/investments/${item.id}`, f);
      else await api.post('/finance/investments', f);
      toast.success('Guardado');
      onSaved();
      onClose();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={item ? 'Editar investimento' : 'Novo investimento'} onClose={onClose}>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <Field label="Data"><input className="input-base" type="date" value={f.date} onChange={(e) => set('date', e.target.value)} /></Field>
          <Field label="Forma de pagamento">
            <select className="input-base" value={f.paymentMethod} onChange={(e) => set('paymentMethod', e.target.value)}>
              <option value="">Escolher</option>{WALLETS.map((w) => <option key={w} value={w}>{w === 'Fisico' ? 'Físico' : w}</option>)}
            </select>
          </Field>
        </div>
        <Field label="Descrição"><input className="input-base" value={f.description} onChange={(e) => set('description', e.target.value)} /></Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Investimento (sai)"><input className="input-base" type="number" min={0} value={f.investment} onChange={(e) => set('investment', e.target.value)} /></Field>
          <Field label="Retorno (entra)"><input className="input-base" type="number" min={0} value={f.returnAmount} onChange={(e) => set('returnAmount', e.target.value)} /></Field>
          <Field label="Retorno potencial"><input className="input-base" type="number" min={0} value={f.potentialReturn} onChange={(e) => set('potentialReturn', e.target.value)} /></Field>
        </div>
        <Field label="Fundo">
          <select className="input-base" value={f.fund} onChange={(e) => set('fund', e.target.value)}>
            <option value="">Sem fundo</option>{FUND_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Observação"><input className="input-base" value={f.notes} onChange={(e) => set('notes', e.target.value)} /></Field>
        <button className="btn btn-primary w-full justify-center" disabled={busy} onClick={save}>Guardar</button>
      </div>
    </Modal>
  );
}

export function FinanceInvestments({ reload }: { reload: () => void }) {
  const [rows, setRows] = useState<Investment[]>([]);
  const [loading, setLoading] = useState(true);
  const [edit, setEdit] = useState<{ item: Investment | null } | null>(null);
  const load = useCallback(() => {
    setLoading(true);
    api.get('/finance/investments').then(({ data }) => setRows(data)).catch((e) => toast.error(errMsg(e))).finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);
  const changed = () => { load(); reload(); };
  const remove = async (i: Investment) => {
    if (!window.confirm('Eliminar este registo?')) return;
    try {
      await api.delete(`/finance/investments/${i.id}`);
      toast.success('Eliminado');
      changed();
    } catch (e) { toast.error(errMsg(e)); }
  };
  const totals = useMemo(() => rows.reduce((a, r) => ({ inv: a.inv + r.investment, ret: a.ret + r.returnAmount, pot: a.pot + r.potentialReturn }), { inv: 0, ret: 0, pot: 0 }), [rows]);
  const byMonth = useMemo(() => {
    const m = new Map<string, Record<string, { ret: number; inv: number }>>();
    for (const r of rows) {
      if (!r.date || !r.paymentMethod) continue;
      const p = r.date.slice(0, 7);
      const row = m.get(p) || {};
      const c = row[r.paymentMethod] || { ret: 0, inv: 0 };
      c.ret += r.returnAmount; c.inv += r.investment;
      row[r.paymentMethod] = c;
      m.set(p, row);
    }
    return [...m].sort((a, b) => b[0].localeCompare(a[0]));
  }, [rows]);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Kpi label="Total investido" value={mzn(totals.inv)} color="#EF4444" />
        <Kpi label="Retorno recebido" value={mzn(totals.ret)} color="#10B981" />
        <Kpi label="Retorno potencial" value={mzn(totals.pot)} />
      </div>
      <div className="card p-4 overflow-x-auto">
        <div className="flex items-center justify-between mb-2">
          <h3 className="font-semibold text-sm">Registos</h3>
          <button className="btn btn-primary" onClick={() => setEdit({ item: null })}><Plus size={14} /> Novo investimento</button>
        </div>
        {loading ? <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div> : (
          <table className="w-full">
            <thead><tr>{['Data', 'Descrição', 'Investimento', 'Retorno', 'Potencial', 'Forma', 'Fundo', 'Observação', ''].map((h, i) => <Th key={i} right={[2, 3, 4].includes(i)}>{h}</Th>)}</tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <Td>{dateLabel(r.date)}</Td><Td>{r.description || '—'}</Td><Td right color="#EF4444">{r.investment ? num(r.investment) : ''}</Td>
                <Td right color="#10B981">{r.returnAmount ? num(r.returnAmount) : ''}</Td><Td right>{r.potentialReturn ? num(r.potentialReturn) : ''}</Td>
                <Td>{r.paymentMethod || '—'}</Td><Td>{r.fund || '—'}</Td><Td>{r.notes || ''}</Td>
                <Td><span className="flex gap-2">
                  <button onClick={() => setEdit({ item: r })} aria-label="Editar"><Pencil size={13} /></button>
                  <button onClick={() => remove(r)} aria-label="Eliminar"><Trash2 size={13} style={{ color: '#EF4444' }} /></button>
                </span></Td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <div className="card p-4 overflow-x-auto">
        <h3 className="font-semibold text-sm mb-2">Entradas e saídas por mês e carteira</h3>
        <table className="w-full">
          <thead><tr><Th>Mês</Th>{WALLETS.flatMap((w) => [<Th key={`${w}r`} right>{w} entra</Th>, <Th key={`${w}i`} right>{w} sai</Th>])}</tr></thead>
          <tbody>{byMonth.map(([p, row]) => (
            <tr key={p}><Td bold>{monthShort(p)}</Td>{WALLETS.flatMap((w) => [<Td key={`${w}r`} right>{num(row[w]?.ret || 0)}</Td>, <Td key={`${w}i`} right>{num(row[w]?.inv || 0)}</Td>])}</tr>
          ))}</tbody>
        </table>
      </div>
      {edit && <InvestmentModal item={edit.item} onClose={() => setEdit(null)} onSaved={changed} />}
    </div>
  );
}

// ---------- Cupoes ----------
type Coupon = { id: string; code: string; discount: number; validUntil: string | null; maxUses: number; usedCount: number; clientName: string | null; usedAt: string | null; status: string };

function CouponModal({ coupon, onClose, onSaved }: { coupon: Coupon | null; onClose: () => void; onSaved: () => void }) {
  const [clientName, setClient] = useState(coupon?.clientName || '');
  const [usedCount, setUsed] = useState(String(coupon?.usedCount ?? 0));
  const [usedAt, setUsedAt] = useState(coupon?.usedAt?.slice(0, 10) || '');
  const [validUntil, setValid] = useState(coupon?.validUntil?.slice(0, 10) || '');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      if (coupon) await api.patch(`/finance/coupons/${coupon.id}`, { clientName, usedCount, usedAt: usedAt || null, validUntil: validUntil || null });
      else await api.post('/finance/coupons', { clientName });
      toast.success('Guardado');
      onSaved();
      onClose();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={coupon ? `Cupão ${coupon.code}` : 'Novo cupão'} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Cliente"><input className="input-base" value={clientName} onChange={(e) => setClient(e.target.value)} /></Field>
        {coupon ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Válido até"><input className="input-base" type="date" value={validUntil} onChange={(e) => setValid(e.target.value)} /></Field>
              <Field label="Usos realizados"><input className="input-base" type="number" min={0} value={usedCount} onChange={(e) => setUsed(e.target.value)} /></Field>
            </div>
            <Field label="Data de uso"><input className="input-base" type="date" value={usedAt} onChange={(e) => setUsedAt(e.target.value)} /></Field>
          </>
        ) : <p className="text-xs" style={{ color: 'var(--text-muted)' }}>O código, o desconto e a validade são criados automaticamente.</p>}
        <button className="btn btn-primary w-full justify-center" disabled={busy} onClick={save}>Guardar</button>
      </div>
    </Modal>
  );
}

export function FinanceCoupons() {
  const [rows, setRows] = useState<Coupon[]>([]);
  const [loading, setLoading] = useState(true);
  const [edit, setEdit] = useState<{ c: Coupon | null } | null>(null);
  const load = useCallback(() => {
    setLoading(true);
    api.get('/finance/coupons').then(({ data }) => setRows(data)).catch((e) => toast.error(errMsg(e))).finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);
  const remove = async (c: Coupon) => {
    if (!window.confirm(`Eliminar o cupão ${c.code}?`)) return;
    try {
      await api.delete(`/finance/coupons/${c.id}`);
      toast.success('Eliminado');
      load();
    } catch (e) { toast.error(errMsg(e)); }
  };
  const tone = (s: string) => (s === 'Aberto' ? 'blue' : s === 'Usado' ? 'green' : 'red') as 'blue' | 'green' | 'red';
  return (
    <div className="card p-4 overflow-x-auto">
      <div className="flex items-center justify-between mb-2">
        <h3 className="font-semibold text-sm">Cupões de desconto</h3>
        <button className="btn btn-primary" onClick={() => setEdit({ c: null })}><Plus size={14} /> Novo cupão</button>
      </div>
      {loading ? <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div> : (
        <table className="w-full">
          <thead><tr>{['Código', 'Desconto', 'Válido até', 'Máx.', 'Usos', 'Cliente', 'Data de uso', 'Estado', ''].map((h, i) => <Th key={i} right={[1, 3, 4].includes(i)}>{h}</Th>)}</tr></thead>
          <tbody>{rows.map((c) => (
            <tr key={c.id}>
              <Td bold>{c.code}</Td><Td right>{num(c.discount)}</Td><Td>{dateLabel(c.validUntil)}</Td><Td right>{c.maxUses}</Td><Td right>{c.usedCount}</Td>
              <Td>{c.clientName || '—'}</Td><Td>{dateLabel(c.usedAt)}</Td><Td><Badge text={c.status} tone={tone(c.status)} /></Td>
              <Td><span className="flex gap-2">
                <button onClick={() => setEdit({ c })} aria-label="Editar"><Pencil size={13} /></button>
                <button onClick={() => remove(c)} aria-label="Eliminar"><Trash2 size={13} style={{ color: '#EF4444' }} /></button>
              </span></Td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {edit && <CouponModal coupon={edit.c} onClose={() => setEdit(null)} onSaved={load} />}
    </div>
  );
}

// ---------- O meu resumo ----------
export function FinanceMine() {
  const [data, setData] = useState<{
    associate: { code: string; name: string } | null;
    rate?: number;
    months: { period: string; commission: number; revenue: number; vat: number; toDefense: number; payments: number; defenseCommission: number; defenseAmount: number; defensePayments: number }[];
    defenseStudents: { code: string; name: string; packageTier: string | null; totalValue: number; paidAmount: number; ledgerBalance: boolean; share: number; startsAt: number; received: number; commission: number }[];
  } | null>(null);
  useEffect(() => { api.get('/finance/me').then(({ data: d }) => setData(d)).catch((e) => toast.error(errMsg(e))); }, []);
  if (!data) return <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div>;
  if (!data.associate) return <div className="card p-6 text-center text-sm" style={{ color: 'var(--text-muted)' }}>A tua conta ainda não está ligada a um associado. Pede ao administrador para fazer a ligação.</div>;
  const hasDefense = data.defenseStudents.length > 0 || data.months.some((m) => m.defenseCommission);
  const sum = (k: 'payments' | 'revenue' | 'vat' | 'toDefense' | 'commission' | 'defenseAmount' | 'defenseCommission') => data.months.reduce((a, m) => a + (m[k] || 0), 0);
  const hasVat = data.months.some((m) => m.vat);
  const hasToDefense = data.months.some((m) => m.toDefense);
  const pctRate = Math.round((data.rate ?? 0.25) * 100);
  return (
    <div className="space-y-4">
      <div className="card p-4 overflow-x-auto">
        <h3 className="font-semibold text-sm mb-1">O meu desempenho do lote · {data.associate.name} ({data.associate.code})</h3>
        <p className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
          A tua comissão de cada pagamento recebido, no mês em que foi pago.{hasDefense && ' A preparação para defesa conta só a parte final de cada pacote.'}
        </p>
        <p className="text-xs mb-2" style={{ color: 'var(--text-secondary)' }}>
          Comissão = percentagem da comissão (hoje {pctRate}%) × (valor recebido{hasToDefense ? ' − parte da defesa' : ''}).
          {' '}Os meses com salários já pagos ficam com a percentagem desse mês.
          {hasVat && ' O IVA vem dentro do valor recebido e conta para a comissão: só sai da receita da empresa.'}
          {hasToDefense && ' A parte final dos pacotes vai para o associado da preparação para defesa.'}
        </p>
        <table className="w-full">
          <thead><tr>
            <Th>Mês</Th><Th right>Pagamentos</Th><Th right>Valor recebido</Th>{hasVat && <Th right>IVA</Th>}{hasToDefense && <Th right>Para a defesa</Th>}<Th right>Comissão</Th>
            {hasDefense && <><Th right>Parte da defesa</Th><Th right>Comissão da defesa</Th><Th right>Total</Th></>}
          </tr></thead>
          <tbody>
            {data.months.map((m) => (
              <tr key={m.period}>
                <Td bold>{monthLabel(m.period)}</Td><Td right>{m.payments}</Td><Td right>{num(m.revenue)}</Td>{hasVat && <Td right>{num(m.vat)}</Td>}{hasToDefense && <Td right>{num(m.toDefense)}</Td>}<Td right bold={!hasDefense}>{num(m.commission)}</Td>
                {hasDefense && <><Td right>{num(m.defenseAmount)}</Td><Td right>{num(m.defenseCommission)}</Td><Td right bold>{num(m.commission + m.defenseCommission)}</Td></>}
              </tr>
            ))}
            {data.months.length > 1 && (
              <tr>
                <Td bold>Total</Td><Td right bold>{sum('payments')}</Td><Td right bold>{num(sum('revenue'))}</Td>{hasVat && <Td right bold>{num(sum('vat'))}</Td>}{hasToDefense && <Td right bold>{num(sum('toDefense'))}</Td>}<Td right bold>{num(sum('commission'))}</Td>
                {hasDefense && <><Td right bold>{num(sum('defenseAmount'))}</Td><Td right bold>{num(sum('defenseCommission'))}</Td><Td right bold>{num(sum('commission') + sum('defenseCommission'))}</Td></>}
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data.defenseStudents.length > 0 && (
        <div className="card p-4 overflow-x-auto">
          <h3 className="font-semibold text-sm mb-1">Os meus estudantes da preparação para defesa</h3>
          <p className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>A tua parte começa quando o estudante já pagou o valor em "Começa depois de".</p>
          <table className="w-full">
            <thead><tr><Th>ID</Th><Th>Estudante</Th><Th>Pacote</Th><Th right>Valor total</Th><Th right>Pago</Th><Th right>Começa depois de</Th><Th right>Parte da defesa</Th><Th right>Já entrou</Th><Th right>A tua comissão</Th></tr></thead>
            <tbody>{data.defenseStudents.map((s) => (
              <tr key={s.code}>
                <Td>{s.code}</Td><Td bold>{s.name}</Td><Td>{s.packageTier || '—'}</Td><Td right>{num(s.totalValue)}</Td><Td right>{num(s.paidAmount)}</Td>
                <Td right>{s.share ? num(s.startsAt) : '—'}</Td><Td right>{num(s.share)}</Td><Td right>{num(s.received)}</Td><Td right bold>{num(s.commission)}</Td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---------- Definicoes e importacao ----------
type Preview = {
  token: string; checked: number; lostEntries: number; lostPayments: number; warnings: string[];
  differences: { area: string; item: string; excel: number; crm: number; diff: number; explained: boolean; reason: string | null }[];
  salaryPayments: { index: number; period: string; payee: string; amount: number; wallet: string; date: string | null; description: string | null; expected: number[]; suggested: boolean }[];
  counts: Record<string, number>;
};

function ImportBox({ onDone }: { onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [fixSpaces, setFix] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const ref = useRef<HTMLInputElement>(null);

  const analyse = async (f: File, fix: boolean) => {
    setBusy(true);
    setPreview(null);
    try {
      const fd = new FormData();
      fd.append('file', f);
      fd.append('fixSpaces', String(fix));
      const { data } = await api.post<Preview>('/finance/import/preview', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 120000 });
      setPreview(data);
      setChosen(new Set(data.salaryPayments.filter((s) => s.suggested).map((s) => s.index)));
    } catch (e) { toast.error(errMsg(e, 'Não foi possível ler o ficheiro')); } finally { setBusy(false); }
  };
  const commit = async () => {
    if (!preview) return;
    const lost = [
      preview.lostEntries ? `${preview.lostEntries} lançamentos` : '',
      preview.lostPayments ? `${preview.lostPayments} pagamentos de salário` : '',
    ].filter(Boolean).join(' e ');
    const warn = lost ? `\n\nATENÇÃO: ${lost} feitos no CRM vão ser apagados.` : '';
    if (!window.confirm(`Substituir todos os dados de Finanças pelos desta planilha?${warn}\n\nIsto não se pode desfazer.`)) return;
    setBusy(true);
    try {
      const { data } = await api.post('/finance/import/commit', { token: preview.token, salaryPayments: [...chosen] }, { timeout: 180000 });
      toast.success(`Importado: ${data.students} estudantes (${data.linkedContacts} ligados a contactos) e ${data.salaryPayments} pagamentos de salário`);
      setPreview(null); setFile(null);
      if (ref.current) ref.current.value = '';
      onDone();
    } catch (e) { toast.error(errMsg(e, 'Erro a importar')); } finally { setBusy(false); }
  };

  return (
    <div className="card p-4 space-y-3">
      <h3 className="font-semibold text-sm">Importar a planilha</h3>
      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Lê o ficheiro Excel e mostra a comparação antes de gravar. Importar substitui todos os dados de Finanças.</p>
      <div className="flex flex-wrap items-center gap-3">
        <input ref={ref} type="file" accept=".xlsm,.xlsx" className="text-sm" onChange={(e) => {
          const f = e.target.files?.[0] || null;
          setFile(f);
          if (f) analyse(f, fixSpaces);
        }} />
        <label className="flex items-center gap-1.5 text-xs cursor-pointer" title="Inclui comissões e carteiras com espaços a mais nos nomes, que o Excel não soma.">
          <input type="checkbox" checked={fixSpaces} onChange={(e) => { setFix(e.target.checked); if (file) analyse(file, e.target.checked); }} />
          Corrigir nomes com espaços a mais
        </label>
        {busy && <Loader2 size={16} className="animate-spin" />}
      </div>
      {preview && (
        <div className="space-y-3">
          <p className="text-sm">
            {preview.counts.students} estudantes · {preview.counts.entries} lançamentos · {preview.counts.investments} investimentos · {preview.counts.coupons} cupões · {preview.counts.associates} associados · {preview.counts.months} meses
          </p>
          {(() => {
            const explained = preview.differences.filter((d) => d.explained).length;
            const open = preview.differences.length - explained;
            return (
              <p className="text-sm">
                {preview.checked} valores comparados com o Excel: <b>{preview.checked - preview.differences.length}</b> iguais
                {explained > 0 && <> · <b>{explained}</b> diferentes por erros conhecidos do Excel (o CRM está certo)</>}
                {' · '}<b style={{ color: open ? '#EF4444' : '#10B981' }}>{open}</b> por explicar
              </p>
            );
          })()}
          {preview.warnings.map((w, i) => <p key={i} className="text-xs" style={{ color: '#F59E0B' }}>{w}</p>)}
          {preview.differences.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><Th>Onde</Th><Th>Valor</Th><Th right>Excel</Th><Th right>CRM</Th><Th right>Diferença</Th><Th>Motivo</Th></tr></thead>
                <tbody>{preview.differences.map((d, i) => (
                  <tr key={i}>
                    <Td>{d.area}</Td><Td>{d.item}</Td><Td right>{num(d.excel)}</Td><Td right>{num(d.crm)}</Td><Td right bold>{num(d.diff)}</Td>
                    <td className="py-1.5 px-2 text-xs" style={{ borderBottom: '1px solid var(--border)', minWidth: 260, color: d.explained ? 'var(--text-muted)' : '#EF4444' }}>
                      {d.explained ? d.reason : 'Por explicar: confirma este valor antes de importar.'}
                    </td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
          {preview.salaryPayments.length > 0 && (
            <div className="space-y-2">
              <h4 className="font-semibold text-sm">Pagamentos de salário nos investimentos</h4>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Desde Junho os salários foram lançados nos investimentos. Os marcados passam para os salários do mês, com a pessoa e a carteira; os outros ficam nos investimentos.
                Já vêm marcados os que batem com o que a pessoa tinha a receber. Confirma os restantes.
              </p>
              <p className="text-xs"><b>{chosen.size}</b> de {preview.salaryPayments.length} marcados ·{' '}
                <button className="underline" onClick={() => setShowAll((v) => !v)}>{showAll ? 'mostrar só os por confirmar' : 'mostrar todos'}</button>
              </p>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead><tr><Th /><Th>Data</Th><Th>Descrição</Th><Th>Pessoa</Th><Th>Salário de</Th><Th right>Valor</Th><Th>Carteira</Th><Th right>Tinha a receber</Th></tr></thead>
                  <tbody>{preview.salaryPayments.filter((s) => showAll || !s.suggested).map((s) => (
                    <tr key={s.index}>
                      <Td><input type="checkbox" aria-label={`Passar ${s.description || s.payee} para salários`} checked={chosen.has(s.index)} onChange={(e) => {
                        const next = new Set(chosen);
                        if (e.target.checked) next.add(s.index); else next.delete(s.index);
                        setChosen(next);
                      }} /></Td>
                      <Td>{dateLabel(s.date)}</Td><Td>{s.description}</Td><Td>{s.payee}</Td><Td>{monthLabel(s.period)}</Td>
                      <Td right bold>{num(s.amount)}</Td><Td>{s.wallet}</Td>
                      <Td right>{s.expected.length ? s.expected.map((v) => num(v)).join(' ou ') : '—'}</Td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </div>
          )}
          <button className="btn btn-primary" disabled={busy} onClick={commit}><Upload size={14} /> Importar estes dados</button>
        </div>
      )}
    </div>
  );
}

export function FinanceSettings({ data, reload }: { data: Summary; reload: () => void }) {
  const s = data.settings;
  const [f, setF] = useState({
    commissionRate: String(s.commissionRate * 100), perNewStudent: String(s.perNewStudent), perNewStudentName: s.perNewStudentName, perNewStudentFrom: s.perNewStudentFrom,
    workingCapital: String(s.workingCapital), proLabore: String(s.proLabore), proLaboreFrom: s.proLaboreFrom,
    sealPrevidencia: String(s.sealPrevidencia * 100), sealOportunidade: String(s.sealOportunidade * 100), sealDono: String(s.sealDono * 100), sealExpansao: String(s.sealExpansao * 100),
    couponValidityDays: String(s.couponValidityDays), couponDiscount: String(s.couponDiscount),
    vatRate: String(Math.round((s.vatRate ?? 0.16) * 10000) / 100),
  });
  const [fixed, setFixed] = useState<FixedSalary[]>(s.fixedSalaries);
  const [shares, setShares] = useState<Record<string, string>>(() => Object.fromEntries(PACKAGE_TIERS.map((t) => [t, String(s.defenseShares?.[t] ?? DEFAULT_DEFENSE_SHARES[t])])));
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f, v: string) => setF((p) => ({ ...p, [k]: v }));
  const input = (k: keyof typeof f, type = 'number') => <input className="input-base" type={type} value={f[k]} onChange={(e) => set(k, e.target.value)} />;
  const sealSum = ['sealPrevidencia', 'sealOportunidade', 'sealDono', 'sealExpansao'].reduce((a, k) => a + (Number(f[k as keyof typeof f]) || 0), 0);
  const save = async () => {
    setBusy(true);
    try {
      const pctToRate = (v: string) => (Number(v) || 0) / 100;
      await api.put('/finance/settings', {
        ...f, commissionRate: pctToRate(f.commissionRate), vatRate: pctToRate(f.vatRate), sealPrevidencia: pctToRate(f.sealPrevidencia), sealOportunidade: pctToRate(f.sealOportunidade),
        sealDono: pctToRate(f.sealDono), sealExpansao: pctToRate(f.sealExpansao), fixedSalaries: fixed,
        defenseShares: Object.fromEntries(PACKAGE_TIERS.map((t) => [t, Number(shares[t]) || 0])),
      });
      toast.success('Definições guardadas');
      reload();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };
  const editFixed = (i: number, k: keyof FixedSalary, v: string) => setFixed((p) => p.map((x, j) => (j === i ? { ...x, [k]: k === 'amount' ? Number(v) || 0 : k === 'userId' ? v || null : v } : x)));
  const people = usePayInfos(true);
  return (
    <div className="space-y-4">
      <div className="card p-4 space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Field label="Comissão (%)">{input('commissionRate')}</Field>
          <Field label="IVA (%)">{input('vatRate')}</Field>
          <Field label="Valor por venda (fixo)">{input('perNewStudent')}</Field>
          <Field label="Quem recebe">{input('perNewStudentName', 'text')}</Field>
          <Field label="Desde (mês)">{input('perNewStudentFrom', 'month')}</Field>
          <Field label="Capital de giro">{input('workingCapital')}</Field>
          <Field label="Pró-labore">{input('proLabore')}</Field>
          <Field label="Pró-labore desde">{input('proLaboreFrom', 'month')}</Field>
        </div>
        <div>
          <h4 className="text-sm font-semibold mb-2">Distribuição SEAL (%)</h4>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <Field label="Previdência">{input('sealPrevidencia')}</Field>
            <Field label="Oportunidade">{input('sealOportunidade')}</Field>
            <Field label="Dono">{input('sealDono')}</Field>
            <Field label="Expansão">{input('sealExpansao')}</Field>
          </div>
          {Math.abs(sealSum - 100) > 0.01 && <p className="text-xs mt-1" style={{ color: '#F59E0B' }}>A soma está em {sealSum}%: devia dar 100%.</p>}
        </div>
        <div>
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-sm font-semibold">Salários fixos</h4>
            <button className="btn" onClick={() => setFixed((p) => [...p, { name: '', amount: 0, startPeriod: new Date().toISOString().slice(0, 7) }])}><Plus size={13} /> Adicionar</button>
          </div>
          <div className="space-y-1.5 overflow-x-auto">
            {fixed.map((x, i) => (
              <div key={i} className="grid grid-cols-[minmax(140px,1fr)_150px_110px_150px_150px_24px] gap-2 items-center">
                <input className="input-base" style={inputSm} placeholder="Cargo" value={x.name} onChange={(e) => editFixed(i, 'name', e.target.value)} />
                <select className="input-base" style={inputSm} title="Quem recebe (para ver os dados de pagamento)" aria-label={`Quem recebe o salário de ${x.name || 'cargo'}`} value={x.userId || ''} onChange={(e) => editFixed(i, 'userId', e.target.value)}>
                  <option value="">Quem recebe?</option>
                  {(people || []).filter((u) => u.isActive || u.userId === x.userId).map((u) => <option key={u.userId} value={u.userId}>{u.name}</option>)}
                </select>
                <input className="input-base" style={inputSm} type="number" min={0} value={x.amount} onChange={(e) => editFixed(i, 'amount', e.target.value)} />
                <input className="input-base" style={inputSm} type="month" title="Desde" value={x.startPeriod} onChange={(e) => editFixed(i, 'startPeriod', e.target.value)} />
                <input className="input-base" style={inputSm} type="month" title="Até (opcional)" value={x.endPeriod || ''} onChange={(e) => editFixed(i, 'endPeriod', e.target.value)} />
                <button onClick={() => setFixed((p) => p.filter((_, j) => j !== i))} aria-label="Remover"><Trash2 size={13} style={{ color: '#EF4444' }} /></button>
              </div>
            ))}
          </div>
        </div>
        <div>
          <h4 className="text-sm font-semibold mb-1">Preparação para defesa: parte final de cada pacote</h4>
          <p className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
            Quando o estudante já pagou o total menos este valor, cada metical seguinte conta para o associado de defesa (recebe {f.commissionRate || 0}% dessa parte).
            Só nos estudantes com saldo pelos lançamentos, pacote e associado de defesa.
          </p>
          <div className="grid grid-cols-3 gap-3 max-w-lg">
            {PACKAGE_TIERS.map((t) => (
              <Field key={t} label={t}>
                <input className="input-base" type="number" min={0} value={shares[t]} onChange={(e) => setShares((p) => ({ ...p, [t]: e.target.value }))} />
              </Field>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Field label="Validade dos cupões (dias)">{input('couponValidityDays')}</Field>
          <Field label="Desconto do cupão">{input('couponDiscount')}</Field>
        </div>
        <button className="btn btn-primary" disabled={busy} onClick={save}>Guardar definições</button>
      </div>
      <PhaseSettings />
      <ImportBox onDone={reload} />
    </div>
  );
}

// ---------- Fases do metodo ----------
type PhaseRow = { key: string; id?: number; name: string };
type NeedMove = { id: number; name: string; count: number };

function PhaseSettings() {
  const phases = usePhases();
  const [rows, setRows] = useState<PhaseRow[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [need, setNeed] = useState<NeedMove[]>([]);
  const [moves, setMoves] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const reset = useCallback((list: Phase[]) => {
    setRows(list.map((p) => ({ key: `p${p.id}`, id: p.id, name: p.name })));
    setNeed([]);
    setMoves({});
  }, []);
  const loadCounts = useCallback(() => {
    api.get<{ counts: Record<string, number> }>('/finance/phases').then(({ data }) => setCounts(data.counts)).catch(() => {});
  }, []);
  useEffect(() => { if (phases && !rows) reset(phases); }, [phases, rows, reset]);
  useEffect(loadCounts, [loadCounts]);

  if (!rows || !phases) return <div className="card p-4 flex justify-center"><Loader2 size={16} className="animate-spin" /></div>;

  const kept = new Set(rows.filter((r) => r.id).map((r) => r.id!));
  const removed = phases.filter((p) => !kept.has(p.id));
  const dirty = JSON.stringify(rows.map((r) => [r.id ?? null, r.name.trim()])) !== JSON.stringify(phases.map((p) => [p.id, p.name]));
  const edit = (i: number, name: string) => setRows((p) => p!.map((r, j) => (j === i ? { ...r, name } : r)));
  const swap = (i: number, j: number) => setRows((p) => {
    const n = [...p!];
    [n[i], n[j]] = [n[j], n[i]];
    return n;
  });

  const save = async () => {
    setBusy(true);
    try {
      const body: any = { phases: rows.map((r) => ({ id: r.id, name: r.name })) };
      if (need.length) {
        if (need.some((n) => moves[n.id] === undefined)) { toast.error('Escolhe para onde passam os estudantes de cada fase removida'); return; }
        body.moves = Object.fromEntries(need.map((n) => [n.id, moves[n.id] === '' ? null : Number(moves[n.id])]));
      }
      const { data } = await api.put<{ phases: Phase[]; moved: number }>('/finance/phases', body);
      setPhasesCache(data.phases);
      reset(data.phases);
      loadCounts();
      toast.success(data.moved ? 'Fases guardadas e estudantes mudados' : 'Fases guardadas');
    } catch (e: any) {
      if (e?.response?.status === 409 && e.response.data?.needMoves) {
        setNeed(e.response.data.needMoves);
        toast.error(e.response.data.message);
      } else {
        toast.error(errMsg(e));
        reloadPhases().catch(() => {});
      }
    } finally { setBusy(false); }
  };

  return (
    <div className="card p-4 space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h4 className="text-sm font-semibold">Fases do Método M.E.T.A.</h4>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Mudar o nome ou a ordem não mexe nos estudantes: cada um continua na mesma fase. Estas fases aparecem no quadro, na ficha do estudante e no painel.
          </p>
        </div>
        <button className="btn" onClick={() => setRows((p) => [...p!, { key: `n${++seq.current}`, name: '' }])} disabled={rows.length >= 20}><Plus size={13} /> Adicionar fase</button>
      </div>
      <div className="space-y-1.5">
        {rows.map((r, i) => (
          <div key={r.key} className="grid grid-cols-[34px_1fr_auto_24px_24px_24px] gap-2 items-center">
            <span className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>F{i + 1}</span>
            <input className="input-base" style={inputSm} placeholder="Nome da fase" value={r.name} maxLength={60} onChange={(e) => edit(i, e.target.value)} />
            <span className="text-[11px] whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{r.id ? `${counts[r.id] || 0} estudantes` : 'nova'}</span>
            <button onClick={() => swap(i, i - 1)} disabled={i === 0} aria-label="Subir" style={{ opacity: i === 0 ? 0.3 : 1 }}><ArrowUp size={13} /></button>
            <button onClick={() => swap(i, i + 1)} disabled={i === rows.length - 1} aria-label="Descer" style={{ opacity: i === rows.length - 1 ? 0.3 : 1 }}><ArrowDown size={13} /></button>
            <button onClick={() => setRows((p) => p!.filter((_, j) => j !== i))} disabled={rows.length === 1} aria-label="Remover"><Trash2 size={13} style={{ color: '#EF4444' }} /></button>
          </div>
        ))}
      </div>
      {removed.length > 0 && (
        <p className="text-xs" style={{ color: '#B45309' }}>
          Vais remover: {removed.map((p) => `${p.name}${counts[p.id] ? ` (${counts[p.id]} estudantes)` : ''}`).join(', ')}.
        </p>
      )}
      {need.length > 0 && (
        <div className="space-y-1.5 p-3 rounded" style={{ background: 'var(--surface-2)' }}>
          <p className="text-xs font-medium">Para onde passam os estudantes das fases removidas?</p>
          {need.map((n) => (
            <div key={n.id} className="flex items-center gap-2 flex-wrap text-xs">
              <span className="min-w-[180px]">{n.name} ({n.count} estudantes) →</span>
              <select className="input-base" style={{ ...inputSm, width: 'auto' }} value={moves[n.id] ?? '__'} onChange={(e) => setMoves((m) => ({ ...m, [n.id]: e.target.value }))}>
                <option value="__" disabled>Escolher</option>
                <option value="">Sem fase</option>
                {rows.filter((r) => r.id).map((r) => <option key={r.key} value={r.id}>F{rows.indexOf(r) + 1} · {r.name || '(sem nome)'}</option>)}
              </select>
            </div>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <button className="btn btn-primary" disabled={busy || !dirty} onClick={save}>{busy ? <Loader2 size={14} className="animate-spin" /> : null} Guardar fases</button>
        {dirty && <button className="btn btn-outline" disabled={busy} onClick={() => reset(phases)}>Cancelar</button>}
      </div>
    </div>
  );
}

export type { Settings };
