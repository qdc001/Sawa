// Trabalhos agendados para enviar (numa data ou quando o estudante pagar), num so sitio.
import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, Banknote, Clock, Loader2, Paperclip, RefreshCw } from 'lucide-react';
import api from '../../lib/api';
import AutoTaskModal from '../AutoTaskModal';
import { errMsg, mzn, Td, Th } from './shared';

type Item = {
  id: string; status: 'PENDING' | 'RUNNING' | 'FAILED'; error: string | null; trigger: string; runAt: string | null; createdAt: string;
  paymentStep: number | null; paidSince: number | null; contactId: string; contactName: string | null; subject: string | null; files: string[];
  ict: number | null; customMessage: boolean;
  student: { id: string; code: string; name: string; associate: string | null } | null;
  createdBy: string | null; canChange: boolean;
};

const fmt = (iso: string) => new Date(iso).toLocaleString('pt-PT', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const waitingPay = (x: Item) => x.trigger === 'payment' && (!x.runAt || x.status === 'PENDING') && x.status !== 'FAILED';

export default function FinanceScheduled() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [filter, setFilter] = useState<'all' | 'time' | 'payment' | 'failed'>('all');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<Item | null>(null);
  const load = () => api.get<Item[]>('/finance/work/scheduled').then(({ data }) => setItems(data)).catch((e) => { toast.error(errMsg(e)); setItems([]); });
  useEffect(() => { load(); }, []);

  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (items || []).filter((x) => (filter === 'all'
      || (filter === 'failed' && x.status === 'FAILED')
      || (filter === 'payment' && x.status !== 'FAILED' && x.trigger === 'payment')
      || (filter === 'time' && x.status !== 'FAILED' && x.trigger !== 'payment'))
      && (!t || `${x.student?.code || ''} ${x.student?.name || ''} ${x.contactName || ''} ${x.subject || ''} ${x.createdBy || ''} ${x.student?.associate || ''}`.toLowerCase().includes(t)));
  }, [items, filter, q]);

  const cancel = async (x: Item) => {
    if (!confirm(`Cancelar o envio de "${x.subject || 'trabalho'}" para ${x.contactName || 'o contacto'}?`)) return;
    setBusy(x.id);
    try { await api.delete(`/auto-task/scheduled/${x.id}`); toast.success('Envio cancelado'); load(); } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };
  const retry = async (x: Item) => {
    setBusy(x.id);
    try {
      const { data } = await api.post(`/auto-task/scheduled/${x.id}/retry`);
      if (data?.status === 'SENT') toast.success('Enviado'); else toast.error(data?.error ? `Falhou outra vez: ${data.error}` : 'Não foi possível enviar');
      load();
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(null); }
  };

  if (!items) return <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div>;
  const count = (f: typeof filter) => (items || []).filter((x) => (f === 'all' ? true : f === 'failed' ? x.status === 'FAILED' : x.status !== 'FAILED' && (f === 'payment') === (x.trigger === 'payment'))).length;
  return (
    <div className="space-y-3">
      <div className="card p-3 space-y-2">
        <div className="flex items-center gap-2 flex-wrap">
          <h3 className="font-semibold text-sm flex-1">Trabalhos agendados para enviar</h3>
          <button className="btn btn-outline" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => { setItems(null); load(); }}><RefreshCw size={12} /> Actualizar</button>
        </div>
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          Os trabalhos que o CRM vai enviar sozinho: numa data marcada ou quando o estudante pagar. Os que falharam ficam aqui 7 dias para enviar de novo.
        </p>
        <div className="flex gap-1 flex-wrap items-center">
          {([['all', 'Todos'], ['time', 'Numa data'], ['payment', 'Quando pagar'], ['failed', 'Falharam']] as const).map(([k, l]) => (
            <button key={k} onClick={() => setFilter(k)} className="text-xs px-2.5 py-1 rounded font-medium"
              style={{ background: filter === k ? (k === 'failed' ? '#DC2626' : 'var(--primary)') : 'var(--surface-3)', color: filter === k ? '#fff' : 'var(--text-secondary)' }}>
              {l} ({count(k)})
            </button>
          ))}
          <input className="input-base text-xs ml-auto" style={{ width: 230 }} placeholder="Procurar estudante, trabalho, quem agendou" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>

      <div className="card p-3 overflow-x-auto">
        {list.length === 0 ? (
          <p className="text-sm py-6 text-center" style={{ color: 'var(--text-muted)' }}>{items.length ? 'Nenhum envio com estes filtros.' : 'Não há trabalhos agendados.'}</p>
        ) : (
          <table className="w-full">
            <thead><tr><Th>Quando</Th><Th>Estudante</Th><Th>Trabalho</Th><Th>Agendado por</Th><Th>Estado</Th><Th /></tr></thead>
            <tbody>
              {list.map((x) => (
                <tr key={x.id}>
                  <Td>
                    {waitingPay(x) ? (
                      <span className="flex items-center gap-1"><Banknote size={12} /> Quando pagar {mzn(x.paymentStep || 0)}</span>
                    ) : x.runAt ? <span className="flex items-center gap-1"><Clock size={12} /> {fmt(x.runAt)}</span> : '—'}
                    {waitingPay(x) && x.paidSince !== null && <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>já pagou {mzn(x.paidSince)}</div>}
                  </Td>
                  <Td>
                    {x.student ? `${x.student.code} · ${x.student.name}` : x.contactName || '—'}
                    {x.student?.associate && <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{x.student.associate}</div>}
                  </Td>
                  <Td>
                    {x.subject || 'Entrega'}
                    {x.files.length > 0 && <div className="text-[11px] flex items-center gap-1" style={{ color: 'var(--text-muted)' }} title={x.files.join(', ')}><Paperclip size={10} /> {x.files.length === 1 ? x.files[0] : `${x.files.length} ficheiros`}</div>}
                    {x.customMessage && <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Mensagem própria</div>}
                  </Td>
                  <Td>{x.createdBy || '—'}</Td>
                  <Td>
                    {x.status === 'FAILED' ? (
                      <span className="flex items-start gap-1 whitespace-normal" style={{ color: '#DC2626', maxWidth: 260 }}><AlertTriangle size={12} style={{ marginTop: 2, flexShrink: 0 }} /> Falhou: {x.error}</span>
                    ) : x.status === 'RUNNING' ? 'A enviar...' : waitingPay(x) ? 'À espera do pagamento' : 'Por enviar'}
                  </Td>
                  <Td>
                    <span className="flex gap-2 text-xs">
                      <button className="underline" style={{ color: 'var(--primary)' }} onClick={() => setOpen(x)}>Abrir</button>
                      {x.canChange && x.status === 'FAILED' && <button className="underline" style={{ color: 'var(--primary)' }} disabled={busy === x.id} onClick={() => retry(x)}>{busy === x.id ? 'A enviar...' : 'Enviar de novo'}</button>}
                      {x.canChange && x.status === 'PENDING' && <button className="underline" style={{ color: '#DC2626' }} disabled={busy === x.id} onClick={() => cancel(x)}>Cancelar</button>}
                    </span>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {open && (
        <AutoTaskModal contactId={open.contactId} contactName={open.contactName || open.student?.name || 'Contacto'} initialMode="deliver"
          onClose={() => { setOpen(null); load(); }} onSent={load} />
      )}
    </div>
  );
}
