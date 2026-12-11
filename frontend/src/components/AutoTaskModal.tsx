// Modal de auto-tarefa: dispara envio de mensagem + criacao/conclusao
// automatica de tarefa. Configuravel via Definicoes > Auto-tarefa.
//
// Se o utilizador escolher o tipo "outros", aparece campo livre para
// escrever qualquer texto (ex: "Ensaio", "Relatorio semanal").

import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { X, Loader2, Send, CalendarClock, CheckCircle2, Paperclip, Clock, AlertTriangle, Banknote, Gauge } from 'lucide-react';
import api from '../lib/api';
import toast from 'react-hot-toast';
import TaskConflictDialog, { ExistingTask as ConflictTask } from './TaskConflictDialog';
import { useAuthStore } from '../store';
import { isMetaWorkspace } from '../lib/useFinanceAccess';

type Mode = 'announce' | 'deliver';

type WorkType = {
  key: string;
  label: string;
  article: string;
  possessive: string;
};

type SubjectItem = {
  label: string;
  article: string;
  possessive: string;
};

type Config = {
  workTypes: WorkType[];
  subjects: SubjectItem[];
  announceTemplate: string;
  deliverTemplate: string;
  followupDays: number;
  paymentStep?: number;
};

interface OpenTask {
  id: string;
  title: string;
  dueAt: string | null;
  status: string;
}

interface Props {
  contactId: string;
  contactName: string;
  leadId?: string | null;
  onClose: () => void;
  onSent: () => void;
  // Abrir ja em "Estou a entregar" com o envio "quando pagar" (ex.: a partir do painel do estudante).
  initialMode?: Mode;
  initialWhen?: When;
}

type When = 'now' | 'time' | 'payment';
type Scheduled = {
  id: string; runAt: string | null; status: string; error: string | null; trigger?: string; paymentStep?: number | null;
  payload: { subject?: string; customMessage?: string | null; attachmentName?: string | null; attachmentUrl?: string | null; attachments?: { url: string; name: string }[] | null; typeKey?: string | null; customTypeLabel?: string | null; taskToCompleteId?: string | null; ict?: number | null; ictReason?: string | null; studentId?: string | null };
  student?: { id: string; name: string; code: string; paidSince: number } | null;
};
type StudentLink = { id: string; code: string; name: string; paidAmount: number; totalValue: number; contactId?: string | null };
const mzn = (n: number) => `${n.toLocaleString('pt-PT', { maximumFractionDigits: 2 })} MT`;
// Motivo pronto para quando nao ha ICT (o ICT e para as versoes finais).
const MAX_ATTACHMENTS = 10;
const NO_ICT_FINAL = 'Não é a versão final do projecto nem da monografia';

