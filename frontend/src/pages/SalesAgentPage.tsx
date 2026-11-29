import { useEffect, useState } from 'react';
import { Sparkles, Loader2, Save, RefreshCw, BookOpen, Building2, MessageSquare, Brain, ChevronRight, GraduationCap, PenLine, Gift, Power, Zap, Eye, AlertTriangle, Trash2 } from 'lucide-react';
import api from '../lib/api';
import toast from 'react-hot-toast';
import AiCoachingPanel from '../components/AiCoachingPanel';
import AiUsageBars from '../components/AiUsageBars';
import { useAuthStore } from '../store';
import LeizyKnowledgePanel from '../components/LeizyKnowledgePanel';
import LeizProTextsPanel, { type LeizProTextItem } from '../components/LeizProTextsPanel';
import LeizProReferralsPanel from '../components/LeizProReferralsPanel';
import { useIsLegacy } from '../lib/useUiMode';

type SectorKey = 'imobiliaria' | 'clinica' | 'escola' | 'consultoria' | 'outro';

interface AgentConfig {
  sector: SectorKey;
  aiAgentName: string | null;
  aiAgentRole: string | null;
  aiBrandVoice: string | null;
  aiAgentInstructions: string | null;
  aiLearnedMemory: string | null;
}

interface SectorInfo {
  key: SectorKey;
  label: string;
  objections: number;
  discoveryQuestions: number;
  closingTactics: number;
}

interface Principle {
  key: string;
  book: string;
  author: string;
  title: string;
  summary: string;
}

interface KnowledgePreview {
  sector: { key: SectorKey; label: string };
  activePrinciples: Principle[];
  sourceBooks: { book: string; author: string }[];
  systemPrompt: string;
  stats: { principlesAvailable: number; principlesActive: number; sectorsAvailable: number };
}

type Tab = 'persona' | 'sector' | 'instructions' | 'knowledge' | 'coach' | 'memory' | 'leizpro' | 'convites';

