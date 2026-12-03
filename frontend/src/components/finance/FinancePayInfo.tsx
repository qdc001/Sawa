import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Copy, Loader2 } from 'lucide-react';
import api from '../../lib/api';
import { errMsg, Field } from './shared';

// Dados de pagamento de cada colaborador (para receber comissoes/salarios).
export type PayInfo = {
  preferred: string | null;
  mpesaNumber: string | null; mpesaHolder: string | null;
  emolaNumber: string | null; emolaHolder: string | null;
  bankName: string | null; bankAccount: string | null; bankNib: string | null; bankHolder: string | null;
  notes: string | null; updatedAt?: string | null;
};
export type PayInfoRow = { userId: string; name: string; isActive: boolean; associates: { id: string; name: string }[]; info: PayInfo | null };

const EMPTY: Record<keyof Omit<PayInfo, 'updatedAt'>, string> = {
  preferred: '', mpesaNumber: '', mpesaHolder: '', emolaNumber: '', emolaHolder: '',
  bankName: '', bankAccount: '', bankNib: '', bankHolder: '', notes: '',
};
const fmtPhone = (n: string) => n.replace(/^(\d{2})(\d{3})(\d{4})$/, '$1 $2 $3');

export const hasPayInfo = (i: PayInfo | null | undefined) => !!(i && (i.mpesaNumber || i.emolaNumber || i.bankAccount || i.bankNib));

function copy(v: string, label: string) {
  navigator.clipboard?.writeText(v).then(() => toast.success(`${label} copiado`)).catch(() => toast.error('Não foi possível copiar'));
}
function CopyBtn({ v, label }: { v: string; label: string }) {
  return <button type="button" onClick={() => copy(v, label)} aria-label={`Copiar ${label}`} title="Copiar" style={{ color: 'var(--text-muted)' }}><Copy size={11} /></button>;
}

// Os dados de uma pessoa, em linhas curtas com botao de copiar (usado nos pagamentos dos colaboradores).
export function PayInfoLines({ info, highlight }: { info: PayInfo | null | undefined; highlight?: string }) {
  if (!hasPayInfo(info)) return <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Sem dados de pagamento</span>;
  const i = info!;
  const line = (key: string, label: string, value: string, holder: string | null, copyValue = value) => (
    <div key={key} className="flex items-center gap-1.5 flex-wrap text-[11px]" style={{ fontWeight: highlight === key ? 600 : 400 }}>
      <span style={{ color: 'var(--text-muted)' }}>{label}{i.preferred === key ? ' (preferido)' : ''}:</span>
      <span>{value}</span><CopyBtn v={copyValue} label={label} />
      {holder && <span style={{ color: 'var(--text-secondary)' }}>· {holder}</span>}
    </div>
  );
  return (
    <div className="space-y-0.5">
      {i.mpesaNumber && line('M-pesa', 'M-Pesa', fmtPhone(i.mpesaNumber), i.mpesaHolder, i.mpesaNumber)}
      {i.emolaNumber && line('E-mola', 'e-Mola', fmtPhone(i.emolaNumber), i.emolaHolder, i.emolaNumber)}
      {i.bankAccount && line('BIM', `Conta ${i.bankName || 'banco'}`, i.bankAccount, i.bankHolder)}
      {i.bankNib && line('NIB', 'NIB', i.bankNib, i.bankAccount ? null : i.bankHolder)}
      {i.notes && <div className="text-[11px] whitespace-pre-wrap" style={{ color: 'var(--text-muted)' }}>{i.notes}</div>}
    </div>
  );
}

// Lista dos dados de todos (so dono/administradores).
export function usePayInfos(enabled: boolean) {
  const [rows, setRows] = useState<PayInfoRow[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    api.get<PayInfoRow[]>('/finance/pay-info').then(({ data }) => setRows(data)).catch(() => setRows([]));
  }, [enabled]);
  return rows;
}