// "AAAA-MM-DDTHH:MM" na hora deste computador (para o campo datetime-local).
function localInput(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
const fmtWhen = (iso: string) => new Date(iso).toLocaleString('pt-PT', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function todayPlusDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export default function AutoTaskModal({ contactId, contactName, leadId, onClose, onSent, initialMode, initialWhen }: Props) {
  const [mode, setMode] = useState<Mode>(initialMode || 'announce');
  // subjectChoice: valor do dropdown. Se for 'Outros' mostra input de texto.
  const [subjectChoice, setSubjectChoice] = useState<string>('');
  const [customSubject, setCustomSubject] = useState('');
  const [config, setConfig] = useState<Config | null>(null);
  const [typeKey, setTypeKey] = useState<string>('');
  const [customTypeLabel, setCustomTypeLabel] = useState('');
  const [dueDate, setDueDate] = useState(todayPlusDays(3));
  const [taskToClose, setTaskToClose] = useState<string>('');
  const [openTasks, setOpenTasks] = useState<OpenTask[]>([]);
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState<{ message: string; taskTitle: string } | null>(null);
  const [conflict, setConflict] = useState<ConflictTask | null>(null);
  const navigate = useNavigate();
  // Varios anexos (seguem um a um, antes da mensagem).
  const [attachments, setAttachments] = useState<{ url: string; name: string; size: number }[]>([]);
  const attachBody = () => ({ attachments: attachments.map((a) => ({ url: a.url, name: a.name })) });
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Agendar a entrega: o servidor envia sozinho a hora marcada (nao precisa de computador ligado).
  // Quando enviar: agora, numa data/hora, ou quando o estudante pagar (o valor pago sobe paymentStep).
  const [when, setWhen] = useState<When>(initialWhen || 'now');
  const scheduleOn = when === 'time';
  const onPayment = mode === 'deliver' && when === 'payment';
  const [paymentStep, setPaymentStep] = useState('');
  // "Quando pagar" so existe no M.E.T.A. (Financas) e exige o contacto ligado a um estudante.
  const { workspace } = useAuthStore();
  const meta = isMetaWorkspace(workspace?.name);
  const [linked, setLinked] = useState<StudentLink[] | null>(null);
  const [studentId, setStudentId] = useState('');
  const [allStudents, setAllStudents] = useState<StudentLink[] | null>(null);
  const [studentQ, setStudentQ] = useState('');
  const [linking, setLinking] = useState(false);
  // Mudar o estudante ligado a este contacto (abre a procura outra vez).
  const [changingStudent, setChangingStudent] = useState(false);
  // Mensagem propria em vez da padrao (null = usa a padrao).
  const [ownMsg, setOwnMsg] = useState<string | null>(null);
  const customMessage = () => (ownMsg !== null && ownMsg.trim() ? ownMsg.trim() : undefined);
  const loadLinked = () => {
    setLinked(null);
    api.get<StudentLink[]>('/finance/contact-students', { params: { contactId } })
      .then(({ data }) => { setLinked(data); setStudentId((cur) => (data.some((x) => x.id === cur) ? cur : data[0]?.id || '')); })
      .catch(() => setLinked([]));
  };
  // M.E.T.A: todo o envio de trabalho tem de estar ligado a um estudante (para o relatorio de envios e ICT).
  const needStudent = meta && mode === 'deliver';
  useEffect(() => { if (needStudent && linked === null) loadLinked(); }, [needStudent]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!needStudent || !linked || (linked.length && !changingStudent) || allStudents) return;
    api.get<StudentLink[]>('/finance/students').then(({ data }) => setAllStudents(data)).catch(() => setAllStudents([]));
  }, [needStudent, linked, allStudents, changingStudent]);
  // ICT (Indice de Conformidade do Trabalho, 0-100): opcional; com ICT escreve-se porque, sem ICT o motivo de nao haver.
  const [hasIct, setHasIct] = useState<boolean | null>(null);
  const [ict, setIct] = useState('');
  const [ictReason, setIctReason] = useState('');
  const [noIctChoice, setNoIctChoice] = useState<'final' | 'other' | ''>('');
  const ictFields = (): { ict: number | null; ictReason: string } | string => {
    if (!meta) return { ict: null, ictReason: '' };
    if (hasIct === null) return 'Indica o ICT do trabalho, ou diz porque não há ICT.';
    if (hasIct) {
      const v = Number(ict.trim());
      if (ict.trim() === '' || !Number.isInteger(v) || v < 0 || v > 100) return 'O ICT é um número de 0 a 100.';
      if (!ictReason.trim()) return 'Escreve porque o ICT é esse.';
      return { ict: v, ictReason: ictReason.trim() };
    }
    if (noIctChoice === 'final') return { ict: null, ictReason: NO_ICT_FINAL };
    if (noIctChoice === 'other' && ictReason.trim()) return { ict: null, ictReason: ictReason.trim() };
    return 'Diz porque não estás a indicar o ICT.';
  };
  // Juntar ao pedido de envio: estudante e ICT (so M.E.T.A). Devolve a mensagem de erro, se faltar algo.
  const addDeliverExtras = (body: any): string | null => {
    if (!meta) return null;
    if (!linked?.length || !studentId) return `Liga ${contactName} a um estudante primeiro.`;
    const f = ictFields();
    if (typeof f === 'string') return f;
    Object.assign(body, { studentId, ict: f.ict, ictReason: f.ictReason });
    return null;
  };
  const linkStudent = async (st: StudentLink) => {
    if (st.contactId && st.contactId !== contactId && !confirm(`${st.code} · ${st.name} já está ligado a outro contacto. Ligar a ${contactName} em vez disso?`)) return;
    setLinking(true);
    try {
      await api.post(`/finance/students/${st.id}/link-contact`, { contactId, replace: changingStudent });
      toast.success(`${contactName} ligado ao estudante ${st.code} · ${st.name}`);
      setChangingStudent(false);
      setStudentId(st.id);
      loadLinked();
    } catch (e: any) { toast.error(e.response?.data?.message || 'Não foi possível ligar'); } finally { setLinking(false); }
  };
  const [scheduleAt, setScheduleAt] = useState(() => {
    const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(18, 0, 0, 0); return localInput(d);
  });
  const [scheduled, setScheduled] = useState<Scheduled[]>([]);
  const loadScheduled = () => {
    api.get('/auto-task/scheduled', { params: { contactId } }).then(({ data }) => setScheduled(Array.isArray(data) ? data : [])).catch(() => {});
  };
  useEffect(loadScheduled, [contactId]);
  const cancelScheduled = async (id: string) => {
    if (!confirm('Cancelar este envio agendado?')) return;
    try { await api.delete(`/auto-task/scheduled/${id}`); toast.success('Envio cancelado'); loadScheduled(); } catch (e: any) { toast.error(e.response?.data?.message || 'Erro'); }
  };
  const scheduling = mode === 'deliver' && scheduleOn;
  const [retrying, setRetrying] = useState<string | null>(null);
  // Editar um envio agendado: carrega-o no formulario; o botao principal passa a "Guardar alterações".
  const [editingId, setEditingId] = useState<string | null>(null);
  const startEdit = (x: Scheduled) => {
    const p = x.payload || {};
    setMode('deliver');
    const subj = p.subject || '';
    if (config?.subjects.some((s) => s.label === subj)) setSubjectChoice(subj); else { setSubjectChoice('__outros__'); setCustomSubject(subj); }
    if (p.typeKey) setTypeKey(p.typeKey);
    setCustomTypeLabel(p.customTypeLabel || '');
    setTaskToClose(p.taskToCompleteId || '');
    setAttachments(p.attachments?.length ? p.attachments.map((a) => ({ ...a, size: 0 })) : p.attachmentUrl ? [{ url: p.attachmentUrl, name: p.attachmentName || 'Anexo', size: 0 }] : []);
    if (x.trigger === 'payment') { setWhen('payment'); setPaymentStep(String(x.paymentStep || 4500)); }
    else { setWhen('time'); if (x.runAt) setScheduleAt(localInput(new Date(x.runAt))); }
    if (p.ict !== undefined && p.ict !== null) { setHasIct(true); setIct(String(p.ict)); setIctReason(p.ictReason || ''); setNoIctChoice(''); }
    else if (p.ictReason) {
      setHasIct(false);
      if (p.ictReason === NO_ICT_FINAL) { setNoIctChoice('final'); setIctReason(''); } else { setNoIctChoice('other'); setIctReason(p.ictReason); }
    } else { setHasIct(null); setIct(''); setIctReason(''); setNoIctChoice(''); }
    if (p.studentId) setStudentId(p.studentId);
    setOwnMsg(p.customMessage || null);
    setEditingId(x.id);
  };
  const cancelEdit = () => { setEditingId(null); setAttachments([]); setWhen('now'); setOwnMsg(null); };
  const retryScheduled = async (id: string) => {
    setRetrying(id);
    try {
      const { data } = await api.post(`/auto-task/scheduled/${id}/retry`);
      if (data?.status === 'SENT') { toast.success('Enviado'); onSent(); } else toast.error(data?.error ? `Falhou outra vez: ${data.error}` : 'Não foi possível enviar');
      loadScheduled();
    } catch (e: any) { toast.error(e.response?.data?.message || 'Erro'); } finally { setRetrying(null); }
  };

  // Valor efectivo do assunto (dropdown ou custom)
  const effectiveSubject = subjectChoice === '__outros__' ? customSubject.trim() : subjectChoice;

  // Carregar config
  useEffect(() => {
    api.get('/auto-task/config').then(({ data }) => {
      setConfig(data.config);
      if (data.config?.workTypes?.[0]) setTypeKey(data.config.workTypes[0].key);
      if (data.config?.subjects?.[0]) setSubjectChoice(data.config.subjects[0].label);
      setPaymentStep(String(data.config?.paymentStep || 4500));
    }).catch(() => toast.error('Erro a carregar configuração'));
  }, []);

  // Tarefas abertas para o dropdown de fechar (modo deliver). Pre-selecciona
  // a primeira (a mais proxima do prazo) para reduzir cliques.
  useEffect(() => {
    if (mode !== 'deliver') return;
    api.get('/auto-task/open-tasks', { params: { contactId } })
      .then(({ data }) => {
        const list: OpenTask[] = data.tasks || [];
        setOpenTasks(list);
        if (list.length > 0) setTaskToClose(list[0].id);
      })
      .catch(() => setOpenTasks([]));
  }, [mode, contactId]);

  // Preview via backend (respeita templates e concordancia)
  useEffect(() => {
    if (!effectiveSubject || !config) { setPreview(null); return; }
    const t = setTimeout(() => {
      api.get('/auto-task/preview', {
        params: {
          mode,
          typeKey,
          customTypeLabel,
          subject: effectiveSubject,
          dueDate,
          nome: contactName,
        },
      }).then(({ data }) => setPreview(data)).catch(() => {});
    }, 200);
    return () => clearTimeout(t);
  }, [mode, typeKey, customTypeLabel, effectiveSubject, dueDate, contactName, config]);

  const isOthers = typeKey === 'outros';

  const send = async () => {
    const subj = effectiveSubject;
    if (!subj) { toast.error('Assunto é obrigatório'); return; }
    if (mode === 'announce' && !/^\d{1,2}\/\d{1,2}(\/\d{2,4})?$/.test(dueDate)) {
      toast.error('Data inválida (usa DD/MM ou DD/MM/YYYY)');
      return;
    }
    if (isOthers && !customTypeLabel.trim()) {
      toast.error('Escreve qual é o tipo de trabalho (campo Outros)');
      return;
    }
    if (editingId) {
      if (when === 'now') { toast.error('Escolhe "Numa data" ou "Quando pagar" (para enviar já, cancela o agendado e envia)'); return; }
      const eb: any = {
        subject: subj, typeKey, customTypeLabel: isOthers ? customTypeLabel.trim() : null, taskToCompleteId: taskToClose || null,
        ...attachBody(), onPayment,
        customMessage: customMessage() || null,
      };
      const missingE = addDeliverExtras(eb);
      if (missingE) { toast.error(missingE); return; }
      if (onPayment) {
        if (!linked?.length || !studentId) { toast.error(`Liga ${contactName} a um estudante primeiro`); return; }
        eb.studentId = studentId;
        eb.paymentStep = Number(paymentStep.replace(/\s/g, '').replace(',', '.'));
      } else {
        const w = new Date(scheduleAt);
        if (isNaN(w.getTime()) || w.getTime() < Date.now() + 60_000) { toast.error('Escolhe uma data e hora no futuro'); return; }
        eb.scheduleAt = w.toISOString();
      }
      setSending(true);
      try {
        await api.patch(`/auto-task/scheduled/${editingId}`, eb);
        toast.success('Envio agendado actualizado');
        setEditingId(null);
        loadScheduled();
        onSent();
        onClose();
      } catch (e: any) { toast.error(e.response?.data?.message || 'Erro a guardar'); } finally { setSending(false); }
      return;
    }
    setSending(true);
    try {
      const body: any = {
        contactId,
        subject: subj,
        typeKey,
        customTypeLabel: isOthers ? customTypeLabel.trim() : undefined,
        leadId: leadId || undefined,
        customMessage: customMessage(),
      };
      if (mode === 'announce') {
        body.dueDate = dueDate;
        await api.post('/auto-task/announce', body);
        toast.success('Mensagem enviada e tarefa criada');
      } else {
        if (taskToClose) body.taskToCompleteId = taskToClose;
        if (attachments.length) Object.assign(body, attachBody());
        const missing = addDeliverExtras(body);
        if (missing) { toast.error(missing); setSending(false); return; }
        if (onPayment) {
          if (!linked?.length || !studentId) { toast.error(`Liga ${contactName} a um estudante primeiro`); setSending(false); return; }
          if (!attachments.length) { toast.error('Anexa o trabalho: é ele que segue quando o estudante pagar'); setSending(false); return; }
          const step = Number(paymentStep.replace(/\s/g, '').replace(',', '.'));
          if (!Number.isFinite(step) || step < 1) { toast.error('Escreve o valor do pagamento (ex.: 4500)'); setSending(false); return; }
          body.onPayment = true;
          body.paymentStep = step;
          body.studentId = studentId;
          await api.post('/auto-task/deliver', body);
          toast.success(`Fica à espera do pagamento: quando ${contactName} pagar ${mzn(step)} ou mais, o CRM envia sozinho.`, { duration: 6000 });
        } else if (scheduling) {
          const when = new Date(scheduleAt);
          if (isNaN(when.getTime()) || when.getTime() < Date.now() + 60_000) { toast.error('Escolhe uma data e hora no futuro'); setSending(false); return; }
          body.scheduleAt = when.toISOString();
          await api.post('/auto-task/deliver', body);
          toast.success(`Envio agendado para ${fmtWhen(body.scheduleAt)}. O CRM envia sozinho.`);
        } else {
          await api.post('/auto-task/deliver', body);
          toast.success('Mensagem enviada, tarefa fechada e follow-up criado');
        }
      }
      onSent();
      onClose();
    } catch (e: any) {
      if (e.response?.status === 409 && e.response?.data?.existingTask) {
        setConflict(e.response.data.existingTask as ConflictTask);
      } else {
        toast.error(e.response?.data?.message || 'Erro a enviar');
      }
    } finally { setSending(false); }
  };

  return (
    <>
    {conflict && (
      <TaskConflictDialog
        existingTask={conflict}
        onCancel={() => setConflict(null)}
        onEditExisting={(t) => { onClose(); navigate(`/tasks?editTask=${t.id}`); }}
        onUpdateExisting={async (t) => {
          // Envia a mensagem WhatsApp E reaproveita a tarefa em conflito
          // (updateTaskId) em vez de criar uma nova. O backend actualiza
          // titulo/prazo/descricao dessa tarefa com base no assunto/tipo
          // que o utilizador escolheu.
          setSending(true);
          try {
            const body: any = {
              contactId,
              subject: effectiveSubject,
              typeKey,
              customTypeLabel: isOthers ? customTypeLabel.trim() : undefined,
              leadId: leadId || undefined,
              updateTaskId: t.id,
              customMessage: customMessage(),
            };
            if (mode === 'announce') {
              body.dueDate = dueDate;
              await api.post('/auto-task/announce', body);
              toast.success('Mensagem enviada e tarefa existente actualizada');
            } else {
              if (taskToClose) body.taskToCompleteId = taskToClose;
              if (attachments.length) Object.assign(body, attachBody());
              addDeliverExtras(body);
              if (onPayment) { body.onPayment = true; body.studentId = studentId; body.paymentStep = Number(paymentStep.replace(/\s/g, '').replace(',', '.')); }
              else if (scheduling) body.scheduleAt = new Date(scheduleAt).toISOString();
              await api.post('/auto-task/deliver', body);
              toast.success(onPayment ? 'Fica à espera do pagamento; a tarefa existente vira follow-up quando seguir' : scheduling ? `Envio agendado para ${fmtWhen(body.scheduleAt)}` : 'Mensagem enviada e tarefa existente actualizada como follow-up');
            }
            setConflict(null);
            onSent();
            onClose();
          } catch (err: any) {
            toast.error(err.response?.data?.message || 'Erro a actualizar');
          } finally { setSending(false); }
        }}
      />
    )}
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: 'rgba(0,0,0,0.45)' }} onClick={onClose}>
      <div className="card w-full max-w-lg flex flex-col" style={{ maxHeight: "94vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
          <div>
            <h3 className="text-base font-bold" style={{ color: 'var(--text-primary)' }}>Envio com tarefa</h3>
            <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Para {contactName}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-black/5">
            <X size={18} style={{ color: 'var(--text-muted)' }} />
          </button>
        </div>

        {/* Tabs */}
        <div className="grid grid-cols-2 gap-1 p-2 border-b" style={{ borderColor: 'var(--border)' }}>
          <button
            onClick={() => setMode('announce')}
            className="px-3 py-2 rounded text-xs font-medium flex items-center justify-center gap-1.5"
            style={{
              background: mode === 'announce' ? 'var(--primary-light)' : 'var(--surface-2)',
              color: mode === 'announce' ? 'var(--primary)' : 'var(--text-secondary)',
            }}
          >
            <CalendarClock size={13} /> Vou enviar
          </button>
          <button
            onClick={() => setMode('deliver')}
            className="px-3 py-2 rounded text-xs font-medium flex items-center justify-center gap-1.5"
            style={{
              background: mode === 'deliver' ? 'var(--primary-light)' : 'var(--surface-2)',
              color: mode === 'deliver' ? 'var(--primary)' : 'var(--text-secondary)',
            }}
          >
            <CheckCircle2 size={13} /> Estou a entregar
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto flex-1 min-h-0">
          {editingId && (
            <div className="rounded p-2 text-xs flex items-center gap-2" style={{ background: 'var(--primary-light)', color: 'var(--primary)' }}>
              <Clock size={13} /> A editar um envio agendado. Muda o que precisares e carrega em "Guardar alterações".
            </div>
          )}
          <div>
            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Assunto</label>
            {config && (
              <select
                value={subjectChoice}
                onChange={(e) => setSubjectChoice(e.target.value)}
                className="input-base w-full mt-1"
                autoFocus
              >
                {config.subjects.map((s) => <option key={s.label} value={s.label}>{s.label}</option>)}
                <option value="__outros__">Outros (escrever)</option>
              </select>
            )}
            {subjectChoice === '__outros__' && (
              <input
                value={customSubject}
                onChange={(e) => setCustomSubject(e.target.value)}
                className="input-base w-full mt-2"
                placeholder="Escreve o assunto"
                maxLength={200}
              />
            )}
          </div>

          {config && (
            <div>
              <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Tipo de trabalho</label>
              <select value={typeKey} onChange={(e) => setTypeKey(e.target.value)} className="input-base w-full mt-1">
                {config.workTypes.map((t) => (
                  <option key={t.key} value={t.key}>{t.label}</option>
                ))}
              </select>
              {isOthers && (
                <input
                  className="input-base w-full mt-2"
                  placeholder="Escreve o tipo (ex: ensaio, relatório semanal)"
                  value={customTypeLabel}
                  onChange={(e) => setCustomTypeLabel(e.target.value)}
                  maxLength={80}
                />
              )}
            </div>
          )}

          {mode === 'announce' && (
            <div>
              <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Data limite (DD/MM)</label>
              <input
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="input-base w-full mt-1"
                placeholder="Ex: 15/12"
                maxLength={10}
              />
              <p className="text-[10px] mt-0.5" style={{ color: 'var(--text-muted)' }}>Tarefa fica com prazo 23:59 desse dia.</p>
            </div>
          )}

          {mode === 'deliver' && openTasks.length > 0 && (
            <div>
              <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Fechar tarefa</label>
              <select value={taskToClose} onChange={(e) => setTaskToClose(e.target.value)} className="input-base w-full mt-1">
                {openTasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}{t.dueAt ? ` (até ${new Date(t.dueAt).toLocaleDateString('pt-PT')})` : ''}
                  </option>
                ))}
                <option value="">— Não fechar nenhuma —</option>
              </select>
            </div>
          )}

          {mode === 'deliver' && (
            <div>
              <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>{onPayment ? 'Anexar o trabalho (obrigatório)' : 'Anexar ficheiros (opcional)'}</label>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={async (e) => {
                  const picked = Array.from(e.target.files || []);
                  if (fileInputRef.current) fileInputRef.current.value = '';
                  if (!picked.length) return;
                  const room = MAX_ATTACHMENTS - attachments.length;
                  if (picked.length > room) toast.error(`No máximo ${MAX_ATTACHMENTS} anexos por envio`);
                  setUploading(true);
                  let n = 0;
                  for (const file of picked.slice(0, Math.max(0, room))) {
                    if (file.size > 100 * 1024 * 1024) { toast.error(`${file.name}: maior que 100 MB (limite do WhatsApp)`); continue; }
                    try {
                      const fd = new FormData();
                      fd.append('file', file);
                      const { data } = await api.post('/files/upload', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
                      setAttachments((l) => [...l, { url: data.url, name: data.name, size: data.size }]);
                      n++;
                    } catch (err: any) {
                      console.error('[auto-task] upload anexo falhou', err);
                      toast.error(`${file.name}: ${err.response?.data?.message || `erro a carregar (${err.response?.status || 'sem resposta'})`}`);
                    }
                  }
                  setUploading(false);
                  if (n) toast.success(n === 1 ? 'Ficheiro anexado' : `${n} ficheiros anexados`);
                }}
              />
              {attachments.map((a, i) => (
                <div key={a.url} className="mt-1 flex items-center gap-2 p-2 rounded" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                  <Paperclip size={13} style={{ color: 'var(--primary)' }} />
                  <span className="text-xs flex-1 truncate" style={{ color: 'var(--text-primary)' }}>{attachments.length > 1 ? `${i + 1}. ` : ''}{a.name}</span>
                  {a.size > 0 && <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>{(a.size / 1024).toFixed(0)} KB</span>}
                  <button onClick={() => setAttachments((l) => l.filter((x) => x.url !== a.url))} className="p-0.5 rounded hover:bg-red-50" title="Remover" aria-label={`Remover ${a.name}`}>
                    <X size={12} style={{ color: '#DC2626' }} />
                  </button>
                </div>
              ))}
              {attachments.length < MAX_ATTACHMENTS && (
                <button
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className="mt-1 w-full py-2 rounded text-xs font-medium flex items-center justify-center gap-1.5"
                  style={{ background: 'var(--surface-2)', color: 'var(--text-secondary)', border: '1px dashed var(--border)' }}
                >
                  {uploading ? <Loader2 size={12} className="animate-spin" /> : <Paperclip size={12} />}
                  {uploading ? 'A carregar...' : attachments.length ? 'Juntar outro ficheiro' : 'Escolher ficheiros'}
                </button>
              )}
              {attachments.length > 1 && <p className="text-[10px] mt-0.5" style={{ color: 'var(--text-muted)' }}>Seguem por esta ordem, um a um, e depois a mensagem.</p>}
            </div>
          )}

          {needStudent && (
                <div className="rounded p-2 text-xs" style={{ background: 'var(--surface)', border: `1px solid ${linked?.length ? '#059669' : '#D97706'}` }}>
                  {linked === null ? (
                    <span className="flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}><Loader2 size={12} className="animate-spin" /> A verificar o estudante ligado a {contactName}...</span>
                  ) : linked.length && !changingStudent ? (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5" style={{ color: '#065F46' }}><CheckCircle2 size={13} /> <span className="flex-1">Ligado ao estudante:</span>
                        <button className="underline" style={{ color: 'var(--primary)' }} onClick={() => { setChangingStudent(true); setStudentQ(''); }}>Mudar estudante</button>
                      </div>
                      {linked.length === 1 ? (
                        <div><b>{linked[0].code} · {linked[0].name}</b> <span style={{ color: 'var(--text-muted)' }}>· pago {mzn(linked[0].paidAmount)} de {mzn(linked[0].totalValue)}</span></div>
                      ) : (
                        <select className="input-base w-full" value={studentId} onChange={(e) => setStudentId(e.target.value)}>
                          {linked.map((x) => <option key={x.id} value={x.id}>{x.code} · {x.name} (pago {mzn(x.paidAmount)})</option>)}
                        </select>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {changingStudent ? (
                        <div className="flex items-start gap-1.5" style={{ color: 'var(--text-secondary)' }}>
                          <span className="flex-1">Escolhe o estudante certo para <b>{contactName}</b>. O que estava ligado deixa de estar ligado a este contacto.</span>
                          <button className="underline" style={{ color: 'var(--text-muted)' }} onClick={() => setChangingStudent(false)}>Cancelar</button>
                        </div>
                      ) : (
                      <div className="flex items-start gap-1.5" style={{ color: '#92400E' }}>
                        <AlertTriangle size={13} style={{ marginTop: 1, flexShrink: 0 }} />
                        <span><b>{contactName}</b> não está ligado a nenhum estudante. Para enviar o trabalho, liga-o agora ao estudante (fica gravado na ficha dele). Assim o envio e o ICT ficam no relatório do estudante.</span>
                      </div>
                      )}
                      <input className="input-base w-full" placeholder="Procurar estudante por nome ou ID" value={studentQ} onChange={(e) => setStudentQ(e.target.value)} />
                      <div className="rounded" style={{ border: '1px solid var(--border)', maxHeight: 150, overflowY: 'auto' }}>
                        {allStudents === null ? <p className="p-2" style={{ color: 'var(--text-muted)' }}>A carregar estudantes...</p> : (() => {
                          const term = studentQ.trim().toLowerCase();
                          const hint = contactName.trim().toLowerCase().split(/\s+/)[0] || '';
                          const list = allStudents.filter((x) => (term ? `${x.code} ${x.name}`.toLowerCase().includes(term) : !!hint && x.name.toLowerCase().includes(hint))).slice(0, 40);
                          if (!list.length) return <p className="p-2" style={{ color: 'var(--text-muted)' }}>{term ? 'Nenhum estudante encontrado.' : 'Escreve o nome ou o ID do estudante.'}</p>;
                          return list.map((x) => (
                            <button key={x.id} disabled={linking} className="w-full text-left px-2 py-1.5 hover:bg-slate-100 flex items-center gap-2" onClick={() => linkStudent(x)}>
                              <span className="flex-1">{x.code} · {x.name}{x.contactId === contactId ? <span style={{ color: 'var(--text-muted)' }}> (ligado agora)</span> : x.contactId ? <span style={{ color: 'var(--text-muted)' }}> (ligado a outro contacto)</span> : null}</span>
                              <span style={{ color: 'var(--primary)' }}>Ligar</span>
                            </button>
                          ));
                        })()}
                      </div>
                    </div>
                  )}
                </div>
              )}

          {meta && mode === 'deliver' && (
            <div className="rounded p-2 space-y-2 text-xs" style={{ border: `1px solid ${hasIct === null ? '#D97706' : 'var(--border)'}` }}>
              <p className="font-medium flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}><Gauge size={13} /> ICT do trabalho (Índice de Conformidade, 0 a 100)</p>
              <div className="grid grid-cols-2 gap-1">
                <button onClick={() => setHasIct(true)} className="px-2 py-1.5 rounded font-medium" style={{ background: hasIct === true ? 'var(--primary)' : 'var(--surface-2)', color: hasIct === true ? '#fff' : 'var(--text-secondary)' }}>Indicar o ICT</button>
                <button onClick={() => setHasIct(false)} className="px-2 py-1.5 rounded font-medium" style={{ background: hasIct === false ? 'var(--primary)' : 'var(--surface-2)', color: hasIct === false ? '#fff' : 'var(--text-secondary)' }}>Sem ICT</button>
              </div>
              {hasIct === true && (
                <div className="space-y-1.5">
                  <label className="flex items-center gap-2" style={{ color: 'var(--text-secondary)' }}>
                    ICT
                    <input className="input-base" style={{ width: 90, padding: '3px 8px' }} type="number" min={0} max={100} step={1} inputMode="numeric" placeholder="0–100" value={ict} onChange={(e) => setIct(e.target.value)} aria-label="ICT de 0 a 100" />
                    <span style={{ color: 'var(--text-muted)' }}>de 100</span>
                  </label>
                  <textarea className="input-base w-full" rows={2} maxLength={1000} placeholder="Porque é este ICT? (ex.: faltam referências no capítulo 2)" value={ictReason} onChange={(e) => setIctReason(e.target.value)} aria-label="Motivo do ICT" />
                </div>
              )}
              {hasIct === false && (
                <div className="space-y-1.5">
                  <p style={{ color: 'var(--text-secondary)' }}>Porque não indicas o ICT?</p>
                  <label className="flex items-start gap-2 cursor-pointer"><input type="radio" name="no-ict" checked={noIctChoice === 'final'} onChange={() => setNoIctChoice('final')} style={{ marginTop: 2 }} /> {NO_ICT_FINAL}</label>
                  <label className="flex items-start gap-2 cursor-pointer"><input type="radio" name="no-ict" checked={noIctChoice === 'other'} onChange={() => setNoIctChoice('other')} style={{ marginTop: 2 }} /> Outro motivo</label>
                  {noIctChoice === 'other' && (
                    <textarea className="input-base w-full" rows={2} maxLength={1000} placeholder="Escreve o motivo" value={ictReason} onChange={(e) => setIctReason(e.target.value)} aria-label="Motivo de não haver ICT" />
                  )}
                </div>
              )}
              {hasIct === null && <p style={{ color: '#92400E' }}>Obrigatório: indica o ICT ou diz porque não há. Fica no relatório de envios.</p>}
            </div>
          )}

          {mode === 'deliver' && (
            <div className="rounded p-2" style={{ border: `1px solid ${when !== 'now' ? 'var(--primary)' : 'var(--border)'}`, background: when !== 'now' ? 'var(--primary-light)' : 'transparent' }}>
              <p className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-primary)' }}>Quando enviar</p>
              <div className={`grid ${meta ? 'grid-cols-3' : 'grid-cols-2'} gap-1`}>
                {([['now', 'Agora', Send], ['time', 'Numa data', Clock], ['payment', 'Quando pagar', Banknote]] as const).filter(([k]) => k !== 'payment' || meta).map(([k, label, Icon]) => (
                  <button key={k} onClick={() => setWhen(k)} className="px-2 py-1.5 rounded text-xs font-medium flex items-center justify-center gap-1"
                    style={{ background: when === k ? 'var(--primary)' : 'var(--surface-2)', color: when === k ? '#fff' : 'var(--text-secondary)' }}>
                    <Icon size={12} /> {label}
                  </button>
                ))}
              </div>
              {scheduleOn && (
                <div className="mt-2">
                  <input type="datetime-local" className="input-base w-full" value={scheduleAt} min={localInput(new Date())} onChange={(e) => setScheduleAt(e.target.value)} />
                  <p className="text-[10px] mt-1" style={{ color: 'var(--text-muted)' }}>
                    A essa hora o CRM envia o ficheiro e a mensagem, fecha a tarefa e cria o follow-up, mesmo com o computador desligado. Recebes uma notificação quando for enviado.
                  </p>
                </div>
              )}
              {onPayment && (
                <div className="mt-2 space-y-1">
                  <label className="text-[11px] flex items-center gap-2 flex-wrap" style={{ color: 'var(--text-secondary)' }}>
                    Envia quando o estudante pagar pelo menos
                    <input className="input-base" style={{ width: 110, padding: '3px 8px' }} inputMode="decimal" value={paymentStep} onChange={(e) => setPaymentStep(e.target.value)} /> MT
                  </label>
                  <p className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    O CRM guarda quanto {contactName} já pagou (Finanças › parcelas). Quando o valor pago subir este valor ou mais, envia sozinho o trabalho e a mensagem, fecha a tarefa e cria o follow-up, mesmo que estejas indisponível. O contacto tem de estar ligado ao estudante nas Finanças.
                  </p>
                </div>
              )}
            </div>
          )}

          {mode === 'deliver' && scheduled.length > 0 && (
            <div className="rounded p-2 space-y-1" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
              <p className="text-[10px] uppercase font-semibold" style={{ color: 'var(--text-muted)' }}>Envios agendados para {contactName}</p>
              {scheduled.map((x) => (
                <div key={x.id} className="flex items-start gap-2 text-xs">
                  {x.status === 'FAILED' ? <AlertTriangle size={12} style={{ color: '#DC2626', marginTop: 2 }} /> : <Clock size={12} style={{ color: 'var(--primary)', marginTop: 2 }} />}
                  <div className="flex-1 min-w-0">
                    <div style={{ color: 'var(--text-primary)' }}>
                      <b>{x.trigger === 'payment' && (!x.runAt || x.status === 'PENDING') ? `Quando pagar ${mzn(x.paymentStep || 0)}` : x.runAt ? fmtWhen(x.runAt) : '—'}</b> · {x.payload?.subject || 'Entrega'}{x.payload?.attachmentName ? ` · ${x.payload.attachmentName}` : ''}
                    </div>
                    {x.trigger === 'payment' && x.status === 'PENDING' && x.student && (
                      <div style={{ color: 'var(--text-muted)' }}>{x.student.code} · pago desde que se agendou: {mzn(x.student.paidSince)} de {mzn(x.paymentStep || 0)}</div>
                    )}
                    {x.status === 'FAILED' && <div style={{ color: '#DC2626' }}>Falhou: {x.error}</div>}
                    {x.status === 'RUNNING' && <div style={{ color: 'var(--text-muted)' }}>A enviar...</div>}
                  </div>
                  {x.status === 'PENDING' && !(x.trigger === 'payment' && x.runAt) && (
                    editingId === x.id
                      ? <span className="whitespace-nowrap font-semibold" style={{ color: 'var(--primary)' }}>A editar</span>
                      : <button className="underline" style={{ color: 'var(--primary)' }} onClick={() => startEdit(x)}>Editar</button>
                  )}
                  {x.status === 'PENDING' && editingId !== x.id && <button className="underline" style={{ color: '#DC2626' }} onClick={() => cancelScheduled(x.id)}>Cancelar</button>}
                  {x.status === 'FAILED' && <button className="underline whitespace-nowrap" style={{ color: 'var(--primary)' }} disabled={retrying === x.id} onClick={() => retryScheduled(x.id)}>{retrying === x.id ? 'A enviar...' : 'Enviar de novo'}</button>}
                </div>
              ))}
            </div>
          )}

          {/* Preview */}
          {preview ? (
            <div className="rounded-lg p-3" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
              <div className="flex items-center gap-2 mb-1.5">
                <p className="text-[10px] uppercase font-semibold flex-1" style={{ color: 'var(--text-muted)' }}>Mensagem a enviar{ownMsg !== null ? ' (a tua)' : ''}</p>
                {ownMsg === null
                  ? <button className="text-[11px] underline" style={{ color: 'var(--primary)' }} onClick={() => setOwnMsg(preview.message)}>Escrever a minha mensagem</button>
                  : <button className="text-[11px] underline" style={{ color: 'var(--text-muted)' }} onClick={() => setOwnMsg(null)}>Usar a mensagem padrão</button>}
              </div>
              {ownMsg === null ? (
                <p className="text-sm whitespace-pre-wrap" style={{ color: 'var(--text-primary)' }}>{preview.message}</p>
              ) : (
                <>
                  <textarea className="input-base w-full text-sm" rows={6} maxLength={4000} value={ownMsg} onChange={(e) => setOwnMsg(e.target.value)} aria-label="A tua mensagem" autoFocus
                    onFocus={(e) => { const n = e.currentTarget.value.length; e.currentTarget.setSelectionRange(n, n); }} />
                  {!ownMsg.trim() && <p className="text-[10px] mt-0.5" style={{ color: '#92400E' }}>Vazia: segue a mensagem padrão.</p>}
                </>
              )}
              <p className="text-[10px] uppercase font-semibold mt-3 mb-1" style={{ color: 'var(--text-muted)' }}>Tarefa</p>
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                {mode === 'announce'
                  ? `Cria "${preview.taskTitle}" com prazo ${dueDate}`
                  : `${taskToClose ? 'Fecha a tarefa escolhida e cria ' : 'Cria '}"${preview.taskTitle}" com prazo em ${config?.followupDays || 3} dias`}
              </p>
            </div>
          ) : (
            <div className="rounded-lg p-3 text-xs" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
              Escreve o assunto para ver a pré-visualização.
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t flex gap-2" style={{ borderColor: 'var(--border)' }}>
          <button onClick={editingId ? cancelEdit : onClose} className="btn flex-1" style={{ background: 'var(--surface-3)', color: 'var(--text-primary)' }}>
            {editingId ? 'Não editar' : 'Cancelar'}
          </button>
          <button onClick={send} disabled={sending || (needStudent && !linked?.length)} className="btn btn-primary flex-1 flex items-center justify-center gap-1.5"
            title={needStudent && !linked?.length ? 'Liga primeiro o contacto a um estudante' : undefined}>
            {sending ? <Loader2 size={14} className="animate-spin" /> : onPayment ? <Banknote size={14} /> : scheduling ? <Clock size={14} /> : <Send size={14} />}
            {sending ? (editingId ? 'A guardar...' : 'A enviar...') : editingId ? 'Guardar alterações' : onPayment ? 'Enviar quando pagar' : scheduling ? 'Agendar envio' : 'Enviar e criar tarefa'}
          </button>
        </div>
      </div>
    </div>
    </>
  );
}