export default function SalesAgentPage() {
  const [tab, setTab] = useState<Tab>('persona');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<AgentConfig | null>(null);
  const [sectors, setSectors] = useState<SectorInfo[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgePreview | null>(null);
  const [showSystemPrompt, setShowSystemPrompt] = useState(false);
  // Runtime config: activada + modo de operacao. Mostrado sempre no topo.
  const [aiSalesEnabled, setAiSalesEnabled] = useState<boolean>(false);
  const [aiSalesMode, setAiSalesMode] = useState<'supervised' | 'auto'>('supervised');
  const [savingRuntime, setSavingRuntime] = useState<null | 'toggle' | 'mode'>(null);
  // Contacto humano para handoff (obrigatorio para activar modo auto).
  const [handoffName, setHandoffName] = useState('');
  const [handoffPhone, setHandoffPhone] = useState('');
  // Modal que aparece ao clicar em Autonomo pela 1a vez sem contacto configurado.
  const [showHandoffModal, setShowHandoffModal] = useState(false);
  // true = so mudar o contacto de avisos (sem activar o modo Autonomo)
  const [handoffEditOnly, setHandoffEditOnly] = useState(false);
  const [testingAlert, setTestingAlert] = useState(false);
  const [savingHandoff, setSavingHandoff] = useState(false);
  // Leiz Pro (Zona Nerd): textos da Sherone editaveis. So aparece se estiver activa.
  const [leizProItems, setLeizProItems] = useState<LeizProTextItem[] | null>(null);
  const workspace = useAuthStore((s) => s.workspace) as any;
  // Limpeza geral das sugestoes por decidir.
  const [pending, setPending] = useState<{ count: number; conversations: number } | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const loadPending = () => { api.get('/sales-agent/suggestions/pending-count').then(({ data }) => setPending(data)).catch(() => {}); };
  useEffect(() => { loadPending(); }, []);
  const cleanPending = async () => {
    if (!pending?.count) return;
    if (!window.confirm(`Descartar as ${pending.count} sugestões da Leizy por decidir (em ${pending.conversations} conversas)? Nada é enviado aos contactos. Depois, em cada conversa, podes pedir uma nova em "Sugerir resposta".`)) return;
    setCleaning(true);
    try {
      const { data } = await api.post('/sales-agent/suggestions/discard-pending', {});
      toast.success(`${data.discarded} sugestões descartadas`);
      loadPending();
    } catch (e: any) {
      toast.error(e.response?.data?.message || 'Não foi possível limpar');
    } finally { setCleaning(false); }
  };
  const isClinic = workspace?.sector === 'clinica';
  const isLegacy = useIsLegacy();

  const load = async () => {
    setLoading(true);
    try {
      const [{ data: cfg }, { data: secs }, { data: kn }, { data: rc }] = await Promise.all([
        api.get('/sales-agent/config'),
        api.get('/sales-agent/sectors'),
        api.get('/sales-agent/knowledge'),
        api.get('/sales-agent/runtime-config'),
      ]);
      setConfig(cfg);
      setSectors(secs);
      setKnowledge(kn);
      setAiSalesEnabled(!!rc.aiSalesEnabled);
      setAiSalesMode(rc.aiSalesMode === 'auto' ? 'auto' : 'supervised');
      setHandoffName(rc.aiHandoffContactName || '');
      setHandoffPhone(rc.aiHandoffContactPhone || '');
    } catch {
      toast.error('Erro ao carregar configuração da Leizy');
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);
  useEffect(() => {
    api.get('/sales-agent/leizpro/texts')
      .then(({ data }) => { if (data?.enabled) setLeizProItems(data.items); })
      .catch(() => {});
  }, []);

  // Save inline do toggle activada. Optimista: actualiza UI e reverte em erro.
  const toggleEnabled = async (next: boolean) => {
    setSavingRuntime('toggle');
    const prev = aiSalesEnabled;
    setAiSalesEnabled(next);
    try {
      await api.patch('/sales-agent/config', { aiSalesEnabled: next });
      toast.success(next ? 'Leizy activada em todas as conversas' : 'Leizy desactivada (só actua onde ligares manualmente)');
    } catch (e: any) {
      setAiSalesEnabled(prev);
      toast.error(e.response?.data?.message || 'Erro ao actualizar');
    } finally { setSavingRuntime(null); }
  };

  // Save inline do modo. Confirmacao humana antes de passar para autonomo.
  // Se nao ha contacto humano de handoff configurado, abre modal para o pedir
  // (backend rejeita mudar para auto sem esses campos preenchidos).
  const changeMode = async (next: 'supervised' | 'auto') => {
    if (next === aiSalesMode) return;
    if (next === 'auto') {
      const hasContact = handoffName.trim() && handoffPhone.trim();
      if (!hasContact) {
        setHandoffEditOnly(false);
        setShowHandoffModal(true);
        return;
      }
      if (!window.confirm('Passar a modo Autónomo? A Leizy vai enviar mensagens e criar marcações/tarefas SEM aprovação humana. Só usa quando já tiveres confiança nas respostas dela.')) {
        return;
      }
    }
    setSavingRuntime('mode');
    const prev = aiSalesMode;
    setAiSalesMode(next);
    try {
      await api.patch('/sales-agent/config', { aiSalesMode: next });
      toast.success(next === 'auto' ? 'Modo Autónomo activo' : 'Modo Supervisionado activo');
    } catch (e: any) {
      setAiSalesMode(prev);
      toast.error(e.response?.data?.message || 'Erro ao actualizar');
    } finally { setSavingRuntime(null); }
  };

  // Guardar contacto de handoff + activar modo auto no mesmo pedido.
  const saveHandoffAndGoAuto = async () => {
    const n = handoffName.trim();
    const p = handoffPhone.trim();
    if (!n || !p) { toast.error('Preenche nome e número'); return; }
    setSavingHandoff(true);
    try {
      await api.patch('/sales-agent/config', {
        aiHandoffContactName: n,
        aiHandoffContactPhone: p,
        ...(handoffEditOnly ? {} : { aiSalesMode: 'auto' }),
      });
      setShowHandoffModal(false);
      if (handoffEditOnly) {
        toast.success('Os avisos passam a ir para ' + n);
      } else {
        setAiSalesMode('auto');
        toast.success('Modo Autónomo activo. Handoffs serão notificados a ' + n);
      }
    } catch (e: any) {
      toast.error(e.response?.data?.message || 'Erro ao guardar');
    } finally { setSavingHandoff(false); }
  };

  const update = (patch: Partial<AgentConfig>) => {
    if (!config) return;
    setConfig({ ...config, ...patch });
  };

  const save = async () => {
    if (!config) return;
    setSaving(true);
    try {
      const { data } = await api.patch('/sales-agent/config', {
        sector: config.sector,
        aiAgentName: config.aiAgentName,
        aiAgentRole: config.aiAgentRole,
        aiBrandVoice: config.aiBrandVoice,
        aiAgentInstructions: config.aiAgentInstructions,
      });
      setConfig(data);
      toast.success('Configuração guardada');
      // Recarregar preview com a nova config
      const { data: kn } = await api.get('/sales-agent/knowledge');
      setKnowledge(kn);
    } catch (e: any) {
      toast.error(e.response?.data?.message || 'Erro ao guardar');
    } finally { setSaving(false); }
  };

  if (loading || !config) {
    return (
      <div className="p-10 flex justify-center">
        <Loader2 className="animate-spin" style={{ color: 'var(--text-muted)' }} />
      </div>
    );
  }

  return (
    <div className="p-6">
      <div className="flex items-start justify-between mb-5 flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)', fontFamily: 'Fraunces, serif' }}>
            <Sparkles size={22} style={{ color: 'var(--primary)' }} /> Leizy
          </h1>
          <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
            A assistente inteligente do Klaru. Compreende cada conversa, aprende com o teu tom e ajuda a equipa a comunicar melhor com pacientes. Configura a personalidade, o contexto em que opera, instruções específicas e vê a memória que ela vai construindo com o tempo.
          </p>
        </div>
        <button className="btn btn-primary flex items-center gap-2" onClick={save} disabled={saving}>
          {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
          Guardar alterações
        </button>
      </div>

      <AiUsageBars />

      {/* Operação: sempre visível no topo. Toggle activar + modo. */}
      <div className="card p-4 mb-5 flex flex-wrap items-center gap-4" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-2">
          <Power size={16} style={{ color: aiSalesEnabled ? 'var(--primary)' : 'var(--text-muted)' }} />
          <label className="flex items-center gap-2 text-sm font-medium cursor-pointer select-none">
            <input
              type="checkbox"
              checked={aiSalesEnabled}
              disabled={savingRuntime === 'toggle'}
              onChange={(e) => toggleEnabled(e.target.checked)}
            />
            <span>Activar em todas as conversas</span>
            {savingRuntime === 'toggle' && <Loader2 size={12} className="animate-spin" />}
          </label>
        </div>

        <div className="h-6 w-px" style={{ background: 'var(--border)' }} />

        <div className="flex items-center gap-2">
          <span className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Modo:</span>
          <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--border)' }}>
            <button
              onClick={() => changeMode('supervised')}
              disabled={savingRuntime === 'mode'}
              className="px-3 py-1.5 text-xs font-medium flex items-center gap-1.5 transition-colors"
              style={{
                background: aiSalesMode === 'supervised' ? 'var(--primary)' : 'transparent',
                color: aiSalesMode === 'supervised' ? '#fff' : 'var(--text-secondary)',
              }}
              title="Cada sugestão espera aprovação humana antes de ser enviada"
            >
              <Eye size={12} /> Supervisionado
            </button>
            <button
              onClick={() => changeMode('auto')}
              disabled={savingRuntime === 'mode'}
              className="px-3 py-1.5 text-xs font-medium flex items-center gap-1.5 transition-colors"
              style={{
                background: aiSalesMode === 'auto' ? '#B45309' : 'transparent',
                color: aiSalesMode === 'auto' ? '#fff' : 'var(--text-secondary)',
              }}
              title="A Leizy envia mensagens e cria marcações/tarefas sem aprovação humana"
            >
              <Zap size={12} /> Autónomo
            </button>
          </div>
          {savingRuntime === 'mode' && <Loader2 size={12} className="animate-spin" style={{ color: 'var(--text-muted)' }} />}
        </div>

        {aiSalesMode === 'auto' && (
          <div className="flex items-center gap-1.5 text-xs" style={{ color: '#B45309' }}>
            <AlertTriangle size={13} />
            <span>A Leizy envia e agenda sem aprovação. Confirma que estás confiante.</span>
          </div>
        )}
        {!aiSalesEnabled && (
          <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            <span>Só actua nas conversas onde a ligares manualmente no menu do Inbox.</span>
          </div>
        )}
        <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
          <span>
            Avisos para: {handoffName.trim() || handoffPhone.trim()
              ? <b style={{ color: 'var(--text-secondary)' }}>{handoffName.trim() || 'sem nome'}{handoffPhone.trim() ? ` · ${handoffPhone.trim()}` : ''}</b>
              : <b style={{ color: '#B45309' }}>ninguém definido</b>}
          </span>
          <button className="underline" style={{ color: 'var(--primary)' }} onClick={() => { setHandoffEditOnly(true); setShowHandoffModal(true); }}>
            Alterar
          </button>
        </div>
        {pending && (
          <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            <span>Sugestões por decidir: <b style={{ color: 'var(--text-secondary)' }}>{pending.count}</b>{pending.count ? ` em ${pending.conversations} conversas` : ''}</span>
            {pending.count > 0 && (
              <button className="btn btn-outline flex items-center gap-1" style={{ fontSize: 12, padding: '2px 8px' }} onClick={cleanPending} disabled={cleaning}
                title="Descarta todas as sugestões por decidir, sem enviar nada">
                {cleaning ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />} Limpar todas
              </button>
            )}
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className="flex gap-1 mb-5 border-b overflow-x-auto" style={{ borderColor: 'var(--border)' }}>
        {(([
          { id: 'persona', label: 'Persona', icon: Sparkles },
          // Tab "Sector" so em modo legacy: em clinicas o preset ja fixou.
          isLegacy && { id: 'sector' as Tab, label: 'Sector', icon: Building2 },
          { id: 'instructions', label: 'Instruções', icon: MessageSquare },
          { id: 'knowledge', label: 'Conhecimento', icon: BookOpen },
          { id: 'coach', label: 'Treinar Leizy', icon: GraduationCap },
          { id: 'memory', label: 'Memória aprendida', icon: Brain },
          leizProItems && { id: 'leizpro' as Tab, label: 'Textos da Sherone', icon: PenLine },
          leizProItems && { id: 'convites' as Tab, label: 'Convites', icon: Gift },
        ].filter(Boolean)) as { id: Tab; label: string; icon: any }[]).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className="px-3 py-2 text-sm font-medium whitespace-nowrap flex items-center gap-1.5"
            style={{
              color: tab === id ? 'var(--primary)' : 'var(--text-muted)',
              borderBottom: `2px solid ${tab === id ? 'var(--primary)' : 'transparent'}`,
              marginBottom: -1,
            }}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
      </div>

      {tab === 'leizpro' && leizProItems ? (
        <LeizProTextsPanel items={leizProItems} onSaved={setLeizProItems} />
      ) : tab === 'convites' && leizProItems ? (
        <LeizProReferralsPanel />
      ) : tab === 'coach' ? (
        <AiCoachingPanel />
      ) : tab === 'knowledge' ? (
        <div className="max-w-3xl"><LeizyKnowledgePanel /></div>
      ) : (
      <div>
        <div className="space-y-5 max-w-3xl">
          {tab === 'persona' && (
            <div className="card p-5">
              <h2 className="text-base font-bold mb-1" style={{ color: 'var(--text-primary)' }}>Quem é a Leizy</h2>
              <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
                Dá-lhe nome e papel. Em conversas, ela apresenta-se desta forma quando faz sentido. Recomendado: recepcionista virtual, assistente de agendamento, apoio ao paciente.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Nome</label>
                  <input
                    className="input-base w-full mt-1"
                    placeholder="Ex: Sandra, Klaru, António"
                    value={config.aiAgentName || ''}
                    onChange={(e) => update({ aiAgentName: e.target.value })}
                    maxLength={60}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Papel</label>
                  <input
                    className="input-base w-full mt-1"
                    placeholder="Ex: recepcionista virtual, assistente de agendamento, apoio ao paciente"
                    value={config.aiAgentRole || ''}
                    onChange={(e) => update({ aiAgentRole: e.target.value })}
                    maxLength={60}
                  />
                </div>
              </div>

              <div className="mt-4">
                <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Voz da marca e tom</label>
                <textarea
                  className="input-base w-full mt-1"
                  rows={4}
                  placeholder="Descreve em poucas linhas o tom: caloroso, directo, profissional, informal, etc. Ex: Trato sempre o cliente por você. Uso linguagem simples e clara. Evito jargão técnico."
                  value={config.aiBrandVoice || ''}
                  onChange={(e) => update({ aiBrandVoice: e.target.value })}
                  maxLength={2000}
                />
                <p className="text-[11px] mt-1" style={{ color: 'var(--text-muted)' }}>Aplica-se também ao Copilot e à sugestão de resposta.</p>
              </div>
            </div>
          )}

          {tab === 'sector' && (
            <div className="card p-5">
              <h2 className="text-base font-bold mb-1" style={{ color: 'var(--text-primary)' }}>Sector de actividade</h2>
              <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
                O sector escolhido determina vocabulário, tom e conhecimento contextual que a Leizy usa nas respostas. Para clínicas, ela reencaminha automaticamente sintomas ou pedidos de diagnóstico à equipa clínica.
              </p>
              <div className="space-y-2">
                {sectors.map((s) => {
                  const selected = config.sector === s.key;
                  return (
                    <button
                      key={s.key}
                      onClick={() => update({ sector: s.key })}
                      className="w-full text-left rounded-lg p-3 flex items-center gap-3 transition-colors"
                      style={{
                        background: selected ? 'var(--primary-light)' : 'var(--surface)',
                        border: `2px solid ${selected ? 'var(--primary)' : 'var(--border)'}`,
                      }}
                    >
                      <Building2 size={18} style={{ color: selected ? 'var(--primary)' : 'var(--text-muted)' }} />
                      <div className="flex-1">
                        <p className="font-medium" style={{ color: 'var(--text-primary)' }}>{s.label}</p>
                        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          {s.objections} objecções, {s.discoveryQuestions} perguntas, {s.closingTactics} tácticas de fecho
                        </p>
                      </div>
                      {selected && <ChevronRight size={16} style={{ color: 'var(--primary)' }} />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'instructions' && (
            <div className="card p-5">
              <h2 className="text-base font-bold mb-1" style={{ color: 'var(--text-primary)' }}>Instruções específicas</h2>
              <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
                Escreve aqui regras que a Leizy deve cumprir sempre. Tudo o que estiver aqui é injectado no prompt e tem prioridade alta.
                A Leizy tem acesso ao <b>histórico</b> das últimas 30 mensagens, às <b>notas internas</b> da equipa, aos <b>ficheiros</b> anexados, e ao <b>estado</b> do paciente. Podes escrever regras condicionais.
              </p>
              <textarea
                className="input-base w-full"
                rows={12}
                placeholder={`Ex:\n- Nunca dês diagnóstico. Se o paciente descrever sintomas, responde com empatia e reencaminha "vou passar a sua mensagem à equipa clínica".\n- Se o paciente pedir marcação, verifica disponibilidade e propõe 2 horários.\n- Se o paciente perguntar preço, envia a tabela geral e sugere avaliação para orçamento personalizado.\n- Confirmações de consulta: sempre com data, hora e endereço.\n- Nunca escrevas em tom informal com pacientes idosos; usa "você".`}
                value={config.aiAgentInstructions || ''}
                onChange={(e) => update({ aiAgentInstructions: e.target.value })}
                maxLength={8000}
              />
              <p className="text-[11px] mt-1" style={{ color: 'var(--text-muted)' }}>
                {(config.aiAgentInstructions || '').length} / 8000 caracteres
              </p>
            </div>
          )}

          {tab === 'memory' && (
            <div className="card p-5">
              <h2 className="text-base font-bold mb-1" style={{ color: 'var(--text-primary)' }}>Memória aprendida</h2>
              <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
                Aqui aparecem padrões que a Leizy aprendeu sozinha a partir das tuas correcções e das conversas bem sucedidas. Este texto é gerado pelo job nocturno.
              </p>
              {config.aiLearnedMemory ? (
                <div className="rounded-lg p-4 text-sm whitespace-pre-wrap" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--text-primary)' }}>
                  {config.aiLearnedMemory}
                </div>
              ) : (
                <div className="rounded-lg p-6 text-center" style={{ background: 'var(--surface-2)', border: '1px dashed var(--border)' }}>
                  <Brain size={28} className="mx-auto mb-2" style={{ color: 'var(--text-muted)' }} />
                  <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Ainda sem memória aprendida.</p>
                  <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>Vai aparecer depois das primeiras conversas em modo Supervisionado.</p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Painel lateral 'Conhecimento activo' / 'Bibliotecas' removido do
            produto. Eram referencias de vendas (Cialdini, Voss, Rackham) que
            nao pertencem a UI de uma assistente de clinica. A Leizy continua
            a receber esses principios internamente no prompt do sistema. */}
      </div>
      )}

      {showHandoffModal && (
        <div className="fixed inset-0 flex items-center justify-center z-50 p-4" style={{ background: 'rgba(0,0,0,0.5)' }} onClick={() => !savingHandoff && setShowHandoffModal(false)}>
          <div className="card p-5 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle size={20} style={{ color: '#B45309' }} />
              <h3 className="text-base font-bold" style={{ color: 'var(--text-primary)' }}>{handoffEditOnly ? 'Quem recebe os avisos da Leizy' : 'Antes de activar o modo Autónomo'}</h3>
            </div>
            <p className="text-sm mb-3" style={{ color: 'var(--text-secondary)' }}>
              {handoffEditOnly ? 'Quando a Leizy passa uma conversa para a equipa (não percebeu, áudio, pagamento...), envia um aviso por WhatsApp para este número.' : <>Em Autónomo a Leizy responde sozinha e cria marcações sem aprovação. Precisamos de saber a quem passar o assunto quando ela decidir escalar (emergência clínica, reclamação, pergunta fora do domínio dela).</>}
            </p>
            <div className="space-y-3">
              <div>
                <label className="text-xs font-medium block mb-1" style={{ color: 'var(--text-secondary)' }}>Nome do responsável *</label>
                <input value={handoffName} onChange={(e) => setHandoffName(e.target.value)} placeholder="Ex: Dra. Ana, Recepção Central" maxLength={100} className="input-base w-full text-sm" />
              </div>
              <div>
                <label className="text-xs font-medium block mb-1" style={{ color: 'var(--text-secondary)' }}>Número (WhatsApp/telefone) *</label>
                <div className="flex gap-2">
                  <input value={handoffPhone} onChange={(e) => setHandoffPhone(e.target.value)} placeholder="Ex: +258 84 000 0000" maxLength={30} className="input-base w-full text-sm" />
                  <button
                    type="button"
                    disabled={testingAlert || !handoffPhone.trim()}
                    className="btn text-xs px-3 whitespace-nowrap"
                    style={{ background: 'var(--surface-3)', color: 'var(--text-primary)' }}
                    onClick={async () => {
                      setTestingAlert(true);
                      try {
                        const { data } = await api.post('/sales-agent/handoff-test', { phone: handoffPhone.trim() });
                        if (data.ok) toast.success('Mensagem de teste enviada. Confirma no WhatsApp desse número.');
                        else toast.error(data.reason || 'O envio falhou');
                      } catch (e: any) {
                        toast.error(e.response?.data?.message || 'O envio falhou');
                      } finally { setTestingAlert(false); }
                    }}
                  >
                    {testingAlert ? <Loader2 size={13} className="animate-spin" /> : 'Enviar teste'}
                  </button>
                </div>
                <p className="text-[11px] mt-1" style={{ color: 'var(--text-muted)' }}>Este número não é mostrado ao estudante. Recebe por WhatsApp os avisos da Leizy (conversa passada para a equipa, follow-up que não foi possível fazer, pagamentos). Usa "Enviar teste" para confirmar que chegam. Escreve com o indicativo 258.</p>
              </div>
            </div>
            <div className="flex gap-2 mt-4">
              <button onClick={() => setShowHandoffModal(false)} disabled={savingHandoff} className="btn flex-1 py-2" style={{ background: 'var(--surface-3)', color: 'var(--text-primary)' }}>
                Cancelar
              </button>
              <button onClick={saveHandoffAndGoAuto} disabled={savingHandoff} className="btn btn-primary flex-1 py-2">
                {savingHandoff ? <Loader2 size={14} className="animate-spin" /> : handoffEditOnly ? 'Guardar' : 'Guardar e activar Autónomo'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