// "Os meus dados de pagamento": cada colaborador muda so os seus.
export function MyPayInfo() {
  const [form, setForm] = useState<typeof EMPTY | null>(null);
  const [saved, setSaved] = useState<PayInfo | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get<PayInfo | null>('/finance/pay-info/me')
      .then(({ data }) => {
        setSaved(data);
        setForm(Object.fromEntries(Object.keys(EMPTY).map((k) => [k, (data as any)?.[k] ?? ''])) as typeof EMPTY);
      })
      .catch((e) => { toast.error(errMsg(e)); setForm({ ...EMPTY }); });
  }, []);
  if (!form) return <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin" /></div>;

  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const options = [
    form.mpesaNumber.trim() && { v: 'M-pesa', l: 'M-Pesa' },
    form.emolaNumber.trim() && { v: 'E-mola', l: 'e-Mola' },
    (form.bankAccount.trim() || form.bankNib.trim()) && { v: 'BIM', l: 'Conta no banco' },
  ].filter(Boolean) as { v: string; l: string }[];
  const preferredValid = !form.preferred || options.some((o) => o.v === form.preferred);
  const save = async () => {
    setBusy(true);
    try {
      // A forma preferida so conta se ainda tiver os dados preenchidos.
      const f = preferredValid ? form : { ...form, preferred: '' };
      const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() || null]));
      const { data } = await api.put<PayInfo>('/finance/pay-info/me', body);
      setSaved(data);
      setForm(Object.fromEntries(Object.keys(EMPTY).map((k) => [k, (data as any)?.[k] ?? ''])) as typeof EMPTY);
      toast.success('Dados de pagamento guardados');
    } catch (e) { toast.error(errMsg(e)); } finally { setBusy(false); }
  };

  return (
    <div className="card p-4 space-y-4" style={{ maxWidth: 720 }}>
      <div>
        <h3 className="font-semibold text-sm">Os meus dados de pagamento</h3>
        <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
          Para onde a empresa te paga a comissão ou o salário. Só tu mudas estes dados; o dono e os administradores vêem-nos quando registam os pagamentos aos colaboradores.
          {saved?.updatedAt && ` Última alteração: ${new Date(saved.updatedAt).toLocaleString('pt-PT', { timeZone: 'Africa/Maputo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}.`}
        </p>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-semibold">M-Pesa</p>
        <div className="grid sm:grid-cols-2 gap-2">
          <Field label="Número (84/85)"><input className="input-base" inputMode="tel" placeholder="84 123 4567" value={form.mpesaNumber} onChange={set('mpesaNumber')} /></Field>
          <Field label="Nome do titular"><input className="input-base" placeholder="Como aparece no M-Pesa" value={form.mpesaHolder} onChange={set('mpesaHolder')} /></Field>
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-semibold">e-Mola</p>
        <div className="grid sm:grid-cols-2 gap-2">
          <Field label="Número (86/87)"><input className="input-base" inputMode="tel" placeholder="86 123 4567" value={form.emolaNumber} onChange={set('emolaNumber')} /></Field>
          <Field label="Nome do titular"><input className="input-base" placeholder="Como aparece no e-Mola" value={form.emolaHolder} onChange={set('emolaHolder')} /></Field>
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-semibold">Conta no banco</p>
        <div className="grid sm:grid-cols-2 gap-2">
          <Field label="Banco"><input className="input-base" placeholder="BIM" value={form.bankName} onChange={set('bankName')} /></Field>
          <Field label="Número da conta"><input className="input-base" inputMode="numeric" value={form.bankAccount} onChange={set('bankAccount')} /></Field>
          <Field label="NIB (21 dígitos)"><input className="input-base" inputMode="numeric" value={form.bankNib} onChange={set('bankNib')} /></Field>
          <Field label="Nome do titular"><input className="input-base" value={form.bankHolder} onChange={set('bankHolder')} /></Field>
        </div>
      </div>

      <div className="grid sm:grid-cols-2 gap-2">
        <Field label="Onde preferes receber">
          <select className="input-base" value={preferredValid ? form.preferred : ''} onChange={set('preferred')}>
            <option value="">Tanto faz</option>
            {options.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
          </select>
        </Field>
        <Field label="Observação (opcional)"><input className="input-base" maxLength={500} value={form.notes} onChange={set('notes')} /></Field>
      </div>

      <button className="btn btn-primary" disabled={busy} onClick={save}>
        {busy && <Loader2 size={14} className="animate-spin" />} Guardar os meus dados
      </button>
    </div>
  );
}
