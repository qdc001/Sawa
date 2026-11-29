// Premio Super Nerd por mensagem (guia v38, Fluxo 5): codigos de convite,
// colegas validos e premios. A equipa activa o acesso na plataforma e confirma
// aqui; o Klaru envia a mensagem do premio ao estudante.
import { Fragment, useEffect, useState } from 'react';
import { Loader2, RefreshCw, Send, ChevronDown, ChevronRight, Gift } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../lib/api';

type Row = {
  id: string; code: string; name: string | null; phone: string | null; contactId: string; subjects: string[];
  createdAt: string; total: number; valid: number; packages: number; paid: number;
  earned: number; waiting: '14w' | '30w' | null; next: string; level: number; activatedAt: string | null; endAt: string | null;
};
type Lead = { contactId: string; name: string; createdAt: string; validAt: string | null; packagesAt: string | null; paidAt: string | null };

const SUBJECTS = ['Matemática', 'Física', 'Química', 'Biologia', 'Português', 'História', 'Filosofia'];
const day = (d: string | null) => (d ? new Date(d).toLocaleDateString('pt-PT', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—');
const prizeLabel = (n: number) => (n ? `${n} dias` : '—');

export default function LeizProReferralsPanel() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [leads, setLeads] = useState<Record<string, Lead[]>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = async () => {
    try {
      const { data } = await api.get('/sales-agent/leizpro/referrals');
      setRows(data.items);
    } catch { toast.error('Erro a carregar os convites'); }
  };
  useEffect(() => { load(); }, []);

  const toggle = async (r: Row) => {
    if (open === r.id) { setOpen(null); return; }
    setOpen(r.id);
    if (!leads[r.id]) {
      const { data } = await api.get(`/sales-agent/leizpro/referrals/${r.id}/leads`);
      setLeads((s) => ({ ...s, [r.id]: data.items }));
    }
  };

  const setSubjects = async (r: Row, i: number, v: string) => {
    const subjects = [...r.subjects];
    subjects[i] = v;
    const clean = subjects.filter(Boolean);
    await api.post(`/sales-agent/leizpro/referrals/${r.id}`, { subjects: clean });
    setRows((s) => s && s.map((x) => (x.id === r.id ? { ...x, subjects: clean } : x)));
  };

  const send = async (r: Row, kind: string, confirmText: string) => {
    if (!window.confirm(confirmText)) return;
    setBusy(r.id + kind);
    try {
      await api.post(`/sales-agent/leizpro/referrals/${r.id}/send`, { kind });
      toast.success('Enviado');
      await load();
    } catch (e: any) {
      toast.error(e.response?.data?.message || 'Não foi possível enviar');
    } finally { setBusy(null); }
  };

  // Accao principal de cada linha: o premio ganho e por activar, ou a mensagem de espera.
  const action = (r: Row) => {
    if (r.earned > r.level) {
      const kind = `prize${r.earned}`;
      return { kind, label: `Activei ${r.earned} dias`, confirm: `Já activaste ${r.earned} dias de acesso completo a ${r.subjects.join(' e ') || '(escolhe as disciplinas)'} na plataforma para ${r.name || r.code}?\n\nO Klaru envia agora a mensagem do prémio.` };
    }
    if (r.waiting === '14w') return { kind: 'prize14Wait', label: 'Avisar: faltam colegas nos pacotes', confirm: `Enviar a ${r.name || r.code} que tem 10 colegas mas só ${r.packages} chegaram aos pacotes?` };
    if (r.waiting === '30w') return { kind: 'prize30Wait', label: 'Avisar: falta 1 aderir', confirm: `Enviar a ${r.name || r.code} que tem 15 colegas mas nenhum aderiu a um pacote?` };
    if (r.earned === 0) return { kind: 'ambStatus', label: 'Ponto da situação', confirm: `Enviar a ${r.name || r.code} o ponto da situação (${r.valid} colegas válidos, faltam ${Math.max(0, 5 - r.valid)})?` };
    return null;
  };

  const muted = { color: 'var(--text-muted)' };
  if (!rows) return <div className="flex justify-center py-10"><Loader2 className="animate-spin" size={18} /></div>;

  return (
    <div className="card p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold flex items-center gap-2"><Gift size={16} /> Prémio Super Nerd por mensagem</h3>
          <p className="text-xs mt-1" style={muted}>
            Um colega é válido quando nos diz o nome, a universidade e o curso. 7 dias: 5 válidos · 14 dias: 10 válidos, 3 nos pacotes ·
            30 dias: 15 válidos, 1 aderiu a um pacote. Os dias contam desde a activação do 1.º prémio.
          </p>
        </div>
        <button className="btn text-xs px-2 py-1" onClick={load}><RefreshCw size={12} /></button>
      </div>

      {!rows.length ? (
        <p className="text-sm" style={muted}>Ainda não há códigos. A Sherone gera um quando um estudante sem dinheiro aceita partilhar a mensagem.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs" style={muted}>
                <th className="py-2 pr-2"></th><th className="pr-3">Código</th><th className="pr-3">Nome</th><th className="pr-3">Telefone</th>
                <th className="pr-3">Válidos</th><th className="pr-3">Pacotes</th><th className="pr-3">Aderiram</th><th className="pr-3">Próximo prémio</th>
                <th className="pr-3">Prémio actual</th><th className="pr-3">Activação</th><th className="pr-3">Fim do acesso</th><th className="pr-3">Disciplinas</th><th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const a = action(r);
                return (
                  <Fragment key={r.id}>
                    <tr style={{ borderTop: '1px solid var(--border)' }}>
                      <td className="py-2 pr-2"><button onClick={() => toggle(r)}>{open === r.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button></td>
                      <td className="pr-3 font-mono font-semibold">{r.code}</td>
                      <td className="pr-3">{r.name || '—'}</td>
                      <td className="pr-3 whitespace-nowrap">{r.phone || '—'}</td>
                      <td className="pr-3">{r.valid}{r.total > r.valid ? <span style={muted}> (+{r.total - r.valid})</span> : null}</td>
                      <td className="pr-3">{r.packages}</td>
                      <td className="pr-3">{r.paid}</td>
                      <td className="pr-3 text-xs">{r.next}</td>
                      <td className="pr-3">{prizeLabel(r.level)}{r.earned > r.level ? <span className="text-xs" style={{ color: '#D97706' }}> (ganhou {r.earned})</span> : null}</td>
                      <td className="pr-3 whitespace-nowrap">{day(r.activatedAt)}</td>
                      <td className="pr-3 whitespace-nowrap">{day(r.endAt)}</td>
                      <td className="pr-3">
                        <div className="flex gap-1">
                          {[0, 1].map((i) => (
                            <select key={i} className="input text-xs py-0.5" value={r.subjects[i] || ''} onChange={(e) => setSubjects(r, i, e.target.value)}>
                              <option value="">—</option>
                              {SUBJECTS.filter((s) => s === r.subjects[i] || !r.subjects.includes(s)).map((s) => <option key={s} value={s}>{s}</option>)}
                            </select>
                          ))}
                        </div>
                      </td>
                      <td className="text-right">
                        {a && (
                          <button disabled={busy === r.id + a.kind} onClick={() => send(r, a.kind, a.confirm)}
                            className="btn text-xs px-2 py-1 whitespace-nowrap flex items-center gap-1"
                            style={a.kind.startsWith('prize') && !a.kind.endsWith('Wait') ? { background: 'var(--primary)', color: '#fff' } : { background: 'var(--primary-light)', color: 'var(--primary)' }}>
                            {busy === r.id + a.kind ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />} {a.label}
                          </button>
                        )}
                      </td>
                    </tr>
                    {open === r.id && (
                      <tr>
                        <td></td>
                        <td colSpan={12} className="pb-3">
                          {!leads[r.id] ? <Loader2 size={14} className="animate-spin" /> : !leads[r.id].length ? (
                            <p className="text-xs" style={muted}>Ainda nenhum colega escreveu com este código.</p>
                          ) : (
                            <table className="text-xs w-full">
                              <thead><tr className="text-left" style={muted}><th className="pr-3">Colega</th><th className="pr-3">Escreveu</th><th className="pr-3">Válido</th><th className="pr-3">Pacotes</th><th>Aderiu</th></tr></thead>
                              <tbody>
                                {leads[r.id].map((l) => (
                                  <tr key={l.contactId}>
                                    <td className="pr-3">{l.name || '—'}</td><td className="pr-3">{day(l.createdAt)}</td>
                                    <td className="pr-3">{l.validAt ? '✓' : '—'}</td><td className="pr-3">{l.packagesAt ? '✓' : '—'}</td><td>{l.paidAt ? '✓' : '—'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
