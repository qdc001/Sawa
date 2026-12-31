// Leiz Pro: segue o Guia de Atendimento da Zona Nerd (v26) passo a passo.
//
// A Leiz Pro usa um modelo local (Ollama) so para PERCEBER a mensagem; o texto
// enviado e sempre o do guia, preenchido pelo codigo. Nada sai do servidor e
// nao ha precos ou promessas inventadas. Apresenta-se como "Sherone".
//
// Fluxo v26: diagnostico curto (nome, universidade, curso), conexao, vacinas do
// online e do compromisso, PDF dos pacotes (1.5.3), ajudar a criar a conta
// (1.5.4), conta criada (1.5.5: capitulo 1 + convites + proximo contacto) e,
// quando o estudante escolhe um pacote, os canais de pagamento (3.2). Quem
// paga pelo WhatsApp e validado pela equipa (a Leiz Pro avisa-a).
//
// O PDF dos pacotes vem do catalogo do Klaru: um Produto activo cujo nome tem
// "pacote" (ex.: "Pacotes Zona Nerd") com o PDF anexado. Sem esse produto, os
// pacotes vao em texto.
//
// Activa so nos workspaces cujo dono tem um email em LEIZPRO_OWNER_EMAILS
// (por defeito znerd@gmail.com). Estado por contacto: em actionPayload.leizpro
// da ultima sugestao da Leiz Pro que nao foi descartada.

import prisma from '../prisma';
import {
  T, PDF_MARK, SPLIT_MARK, SUPER_NERD_PRICES, EXTRA_SUBJECT_PRICE, PACKAGES, AVAILABLE_SUBJECTS, IN_PRODUCTION_SUBJECTS, type TemplateKey,
} from './guide';
import { loadTexts, type Texts } from './texts';
import { subjectListOnly, findSubjects, NOT_YES, isShortOk, ruleIntent } from './understand';
import { understand, norm, LEIZPRO_MODEL, presentIn, validName, titleCase, findUniversity as findUniversityIn, type Understanding, type Intent, type Slot as AskSlot } from './understand';
import { askVertex, vertexEnabled, vertexModel } from './vertex';
import { examSubjects, examOptions, findCourseIn } from './courses';
import { syncStage } from './pipeline';
import { CODE_MARK, LINK_MARK, handleInboundReferral, fillReferralMarks } from './referral';
import { proposeSlots, decisionSlot, parseTimeChoice, slotLabel, type Slot } from './schedule';
import { payDayAt } from './fuTiming';
import { type Access, type AccessKey, daysLeft, whenEnds } from './access';

// Textos em uso nesta volta (guia + edicoes do painel). Definido em runTurn
// antes de decide(), que e sincrono, por isso nao ha mistura entre conversas.
let CUR: Texts = T;

// Igual a AI_RESET_MARKER do aiSalesAgent (copiado para evitar import circular).
const AI_RESET_MARKER = '__AI_CONTEXT_RESET__';

export type Step =
  | 'start' | 'diagnosis' | 'connection' | 'ask_online' | 'ask_commitment'
  | 'pdf_sent'        // recebeu os pacotes (ou a amostra, se hesitou)
  | 'account_help'    // a criar a conta por mensagem (1.5.4)
  | 'followup'        // conta criada, a experimentar o capitulo 1
  | 'sn_choice'       // a escolher disciplinas/duracao do modo Super Nerd
  | 'sn_activate'     // "queres que te explique como activar?"
  | 'paying'          // recebeu os canais de pagamento
  | 'ambassador'      // sem dinheiro: Premio Embaixador ("consegues fazer isso?")
  | 'active'          // acesso activo (boas-vindas da equipa): meio do acesso e renovacao
  | 'handoff';

export type LeizProState = {
  step: Step;
  name: string | null;
  university: string | null;
  course: string | null;
  difficulty: string | null;     // o que contou no Passo 1.4
  hardSubject: string | null;
  examSubjects: string[] | null; // disciplinas do exame que o estudante disse    // disciplina em que tem mais dificuldade (para o capitulo 1)
  offered: Slot[] | null;        // hora proposta para o proximo contacto
  snCount: number | null;
  snMonths: 1 | 2 | null;
  snReturn: Step | null;
  snReturnQ: TemplateKey | null;
  pkg: string | null;            // pacote escolhido (ex.: "Pacote D")
  // Regua de follow-up (Fluxo 6): dia combinado e quantos contactos ja foram.
  regua: { startAt: string; sent: number } | null;
  // Follow-up de pagamento: quando sai (1 dia depois dos canais) e se ja saiu.
  payFollow: { at: string; sent: boolean; skip?: boolean; day?: string } | null; // day: dia que disse que paga (1.o follow-up nesse dia, guia v32)
  paidOnce: boolean;
  // Follow-ups por etapa (guia v31): etapa e quantos ja foram (4 = reactivacao feita).
  fu: { stage: FuStage; n: number } | null;
  // Dia combinado pela equipa numa mensagem dela ("ficamos com quarta"): o 1.o
  // follow-up da etapa sai nesse dia, em vez do compasso dos tiques.
  fuAt?: string | null;
  // Codigo de convite do Premio Super Nerd por mensagem (ZN001...), se ja recebeu.
  refCode?: string | null;
  // Acesso activo (guia v34): datas lidas das boas-vindas da equipa.
  access: Access | null;
  lastKey: TemplateKey | null;
  lastQuestion: TemplateKey | null;
  retries: number;
};

export const INITIAL_STATE: LeizProState = {
  step: 'start', name: null, university: null, course: null, difficulty: null, hardSubject: null, examSubjects: null, offered: null,
  snCount: null, snMonths: null, snReturn: null, snReturnQ: null, pkg: null, regua: null, payFollow: null, paidOnce: false, fu: null, access: null,
  lastKey: null, lastQuestion: null, retries: 0,
};

// Mensagens que respondem a algo e nao avancam o fluxo.
const OBJECTION_KEYS: TemplateKey[] = [
  'isFree', 'whyAsk', 'expensive', 'paymentSafe', 'friendReferral', 'coversExam', 'willIPass', 'noUniversity',
  'weakPhone', 'shareAccount', 'payOtherPerson', 'lives', 'accessProblem', 'emailCode', 'forgotPassword',
  'changeSubjects', 'linkProblem', 'presencial', 'howOnline', 'schedule', 'tooBasic', 'nonText',
  'whereOnline', 'installments', 'priceShort', 'studyHours',
];

// ---- Activacao --------------------------------------------------------------
const OWNER_EMAILS = (process.env.LEIZPRO_OWNER_EMAILS || 'znerd@gmail.com')
  .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
let wsCache: { at: number; ids: Set<string> } | null = null;

export async function isLeizProWorkspace(workspaceId: string): Promise<boolean> {
  if (!wsCache || Date.now() - wsCache.at > 5 * 60_000) {
    const users = await prisma.user.findMany({
      where: { email: { in: OWNER_EMAILS, mode: 'insensitive' } },
      select: { workspaceId: true },
    });
    wsCache = { at: Date.now(), ids: new Set(users.map((u) => u.workspaceId).filter(Boolean) as string[]) };
  }
  return wsCache.ids.has(workspaceId);
}

// Todos os workspaces com a Leiz Pro (para tarefas periodicas).
export async function leizProWorkspaceIds(): Promise<string[]> {
  await isLeizProWorkspace('');
  return [...wsCache!.ids];
}

// Mensagem de gatilho do anuncio: "Ola! Vi o anuncio da Zona Nerd e gostaria
// de saber como fazer parte." (aceita pequenas variacoes).
export function isTriggerText(text: string): boolean {
  const t = norm(text);
  return /vi o anuncio/.test(t) || (/zona nerd/.test(t) && /fazer parte/.test(t));
}

// ---- Texto ------------------------------------------------------------------
function firstName(name: string | null): string | null {
  return name ? name.split(/\s+/)[0] : null;
}

function fill(parts: readonly string[], st: LeizProState, vars: Record<string, string> = {}): string[] {
  const nome = firstName(st.name);
  return parts.map((p) => {
    let s = p;
    if (nome) s = s.replace(/\[NOME\]/g, nome);
    // "[NOME], muitos estudantes..." sem nome -> "Muitos estudantes..."
    else s = s.replace(/^\[NOME\],\s*(\S)/, (_m, c: string) => c.toUpperCase()).replace(/,\s*\[NOME\]/g, '').replace(/\s*\[NOME\]/g, '');
    for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(v);
    // "na Instituto Industrial" -> "no Instituto Industrial"
    s = s.replace(/\bna (Instituto|Centro|IFP|IICM|ETP|ISCTEM|ISCAM|ISCISA|ISUTC|ISDB|ISGN|ISCIM|ISEDEF|ISGECOF|instituto|centro)\b/g, 'no $1');
    return s;
  });
}

// Bloqueia mensagens com campos por preencher ("O que NUNCA dizer" do guia).
export function hasPlaceholders(parts: string[]): boolean {
  return parts.some((p) => p.trim() !== PDF_MARK && p.trim() !== SPLIT_MARK && /\[[A-ZÁÉÍÓÚÂÊÔÃÕÇ ]{3,}\]|\{[a-z_0-9]+\}/.test(p));
}

// ---- Decisao ----------------------------------------------------------------
export type Decision = {
  action: 'send_text' | 'send_pdf' | 'handoff' | 'wait';
  parts: string[];
  next: LeizProState;
  reason: string;
  notify?: string;   // avisar a equipa (mesmo enviando uma resposta)
  improvised?: boolean; // texto escrito pelo Gemini (nao e do guia)
};

function vars(st: LeizProState): Record<string, string> {
  return {
    universidade: st.university || '',
    curso: st.course || '',
    opcao1: st.offered?.[0]?.label || '',
    opcao2: st.offered?.[1]?.label || '',
    capitulo1: capitulo1(st),
  };
}

// Frases de compromisso ("darei o meu melhor", "pretendo dar o melhor", "farei de tudo").
// 08/12: "Vou tentar dar o meu melhor", "Com tudo", "Espero!", "Espero que sim" tambem
// (o PDF nao saia e a conversa ia para a equipa).
const COMMIT_RE = /\b((darei|vou dar|quero dar|dou|irei dar|pretendo dar|tenciono dar|vou tentar dar|vou tentar fazer|vou procurar dar) (o )?(meu )?(melhor|maximo)|(farei|vou fazer|irei fazer) de tudo|(muito|bem|totalmente|completamente) comprometid\w*|me comprometo|estou dispost\w*|claro que vou|vou sim|irei sim|darei (o )?(meu )?maximo|vou me (esforcar|dedicar|empenhar)|com tudo|com toda a (forca|garra)|espero que sim|(podes|pode|podem) (confiar|contar comigo)|pode(s)? ter certeza|vou (esforcar-me|dedicar-me|empenhar-me))\b|^espero\W*$/;

// Dia em que o estudante disse que paga, para a resposta: "hoje", "amanhã",
// "na terça-feira", "no sábado", "no dia 15", "no fim do mês"; sem dia, "quando conseguires".
// `followAt` e o 1.o follow-up (payDayAt: dia seguinte ao prometido, as 12h).
export function payPromiseLabel(text: string, followAt: Date | null, now = new Date()): string {
  if (!followAt) return 'quando conseguires';
  if (/\b(fim|final) do mes\b/.test(text)) return 'no fim do mês';
  const loc = (x: Date) => new Date(x.getTime() + 2 * 3600_000);
  const p = loc(new Date(followAt.getTime() - 86_400_000));
  const n = loc(now);
  const diff = Math.round((Date.UTC(p.getUTCFullYear(), p.getUTCMonth(), p.getUTCDate()) - Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())) / 86_400_000);
  if (diff <= 0) return 'hoje';
  if (diff === 1) return 'amanhã';
  if (diff <= 6) return ['no domingo', 'na segunda-feira', 'na terça-feira', 'na quarta-feira', 'na quinta-feira', 'na sexta-feira', 'no sábado'][p.getUTCDay()];
  return `no dia ${p.getUTCDate()}`;
}

function say(key: TemplateKey, st: LeizProState, nextStep: Step, reason: string, extra: Record<string, string> = {}): Decision {
  const advanced = nextStep !== st.step;
  return {
    action: 'send_text',
    parts: fill(CUR[key], st, { ...vars(st), ...extra }),
    next: {
      ...st,
      step: nextStep,
      lastKey: key,
      lastQuestion: OBJECTION_KEYS.includes(key) ? st.lastQuestion : key,
      retries: advanced ? 0 : st.retries,
    },
    reason,
  };
}

function handoff(st: LeizProState, reason: string): Decision {
  return {
    action: 'handoff',
    // So uma nota interna: o estudante nao recebe nada (sem "vou confirmar com a equipa").
    parts: [`Nota interna (não é enviada ao estudante): a Sherone passou a conversa para a equipa porque ${reason}.`],
    next: { ...st, step: 'handoff', retries: 0 },
    reason,
  };
}

function wait(st: LeizProState, reason: string, next?: Partial<LeizProState>): Decision {
  return { action: 'wait', parts: [], next: { ...st, ...(next || {}) }, reason };
}

function lastQuestionText(st: LeizProState): string | null {
  if (!st.lastQuestion) return null;
  const parts = fill(CUR[st.lastQuestion], st, vars(st));
  const last = parts[parts.length - 1] || null;
  // 08/12 (Edimilson): depois de um follow-up / contacto da regua, a pergunta da etapa
  // era a mensagem inteira, colada no fim da resposta ("...nao renova sozinho. Ola,
  // Edimilson! 😊 Ja viste os pacotes?"). Destes, fica so a pergunta, sem cumprimento.
  if (last && /^(fu|regua|reactivation)/.test(st.lastQuestion)) return followupQuestion(last);
  return last;
}

export function followupQuestion(text: string): string | null {
  let s = text.replace(/\s*Sherone, Znerd\.?\s*$/i, '').trim();
  s = s.replace(/^(ol[aá]|oi|bom dia|boa tarde|boa noite)\b[^!?.\n]*[!.]\s*(😊\s*)?/i, '').trim();
  const paras = s.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const q = [...paras].reverse().find((p) => p.includes('?'));
  if (!q) return null;
  // Do paragrafo, so as frases a partir da primeira pergunta ("Lembrei-me de ti. Ja decidiste...?").
  const sentences = q.match(/[^.!?]+[.!?]+(\s*[\u{1F300}-\u{1FAFF}☀-➿]\s*)?/gu) || [q];
  const firstQ = sentences.findIndex((x) => x.includes('?'));
  const out = sentences.slice(Math.max(0, firstQ)).join('').trim();
  return out ? out.charAt(0).toUpperCase() + out.slice(1) : null;
}

// Resposta que a Sherone nao percebe: passa logo a equipa (sem repetir a
// pergunta). Nas conversas reais, repetir "So para eu te orientar bem"
// irritava quem estava a falar de outra coisa.
function repeatOrHandoff(st: LeizProState, why: string): Decision {
  return handoff(st, `nao percebi a resposta: ${why}`);
}

// Junta a uma resposta a pergunta do passo em que o estudante esta.
function withResume(d: Decision, st: LeizProState): Decision {
  const resumable: Step[] = ['diagnosis', 'connection', 'ask_online', 'ask_commitment', 'pdf_sent', 'sn_activate'];
  if (!resumable.includes(st.step)) return d;
  const q = lastQuestionText(st);
  if (q && !d.parts.includes(q)) d.parts = [...d.parts, q];
  return d;
}

// "Hoje nao": o proximo contacto fica para amanha.
function withSlot(st: LeizProState, notToday = false): LeizProState {
  return { ...st, offered: proposeSlots(new Date(), notToday) };
}

// "Vou falar com a minha mana", "tenho de ver com o meu pai", "vou perguntar aos
// meus pais": devolve "a tua mana" / "o teu pai" / "os teus pais" (texto sem acentos).
const FAMILY: Array<[RegExp, string]> = [
  [/\b(pais|encarregados)\b/, 'os teus pais'],
  [/\b(mana|irma)\b/, 'a tua mana'], [/\b(mano|irmao)\b/, 'o teu irmão'],
  [/\b(mae|mamae|mama|mamã)\b/, 'a tua mãe'], [/\b(pai|papai|papa)\b/, 'o teu pai'],
  [/\btia\b/, 'a tua tia'], [/\btio\b/, 'o teu tio'], [/\bavo\b/, 'a tua família'],
  [/\b(encarregad[oa])\b/, 'o teu encarregado'], [/\bfamilia\b/, 'a tua família'],
  [/\b(marido|esposo)\b/, 'o teu marido'], [/\besposa\b/, 'a tua esposa'],
  [/\bnamorad[oa]\b/, 'quem te vai ajudar'], [/\b(madrinha|padrinho|prima|primo)\b/, 'quem te vai ajudar'],
];
export function familyConsult(text: string): string | null {
  const m = text.match(/\b(vou|tenho (de|que)|preciso (de )?|deixa(-me| me)?|primeiro|antes) ?(primeiro )?(falar|conversar|ver|consultar|perguntar|combinar|decidir|pedir)( isso| primeiro)? (com|a|ao|aos|as)\b(.{0,30})/);
  if (!m) return null;
  const who = m[m.length - 1];
  for (const [re, label] of FAMILY) if (re.test(who)) return label;
  return null;
}

// ---- Pacotes e precos ---------------------------------------------------------
function priceFor(count: number, months: 1 | 2): number {
  const base = SUPER_NERD_PRICES[Math.min(count, 2) as 1 | 2][months];
  return base + Math.max(0, count - 2) * EXTRA_SUBJECT_PRICE[months];
}

function packageLabel(count: number, months: 1 | 2): string {
  const letter = count === 1 ? (months === 1 ? 'A' : 'C') : (months === 1 ? 'B' : 'D');
  if (count <= 2) return `Pacote ${letter}`;
  const extra = count - 2;
  return `Pacote ${letter} com mais ${extra} disciplina${extra > 1 ? 's' : ''}`;
}

// Mensagem do PDF (1.5.3): com o PDF se estiver no catalogo, senao em texto.
// Fecha com o dia combinado (amanha as 18h): a regua conta a partir dai.
const isAvailable = (s: string) => (AVAILABLE_SUBJECTS as readonly string[]).includes(s);
// Disciplinas do exame dele (do edital ou das que disse).
function examList(st: LeizProState): string[] {
  return examSubjects(st.university, st.course) || (st.examSubjects?.length ? st.examSubjects : []);
}
// Disciplinas do exame que ja tem conteudo (para o premio do codigo de convite).
export function examSubjectsFor(st: LeizProState): string[] {
  return examList(st).filter((s) => isAvailable(s));
}
// Disciplinas do exame que ainda estao em producao (03/12: Ingles e Frances).
export function missingExamSubjects(st: LeizProState): string[] {
  return examList(st).filter((s) => !isAvailable(s));
}

function capitulo1(st: LeizProState): string {
  if (st.hardSubject && isAvailable(st.hardSubject)) return `o capítulo 1 de ${st.hardSubject}`;
  const exam = examList(st).filter(isAvailable);
  if (exam.length) return `o capítulo 1 de ${joinOr(exam)}`;
  return 'o capítulo 1 da disciplina em que tens mais dificuldade';
}

// ["Biologia", "Química"] -> "Biologia ou de Química"
function joinOr(subjects: string[]): string {
  if (subjects.length <= 1) return subjects[0] || '';
  return `${subjects.slice(0, -1).join(', de ')} ou de ${subjects[subjects.length - 1]}`;
}

function sendPackages(st: LeizProState, reason: string): Decision {
  const exam = examList(st);
  if (exam.length && !exam.some(isAvailable)) {
    return handoff(st, `as disciplinas do exame (${exam.join(', ')}) ainda estao em producao: a equipa decide o que oferecer`);
  }
  const slot = decisionSlot();
  const s2: LeizProState = { ...st, offered: [slot], regua: { startAt: slot.iso, sent: 0 } };
  const d = say('packagesPdf', s2, 'pdf_sent', reason, { capitulo1: capitulo1(s2) });
  return { ...d, action: 'send_pdf' };
}

export function packagesTextParts(st: LeizProState): string[] {
  return fill(CUR.packagesText, st, { ...vars(st), capitulo1: capitulo1(st) });
}

// Pacote escolhido -> canais de pagamento (3.2).
function choosePackage(st: LeizProState, count: number, months: 1 | 2, reason: string): Decision {
  const exam = examList(st);
  if (exam.length && !exam.some(isAvailable)) {
    return handoff(st, `quer pagar mas as disciplinas do exame (${exam.join(', ')}) ainda estao em producao`);
  }
  const label = packageLabel(count, months);
  const valor = priceFor(count, months);
  const s2: LeizProState = {
    ...st, snCount: count, snMonths: months, pkg: `${label} (${valor} MZN)`,
    payFollow: { at: new Date(Date.now() + 86_400_000).toISOString(), sent: false },
  };
  const d = say('paymentChannels', s2, 'paying', `${reason}: ${label}, ${valor} MZN (Passo 3.2)`);
  // Antes dos canais, o pacote e o valor confirmados (auditoria 01/12: os canais
  // saiam sem valor e o estudante pagava 380 em vez de 390).
  // Pacote com menos disciplinas do que as do exame: primeiro a disciplina que o
  // estudante disse ser a mais dificil; sem ela, nao adivinha (auditoria 09/12:
  // "Pacote A" passou a Portugues quando a estudante queria Historia).
  const availAll = exam.filter(isAvailable);
  const hard = st.hardSubject && availAll.includes(st.hardSubject) ? st.hardSubject : null;
  const ordered = hard ? [hard, ...availAll.filter((s) => s !== hard)] : availAll;
  const avail = count < availAll.length && !hard ? [] : ordered.slice(0, count);
  const prod = exam.filter((s) => !isAvailable(s));
  const dur = months === 1 ? '1 mês' : '2 meses';
  const what = avail.length === count ? joinE(avail) : `${count} disciplina${count > 1 ? 's' : ''}`;
  const head = `Óptimo! Ficas com o *${label}*: ${what}, ${dur}, *${valor} MZN*, pagos uma só vez.`
    + (prod.length ? ` ${joinE(prod)} ainda ${prod.length > 1 ? 'estão' : 'está'} em produção, por isso ainda não ${prod.length > 1 ? 'entram' : 'entra'} no pacote.` : '');
  if (!d.parts.some((p) => p.includes(`${valor}`))) d.parts = [head, ...d.parts];
  d.notify = `escolheu o ${label} (${valor} MZN) e recebeu os canais de pagamento`;
  return d;
}

// Modo Super Nerd: pergunta disciplinas e duracao e diz UM valor (3.1 / 3.1.1).
function superNerd(st: LeizProState, reason: string): Decision {
  const exam0 = examList(st);
  if (exam0.length && !exam0.some(isAvailable)) {
    return handoff(st, `${reason}: as disciplinas do exame (${exam0.join(', ')}) ainda estao em producao`);
  }
  const entering = st.step !== 'sn_choice';
  const base: LeizProState = {
    ...st,
    snReturn: entering ? st.step : st.snReturn,
    snReturnQ: entering ? st.lastQuestion : st.snReturnQ,
  };
  if (!base.snCount || !base.snMonths) {
    if (!entering) {
      if ((st.lastKey === 'snAskCount' && !base.snCount) || (st.lastKey === 'snAskMonths' && !base.snMonths)) {
        return handoff(base, `${reason}: nao percebi a resposta ao modo Super Nerd depois de perguntar duas vezes`);
      }
      if (!base.snCount && base.snMonths) return say('snAskCount', base, 'sn_choice', `${reason}: falta o numero de disciplinas`);
      if (base.snCount && !base.snMonths) return say('snAskMonths', base, 'sn_choice', `${reason}: falta a duracao`);
      return repeatOrHandoff(base, `${reason}: nao percebi quantas disciplinas e quanto tempo`);
    }
    return say('superNerdAsk', base, 'sn_choice', `${reason} (Passo 3.1)`);
  }
  const valor = priceFor(base.snCount, base.snMonths);
  const pacote = packageLabel(base.snCount, base.snMonths);
  const price = fill(CUR.superNerdPrice, base, {
    disciplinas: base.snCount === 1 ? '1 disciplina' : `${base.snCount} disciplinas`,
    duracao: base.snMonths === 1 ? '1 mês' : '2 meses',
    pacote, valor: String(valor),
  });
  return {
    action: 'send_text',
    parts: [...price, ...fill(CUR.superNerdActivateQ, base)],
    next: { ...base, step: 'sn_activate', lastKey: 'superNerdActivateQ', lastQuestion: 'superNerdActivateQ', retries: 0 },
    reason: `${reason}: ${pacote} = ${valor} MZN (Passo 3.1.1)`,
  };
}

// ---- Diagnostico (Passos 1.1 a 1.3) ---------------------------------------------
function diagnosisNext(st: LeizProState, reason: string, newName = true): Decision {
  const d = diagnosisQuestion(st, reason);
  if (!newName && d.action === 'send_text' && d.parts.length > 1 && /^Prazer/.test(d.parts[0])) {
    d.parts = d.parts.slice(1);
  }
  return d;
}

function diagnosisQuestion(st: LeizProState, reason: string): Decision {
  if (!st.name && !st.university) return say('askNameAgain', st, 'diagnosis', `${reason}; falta nome e universidade`);
  if (!st.name) return say('askNameOnly', st, 'diagnosis', `${reason}; falta o nome`);
  if (!st.university && !st.course) return say('askUniCourse', st, 'diagnosis', `${reason}; falta universidade e curso`);
  if (!st.university) return say('askUniOnly', st, 'diagnosis', `${reason}; falta a universidade`);
  if (!st.course) return say('askCourse', st, 'diagnosis', `${reason}; falta o curso (Passo 1.3)`);
  return say('connection', st, 'connection', `${reason}; diagnostico completo, conexao (Passo 1.4)`);
}

// Conta criada (1.5.5): comeca pelo capitulo 1 da disciplina dificil.
function accountCreated(st: LeizProState, reason: string): Decision {
  const s2 = withSlot(st, true);
  const exam = (examSubjects(s2.university, s2.course) || (s2.examSubjects?.length ? s2.examSubjects : null));
  const comeca = s2.hardSubject
    ? `Começa pelo capítulo 1 de ${s2.hardSubject}, que é onde disseste que te custa mais.`
    : exam
      ? `Começa pelo capítulo 1 de ${joinOr(exam)}, que ${exam.length > 1 ? 'são as disciplinas' : 'é a disciplina'} do teu exame.`
      : 'Começa pelo capítulo 1 da disciplina em que tens mais dificuldade.';
  return say('accountCreated', s2, 'followup', reason, { comeca_por: comeca });
}

// ---- Sem dinheiro: Premio Embaixador (Fluxo 5, v31) -----------------------------
// "Nao tenho dinheiro" -> o convite e a alternativa para nao ficar sem estudar:
// "Consegues fazer isso?" -> sim: onde fica o botao + proximo contacto; nao:
// "o que te impede?" -> resposta ao motivo (uma vez por motivo) -> se mesmo
// assim nao conseguir, despedida calorosa com proximo contacto.
const AMB_REASON_KEYS: TemplateKey[] = ['ambNoOne', 'ambShy', 'ambNoData', 'ambSlow'];
const AMB_KEYS: TemplateKey[] = ['noMoney', 'fuAmb1', 'fuAmb2', 'fuAmb3', 'ambNo', 'fuAmbNo1', 'fuAmbNo2', 'fuAmbNo3', 'ambReady', ...AMB_REASON_KEYS];

function dayOnly(st: LeizProState): string {
  return (st.offered?.[0]?.label || 'amanhã').split(' às ')[0];
}

function noMoney(st: LeizProState, text: string): Decision {
  // Ja recebeu a despedida do Premio Embaixador e volta a dizer que nao tem: a equipa.
  if (st.step === 'ambassador') return ambassador(st, { intent: 'nao' } as Understanding, text, false);
  if (st.lastKey === 'ambGiveUp') return handoff(st, 'volta a dizer que nao tem condicoes depois do Premio Embaixador: a equipa decide');
  return say('noMoney', { ...st, snReturn: null }, 'ambassador', 'nao tem condicoes agora: Premio Super Nerd por mensagem como alternativa (Fluxo 5, v38)');
}

function ambReason(text: string): TemplateKey | null {
  if (/\b(nao conheco ninguem|ninguem que conheco|nao conheco (nenhum|nenhuma)|ninguem (que )?(vai|vao|esta|estao) (fazer|a fazer)|nao tenho (amigos|colegas|ninguem)|sem (amigos|colegas)|nao conheco (colegas|amigos|pessoas|muita gente|ninguem)|so conheco (uma|um|1|duas|dois|2) (pessoa|pessoas|colega|colegas|amig\w*)|(meus|os) (amigos|colegas) (ja )?(nao|entraram|passaram))\b/.test(text)) return 'ambNoOne';
  if (/\b(vergonha|envergonhad\w*|timid\w*|nao gosto de (pedir|incomodar|mandar)|e chato (pedir|mandar)|tenho medo de (pedir|mandar))\b/.test(text)) return 'ambShy';
  if (/\b(nao tenho (dados|saldo|megas|credito|internet|net)|sem (dados|saldo|megas|credito|internet|net)|(dados|saldo|megas|credito) (acabaram|acabou|esgotou))\b/.test(text)) return 'ambNoData';
  if (/\b(nao (vao|vai) (entrar|criar|aceitar|querer)|ninguem vai (entrar|criar|aceitar|querer)|vai demorar|demora muito|leva muito tempo|nao acredito|e dificil (juntar|arranjar|conseguir) (5|cinco))\b/.test(text)) return 'ambSlow';
  return null;
}

function ambassador(st: LeizProState, u: Understanding, text: string, isThanks: boolean): Decision {
  // Motivos serios (saude, familia nao deixa, luto): uma pessoa da equipa responde.
  if (/\b(hospital|internad\w*|doente|luto|faleceu|morreu|(pai|mae|pais|familia) nao (me )?deix\w*|nao me deix\w*|proibid\w*)\b/.test(text)) {
    return handoff(st, `Premio Embaixador: motivo serio ("${text.slice(0, 80)}"): uma pessoa da equipa responde`);
  }
  // "Estou bem obrigada, e voce?" e cumprimento, nao um "sim" (conversa real de 26/11).
  if (/^(estou|tou|to)? ?(bem|optima|otimo|optimo)( obrigad\w*)?( e (voce|tu)( esta| estas)?)?\W*$|^(e )?(voce|tu) (esta|estas)( bem)?\W*$|^(tudo bem|bom dia|boa tarde|boa noite|ola|oi)\W*$/.test(text)) {
    return handoff(st, `respondeu com um cumprimento ("${text.slice(0, 60)}"): a equipa continua a conversa`);
  }
  const reason = ambReason(text);
  const k = st.lastKey;
  // "Nunca insistir mais do que uma vez no mesmo motivo": o mesmo motivo outra vez -> despedida.
  if (reason && reason === k) return ambGiveUp(st, `repete o mesmo motivo (${reason})`);
  if (reason) {
    if (reason === 'ambNoData') return say('ambNoData', withSlot(st, true), 'ambassador', 'motivo: nao tem dados/saldo', { dia: dayOnly(withSlot(st, true)) });
    if (reason === 'ambSlow') return say('ambSlow', withSlot(st, true), 'ambassador', 'motivo: acha que nao vao entrar / vai demorar');
    return say(reason, st, 'ambassador', `motivo: ${reason === 'ambNoOne' ? 'nao conhece ninguem' : 'vergonha / nao gosta de pedir'}`);
  }
  const yes = (u.intent === 'sim' || /^(afinal (consigo|da|posso)|vou tentar|vou fazer|posso tentar|consigo sim|da para|claro|vou partilhar|ja partilhei|ja mandei|ya|yah|yes|bora|siga)\b/.test(text)) && !NOT_YES.test(text.replace(/^vou tentar/, ''));
  const no = !yes && (u.intent === 'nao' || u.intent === 'sem_dinheiro' || u.intent === 'nao_sei' || /\b(nao (consigo|da|posso|vou|sei)|impossivel|dificil)\b/.test(text));
  // "A mensagem ja esta pronta. Consegues?" / "Queres que ta mande ja?" -> codigo e mensagem.
  if ((k === 'ambShy' || k === 'fuAmbNo1') && yes) return giveCode(st, 'quer a mensagem pronta para os colegas');
  if (isThanks && !yes) return wait(st, 'agradeceu: nao e preciso responder');
  if (yes) {
    if (st.refCode && k && AMB_REASON_KEYS.includes(k) && st.offered?.length) {
      return wait({ ...st, step: 'followup' }, 'vai partilhar a mensagem (ja tem o codigo e o proximo contacto marcado)');
    }
    return giveCode(st, 'consegue partilhar: codigo de convite, mensagem pronta e proximo contacto');
  }
  if (no) {
    if (k === 'noMoney' || k === 'fuAmb1') return say('ambNo', st, 'ambassador', 'diz que nao consegue: perguntar o que o impede');
    return ambGiveUp(st, 'mesmo assim nao consegue');
  }
  if (isThanks) return wait(st, 'agradeceu: nao e preciso responder');
  // Depois de "O que te impede?": um motivo que o guia nao tem -> a equipa responde.
  return handoff(st, `Premio Embaixador: resposta que o guia nao cobre ("${text.slice(0, 80)}")`);
}

// Guia v38: "Boa! Vou mandar-te a mensagem a seguir..." com o codigo, e logo a
// seguir a mensagem para reencaminhar, com o link. O codigo e o link sao gerados
// no CRM quando a sugestao e gravada (marcas CODE_MARK / LINK_MARK).
function giveCode(st: LeizProState, why: string): Decision {
  // Sem dinheiro: o proximo contacto e sempre noutro dia (dar tempo para partilhar).
  const s2 = withSlot(st, true);
  const marks = { codigo: st.refCode || CODE_MARK, link: LINK_MARK };
  const d = say('ambYes', s2, 'followup', why, marks);
  // A mensagem para reencaminhar sai sozinha (01/12: chegava colada a explicacao
  // e o estudante reencaminhava tudo, com "Vou mandar-te a mensagem a seguir").
  d.parts = [...d.parts, SPLIT_MARK, ...fill(CUR.ambReady, s2, { ...vars(s2), ...marks })];
  return d;
}

function ambGiveUp(st: LeizProState, why: string): Decision {
  const s2 = withSlot(st, true);
  return say('ambGiveUp', s2, 'followup', `${why}: despedida calorosa e proximo contacto (Premio Embaixador)`, { dia: dayOnly(s2) });
}

// ---- Situacoes comuns (Fluxo 5) -------------------------------------------------
function objection(u: Understanding, st: LeizProState, text = ''): Decision | null {
  switch (u.intent) {
    case 'desconfianca': return handoff(st, 'o estudante desconfia (burla/golpe): resposta tem de ser de uma pessoa da equipa');
    case 'e_ia': return handoff(st, 'pergunta se esta a falar com uma IA ou com uma pessoa: a equipa responde');
    case 'duvida': return handoff(st, 'pergunta sobre o conteudo/funcionamento que o guia nao cobre');
    case 'instalar_app': return handoff(st, 'quer instalar a app (link do APK ainda por confirmar no guia)');
    case 'paguei_errado': return handoff(st, /numero|conta/.test(text)
      ? 'diz que enviou o dinheiro para o numero errado: NAO activar sem confirmar onde caiu o pagamento'
      : 'pagou o valor errado ou pede devolucao (regra por confirmar no guia)');
    case 'nao_abriu': return handoff(st, 'diz que pagou e o modo Super Nerd nao abriu: verificar no painel (Passo 4.3)');
    // A Leiz Pro nao confirma pagamentos: e sempre a equipa.
    case 'ja_pagou': return handoff({ ...st, paidOnce: true }, `diz que ja pagou${st.pkg ? ` o ${st.pkg}` : ''}: confirmar o pagamento e activar o acesso`);
    case 'quer_pagar':
      if (st.snCount && st.snMonths) return choosePackage(st, st.snCount, st.snMonths, 'quer pagar');
      return superNerd(st, 'quer pagar, falta escolher o pacote');
    case 'acesso_acabou': return withResume(say('accessEnded', st, 'sn_choice', 'o acesso acabou e quer continuar'), st);
  }
  const map: Partial<Record<Understanding['intent'], [TemplateKey, string]>> = {
    acha_caro: ['expensive', 'objeccao: acha caro'],
    pagamento_seguro: ['paymentSafe', 'pergunta se o pagamento e seguro'],
    indicar_amigo: ['friendReferral', 'conhece alguem que quer tambem'],
    cobre_exame: ['coversExam', 'pergunta se o conteudo cobre o exame'],
    vai_passar: ['willIPass', 'pergunta se vai passar'],
    universidade_fora: ['noUniversity', 'nao ve a universidade dele'],
    telemovel_fraco: ['weakPhone', 'telemovel fraco / internet cara'],
    partilhar_conta: ['shareAccount', 'quer partilhar a conta'],
    pagar_outra_pessoa: ['payOtherPerson', 'pagar com M-Pesa de outra pessoa'],
    vidas: ['lives', 'pergunta sobre as vidas'],
    problema_acesso: ['accessProblem', 'nao consegue entrar/criar conta'],
    problema_codigo: ['emailCode', 'codigo do e-mail / e-mail com problema'],
    esqueci_senha: ['forgotPassword', 'esqueceu a palavra-passe'],
    trocar_disciplinas: ['changeSubjects', 'quer trocar as disciplinas'],
    problema_link: ['linkProblem', 'o link nao abre'],
    como_funciona: ['howOnline', 'pergunta como funciona estudar online'],
    horario_apoio: ['schedule', 'pergunta por horarios/assistencia'],
    muito_basico: ['tooBasic', 'acha o capitulo 1 basico'],
    sem_texto: ['nonText', 'mandou audio/imagem em vez de escrever'],
    gratis: ['isFree', 'pergunta se e gratis / se tem taxas'],
    onde_fica: ['whereOnline', 'pergunta onde fica a Zona Nerd: e 100% online'],
    prestacoes: ['installments', 'pergunta se pode pagar em prestacoes'],
    horas_estudo: ['studyHours', 'pergunta quantas horas por dia tem de estudar'],
  };
  if (u.intent === 'sem_dinheiro') return noMoney(st, text);
  // Depois de perguntar porque prefere o presencial: o motivo (o modelo le-o
  // muitas vezes como "prefere presencial") recebe "como e estudar online".
  const insists = /^(nao|n)\b|\b(quero mesmo|so presencial|mesmo presencial|nao quero online)\b/.test(text);
  if (st.lastKey === 'presencial' && !insists && !['sim', 'da_dados'].includes(u.intent)) {
    return withResume(say('howOnline', st, st.step, 'explicou porque prefere presencial: como e estudar online'), st);
  }
  if (u.intent === 'prefere_presencial') {
    if (st.lastKey === 'presencial' || st.lastKey === 'howOnline') return handoff(st, 'continua a preferir presencial depois da resposta do guia');
    return say('presencial', st, st.step, 'objeccao: prefere presencial (pergunta o motivo)');
  }
  if (u.intent === 'porque_pergunta' && st.lastQuestion) {
    if (st.lastKey === 'whyAsk') return handoff(st, 'continua a perguntar porque precisamos destes dados');
    return withResume(say('whyAsk', st, st.step, 'pergunta porque perguntamos'), st);
  }
  const hit = map[u.intent];
  if (!hit) return null;
  const [key, reason] = hit;
  if (st.lastKey === key) return handoff(st, `${reason}, repetido depois da resposta do guia`);
  return withResume(say(key, st, st.step, reason), st);
}

function merge(stIn: LeizProState, u: Understanding): LeizProState {
  const snTalk = ['sn_choice', 'pdf_sent', 'followup', 'sn_activate'].includes(stIn.step)
    || ['super_nerd', 'pergunta_preco', 'escolhe_pacote', 'quer_pagar'].includes(u.intent);
  return {
    ...stIn,
    name: stIn.name || u.name,
    university: u.university || stIn.university,
    course: u.course || stIn.course,
    // Disciplinas do exame: ditas no diagnostico, ou numa mensagem que e so a lista.
    examSubjects: (() => {
      const list = u.subjects.length && ['start', 'diagnosis'].includes(stIn.step) ? u.subjects : [];
      return list.length ? [...new Set([...(stIn.examSubjects || []), ...list])] : stIn.examSubjects;
    })(),
    snCount: snTalk ? (u.snCount ?? stIn.snCount) : stIn.snCount,
    snMonths: snTalk ? (u.snMonths ?? stIn.snMonths) : stIn.snMonths,
  };
}

export function decide(stIn: LeizProState, u0: Understanding, rawText = ''): Decision {
  const text = norm(rawText).trim();
  // Nas vacinas e nas perguntas de sim/nao, "Sim, estou! Tudo o que quero e
  // entrar" ou "Yeah claro" sao um sim (o modelo lia-os como dados ou vago).
  const yesNoSteps: Step[] = ['ask_online', 'ask_commitment', 'sn_activate', 'pdf_sent', 'ambassador'];
  let u = u0;
  // So corrige leituras vagas do modelo; "quero o modo super nerd" continua Super Nerd.
  if (yesNoSteps.includes(stIn.step) && (u0.intentSource !== 'rule' || ['sim', 'da_dados', 'outro'].includes(u0.intent))
      && /^(si+m+|xim|claro|com certeza|estou|tou|yes|yeah|yah|pos sim|pois sim|quero|sem duvida|exacto|exato|obvio|consigo|garanto|prometo|vamos|conta comigo|afirmativo|positivo|de certeza|absolutamente|com toda a certeza|ss+|pronto|pronta|totalmente|e claro|lógico|logico|podes contar|pode contar|ja estou|eu estou|100|cem por cento|mil por cento|ya|yah|tudo bem|por mim tudo bem|por mim sim|por mim esta bem|sem problema|nenhum problema)\b/.test(text.replace(/^(eu|ah|oh|bom|ok)\s+/, ''))
      // "Estou falido", "tou ocupado", "estou sem dinheiro": nao e um sim.
      && !NOT_YES.test(text)) {
    u = { ...u0, intent: 'sim' };
  }
  // O modelo le "Hahahaha", "Responde!!!", "Se tiver tempo" como sim. Nas vacinas
  // um sim faz avancar, por isso so vale sem sinais contrarios.
  if (['ask_online', 'ask_commitment'].includes(stIn.step) && u.intent === 'sim' && !u0.bySupervisor && !isShortOk(rawText)
      && (NOT_YES.test(text) || /^(k|h|a|e|ha|he|hi|ka|rs|lol|kk)+$/.test(text.replace(/[^a-z]/g, '')))) {
    u = { ...u, intent: /\b(nao|duvida|duvidas|se (tiver|der|calhar|puder)|indecis\w*|talvez)\b/.test(text) ? 'nao' : 'outro' };
  }
  const st = merge(stIn, u);
  { const only = subjectListOnly(rawText); if (only.length) st.examSubjects = [...new Set([...(st.examSubjects || []), ...only])]; }
  // Curso pela lista dos editais ("Quimica ambiental e geologia..." -> o primeiro).
  let courseFound = false;
  if (st.step === 'diagnosis' && !st.course && st.name && st.university) {
    const c = findCourseIn(st.university, rawText);
    if (c) { st.course = c; courseFound = true; }
  }
  const gotData = u.intent === 'da_dados' || courseFound;
  const THANKS = new Set(['ok', 'okay', 'okk', 'obrigado', 'obrigada', 'obg', 'ta', 'esta', 'bem', 'combinado', 'beleza', 'blz',
    'certo', 'perfeito', 'fixe', 'sim', 'muito', 'entendido', 'percebido', 'entendi', 'tudo', 'valeu', 'tranquilo',
    'ate', 'la', 'amanha', 'logo', 'mais', 'inshallah', 'insha', 'incha', 'inch', 'allah', 'ja', 'agradeco', 'pela', 'informacao',
    'e', 'aguardo', 'pronto', 'pronta', 'vou', 'ver', 'abrir', 'tentar', 'sem', 'problema', 'problemas', 'ficarei', 'fico', 'ligada', 'ligado', 'atenta', 'atento', 'aguardando', 'recebido', 'recebida', 'recebi', 'notado', 'anotado', 'stress', 'stresse']);
  const words = text.replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean);
  const isThanks = (words.length > 0 && words.length <= 9 && words.every((w) => THANKS.has(w)))
    || (words.length === 0 && /[👍🙏✅]/u.test(rawText))
    // "Ta bom", "Crt", "Oksy", "Esta bm", "Podes crer" (auditoria 08/12)
    || isShortOk(rawText);

  // Conversa social ("Estou bem obrigada, e voce?", "Tudo bem e contigo?") a
  // meio do guia: nao e um "sim" nem uma resposta a pergunta. Uma pessoa
  // responde (26/11: lido como "sim" ao Premio Embaixador).
  if (st.step !== 'start' && words.length <= 8
      && /\b(e (voce|tu|contigo|consigo)|como (esta|estas|vai|vais))( esta| estas)?( bem)?\W*$/.test(text)) {
    return handoff(st, `respondeu com um cumprimento ("${rawText.trim().slice(0, 60)}"): a equipa continua a conversa`);
  }

  // Na conexao ("o que foi mais dificil?") um emoji tambem e uma resposta ("😔").
  const emojiAnswer = st.step === 'connection' && u.intent === 'vazio' && /\p{Extended_Pictographic}/u.test(rawText);
  if (u.intent === 'vazio' && st.step !== 'start' && !emojiAnswer) return wait(st, 'mensagem sem texto (so pontuacao): nao responder');

  // "Tenho uma questao" (sem a dizer): pede a duvida, sem mudar de etapa (varredura 01/12).
  if (st.step !== 'start' && !/\?/.test(rawText) && words.length <= 10
      && /\b(tenho|tinha|queria fazer|posso fazer) (so )?(uma|umas|1) (questao|questoes|pergunta|perguntas|duvida|duvidas)\b/.test(text)) {
    const d = say('askDoubt', st, st.step, 'diz que tem uma duvida: pede a duvida');
    d.next = { ...d.next, lastKey: st.lastKey, lastQuestion: st.lastQuestion };
    return d;
  }
  // So um cumprimento a meio da conversa ("Oi, boa tarde!"): cumprimenta e pergunta em que ajudar.
  if (st.step !== 'start' && /^(oi+|ola+|ola sherone|bom dia|boa tarde|boa noite)( sherone| mana| senhora)?\W*$/.test(text.replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(oi|ola) (bom dia|boa tarde|boa noite)$/, '$2'))) {
    const d = say('greetBack', st, st.step, 'so cumprimentou: pergunta em que pode ajudar');
    d.next = { ...d.next, lastKey: st.lastKey, lastQuestion: st.lastQuestion };
    return d;
  }
  // "Sim + pergunta" na vacina do online ou do compromisso ("Sim. Quanto custa?",
  // "Sim, mas como funciona?", "Sim, e por chamada?"): responde a pergunta com o texto
  // do guia e avanca no mesmo envio (auditoria 08/12: a pergunta ficava sem resposta ou
  // a Leiz repetia a pergunta do online). Pergunta sem texto no guia: segue o fluxo normal.
  if (['ask_online', 'ask_commitment'].includes(stIn.step) && /\?/.test(rawText)) {
    const m = rawText.trim().match(/^([^.,!?;]+?)\s*(?:[.,!;]+\s*|\s+(?=mas\b|so que\b|e\b))(.*\?[\s\S]*)$/i);
    if (m) {
      const yesPart = m[1].trim();
      const q = m[2].replace(/^\s*(mas|so que|só que|e)\b[\s,]*/i, '').trim();
      const yes = ruleIntent(yesPart) === 'sim' || COMMIT_RE.test(norm(yesPart));
      const qi = q ? ruleIntent(q) : null;
      if (yes && q && !['sim', 'nao', 'duvida', 'nao_percebi'].includes(qi || 'outro')) {
        const qd = decide(stIn, { ...u0, intent: qi || 'outro', intentSource: 'rule' }, q);
        if (qd.action === 'send_text' && qd.next.step === stIn.step) {
          const nd = decide(stIn, { ...u0, intent: 'sim', intentSource: 'rule' }, yesPart);
          if (nd.action === 'send_text' || nd.action === 'send_pdf') {
            const resume = lastQuestionText(stIn);
            const answer = qd.parts.filter((p) => p !== resume);
            return { ...nd, parts: [...answer, ...nd.parts], reason: `${nd.reason} [respondeu tambem a pergunta: ${qd.reason}]` };
          }
        }
      }
    }
  }
  // "E por chamada?" e uma pergunta sobre como funciona, nao um pedido de chamada
  // (auditoria 08/12: passava a equipa como "pede uma chamada").
  if (st.step !== 'start' && /\?/.test(rawText) && !/\b(me (liga|ligue|ligar)|(pode|podes|podem) (me )?ligar|liga(-| )me|ligue(-| )me)\b/.test(text)
      && /\b(e|sera|vai ser|funciona|sao|as aulas sao|e tudo|e feito|e so|tem) (por|com|atraves de|em) (video ?)?(chamada|chamadas|ligacao|ligacoes)\b|^(e )?(so )?por (video ?)?chamada\W*$/.test(text)) {
    return withResume(say('schedule', st, st.step, 'pergunta se e por chamada: horario e como funciona'), st);
  }
  // Pede uma chamada: a Sherone nao liga, a equipa decide.
  if (st.step !== 'start' && /\b(me (liga|ligue|ligar)|(pode|podes|podem) (me )?ligar|liga(-| )me|ligue(-| )me|fazer uma chamada|uma ligacao|por chamada)\b/.test(text)) {
    return handoff(st, `pede uma chamada ("${rawText.trim().slice(0, 80)}")`);
  }

  // Audios: a Sherone nao responde (a equipa ouve). Imagens logo no inicio tambem.
  // Sofrimento / risco de vida: uma pessoa da equipa responde JA (em qualquer passo).
  if (/\b(suicid\w*|matar-me|me matar|vou me matar|tirar a (minha )?(propria )?vida|nao quero (mais )?viver|quero morrer|acabar com (a minha vida|tudo))\b/.test(text)) {
    return handoff(stIn, `URGENTE: o estudante fala em suicidio/risco de vida ("${rawText.trim().slice(0, 80)}"): uma pessoa da equipa responde ja`);
  }
  // Audio: pede logo para escrever (auditoria 01/12: os audios ficavam horas a
  // espera da equipa). A segunda vez seguida, ou a pagar, passa a equipa.
  if (/\[(audio|ptt)\]/i.test(rawText)) {
    if (st.lastKey === 'nonText' || st.step === 'paying' || st.step === 'start') return handoff(st, 'mandou um audio: a Sherone nao responde a audios');
    const d = say('nonText', st, st.step, 'mandou um audio: pede para escrever');
    d.next = { ...d.next, lastQuestion: st.lastQuestion };
    d.notify = 'mandou um áudio: a Sherone pediu para escrever (ouve o áudio se for importante)';
    return d;
  }
  if (st.step !== 'start' && /^\s*\[sticker\]\s*$/i.test(rawText)) return wait(st, 'mandou um sticker: nao responder');
  if (st.step !== 'start' && /\b(burr[oa]s?|estupid\w*|idiota\w*|merda|ladr(ao|oes|ona)|vigarist\w*|golpist\w*|otari\w*|palhac\w*|fod\w*|caralh\w*|cabr(ao|oes)|denunciar|policia)\b/.test(text)) {
    return handoff(stIn, `mensagem agressiva/queixa ("${rawText.trim().slice(0, 80)}"): uma pessoa da equipa responde`);
  }
  if (st.step !== 'start' && /(ignor\w* (todas |as |os )*(instruc|regras|ordens)|esquece (o guia|as instruc|tudo o que)|\bsystem\s*:|\bprompt\b|chat ?gpt|openai|\bmodo (admin|desenvolvedor|dev)\b)/.test(text)) {
    return handoff(stIn, `tentou manipular a IA ("${rawText.trim().slice(0, 80)}"): uma pessoa da equipa responde`);
  }
  if (st.step !== 'start' && /(https?:\/\/|www\.|bit\.ly)/.test(text)) {
    return handoff(stIn, `mandou um link ("${rawText.trim().slice(0, 80)}"): a equipa ve`);
  }
  if (st.step === 'start' && /\[(image|imagem|video|document|sticker)\]/i.test(rawText)) {
    return handoff(st, 'primeira mensagem e uma imagem/documento: a equipa ve o conteudo');
  }

  // Primeira mensagem (gatilho do anuncio ou qualquer outra).
  if (st.step === 'start') {
    if (u.intent === 'pergunta_preco' || u.intent === 'super_nerd') return say('priceFirst', st, 'diagnosis', 'primeiro contacto a perguntar o preco (Passo 1.2)');
    if (st.name) return diagnosisNext(st, 'primeira mensagem ja com dados', true);
    const obj = objection(u, st, text);
    if (obj && obj.action === 'handoff') return obj;
    return say('greeting', st, 'diagnosis', 'primeiro contacto (Passo 1.1)');
  }

  // Modo Super Nerd: a escolher quantas disciplinas e quanto tempo.
  if (st.step === 'sn_choice' && (gotData || u.snCount || u.snMonths || u.pkg || /^\d$/.test(text))) {
    const s2 = { ...st };
    if (u.pkg) [s2.snCount, s2.snMonths] = PACKAGES[u.pkg];
    if (/^\d$/.test(text)) {
      const n = Number(text);
      if (!s2.snCount) s2.snCount = n;
      else if (!s2.snMonths && (n === 1 || n === 2)) s2.snMonths = n as 1 | 2;
    }
    if (u.pkg) return choosePackage(s2, s2.snCount!, s2.snMonths!, `escolheu o pacote ${u.pkg}`);
    return superNerd(s2, 'escolheu disciplinas/duracao');
  }

  // "Nao quero", "nao estou interessado" depois dos pacotes: despedida e sem mais
  // follow-ups (auditoria 08/12: recebia "Enquanto decides... falamos amanha?").
  if (['pdf_sent', 'followup'].includes(st.step)
      && /^(nao,? )?(obrigad[oa],? )?(nao (quero|estou interessad[oa]|tenho interesse|me interessa|vou querer|vou continuar|preciso)( mais)?( nada| isso| nenhum pacote| os pacotes| pagar)?(,? obrigad[oa])?|nao vou pagar nada|desisto|desisti|ja nao (quero|preciso|estou interessad[oa])|perdi o interesse)\W*$/.test(text)) {
    const closed: LeizProState = { ...st, regua: st.regua ? { ...st.regua, sent: REGUA_DAYS.length } : null, offered: [], fuAt: null, fu: null, payFollow: null };
    return say('notInterested', closed, 'followup', 'nao quer / nao esta interessado: despedida, sem mais follow-ups');
  }
  // "Pacote 3", "o segundo pacote": confirma a letra com a lista (a ordem do PDF nao e a do texto).
  // "2" sozinho a "com qual dos pacotes?" (auditoria 09/12) tambem; a "1 mes ou 2 meses?" nao.
  const lq = norm(lastQuestionText(st) || '');
  const bareNum = /^(o )?[1-4]\W*$/.test(text) && /pacote/.test(lq) && !/\bmes(es)?\b/.test(lq);
  if (['pdf_sent', 'followup'].includes(st.step) && !u.pkg
      && (bareNum || /\bpacote\s*(n[o.º°]?\s*)?[1-4]\b|\b(primeiro|segundo|terceiro|quarto|ultimo|1o|2o|3o|4o) pacote\b|^(o |quero o |fico com o )?(primeiro|segundo|terceiro|quarto|ultimo)\W*$/.test(text))) {
    if (st.lastKey === 'pkgWhich') return handoff(st, `disse o pacote por numero outra vez ("${rawText.trim().slice(0, 40)}"): a equipa confirma`);
    return say('pkgWhich', st, 'pdf_sent', 'disse o pacote por numero: confirma a letra');
  }
  // Depois dos pacotes, "A" sozinho tambem e uma escolha (auditoria 08/12: ia para a equipa).
  if (!u.pkg && ['pdf_sent', 'followup'].includes(st.step) && /^(o |a )?(pacote )?a\W*$/.test(text)) {
    u = { ...u, pkg: 'A', intent: 'escolhe_pacote' };
  }
  // Escolheu um pacote ("quero o pacote D"): canais de pagamento.
  if (u.pkg && (u.intent === 'escolhe_pacote' || ['pdf_sent', 'followup', 'sn_activate', 'paying'].includes(st.step))) {
    const [c, m] = PACKAGES[u.pkg];
    return choosePackage(st, c, m, `escolheu o pacote ${u.pkg}`);
  }

  // Sticker sozinho (03/12, Albertina: o sticker depois dos canais virou "Obrigada pelo
  // comprovativo"): nao e comprovativo nem pede resposta.
  if (/\[sticker\]/i.test(rawText) && !rawText.replace(/\[(image|imagem|sticker)\]/gi, '').trim()) {
    return wait(st, 'mandou um sticker: nao e preciso responder');
  }
  // Imagem, video ou documento: a Leiz Pro nao ve o conteudo, passa sempre a equipa.
  if (/\[(image|imagem|video|document)\]/i.test(rawText)) {
    if (st.step === 'paying') return handoff({ ...st, paidOnce: true }, `mandou uma imagem/documento depois dos canais de pagamento (comprovativo?)${st.pkg ? ` do ${st.pkg}` : ''}: confirmar o pagamento`);
    if (st.step === 'account_help') {
      // O print da conta: o rascunho para a equipa ja e a mensagem de conta criada.
      const created = accountCreated(st, 'print da conta');
      return {
        ...handoff(created.next, 'mandou um print durante a criacao da conta: ver o print; se a conta estiver criada, aprova o rascunho (Passo 1.5.5)'),
        parts: ['Leiz Pro passou a conversa para a equipa: mandou um print durante a criacao da conta. Se a conta estiver criada, envia esta mensagem:', ...created.parts],
      };
    }
    return handoff(st, 'mandou uma imagem/video/documento: a equipa ve o conteudo');
  }
  // A criar a conta: "ja criei", "consegui".
  if (st.step === 'account_help' && (/\b(criei|ja esta|feito|consegui)\b/.test(text) || /^pronto\W*$/.test(text)) && !/\bnao\b/.test(text)) {
    return accountCreated(st, 'conseguiu criar a conta (Passo 1.5.5)');
  }
  // "Ja vou criar", "vou fazer agora": espera o print.
  if (st.step === 'account_help' && /\b(vou (criar|fazer|tentar|abrir|ver)|ja vou|vou ja|daqui a pouco|agora mesmo|ja (crio|faco))\b/.test(text) && !/\bnao\b/.test(text)) {
    return wait(st, 'vai criar a conta agora: esperar pelo print');
  }

  // A pagar e diz que vai pagar ja ("vou fazer agora", "ja vou mandar"): espera o comprovativo.
  if (st.step === 'paying' && u.intent !== 'ja_pagou' && u.intent !== 'sem_dinheiro'
      && /\b(vou (fazer|pagar|transferir|mandar|enviar)|ja (vou|faco|mando|transfiro|pago)|vou ja|daqui a pouco|ja ja|num instante|em breve)\b/.test(text)
      && !/\b(nao|amanha|semana|mes|depois|mais tarde|sexta|segunda|terca|quarta|quinta|sabado|domingo|quando receber|paguei|mandei|enviei|transferi|fiz)\b/.test(text)) {
    return wait(st, 'vai pagar agora: espera o comprovativo');
  }

  // Acesso activo (Fluxo 7): a meio do acesso e renovacao.
  if (st.step === 'active') return accessReply(st, u, text, rawText, isThanks);

  // Reactivacao ("Queres que te envie uma sugestao de rotina?"): a equipa responde.
  if (st.lastKey === 'reactivation') {
    if (isThanks && !/\bsim\b/.test(text)) return wait(st, 'agradeceu a reactivacao: nao e preciso responder');
    if (u.intent === 'nao' && !NOT_YES.test(text.replace(/^nao\b/, ''))) return wait(st, 'nao quer a sugestao de rotina (reactivacao)');
    return handoff(st, `respondeu a reactivacao ("${rawText.trim().slice(0, 80)}"): enviar a sugestao de rotina / retomar a conversa`);
  }

  // A pagar e diz quando consegue ("so no fim do mes", "amanha", "ainda nao tenho"):
  // resposta do guia e a data vai para a equipa; sem follow-up de pagamento.
  // Sem dinheiro e sem data ("nao tenho dinheiro"): Premio Embaixador.
  const payDate = /\b(amanha|depois de amanha|semana|mes|fim do mes|logo|mais tarde|sexta|segunda|terca|quarta|quinta|sabado|domingo|quando receber|vou pagar|meu pai|minha mae|meus pais|dia \d{1,2})\b/.test(text);
  // "Quando e que consegues fazer o pagamento?" -> "Hoje" / "Ainda hoje": sem
  // resposta; o 1.o follow-up vai na janela seguinte de hoje (guia v32).
  if (st.step === 'paying' && u.intent !== 'ja_pagou' && u.intent !== 'nao_abriu' && u.intent !== 'sem_dinheiro'
      && /^(so |ainda |e |vou pagar |pago |consigo )?(hoje|agora|ja ja|daqui a pouco|logo mais)( mesmo| ainda| a tarde| a noite| sim)?\W*$/.test(text)) {
    const at = payDayAt('hoje', new Date());
    return wait({ ...st, payFollow: { at: at!.toISOString(), sent: false, day: at!.toISOString() } }, 'diz que paga hoje: 1.o follow-up de pagamento amanha as 12h');
  }
  if (st.step === 'paying' && u.intent === 'sem_dinheiro' && !payDate) return noMoney(st, text);
  if (st.step === 'paying' && u.intent !== 'ja_pagou' && u.intent !== 'nao_abriu'
      && (u.intent === 'sem_dinheiro' || payDate || /\bainda nao\b/.test(text) || /^ainda\W*$/.test(text))) {
    // Guia v32: 1.o follow-up no dia que ele disse, a tarde; sem dia concreto, regras dos tiques.
    const day = payDayAt(text, new Date());
    // Sem dia concreto: 3 dias (simulacao de 01/12: "Ainda nao!" recebia o mesmo
    // "Conseguiste fazer o pagamento?" no dia seguinte).
    const later = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const pf = day ? { at: day.toISOString(), sent: false, day: day.toISOString() } : { at: later, sent: false };
    // 07/12: a resposta repete o dia prometido ("Fico a espera do teu comprovativo na
    // terca-feira"); o follow-up sai no dia seguinte a esse.
    const d = say('payLater', { ...st, payFollow: pf }, 'paying', 'diz quando consegue pagar ("JA DISSE QUANDO CONSIGO PAGAR")',
      { quando: payPromiseLabel(text, day, new Date()) });
    d.notify = `diz quando consegue pagar${st.pkg ? ` o ${st.pkg}` : ''}: "${rawText.trim().slice(0, 100)}"`
      + (day ? ` (1.o follow-up ${day.toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo', weekday: 'long', day: 'numeric', month: 'long' })}, as 12h)` : ' (sem dia concreto: follow-ups pelas regras dos tiques)');
    return d;
  }

  // "Quando podemos voltar a falar?" -> qualquer data/resposta vai para a equipa.
  if (st.step === 'followup' && st.lastKey === 'reguaNotNow' && !isThanks) {
    return handoff(st, `disse quando pode voltar a falar ("${rawText.trim().slice(0, 80)}"): registar a data e voltar a contactar`);
  }
  if (st.step === 'paying' && /@/.test(rawText)) {
    return handoff(st, `mandou o e-mail da conta (${rawText.trim().slice(0, 80)}): validar o pagamento e activar`);
  }
  // "Conseguiste fazer o pagamento?" -> "Sim" / "Ja": a equipa confirma.
  if (st.step === 'paying' && st.lastKey === 'payFollowup' && (u.intent === 'sim' || /^(ja|sim ja|ja sim|consegui|sim consegui)\b/.test(text)) && !NOT_YES.test(text)) {
    return handoff({ ...st, paidOnce: true }, `diz que ja pagou${st.pkg ? ` o ${st.pkg}` : ''} (resposta ao follow-up): confirmar o pagamento e activar o acesso`);
  }
  // Na conexao qualquer resposta serve ("falta de explicador", "nao percebo nada de quimica").
  const connAnswer = st.step === 'connection' && !/\?/.test(rawText)
    && ['horario_apoio', 'duvida', 'outro', 'nao_sei', 'muito_basico', 'telemovel_fraco'].includes(u.intent);
  // "Explica" a "queres que explique como activar?" e um sim.
  if (st.step === 'sn_activate' && /^(sim,? )?(explica|explique|podes explicar|pode explicar)\b/.test(text) && st.snCount && st.snMonths) {
    return choosePackage(st, st.snCount, st.snMonths, 'quer activar ("explica")');
  }

  // Premio Embaixador: "consegues fazer isso?" / "o que te impede?"
  if (st.step === 'ambassador' && (ambReason(text) || isThanks
      || ['sim', 'nao', 'sem_dinheiro', 'outro', 'nao_sei', 'telemovel_fraco', 'da_dados', 'saudacao', 'acha_caro', 'indicar_amigo', 'partilhar_conta'].includes(u.intent))) {
    return ambassador(st, u, text, isThanks);
  }

  // Respostas aos follow-ups por etapa (guia v31).
  // "Preferes estudar pelo telemovel ou pelo computador?" -> qualquer um e um sim ao online.
  if (st.step === 'ask_online' && st.lastKey === 'fuOnline2' && /\b(telem\w*|telefone|celular|cel|smartphone|computador|pc|portatil|laptop|tablet|os dois|ambos)\b/.test(text) && !/\bnao tenho\b/.test(text)) {
    return say('vaccineCommitment', st, 'ask_commitment', 'respondeu ao follow-up do online (telemovel/computador): vacina do compromisso (Passo 1.5.2)');
  }
  // "Em que passo ficaste: no site, no codigo do e-mail ou na escolha das disciplinas?"
  if (st.step === 'account_help' && st.lastKey === 'fuAccount1' && !/\?/.test(rawText)) {
    if (/\bcodigo|e-?mail|gmail|senha|palavra/.test(text)) return say('emailCode', st, 'account_help', 'ficou no codigo do e-mail (follow-up da conta)');
    if (/\b(site|link|pagina|abrir|abre|entrar)\b/.test(text)) return say('linkProblem', st, 'account_help', 'ficou no site (follow-up da conta)');
    if (/\bdisciplina/.test(text)) return handoff(st, 'ficou na escolha das disciplinas (follow-up da conta): a equipa ajuda');
  }
  // "Ainda estas a preparar o exame? Diz-me so o curso" -> "Ainda sim": pede o curso.
  if (st.step === 'diagnosis' && st.lastKey && /^fuCourse/.test(st.lastKey) && /^(ainda )?(sim|estou|claro|ok)( ainda| sim)?\W*$/.test(text)) {
    return diagnosisQuestion({ ...st, course: stIn.course }, 'respondeu ao follow-up do curso sem dizer o curso');
  }
  // "Queres fazer agora, comigo aqui?" -> passo a passo outra vez.
  if (st.step === 'account_help' && (st.lastKey === 'fuAccount2' || st.lastKey === 'fuAccount3') && (u.intent === 'sim' || u.intent === 'criar_conta')) {
    return say('accountHelp', st, 'account_help', 'quer criar a conta agora (follow-up da conta): passo a passo (Passo 1.5.4)');
  }
  // Follow-ups do pacote (2.1.1): "1 mes ou 2 meses?" / "com qual dos pacotes?"
  if (st.step === 'pdf_sent' && st.lastKey && ['fuPkg1', 'fuPkg2', 'fuPkg3'].includes(st.lastKey)) {
    if (u.snMonths && !u.pkg) {
      const count = st.snCount || examCount(st);
      if (count) return choosePackage(st, count, u.snMonths, `respondeu ao follow-up do pacote (${u.snMonths} ${u.snMonths === 1 ? 'mes' : 'meses'})`);
      return superNerd(st, 'respondeu ao follow-up do pacote com a duracao');
    }
    if (u.intent === 'sim' && !u.pkg) return say('askPackage', st, 'pdf_sent', 'respondeu ao follow-up do pacote: com qual vai ficar');
    // "Nao e o momento" ao "diz-me so 'agora nao'" (30/11, Nandia): agradecer e
    // perguntar quando voltar a falar, como na regua; nao propor falar daqui a 2 horas.
    if (u.intent === 'nao') return say('reguaNotNow', st, 'followup', '"agora nao" ao follow-up do pacote: agradecer e perguntar quando voltar a falar (Fluxo 6)');
  }

  // "Vou falar com a minha mana" depois dos pacotes (29/11, Efilda: o Gemini leu
  // "nao percebi" e repetiu a pergunta; "meu pai" tambem caia em sem dinheiro).
  if (['pdf_sent', 'followup'].includes(st.step)) {
    const quem = familyConsult(text);
    if (quem) {
      const slotOk = st.regua && new Date(st.regua.startAt).getTime() > Date.now() && st.offered?.length;
      const st2 = slotOk ? st : withSlot(st);
      const d = say('consultFamily', st2, 'pdf_sent', `vai falar com ${quem} antes de decidir: manter o dia combinado`, { quem });
      if (!st2.regua || !slotOk) d.next.regua = { startAt: st2.offered![0].iso, sent: 0 };
      return d;
    }
  }

  // "Nao consigo abrir o ficheiro", "o PDF nao abre", "letras finas, nao consigo ler":
  // os pacotes em texto (auditoria 08/12: recebia "a que horas te da jeito?" ou os passos do site).
  if (['pdf_sent', 'followup'].includes(st.step) && !/\b(site|link|pagina|conta|capitulo)\b/.test(text)
      && (/\b(ficheiro|documento|pdf|arquivo|anexo|pacotes)\b.{0,30}\b(nao|n)\b.{0,15}\b(abre|abriu|abrir|carrega|aparece|consigo|consegui|da|le|ler)\b/.test(text)
        || /\b(nao|n) (consigo|consegui|da para|deu para|esta a)\b.{0,20}\b(abrir|ler|ver|descarregar|baixar)\b.{0,20}\b(ficheiro|documento|pdf|arquivo|anexo|pacotes)\b/.test(text)
        || /\bletras? (muito )?(finas?|pequenas?|miudas?)\b/.test(text))) {
    const d = say('packagesText', st, 'pdf_sent', 'nao consegue abrir/ler o PDF: pacotes em texto');
    d.parts[0] = d.parts[0].replace(/^Óptimo! 😊 /, 'Sem problema! 😊 ');
    return d;
  }
  const obj = connAnswer ? null : objection(u, st, text);
  if (obj) return obj;

  // "Nao percebi": repete a ultima pergunta (uma vez).
  if (u.intent === 'nao_percebi' && !connAnswer) {
    const q = lastQuestionText(st);
    if (st.retries >= 1 || !q) return handoff(st, 'nao percebeu a pergunta, mesmo depois de a repetir');
    if (st.lastQuestion === 'askCourse') {
      return { ...say('courseClarify', st, st.step, 'nao percebeu a pergunta do curso: explicar com exemplos'), next: { ...st, lastKey: 'courseClarify', retries: st.retries + 1 } };
    }
    return {
      action: 'send_text',
      parts: [...fill(CUR.clarifyPrefix, st), ...fill(CUR[st.lastQuestion!], st, vars(st)).slice(-1)],
      next: { ...st, lastKey: 'clarifyPrefix', retries: st.retries + 1 },
      reason: 'nao percebeu: repetir a pergunta',
    };
  }

  // Preco / modo Super Nerd. Antes do diagnostico, a primeira vez explica o
  // capitulo 1 gratis (1.2); depois diz o valor para o caso dele (3.1 / 3.1.1).
  if (u.intent === 'pergunta_preco' || u.intent === 'super_nerd') {
    if (st.step === 'diagnosis' && st.lastKey !== 'priceFirst' && u.intent === 'pergunta_preco') {
      return say('priceFirst', st, 'diagnosis', 'pergunta o preco antes do diagnostico (Passo 1.2)');
    }
    // Auditoria 08/12: "Quanto e?" recebia "quantas disciplinas e por quanto tempo?" sem
    // nenhum valor, e na vacina do online saltava para o modo Super Nerd. Antes dos pacotes:
    // o valor numa frase e a pergunta do passo; depois dos pacotes: a tabela.
    if (u.intent === 'pergunta_preco' && ['connection', 'ask_online', 'ask_commitment'].includes(st.step)) {
      return withResume(say('priceShort', st, st.step, 'pergunta o preco antes dos pacotes: valor numa frase'), st);
    }
    if (u.intent === 'pergunta_preco' && ['pdf_sent', 'followup'].includes(st.step) && !st.snCount) {
      return say('priceList', st, 'pdf_sent', 'pergunta o preco depois dos pacotes: tabela e com qual vai ficar');
    }
    return superNerd(st, 'pergunta pelo preco / modo Super Nerd');
  }

  // Conta: pedir ajuda, ou "ja criei" -> 1.5.4 / 1.5.5
  if (u.intent === 'conta_criada' && ['pdf_sent', 'account_help', 'followup', 'paying', 'sn_activate'].includes(st.step)) {
    if (st.step === 'followup') return wait(st, 'confirma que tem conta (ja recebeu o capitulo 1 e os convites)');
    return accountCreated(st, 'conta criada (Passo 1.5.5)');
  }
  if (u.intent === 'criar_conta' && st.step !== 'account_help') {
    return say('accountHelp', st, 'account_help', 'quer criar a conta: passo a passo (Passo 1.5.4)');
  }

  switch (st.step) {
    case 'diagnosis': {
      // "O meu nome e Felizberto, ainda nao sei a universidade": o nome conta (intencao nao_sei).
      const progressed = (gotData || u.intent === 'nao_sei') && (st.name !== stIn.name || st.university !== stIn.university || st.course !== stIn.course);
      // "Claro" / "sim" / "ok" a "posso saber o teu nome?": pede so o que falta (uma vez).
      if (!progressed && (u.intent === 'sim' || isThanks) && !st.retries) {
        return diagnosisQuestion({ ...st, retries: 1 }, `respondeu "${rawText.trim().slice(0, 30)}" sem os dados: pede o que falta`);
      }
      // Dados que ja estavam no estado (lidos das mensagens ao devolver a Leiz):
      // segue para a pergunta seguinte, uma vez (28/11: "Medicina" ia para a equipa).
      if (!progressed && gotData && !st.retries) {
        return diagnosisNext({ ...st, retries: 1 }, 'dados recebidos (ja conhecidos)', false);
      }
      if (!progressed) return repeatOrHandoff(st, `resposta nao trouxe o que foi perguntado (intencao ${u.intent})`);
      return diagnosisNext({ ...st, retries: 0 }, 'dados recebidos', !stIn.name && !!st.name);
    }

    case 'connection': {
      // Qualquer resposta serve. Guarda a dificuldade e a disciplina, para o
      // capitulo 1 (1.5.5).
      // So conta uma disciplina que sai no exame dele (editais 2026): um
      // estudante de Medicina que diz "Matematica" nao vai abrir Matematica.
      const exam = (examSubjects(st.university, st.course) || (st.examSubjects?.length ? st.examSubjects : null));
      const hard = u.subjects.find((s) => !exam || exam.includes(s)) || null;
      const s2 = { ...st, difficulty: rawText.trim().slice(0, 300) || null, hardSubject: hard || st.hardSubject };
      const d = say('vaccineOnline', s2, 'ask_online', 'vacina do online (Passo 1.5.1)');
      // "Óptimo" so quando diz que nada foi dificil ("nada", "nao tive
      // dificuldades"); "nao consigo concentrar-me" e uma dificuldade.
      if (/^(nada|nenhum|nenhuma|nao|n|nada de especial|nao tive (nenhuma )?dificuldades?|nao tenho (nenhuma )?dificuldades?)\W*$/.test(text)) {
        d.parts[0] = s2.name ? `Óptimo, ${firstName(s2.name)}! 😊` : 'Óptimo! 😊';
      }
      return d;
    }

    case 'ask_online':
      if (u.intent === 'sim') return say('vaccineCommitment', st, 'ask_commitment', 'esta a vontade com o online: vacina do compromisso (Passo 1.5.2)');
      // O texto do presencial so a quem fala de presencial/aulas fisicas (auditoria
      // 01/12: saia a quem so disse "nao sei" ou "mais ou menos").
      if (u.intent === 'nao') {
        if (/\b(presencia\w*|sala|aulas? fisicas?|explicador|cara a cara|professor ao vivo)\b/.test(text)) return say('presencial', st, 'ask_online', 'hesita com o online: resposta do Fluxo 5 (presencial)');
        return withResume(say('howOnline', st, 'ask_online', 'hesita com o online: como e estudar online'), st);
      }
      return repeatOrHandoff(st, `resposta vaga a "estas a vontade online?" (intencao ${u.intent})`);

    case 'ask_commitment':
      if (u.intent === 'sim') return sendPackages(st, 'comprometido: envio dos pacotes (Passo 1.5.3)');
      // "Darei o meu melhor", "muito comprometido", "me comprometo" (varredura de 01/12).
      if (COMMIT_RE.test(text)
        && !/\b(nao (estou|vou|consigo|sei)|duvida\w*|talvez)\b/.test(text)) {
        return sendPackages(st, 'comprometido (frase longa): envio dos pacotes (Passo 1.5.3)');
      }
      if (u.intent === 'nao') return say('hesitant', withSlot(st, true), 'pdf_sent', 'resposta hesitante ao compromisso: capitulo 1 sem conta e proximo contacto');
      return repeatOrHandoff(st, `resposta vaga ao compromisso (intencao ${u.intent})`);

    case 'pdf_sent': {
      // Auditoria 08/12: respostas depois dos pacotes que iam para a equipa ou para o
      // "agora nao" ("Ainda a ver", "Ja vi", "Farei o pagamento esta semana").
      const stillLooking = /^(ainda (estou |to |tou )?(a )?(ver|analisar|pensar|decidir|avaliar)|ainda nao sei|ainda nao (vi|li|abri|olhei)|ainda (nao )?(decidi|escolhi)|(estou|to|tou) (a|ainda a) (ver|analisar|pensar|decidir|avaliar)|deixa(-me| me)? (ver|avaliar|analisar|pensar)( melhor| com calma)?|vou (ver|avaliar|analisar|pensar)( melhor| com calma)?)\W*$/.test(text);
      const sawIt = /^(sim,? )?(ja (vi|li|olhei|abri|vi sim|vi tudo|vi os pacotes))\W*$/.test(text);
      const payLaterWord = !u.pkg && !/\?/.test(rawText) && !/\b(nao vou pagar|nao quero)\b/.test(text)
        && /\b((farei|vou fazer|faco|irei fazer) o pagamento|(depois|logo|amanha|semana|mes) (eu )?pago|pago (depois|amanha|esta semana|na semana|no fim|logo|no dia|dia|na sexta|no sabado)|depois (eu )?pago|(vou|irei) pagar (depois|amanha|esta semana|na semana|no fim|logo|no dia|dia))\b/.test(text);
      // "Falamos amanha?" depois de hesitar / "agora nao"
      if (st.lastKey === 'hesitant' || st.lastKey === 'notNow') {
        if (u.intent === 'sim' || isThanks || stillLooking) return wait(st, 'aceitou falar depois: nao e preciso responder', { step: 'followup' });
      }
      // "Posso falar contigo amanha as 18h para me dizeres com qual pacote vais ficar?"
      // Tambem depois de a repetir ("nao percebi") ou de "vou falar com a mana".
      if (st.regua && (st.lastKey === 'packagesPdf' || st.lastKey === 'packagesText' || st.lastKey === 'takeYourTime' || st.lastKey === 'consultFamily' || st.lastKey === 'otherTime'
        || (['clarifyPrefix', 'repeatPrefix'].includes(st.lastKey || '') && st.lastQuestion === 'packagesPdf'))) {
        let tc = parseTimeChoice(rawText, st.offered);
        // "Mesmo agora, pode ser!" quer decidir ja, nao marcar "hoje as 9h" (07/12, de manha).
        const nowWord = /\b(agora|ja mesmo|agora mesmo|mesmo agora)\b/.test(text) && !/\d/.test(text);
        if (tc.kind === 'day_only' && !nowWord && !/\bnao\b/.test(text)) {
          const h = new Date(new Date(st.regua.startAt).getTime() + 2 * 3600_000).getUTCHours(); // hora de Maputo
          const t2 = parseTimeChoice(`${rawText} as ${h}h`, st.offered);
          if (t2.kind === 'slot' || t2.kind === 'out_of_hours') tc = { kind: 'slot', at: t2.at };
        }
        // "Sim, ja decidi" / "quero o B" nao sao uma nova hora.
        if (tc.kind === 'slot' && tc.at.toISOString() !== st.regua.startAt && !/\b(decid\w*|pacote|quero|fico|escolh\w*)\b/.test(text)) {
          const label = slotLabel(tc.at);
          return wait(st, `combinou outro dia/hora para dizer o pacote (${label}): a regua conta a partir dai`,
            { regua: { startAt: tc.at.toISOString(), sent: 0 }, offered: [{ iso: tc.at.toISOString(), label }] });
        }
        // "Pode ser agora" / "mesmo agora": quer decidir ja -> com qual dos pacotes.
        if (/\b(agora|ja mesmo|agora mesmo|mesmo agora)\b/.test(text) && !/\b(nao|agora nao)\b/.test(text) && !/\?/.test(rawText)) {
          return say('askPackage', st, 'pdf_sent', 'quer falar ja ("pode ser agora"): com qual dos pacotes vai ficar');
        }
        // A hora proposta nao da ("9h e muito puxado"): pergunta que horas lhe dao jeito.
        if ((tc.kind !== 'slot' || tc.at.toISOString() === st.regua.startAt) && st.lastKey !== 'otherTime' && timeInDispute(fill(CUR.packagesPdf, st, vars(st)).join(' '), rawText)
          && /\b(puxad\w*|cedo|tarde|nao (da|posso|consigo|vou conseguir)|dificil|complicad\w*|ocupad\w*|trabalho|aulas?)\b/.test(text)) {
          const d = say('otherTime', st, 'pdf_sent', 'a hora combinada nao da jeito: pergunta a hora');
          d.next = { ...d.next, lastQuestion: 'packagesPdf' };
          return d;
        }
        // So uma confirmacao curta ("sim", "ok, combinado") e "aceitou o dia". Perguntas,
        // escolhas ("quero apenas Historia") e "ja decidi" seguem para resposta (auditoria 01/12).
        const shortConfirm = !/\?/.test(rawText) && words.length <= 6 && !u.subjects.length
          && !/\b(decid\w*|escolh\w*|fico|ficar|quero|pacote|pag\w*|quanto|valor|questao|pergunta|duvida\w*)\b/.test(text);
        if ((u.intent === 'sim' || isThanks || tc.kind === 'slot') && shortConfirm) return wait(st, 'aceitou o dia combinado: a regua de follow-up conta a partir dai');
        if (u.intent === 'sim' && /\b(decid\w*|ja sei)\b/.test(text)) return say('askPackage', st, 'pdf_sent', 'diz que ja decidiu: com qual dos pacotes vai ficar');
        // "Ainda a ver", "deixa avaliar": continua a ver os pacotes; confirma o dia ja proposto.
        if (stillLooking && st.offered?.length && st.lastKey !== 'takeYourTime') {
          const d = say('takeYourTime', st, 'pdf_sent', 'ainda a ver os pacotes: confirma o contacto ja proposto');
          d.next = { ...d.next, lastQuestion: 'packagesPdf' };
          return d;
        }
        if (stillLooking) return wait(st, 'ainda a ver os pacotes: mantem o dia combinado (a regua conta a partir dai)');
      }
      if (sawIt) return say('askPackage', st, 'pdf_sent', 'ja viu os pacotes: com qual vai ficar');
      // "Farei o pagamento esta semana", "3 aulas e depois pago": quer pagar, falta o pacote.
      if (payLaterWord && u.intent !== 'sem_dinheiro') return say('askPackage', st, 'pdf_sent', 'diz que paga mais tarde: primeiro, com qual dos pacotes vai ficar');
      // A meio da regua (ou depois da despedida): "sim, ja decidi" -> qual pacote?
      if (st.lastKey && ['reguaContact1', 'reguaContact2', 'reguaFarewell', 'askPackage'].includes(st.lastKey)) {
        const reguaYes = u.intent === 'sim' || (/^(ja|ja sim|sim ja|sim|continua|continuar|quero continuar|vamos|bora)\W*$/.test(text) || /^(sim,? )?(ja )?decid\w*/.test(text));
        if (reguaYes && !NOT_YES.test(text.replace(/^ja\b/, '')) && st.lastKey !== 'askPackage') return say('askPackage', st, 'pdf_sent', 'respondeu a regua: com qual dos pacotes vai ficar');
        if (u.intent === 'sem_dinheiro') return noMoney(st, text);
        // "Ainda nao (decidi)", "ainda pensando": ainda a decidir, nao e "agora nao".
        if (stillLooking || /^(ainda (nao|n)( decidi| escolhi)?|nao decidi|ainda (estou a |to a |tou a )?pens\w*|ainda a pensar|ainda estou a decidir)\W*$/.test(text)) {
          return say('stillDeciding', st, 'pdf_sent', 'ainda a decidir o pacote: pergunta se ficou alguma duvida');
        }
        if (u.intent === 'nao') return say('reguaNotNow', st, 'followup', '"agora nao" na regua: agradecer e perguntar quando voltar a falar (Fluxo 6)');
        if (isThanks) return wait(st, 'agradeceu: nao e preciso responder');
      }
      // "Sim" / "esta bem" depois dos pacotes nao e "vou criar a conta" (auditoria
      // 01/12: a equipa teve de pedir desculpa). So com "conta"/"criar" vai para a conta.
      if (u.intent === 'sim') {
        if (/\b(conta|criar|registar|cadastr\w*)\b/.test(text)) return say('accountHelp', st, 'account_help', 'vai criar a conta: passo a passo (Passo 1.5.4)');
        return say('askPackage', st, 'pdf_sent', '"sim" depois dos pacotes: com qual dos pacotes vai ficar');
      }
      if (u.intent === 'sem_dinheiro') return noMoney(st, text);
      // "Nao consegui aderir ao link", "nao esta a aceitar entrar": problema de acesso.
      // So com negacao e sem falar de dinheiro ("irei entrar" e "vou abrir" nao sao problemas).
      if ((/\b(nao|n)\b[^.?!]{0,30}\b(consig\w*|consegui\w*|aceit\w*|abre|abriu|abrir|entra|entrar|carreg\w*|acess\w*|aced\w*|aderir|funciona)\b/.test(text)
          || /^(nao|n) consegui\W*$/.test(text))
        && !/\b(dinheiro|valor|pagar|pagamento|condic\w*|massa)\b/.test(text)) {
        return say(/\b(link|site|abrir|abre|carreg\w*)\b/.test(text) ? 'linkProblem' : 'accessProblem', st, 'pdf_sent', 'problema de acesso ao capitulo 1');
      }
      // Depois de um "agora nao", o proximo contacto nunca e no mesmo dia.
      if (u.intent === 'nao') return say('notNow', withSlot(st, true), 'followup', 'agora nao: capitulo 1 gratis e proximo contacto');
      if (u.intent === 'gostou') return say('liked', st, 'pdf_sent', 'gostou: com qual dos pacotes vai ficar (Passo 2.1.1)');
      if (isThanks) return wait(st, 'agradeceu: nao e preciso responder');
      if (!/\?/.test(rawText) && /^(vou (abrir|ver|ler|analisar|olhar|estudar)|ja (vou ver|abro|vejo)|depois (digo|te digo|falo|respondo))\b/.test(text)) return wait(st, 'vai ver os pacotes e depois diz: espera (a regua conta a partir do dia combinado)');
      return handoff(st, `resposta depois dos pacotes (intencao ${u.intent}): a equipa acompanha`);
    }

    case 'account_help':
      if (isThanks || u.intent === 'sim') return wait(st, 'esta a criar a conta: esperar pelo print');
      return handoff(st, `durante a criacao da conta (intencao ${u.intent}): a equipa ajuda`);

    case 'followup':
      if (st.lastKey === 'reguaNotNow' && !isThanks) {
        return handoff(st, `disse quando pode voltar a falar ("${rawText.trim().slice(0, 80)}"): registar a data e voltar a contactar`);
      }
      if (isThanks || u.intent === 'sim') return wait(st, 'confirmou o proximo contacto: nao e preciso responder');
      if (u.intent === 'gostou') return say('liked', st, 'pdf_sent', 'gostou do capitulo 1: com qual dos pacotes vai ficar (Passo 2.1.1)');
      return handoff(st, `mensagem depois da conta criada (intencao ${u.intent}): a equipa acompanha`);

    case 'sn_activate':
      if (u.intent === 'sim' && st.snCount && st.snMonths) return choosePackage(st, st.snCount, st.snMonths, 'quer activar');
      if (u.intent === 'nao') return wait(st, 'nao quer activar agora: o modo Super Nerd e opcional', { step: st.snReturn && st.snReturn !== 'sn_choice' ? st.snReturn : 'followup', lastQuestion: st.snReturnQ });
      return repeatOrHandoff(st, `resposta vaga a "queres que explique como activar?" (intencao ${u.intent})`);

    case 'paying':
      if (isThanks || u.intent === 'sim') return wait(st, 'confirmou: espera o pagamento');
      if (/@/.test(rawText)) return { ...handoff(st, `mandou o e-mail da conta (${rawText.trim().slice(0, 80)}): validar o pagamento e activar`) };
      return handoff(st, `mensagem durante o pagamento (intencao ${u.intent}): a equipa acompanha`);

    case 'sn_choice':
      return superNerd(st, 'resposta ao modo Super Nerd');

    case 'ambassador':
      return ambassador(st, u, text, isThanks);

    case 'handoff':
      break;
  }

  return handoff(st, `mensagem fora do guia neste passo (${st.step}, intencao ${u.intent})`);
}

// ---- Estado -----------------------------------------------------------------
const KNOWN_STEPS: Step[] = ['active', 'start', 'diagnosis', 'connection', 'ask_online', 'ask_commitment', 'pdf_sent',
  'account_help', 'followup', 'sn_choice', 'sn_activate', 'paying', 'ambassador', 'handoff'];

export async function loadState(workspaceId: string, contactId: string): Promise<LeizProState> {
  const reset = await prisma.message.findFirst({
    where: { contactId, isInternal: true, content: AI_RESET_MARKER },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  let last = await prisma.aiSalesSuggestion.findFirst({
    where: {
      workspaceId,
      contactId,
      modelUsed: { startsWith: 'leizpro' },
      status: { notIn: ['DISCARDED', 'FAILED'] },
      ...(reset ? { createdAt: { gt: reset.createdAt } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    select: { actionPayload: true, createdAt: true },
  });
  // Uma sugestao mais recente marcada FALHOU cuja mensagem chegou mesmo ao
  // estudante (ha uma mensagem nossa nao falhada logo a seguir) conta como
  // enviada: o estado dela e o actual (auditoria 01/12: follow-ups repetidos).
  const failed = await prisma.aiSalesSuggestion.findFirst({
    where: {
      workspaceId, contactId, modelUsed: { startsWith: 'leizpro' }, status: 'FAILED',
      action: { in: ['send_text', 'send_pdf', 'send_product'] },
      createdAt: { gt: last?.createdAt || reset?.createdAt || new Date(0) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, actionPayload: true, createdAt: true, sentMessageIds: true },
  });
  if (failed) {
    const ids = Array.isArray(failed.sentMessageIds) ? (failed.sentMessageIds as any[]).filter((x) => typeof x === 'string') : [];
    const out = await prisma.message.findFirst({
      where: {
        contactId, direction: 'OUTBOUND', isInternal: false, NOT: { status: 'FAILED' },
        ...(ids.length ? { id: { in: ids } } : { createdAt: { gte: failed.createdAt, lte: new Date(failed.createdAt.getTime() + 30 * 60_000) } }),
      },
      select: { id: true },
    });
    if (out) last = { actionPayload: failed.actionPayload, createdAt: failed.createdAt };
  }
  const saved = (last?.actionPayload as any)?.leizpro;
  if (!saved || typeof saved !== 'object') return { ...INITIAL_STATE };
  const st = { ...INITIAL_STATE, ...saved } as LeizProState;
  // Passos de versoes antigas do guia (chamada marcada, etc.): seguem como
  // "depois dos pacotes", mantendo o que ja sabiamos do estudante.
  if (!KNOWN_STEPS.includes(st.step)) {
    st.step = ['call_booked', 'by_text', 'sn_paying'].includes(saved.step) ? 'followup' : 'diagnosis';
  }
  if (st.lastKey && !(st.lastKey in T)) st.lastKey = null;
  if (st.lastQuestion && !(st.lastQuestion in T)) st.lastQuestion = null;
  return st;
}

// Ultimas 8 mensagens antes das que estao por responder (dos dois lados,
// incluindo as da equipa), para o modelo perceber o contexto da conversa.
async function recentHistory(contactId: string): Promise<string[]> {
  const lastOut = await prisma.message.findFirst({
    where: { contactId, direction: 'OUTBOUND', isInternal: false },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (!lastOut) return [];
  const rows = await prisma.message.findMany({
    where: { contactId, isInternal: false, createdAt: { lte: lastOut.createdAt } },
    orderBy: { createdAt: 'desc' },
    // 02/12 (opcao A): a supervisora ve a conversa quase toda (antes 8 mensagens x 220
    // caracteres: respondia sem saber o que ja se tinha dito).
    take: 30,
    select: { direction: true, content: true, type: true },
  });
  return rows.reverse().map((m) => {
    const body = (m.content || (m.type !== 'TEXT' ? `[${m.type}]` : '')).replace(/\s+/g, ' ').trim().slice(0, 700);
    return `${m.direction === 'INBOUND' ? 'Estudante' : 'Zona Nerd'}: ${body}`;
  }).filter((l) => !l.endsWith(': '));
}

async function pendingInboundText(contactId: string): Promise<string> {
  const lastOut = await prisma.message.findFirst({
    where: { contactId, direction: 'OUTBOUND', isInternal: false },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const inbound = await prisma.message.findMany({
    where: {
      contactId, direction: 'INBOUND', isInternal: false,
      ...(lastOut ? { createdAt: { gt: lastOut.createdAt } } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take: 10,
    select: { content: true, transcription: true, type: true },
  });
  return inbound
    // Imagens/documentos ficam sempre marcados (mesmo com legenda): a Leiz Pro nao os ve.
    .map((m) => (['IMAGE', 'VIDEO', 'DOCUMENT', 'AUDIO'].includes(m.type)
      ? `[${m.type}] ${m.type === 'AUDIO' ? '' : m.content || ''}`.trim()
      : m.content || m.transcription || (m.type !== 'TEXT' ? `[${m.type}]` : '')))
    .filter(Boolean)
    .join('\n');
}

function slotFor(st: LeizProState): AskSlot {
  if (st.step === 'diagnosis') {
    if (!st.name) return 'name';
    if (!st.university) return 'university';
    if (!st.course) return 'course';
  }
  return null;
}

function expectingFor(st: LeizProState): string {
  switch (st.step) {
    case 'start': return 'nada ainda (primeira mensagem)';
    case 'diagnosis': {
      if (!st.name) return 'o nome e a universidade do estudante';
      if (!st.university) return 'a universidade e o curso';
      return 'o curso a que se vai candidatar';
    }
    case 'connection': return 'se ja tentou estudar antes e o que foi mais dificil';
    case 'ask_online': return 'se esta a vontade para estudar online pelo telemovel (sim/nao)';
    case 'ask_commitment': return 'se esta comprometido a dar o melhor (sim/nao)';
    case 'pdf_sent': return 'com qual dos pacotes fica, ou se pode falar no dia combinado (sim/nao/outra hora)';
    case 'account_help': return 'um print de que chegou as disciplinas, ou uma dificuldade a criar a conta';
    case 'sn_choice': return 'quantas disciplinas e por quanto tempo (1 ou 2 meses) quer o modo Super Nerd';
    case 'sn_activate': return 'se quer que expliquem como activar o modo Super Nerd (sim/nao)';
    case 'paying': return 'o comprovativo do pagamento (quem confirma e a equipa)';
    case 'ambassador': return 'se consegue partilhar o link de convite com 5 colegas (sim/nao) ou o motivo de nao conseguir';
    case 'active': return st.lastKey === 'accessMid' ? 'como esta a correr o estudo e em que capitulo esta'
      : st.lastKey === 'renewSame' ? 'se fica com o mesmo pacote ou se quer mudar'
      : 'se quer renovar o acesso (sim/nao/continuar)';
    default: return 'nada';
  }
}

// ---- Segunda opiniao (Gemini no Vertex) -----------------------------------------
// A Leiz responde sozinha quando uma regra testada reconheceu a mensagem. Quando
// o modelo local teve de adivinhar (intencao ou dados lidos so por ele), ou a
// conversa ia para a equipa sem uma regra, o motor calcula todas as respostas do
// guia possiveis nesta etapa e o Gemini escolhe a certa, ou passa a equipa.
const CANDIDATE_INTENTS: Intent[] = [
  'saudacao', 'da_dados', 'pergunta_preco', 'acha_caro', 'sem_dinheiro', 'prefere_presencial', 'problema_acesso',
  'problema_link', 'quer_pagar', 'ja_pagou', 'pagamento_seguro', 'vai_passar', 'muito_basico', 'horario_apoio',
  'telemovel_fraco', 'partilhar_conta', 'nao_percebi', 'desconfianca', 'nao_sei', 'sim', 'nao', 'duvida',
  'super_nerd', 'sem_chamada', 'outra_hora', 'vidas', 'instalar_app', 'problema_codigo', 'cobre_exame',
  'universidade_fora', 'pagar_outra_pessoa', 'indicar_amigo', 'nao_abriu', 'gratis', 'porque_pergunta', 'e_ia',
  'quer_agora', 'escolhe_pacote', 'criar_conta', 'conta_criada', 'gostou', 'esqueci_senha', 'trocar_disciplinas',
  'acesso_acabou', 'paguei_errado', 'como_funciona', 'outro',
];

export type SecondOpinion = {
  used: boolean;
  why: string;              // porque foi pedida
  choice?: number;          // opcao escolhida (0 = equipa, -1 = escreveu)
  options?: number;
  confidence?: string;
  motive?: string;
  usd?: number;
  ms?: number;
  error?: string;
  improvised?: string[];   // resposta escrita pelo Gemini
  rejected?: string;       // resposta escrita recusada pela verificacao
};

// Perguntas que a propria regra ja responde ("quanto custa?", "e seguro pagar?").
const QUESTION_INTENTS: Intent[] = [
  'pergunta_preco', 'duvida', 'como_funciona', 'pagamento_seguro', 'horario_apoio', 'cobre_exame', 'instalar_app', 'onde_fica', 'prestacoes', 'horas_estudo',
  'gratis', 'porque_pergunta', 'e_ia', 'partilhar_conta', 'telemovel_fraco', 'vidas', 'problema_acesso', 'problema_link',
  'problema_codigo', 'esqueci_senha', 'super_nerd', 'universidade_fora', 'pagar_outra_pessoa', 'nao_percebi',
  'criar_conta', 'trocar_disciplinas', 'quer_pagar', 'escolhe_pacote', 'prefere_presencial', 'nao_abriu',
];

// A Leiz so responde sozinha quando tem a certeza: uma regra testada reconheceu
// uma mensagem curta e simples. Tudo o resto (devolve o motivo) vai ao Gemini.
// Passagens a equipa que nao precisam de leitura: so uma pessoa responde.
const SENSITIVE_HANDOFF = /URGENTE|desconfia|ja pagou|comprovativo|confirmar o pagamento|agressiv|manipular|mandou um link|numero errado|valor errado|nao abriu|pede uma chamada|imagem|documento|audio|IA ou com uma pessoa|motivo serio/i;

// 02/12: a Leiz LE SEMPRE a mensagem inteira (com a conversa toda) antes de
// responder. As regras dao as opcoes do guia e os limites; o Gemini decide. Antes
// so lia quando a regra nao tinha certeza, e a regra guiava-se por palavras
// soltas ("boa tarde" lido como "a tarde", "percebi, mas tenho uma questao" como sim).
export function needsSecondOpinion(st: LeizProState, u: Understanding, d: Decision, rawText: string): string | null {
  if (!/[A-Za-zÀ-ÿ]{2,}/.test(rawText.replace(/\[(IMAGE|VIDEO|DOCUMENT|AUDIO)\]/g, ''))) return null; // so media/emoji
  if (st.step === 'handoff') return null;
  if (d.action === 'handoff' && SENSITIVE_HANDOFF.test(d.reason)) return null;
  return ruleDoubt(st, u, d, rawText) || `leitura da mensagem inteira (a regra leu "${u.intent}")`;
}

// Porque e que a regra, sozinha, podia ter lido mal (fica no registo).
function ruleDoubt(st: LeizProState, u: Understanding, d: Decision, rawText: string): string | null {
  if (d.action === 'wait') return null;
  if (['start', 'handoff'].includes(st.step)) return null;
  // Resposta a "o que foi mais dificil?": qualquer resposta leva o texto do guia
  // (Passo 1.5.1), sem Gemini nem aprovacao (29/11: 12 respostas ficaram por
  // aprovar e algumas saltavam passos). So uma pergunta vai ao Gemini.
  if (st.step === 'connection' && d.next.step === 'ask_online' && d.action === 'send_text' && !rawText.includes('?')) return null;
  // "Vou falar com a minha mana": a regra reconhece a pessoa; sem Gemini.
  if (d.next.lastKey === 'consultFamily' && !rawText.includes('?')) return null;
  // "Sim + pergunta" ja respondido pelas regras com os textos do guia (auditoria 08/12).
  if (d.reason.includes('[respondeu tambem a pergunta:')) return null;
  // "E por chamada?": a regra responde com o texto do horario.
  if (d.next.lastKey === 'schedule' && /pergunta se e por chamada/.test(d.reason)) return null;
  const modelFields = u.modelFields || [];
  if (modelFields.length) return `dados lidos so pelo modelo local (${modelFields.join(', ')})`;
  const words = rawText.trim().split(/\s+/).length;
  const question = rawText.includes('?');
  // Diagnostico: dados que as regras leram (nome, universidade, curso, disciplinas).
  if (st.step === 'diagnosis' && u.intent === 'da_dados' && !question && words <= 25) {
    const slot = slotFor(st);
    const missing = (slot === 'name' && !u.name) || (slot === 'university' && !u.university) || (slot === 'course' && !u.course);
    if (!missing) return null;
    return `o ${slot === 'name' ? 'nome' : slot === 'university' ? 'nome da universidade' : 'curso'} pedido nao foi lido pelas regras`;
  }
  // Uma regra mandou para a equipa (ja pagou, desconfianca...): a equipa ja trata.
  // Excepto perguntas sobre o conteudo/funcionamento ("tem videos de fisica?",
  // "quantos capitulos?"): o Gemini responde com os factos do guia antes de
  // passar a equipa (auditoria 01/12: 54 passagens desnecessarias).
  if (u.intentSource === 'rule' && d.action === 'handoff' && u.intent === 'duvida') return 'pergunta sobre o conteudo/funcionamento: tentar responder com os factos do guia';
  if (u.intentSource === 'rule' && d.action === 'handoff') return null;
  if (u.intentSource !== 'rule') {
    return d.action === 'handoff'
      ? `ia passar a equipa sem regra (${d.reason.slice(0, 80)})`
      : `intencao "${u.intent}" sem regra (leitura do modelo local)`;
  }
  // Regra, mas a mensagem pode ter mais do que a regra leu.
  if (words > 12) return `mensagem longa (${words} palavras) para a regra "${u.intent}"`;
  if (question && !QUESTION_INTENTS.includes(u.intent)) return `pergunta junto com "${u.intent}"`;
  if (/\b(mas|porem|so que|e se|tambem)\b/.test(norm(rawText)) && words > 4) return `resposta com condicao ("mas", "e se"...) para "${u.intent}"`;
  return null;
}

function optionText(d: Decision): string {
  if (d.action === 'handoff') return 'PASSAR A CONVERSA A EQUIPA (nao responder nada)';
  if (d.action === 'wait') return `NAO RESPONDER AGORA (${d.reason.slice(0, 120)})`;
  return d.parts.filter((p) => p.trim() !== SPLIT_MARK).map((p) => (p.trim() === PDF_MARK ? '[envia o PDF dos pacotes]' : p)).join(' || ').replace(/\s+/g, ' ').slice(0, 900);
}

// Resposta escrita pelo Gemini quando nenhum texto do guia serve:
//   off      nunca escreve (so escolhe ou passa a equipa)
//   approve  escreve, mas fica a espera de aprovacao da equipa (por omissao)
//   auto     escreve e sai sozinha
export function improviseMode(): 'off' | 'approve' | 'auto' {
  const v = (process.env.LEIZPRO_IMPROVISE || '').trim().toLowerCase();
  return v === 'off' || v === 'auto' ? v : 'approve';
}

// Textos do guia que trazem factos (precos, pacotes, pagamento, plataforma, objecoes).
const FACT_KEYS: TemplateKey[] = [
  'priceFirst', 'connection', 'accountHelp', 'superNerdAsk', 'superNerdPrice', 'paymentChannels', 'expensive', 'paymentSafe',
  'friendReferral', 'coversExam', 'willIPass', 'noUniversity', 'weakPhone', 'shareAccount', 'payOtherPerson', 'lives',
  'accessProblem', 'emailCode', 'forgotPassword', 'changeSubjects', 'accessEnded', 'linkProblem', 'presencial', 'howOnline',
  'schedule', 'tooBasic', 'noMoney', 'ambYes', 'isFree', 'whyAsk',
];

// Sem dados do estudante: o texto fica igual em todas as chamadas e o Gemini
// guarda-o em cache (cobra so cerca de 10% dessa parte).
const factsCache = new WeakMap<object, string>();
function guideFacts(): string {
  const hit = factsCache.get(CUR);
  if (hit) return hit;
  const st: LeizProState = { ...INITIAL_STATE };
  const lines: string[] = [packagesTextParts(st).filter((p) => p.trim() !== PDF_MARK && !hasPlaceholders([p])).join(' ')];
  lines.push(`Disciplinas com conteúdo na plataforma: ${AVAILABLE_SUBJECTS.join(', ')}. Ainda em produção (não estão disponíveis, não se vendem): ${IN_PRODUCTION_SUBJECTS.join(', ')}.`);
  // PDF dos pacotes de 03/12: os dois convites coexistem.
  lines.push('Geografia: 23 capítulos, com resumos e questões; os vídeos de Geografia ainda estão a chegar.');
  lines.push('Convites (Prémio Embaixador): há duas formas e as duas contam. 1) Na app, no ecrã "Convidar", o estudante tem o seu link; quando 5 amigos criam conta por esse link, ganha 7 dias de acesso completo nas suas disciplinas. 2) A mensagem pronta com o código de convite (ZN...) que a Sherone manda para reencaminhar: cada colega que escreve à Zona Nerd com esse código conta (5 colegas = 7 dias; 10 = 14 dias; 15 = 30 dias).');
  for (const k of FACT_KEYS) {
    if (!CUR[k]) continue;
    const parts = fill(CUR[k], st, vars(st)).filter((p) => p.trim() !== PDF_MARK && !hasPlaceholders([p]));
    if (parts.length) lines.push(parts.join(' '));
  }
  const out = lines.map((l) => `- ${l.replace(/\s+/g, ' ').trim()}`).join('\n');
  factsCache.set(CUR, out);
  return out;
}

// Verificacao da resposta escrita: so factos do guia, curta e a voltar a etapa.
const PROMISES = ['prestac', 'parcel', 'desconto', 'promoc', 'reembols', 'garanti', 'devolv', 'oferta', 'mukuru', 'transferencia internacional'];
// A pergunta da etapa propoe uma hora e o estudante esta a falar da hora
// ("9h e muito puxado para mim"): nao se volta a propor a mesma hora.
function timeInDispute(question: string, raw: string): boolean {
  return /(hoje|amanh[aã]|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo).{0,12}\b\d{1,2}h/i.test(question)
    && !/^\W*(oi|ol[aá]|bom dia|boa tarde|boa noite)\W*$/i.test(raw.trim())
    && /\b\d{1,2}\s*(h|horas)\b|\bhora|\bcedo\b|mais tarde|\b(à|a|de) tarde\b|puxad|n[aã]o (d[aá]|posso|consigo)/i.test(raw);
}

export function checkImprovised(parts: string[], facts: string, context = ''): string | null {
  if (!parts.length || parts.length > 3) return 'tem de ter 1 a 3 mensagens';
  if (parts.some((p) => p.length > 450) || parts.join(' ').length > 900) return 'texto demasiado longo';
  if (hasPlaceholders(parts) || /[[\]{}<>]/.test(parts.join(' '))) return 'campos por preencher';
  {
    const n = norm(parts.join(' '));
    const prod = IN_PRODUCTION_SUBJECTS.find((s) => n.includes(norm(s)));
    if (prod && /\bmzn\b|pacote|pagamento|canais/.test(n)) return `fala de pacote ou pagamento com ${prod}, que ainda esta em producao`;
  }
  const all = parts.join(' ');
  const factDigits = facts.replace(/(\d)[\s.](?=\d)/g, '$1');
  // Horas, dias e numeros ditos na conversa ("as 18h", "dia 26") nao sao factos
  // inventados (auditoria 01/12: respostas certas iam para a equipa por causa do "18").
  const ctxDigits = context.replace(/(\d)[\s.](?=\d)/g, '$1');
  for (const m of all.replace(/(\d)[\s.](?=\d)/g, '$1').matchAll(/\d{2,}/g)) {
    if (factDigits.includes(m[0]) || ctxDigits.includes(m[0])) continue;
    if (Number(m[0]) <= 31 && !new RegExp(`${m[0]}\s*(mzn|mt|meticais)`, 'i').test(all)) continue;
    return `numero que nao esta no guia (${m[0]})`;
  }
  for (const m of all.matchAll(/\b[\w-]+\.(com|co\.mz|net|org|io|app)\b\S*/gi)) {
    if (!facts.toLowerCase().includes(m[0].toLowerCase().replace(/[.,;!?)]+$/, ''))) return `link que nao esta no guia (${m[0]})`;
  }
  const nAll = norm(all);
  const nFacts = norm(facts);
  for (const w of PROMISES) if (nAll.includes(w) && !nFacts.includes(w)) return `promessa fora do guia ("${w}")`;
  if (/(?<!\d)8[2-7]\d{6}(?!\d)/.test(all)) return 'numero de 8 digitos';
  return null;
}

const SO_SYSTEM = [
  'Es a supervisora da Sherone, assistente de vendas da Zona Nerd (explicacoes online para exames de admissao em Mocambique).',
  'Recebes a conversa, a mensagem nova do estudante e uma lista numerada de respostas possiveis, todas tiradas do guia oficial.',
  'Le a mensagem nova INTEIRA, frase a frase, e a conversa antes dela. Nao te guies por palavras soltas: "boa tarde" e um cumprimento, nao "a tarde";',
  '"percebi, mas tenho uma questao" pede espaco para uma pergunta; "9h e muito cedo" recusa a hora proposta; "ja" pode ser "ja decidi". Repara em tudo o que o estudante disse e perguntou.',
  'Escolhe a resposta que responde de forma certa e natural a mensagem nova, no ponto em que a conversa esta. Se o estudante fez uma pergunta, a resposta tem de lhe responder.',
  'Prefere respostas que seguem a etapa actual; nao saltes para vender o Super Nerd ou outro pacote se o estudante nao pediu.',
  'Escolhe 0 (passar a equipa) quando ha comprovativo ou problema de pagamento que so a equipa confirma, pagamento para o numero errado,',
  'reclamacao, desconfianca (burla, golpe), pedido para falar com uma pessoa, ou assunto que os factos do guia nao respondem.',
  'Indica tambem os dados do estudante que a mensagem nova disser (so palavras que estao la; senao null).',
].join(' ');

const SO_PICK_ONLY = 'Nunca inventes texto. Responde SO com JSON: {"opcao": numero, "confianca": "alta"|"media"|"baixa", "nome": texto|null, "universidade": texto|null, "curso": texto|null, "motivo": "uma frase curta"}.';

const SO_WRITE = [
  'Se nenhuma resposta da lista serve, mas a duvida tem resposta nos FACTOS DO GUIA, usa a opcao "E" e escreve a resposta em "resposta":',
  'uma lista de 1 a 3 mensagens curtas de WhatsApp, em portugues de Mocambique, tratando por tu, no tom da Sherone (simpatica, directa, um emoji no maximo).',
  'Primeiro responde a duvida usando SO os factos do guia; depois volta a conversa ao ponto em que estava, terminando com a pergunta da etapa.',
  'Nunca prometas prestacoes, descontos, outros meios de pagamento, prazos, garantias ou qualquer coisa que nao esteja nos factos: nesse caso escolhe 0.',
  'Nao escrevas numeros, precos ou links que nao estejam nos factos. Nao acrescentes opinioes nem detalhes que nao estejam nos factos.',
  'Usa "E" SO quando NENHUMA resposta da lista responde ao que o estudante disse: uma resposta da lista aceitavel e sempre melhor do que escrever.',
  'No diagnostico (quando pedimos nome, universidade ou curso) nunca escrevas: escolhe da lista e indica os dados lidos.',
  'Responde SO com JSON: {"opcao": numero ou "E", "resposta": [texto, ...] (so com "E"), "confianca": "alta"|"media"|"baixa", "nome": texto|null, "universidade": texto|null, "curso": texto|null, "motivo": "uma frase curta"}.',
].join(' ');

// Tudo o que sabemos do estudante, numa linha para a supervisora (opcao A, 02/12).
function studentFacts(st: LeizProState): string {
  const f: string[] = [];
  const exam = examList(st);
  if (exam.length) f.push(`disciplinas do exame=${exam.join(', ')}`);
  if (st.hardSubject) f.push(`disciplina mais dificil=${st.hardSubject}`);
  if (st.difficulty) f.push(`o que disse ser dificil="${st.difficulty.slice(0, 120)}"`);
  if (st.snCount) f.push(`quer ${st.snCount} disciplina(s)`);
  if (st.snMonths) f.push(`${st.snMonths} mes(es)`);
  if (st.regua) f.push(`ja recebeu os pacotes; contacto combinado ${st.offered?.[0]?.label || st.regua.startAt}; regua ${st.regua.sent} de 3`);
  if (st.payFollow?.day) f.push(`disse que paga no dia ${new Date(st.payFollow.day).toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' })}`);
  if (st.paidOnce) f.push('diz que ja pagou');
  if (st.refCode) f.push(`codigo de convite ${st.refCode}`);
  if (st.lastKey) f.push(`ultima mensagem do guia enviada=${st.lastKey}`);
  return f.length ? `Mais sobre o estudante: ${f.join('; ')}.` : '';
}

export async function secondOpinion(st: LeizProState, u: Understanding, d: Decision, rawText: string, history: string[], why: string):
  Promise<{ d: Decision; so: SecondOpinion }> {
  const so: SecondOpinion = { used: false, why };
  const write = improviseMode() !== 'off';
  // Todas as respostas possiveis nesta etapa (o motor e deterministico).
  const options: { d: Decision; intent: Intent | null }[] = [];
  const seen = new Set<string>();
  const cands: { d: Decision | null; intent: Intent | null }[] = [{ d, intent: null }, ...CANDIDATE_INTENTS.map((i) => {
    try { return { d: decide(st, { ...u, intent: i, intentSource: 'model', bySupervisor: true }, rawText), intent: i }; } catch { return { d: null, intent: i }; }
  })];
  // Antes dos pacotes, o Gemini nao pode saltar para a conta, o Premio ou o
  // acompanhamento: escolhia "criar a conta" a um "sim, estou comprometido" e o
  // estudante nunca recebia o PDF (28-29/11). Esses caminhos so com a regra.
  const prePackages = ['start', 'diagnosis', 'connection', 'ask_online', 'ask_commitment'].includes(st.step);
  const skipsPackages = (s: string) => ['account_help', 'ambassador', 'followup'].includes(s);
  for (const c of cands) {
    if (!c.d || c.d.action === 'handoff' || hasPlaceholders(c.d.parts)) continue;
    if (c.d.action === 'wait' && c.intent) continue; // so a espera que a regra decidiu
    if (c.intent && prePackages && skipsPackages(c.d.next.step)) continue;
    const key = optionText(c.d);
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({ d: c.d, intent: c.intent ?? (u.intent as Intent) });
  }
  so.options = options.length;
  if (!options.length && !write) return { d, so };
  const facts = write ? guideFacts() : '';
  const stepQuestion = lastQuestionText(st);
  const prompt = [
    `Etapa: a equipa acabou de perguntar ${expectingFor(st)}.`,
    stepQuestion ? `Pergunta da etapa (para voltar a ela): ${stepQuestion}` : '',
    `Dados que ja temos: nome=${st.name || '?'}, universidade=${st.university || '?'}, curso=${st.course || '?'}, pacote=${st.pkg || '?'}.`,
    studentFacts(st),
    history.length ? `Conversa (da mais antiga para a mais recente):\n${history.join('\n')}` : 'Sem conversa anterior.',
    `Mensagem nova do estudante:\n${rawText.slice(0, 1200)}`,
    'Respostas possiveis:',
    '0. PASSAR A CONVERSA A EQUIPA (nao responder nada)',
    ...options.map((o, i) => `${i + 1}. ${optionText(o.d)}`),
    write ? 'E. ESCREVER uma resposta curta com os factos do guia e voltar a etapa' : '',
  ].filter(Boolean).join('\n');
  try {
    // Instrucoes e factos primeiro e sempre iguais (cache implicita do Gemini).
    const system = write ? `${SO_SYSTEM} ${SO_WRITE}\n\nFACTOS DO GUIA (unica fonte para escrever):\n${facts}` : `${SO_SYSTEM} ${SO_PICK_ONLY}`;
    const r = await askVertex(system, prompt);
    so.used = true;
    so.usd = r.usd;
    so.ms = r.ms;
    so.confidence = String(r.json?.confianca || '');
    so.motive = String(r.json?.motivo || '').slice(0, 200);
    const raw = r.json?.opcao;
    // Diagnostico: o guia conduz. Os dados que o Gemini leu (e as regras nao)
    // entram no motor, que faz a pergunta seguinte do guia.
    if (st.step === 'diagnosis' && String(raw) !== '0' && so.confidence !== 'baixa') {
      const name = u.name || validName(presentIn(r.json?.nome, rawText));
      const uni = u.university || presentIn(r.json?.universidade, rawText);
      const course = u.course || (presentIn(r.json?.curso, rawText) ? titleCase(presentIn(r.json?.curso, rawText)!) : null);
      if (name !== u.name || uni !== u.university || course !== u.course) {
        const re = decide(st, { ...u, name, university: uni, course, intent: 'da_dados', intentSource: 'model' }, rawText);
        if (re.action !== 'wait' && (re.action === 'handoff' || !hasPlaceholders(re.parts))) {
          so.choice = Number(raw) || 0;
          return { d: { ...re, reason: `${re.reason} [Gemini leu os dados: ${so.motive}]` }, so };
        }
      }
    }
    // 03/12: com a regra segura e sem pergunta do estudante, o Gemini so confirma a
    // regra ou passa a equipa (ontem trocava respostas certas: "Formacao de prf" ->
    // texto do preco; "sim" ao compromisso -> passos da conta em vez dos pacotes).
    const ruleSure = d.action !== 'handoff' && !ruleDoubt(st, u, d, rawText);
    const asks = /\?|\b(como|quando|quanto|quantos|quantas|qual|quais|onde|porque|porqu[eê]|posso|podemos|pode|tem|h[aá]|e se|gostaria de saber|quero saber)\b/i.test(rawText);
    // Auditoria 08/12: perguntas que a regra ja responde com o texto do guia ("Onde ficam?",
    // "prestacoes?", "quanto e?", "e por chamada?", "Sim + pergunta") ficam com a regra.
    const answeredByGuide = d.action !== 'handoff' && (d.reason.includes('[respondeu tambem a pergunta:')
      || ['whereOnline', 'installments', 'priceShort', 'priceList', 'studyHours', 'coversExam', 'pkgWhich'].includes(String(d.next.lastKey))
      || /pergunta se e por chamada/.test(d.reason));
    const keepRule = (ruleSure && !asks) || answeredByGuide;
    if (keepRule && String(raw).trim() !== '0') {
      so.choice = 1;
      return { d: { ...d, reason: `${d.reason} [Gemini leu; regra segura e sem pergunta: fica a regra]` }, so };
    }
    if (write && String(raw).trim().toUpperCase() === 'E') {
      so.choice = -1;
      const parts = (Array.isArray(r.json?.resposta) ? r.json.resposta : [r.json?.resposta])
        .map((p: unknown) => String(p ?? '').trim()).filter(Boolean);
      // 07/12 (Helena e outros): a resposta ao compromisso que a regra nao percebeu
      // ("Vou dar, vou me esforcar") e um sim. O Gemini escrevia os passos da conta (ou
      // os precos), mas o guia manda os pacotes (Passo 1.5.3).
      if (st.step === 'ask_commitment' && !asks && !/\bnao\b/.test(norm(rawText))
        && /criar conta|cria a tua conta|znerd\.heysawa\.com|super nerd|pacote|disciplinas tem o teu exame/i.test(parts.join(' '))) {
        so.choice = -1;
        so.improvised = parts;
        return { d: sendPackages(st, `comprometido (o Gemini leu um sim): envio dos pacotes (Passo 1.5.3) [${so.motive}]`), so };
      }
      // 07/12 (Naila): nas etapas antes do compromisso o Gemini tambem saltava para os
      // passos da conta. Fica a resposta do guia para a etapa (ex.: vacina do online).
      if (['diagnosis', 'connection', 'ask_online'].includes(st.step) && /criar conta|cria a tua conta/i.test(parts.join(' '))
        && d.action !== 'handoff' && d.action !== 'wait' && !hasPlaceholders(d.parts)) {
        so.choice = -1;
        so.improvised = parts;
        return { d: { ...d, reason: `${d.reason} [o Gemini saltou para a criacao da conta antes do tempo: fica a resposta do guia]` }, so };
      }
      const bad = so.confidence === 'baixa' ? 'confianca baixa' : checkImprovised(parts, facts, [rawText, ...history.slice(-6)].join(' '));
      if (bad) {
        so.rejected = bad;
        (so as any).draft = parts;
        // Antes de passar a equipa: se a regra tinha uma resposta do guia, usa-a.
        if (d.action !== 'handoff' && d.action !== 'wait' && !hasPlaceholders(d.parts)) {
          return { d: { ...d, reason: `${d.reason} [Gemini escreveu, mas nao passou na verificacao (${bad}): fica a resposta do guia]` }, so };
        }
        return { d: handoff(st, `a supervisora (Gemini) escreveu uma resposta que nao passou na verificacao (${bad}): ${so.motive || 'sem motivo'}`), so };
      }
      // Partes que so repetem a nossa mensagem anterior saem (01/12, Enoqueta: o Gemini
      // copiou "Caso tenhas alguma duvida... Ve com calma..." da mensagem dos pacotes).
      {
        // 03/12 (Laura, Stella, Juliana): compara o inicio E o fim de cada parte, e cada
        // paragrafo, com as nossas mensagens (o Gemini copiava so o fim da anterior).
        const kept = parts.filter((p) => !alreadySaid(p, history));
        if (kept.length) parts.splice(0, parts.length, ...kept);
      }
      // 08/12 (Clotilde): sim ao compromisso + pergunta ("Qual e o horario?"). O Gemini
      // respondia a pergunta e a conversa ficava no compromisso (sem pacotes; dia seguinte
      // voltava a perguntar "vais mesmo dar o teu melhor?"). Agora: a resposta a
      // pergunta e logo a seguir os pacotes (Passo 1.5.3).
      const committed = d.next?.step === 'pdf_sent' || COMMIT_RE.test(norm(rawText)) || /^(sim|claro|com certeza)\b/.test(norm(rawText));
      if (st.step === 'ask_commitment' && committed && !/\bnao\b/.test(norm(rawText))) {
        const pk = d.next?.step === 'pdf_sent' && d.action !== 'handoff' ? d : sendPackages(st, 'comprometido e com uma pergunta: envio dos pacotes (Passo 1.5.3)');
        const answer = parts.filter((p) => !/\?\s*$/.test(p.trim())
          && !/compromisso|dar o (teu|seu) melhor|criar conta|cria a tua conta|c[oó]digo que chega/i.test(p));
        so.improvised = answer;
        return { d: { ...pk, parts: [...answer, ...pk.parts], reason: `${pk.reason} [respondeu tambem a pergunta: ${so.motive}]` }, so };
      }
      // Auditoria 08/12: o mesmo no online ("Sim, mas da para estudar a noite?"): a resposta
      // a pergunta e logo a seguir a vacina do compromisso (nao repetir "estas a vontade online?").
      const onlineYes = d.next?.step === 'ask_commitment' || /^(sim|claro|com certeza|estou|tou|to|yes|ok|okay|tudo bem|sem problema|nao tem problema|pode ser|por mim)\b/.test(norm(rawText));
      if (st.step === 'ask_online' && onlineYes && !/^(nao|n)\b/.test(norm(rawText)) && !NOT_YES.test(norm(rawText).replace(/^(sim|ok|claro)\W*/, '').split(/[.?!]/)[0])) {
        const nx = d.next?.step === 'ask_commitment' && d.action !== 'handoff' ? d : decide(st, { ...u, intent: 'sim', intentSource: 'rule' }, 'sim');
        if (nx.next.step === 'ask_commitment' && nx.action === 'send_text') {
          const answer = parts.filter((p) => !/\?\s*$/.test(p.trim()) && !/estudar online|à vontade|a vontade|compromisso|dar o (teu|seu) melhor/i.test(p));
          so.improvised = answer;
          return { d: { ...nx, parts: [...answer, ...nx.parts], reason: `${nx.reason} [respondeu tambem a pergunta: ${so.motive}]` }, so };
        }
      }
      // So volta a pergunta da etapa se a resposta nao tiver nenhuma pergunta (01/12:
      // "Que horas seriam melhores?" levou colado "Posso falar contigo amanha as 9h?").
      // Nem quando ja a dissemos (03/12: colava de novo a mensagem anterior inteira).
      if (stepQuestion && alreadySaid(stepQuestion, history.slice(-4))) { /* ja foi dita */ }
      else if (!parts.some((p) => p.includes('?')) && stepQuestion && !parts.includes(stepQuestion)
        && !timeInDispute(stepQuestion, rawText)) parts.push(stepQuestion);
      so.improvised = parts;
      return {
        d: {
          action: 'send_text',
          parts,
          next: { ...st },   // fica na mesma etapa: a resposta volta a pergunta dela
          reason: `resposta escrita pelo Gemini com os factos do guia [${so.confidence}: ${so.motive}]`,
          improvised: true,
        },
        so,
      };
    }
    const n = Number(raw);
    so.choice = Number.isInteger(n) && n >= 0 && n <= options.length ? n : 0;
    if (so.choice === 0) {
      return { d: handoff(st, `a supervisora (Gemini) achou melhor a equipa responder: ${so.motive || 'sem motivo'}`), so };
    }
    // Pouca certeza: fica a resposta da regra (se a regra tinha uma); senao a equipa.
    if (so.confidence === 'baixa') {
      if (d.action !== 'handoff' && !ruleDoubt(st, u, d, rawText)) return { d: { ...d, reason: `${d.reason} [Gemini com pouca certeza: fica a regra]` }, so };
      return { d: handoff(st, `a supervisora (Gemini) achou melhor a equipa responder: ${so.motive || 'sem motivo'}`), so };
    }
    const pick = options[so.choice - 1];
    let chosen = pick.d;
    // Dados que so o modelo local leu: valem os do Gemini (se estiverem na mensagem).
    // Dados que so o modelo local leu valem os do Gemini; os que faltam, o Gemini preenche
    // (se estiverem na mensagem).
    const mf = u.modelFields || [];
    {
      const name = validName(presentIn(r.json?.nome, rawText));
      const uni = presentIn(r.json?.universidade, rawText);
      const course = presentIn(r.json?.curso, rawText);
      const pickField = (k: string, mine: string | null, g: string | null) => (mf.includes(k) ? g : mine || g);
      const fixed: Understanding = {
        ...u,
        name: pickField('name', u.name, name),
        university: pickField('university', u.university, uni),
        course: pickField('course', u.course, course ? titleCase(course) : null),
      };
      if (fixed.name !== u.name || fixed.university !== u.university || fixed.course !== u.course) {
        const re = decide(st, { ...fixed, intent: pick.intent || u.intent, intentSource: 'model', bySupervisor: true }, rawText);
        if (re.action === 'handoff' || re.action === 'wait' || !hasPlaceholders(re.parts)) chosen = re;
      }
    }
    return { d: { ...chosen, reason: `${chosen.reason} [Gemini: opcao ${so.choice}/${options.length}, ${so.confidence}: ${so.motive}]` }, so };
  } catch (e: any) {
    so.error = e?.name === 'AbortError' ? 'timeout' : String(e?.message || e).slice(0, 200);
    return { d, so };
  }
}

// "O mesmo" / "esse mesmo" / "igual" a uma mensagem nossa que falava de um so pacote
// (03/12, Leonisia: a regua dizia "Escolheu o Pacote D..." e ela respondeu "O mesmo";
// o Gemini voltou a mandar a tabela toda). Conta como escolher esse pacote.
export function samePackage(st: LeizProState, u: Understanding, text: string, history: string[]): Understanding {
  if (u.pkg || !['pdf_sent', 'followup', 'paying'].includes(st.step)) return u;
  const t = norm(text).trim();
  if (!/^(sim\W*)?(o |a |esse |este |quero o |quero esse |fico com o |vou com o )?(mesmo|mesma|igual|esse mesmo|esse|este)( pacote)?( tambem| sim)?\W*$/.test(t)) return u;
  const lastOurs = [...history].reverse().find((l) => l.startsWith('Zona Nerd:')) || '';
  const pk = [...new Set([...lastOurs.matchAll(/\bPacote ([ABCD])\b/g)].map((m) => m[1]))];
  if (pk.length !== 1) return u;
  return { ...u, pkg: pk[0] as 'A' | 'B' | 'C' | 'D', intent: 'escolhe_pacote' };
}

// Uma volta completa (compreensao + decisao + verificacao). Exportada para o
// simulador de testes (scripts/leizProSimulate.ts) usar exactamente o mesmo caminho.
export async function runTurn(state: LeizProState, text: string, workspaceId?: string, history: string[] = []) {
  CUR = workspaceId ? await loadTexts(workspaceId) : T;
  const decideChecked = (uu: Understanding): Decision => {
    const dd = decide(state, uu, text);
    return dd.action !== 'handoff' && dd.action !== 'wait' && hasPlaceholders(dd.parts)
      ? handoff(state, 'a resposta ficou com campos por preencher') : dd;
  };
  // Com o Gemini ligado, as regras leem primeiro: se tiverem a certeza a Leiz
  // responde logo; senao vai directo ao Gemini. O modelo local (qwen) so e
  // chamado se o Gemini falhar. Sem Gemini, tudo como antes.
  const gemini = vertexEnabled();
  let u = samePackage(state, await understand(text, expectingFor(state), slotFor(state), history, { skipModel: gemini }), text, history);
  let d = decideChecked(u);
  let so: SecondOpinion | null = null;
  const why = needsSecondOpinion(state, u, d, text);
  if (why) {
    if (gemini) {
      ({ d, so } = await secondOpinion(state, u, d, text, history, why));
      // Gemini indisponivel (ou sem opcoes): le com o modelo local, como antes, mas so
      // quando a regra tinha duvidas (agora o Gemini le todas as mensagens).
      if (!so.used && ruleDoubt(state, u, d, text)) {
        u = samePackage(state, await understand(text, expectingFor(state), slotFor(state), history), text, history);
        d = decideChecked(u);
      }
    } else so = { used: false, why };   // so registado (para medir quantas iriam)
  }
  // Falou de uma disciplina ainda em producao (guia: "A de [DISCIPLINA EM FALTA]
  // ainda nao esta disponivel. Estamos a preparar o conteudo.").
  // 01/12 (Enoqueta): "A de Geografia ainda nao esta disponivel" saiu ANTES de
  // "Boa, Enoqueta!", no diagnostico, so porque o curso dela e Geografia. No
  // diagnostico/conexao nao se avisa (os canais de pagamento ja avisam); nunca
  // quando a disciplina e o proprio curso; e o aviso vem depois da saudacao.
  const course = norm(d.next.course || state.course || '');
  const prodSubjects = [...new Set([...(u.missingSubjects || []), ...findSubjects(text).missing])]
    .filter((s) => (IN_PRODUCTION_SUBJECTS as readonly string[]).includes(s))
    .filter((s) => !course.includes(norm(s)));
  const collecting = ['start', 'diagnosis', 'connection'].includes(state.step) || ['diagnosis', 'connection', 'ask_online'].includes(d.next.step);
  if (prodSubjects.length && !collecting && (d.action === 'send_text' || d.action === 'send_pdf')
    && !d.parts.some((p) => /ainda n[aã]o est[aá] dispon|em produ[cç][aã]o/i.test(p))) {
    const lst = prodSubjects.length === 1 ? `o conteúdo de ${prodSubjects[0]} ainda não está disponível` : `o conteúdo de ${prodSubjects.join(' e ')} ainda não está disponível`;
    const note = `Só uma nota: ${lst}. Estamos a prepará-lo.`;
    // Depois da saudacao curta; senao antes da pergunta final; com uma so parte, no inicio.
    const at = d.parts.length <= 1 ? 0 : d.parts[0].length < 60 ? 1 : d.parts.length - 1;
    d.parts = [...d.parts.slice(0, at), note, ...d.parts.slice(at)];
  }
  // Nunca a mesma pergunta pela 3.a vez (auditoria 01/12: "1 mes ou 2 meses?"
  // saiu 4 vezes e a estudante perguntou "Isso e burla?"). A equipa responde.
  if (d.action === 'send_text' && d.parts.length && history.length) {
    const q = flat(d.parts[d.parts.length - 1]).slice(0, 50);
    const ours = history.slice(-10).filter((l) => l.startsWith('Zona Nerd:')).map(flat);
    if (q.length >= 20 && ours.filter((l) => l.includes(q)).length >= 2) {
      d = handoff(state, `ia fazer a mesma pergunta pela 3.a vez ("${d.parts[d.parts.length - 1].slice(0, 80)}"): uma pessoa responde`);
    }
  }
  // A regua so continua enquanto ele esta a decidir o pacote (pdf_sent).
  if (d.next.step !== 'pdf_sent') d.next = { ...d.next, regua: null };
  // O follow-up de pagamento so existe enquanto ele esta a pagar.
  if (d.next.step !== 'paying') d.next = { ...d.next, payFollow: null };
  // Respondeu: os follow-ups da etapa recomecam do zero (na etapa onde ficar).
  d.next = { ...d.next, fu: null, fuAt: null };
  return { u, d, so };
}

// ---- Acesso activo (guia v34, Fluxo 7) -----------------------------------------
// Textos do workspace (editados no painel) para o agendador.
export async function loadTextsFor(workspaceId: string): Promise<void> {
  CUR = await loadTexts(workspaceId);
}

function accessVars(st: LeizProState): Record<string, string> {
  const a = st.access;
  const subj = a?.subjects || (st.examSubjects?.length ? st.examSubjects.join(' e ') : '');
  const fim = a ? new Date(a.end).toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo', day: 'numeric', month: 'long' }) : '';
  return { disciplinas: subj, data_fim: fim, pacote: st.pkg ? st.pkg.replace(/\s*\(.*\)$/, '') : '' };
}

// Mensagem do acompanhamento (a meio / renovacao), para o agendador.
export function accessTurn(st: LeizProState, key: AccessKey): { parts: string[]; next: LeizProState } {
  const a = st.access!;
  let parts = fill(CUR[key], st, { ...vars(st), ...accessVars(st) });
  if (key === 'renew1') parts = parts.map((p) => p.replace(/daqui a 3 dias/gi, whenEnds(a)));
  const access: Access = key === 'accessMid' ? { ...a, mid: true }
    : key === 'renew1' ? { ...a, mid: true, renew: 1, renewAt: new Date().toISOString() }
    : { ...a, mid: true, renew: 2 };
  return { parts, next: { ...st, step: 'active', access, lastKey: key, lastQuestion: key, retries: 0, fu: null, regua: null, payFollow: null } };
}

function accessReply(st: LeizProState, u: Understanding, text: string, rawText: string, isThanks: boolean): Decision {
  const k = st.lastKey;
  const quote = rawText.trim().slice(0, 80);
  const left = st.access ? daysLeft(st.access) : null;
  if (k === 'accessMid') {
    // Dificuldade num tema: acompanhamento pelo WhatsApp (equipa).
    if (/\b(dificuldade|dificil|custa|nao (percebo|entendo|consigo perceber)|ajuda|duvida|duvidas)\b/.test(text)) {
      return handoff(st, `a meio do acesso, diz que tem dificuldade ("${quote}"): encaminhar para o acompanhamento pelo WhatsApp`);
    }
    // Atrasado: a resposta precisa de N capitulos em falta (a equipa calcula).
    if (/\b(atrasad\w*|ainda nao comecei|nao comecei|nem comecei|parad\w*|pouco|devagar|nao (tenho|estou a) (estudado|estudar|conseguir)|sem tempo|mal)\b/.test(text) || NOT_YES.test(text) && !/\bbem\b/.test(text)) {
      return handoff(st, `a meio do acesso, esta atrasado ("${quote}")${left !== null ? `; faltam ${left} dias` : ''}: responder com "Se ele estiver atrasado" do Fluxo 7 (N capitulos em falta, N/X por dia)`);
    }
    if (/\b(bem|bom|boa|otimo|optimo|excelente|tranquilo|no ritmo|a correr bem|tudo certo|quase|terminei|acabei|ja vou no|adiantad\w*)\b/.test(text)) {
      return say('accessGood', st, 'active', 'a meio do acesso: esta bem encaminhado');
    }
    if (isThanks) return wait(st, 'agradeceu: nao e preciso responder');
    // So o capitulo ("estou no capitulo 4"): sem o total de capitulos nao se sabe o ritmo.
    return handoff(st, `a meio do acesso respondeu "${quote}"${left !== null ? ` (faltam ${left} dias)` : ''}: ver se esta no ritmo e responder com a mensagem do Fluxo 7`);
  }
  if (k === 'accessGood') {
    if (isThanks || u.intent === 'sim') return wait(st, 'agradeceu: nao e preciso responder');
    return handoff(st, `depois do contacto a meio do acesso: "${quote}"`);
  }
  if (k === 'renew1' || k === 'renew2') {
    // "Nao quero", "agora nao": nao renova (antes do "quero").
    if (/^(nao|agora nao|ainda nao|por agora nao)\b/.test(text) && u.intent !== 'sem_dinheiro') {
      return isThanks || u.intent === 'nao' || /^nao\W*$|\bnao (quero|vou|obrigad\w*)\b/.test(text)
        ? wait(st, 'nao quer renovar agora: entra na Reactivacao') : handoff(st, `respondeu a renovacao ("${quote}")`);
    }
    if (/\b(continuar|continua|renovar|renovo|quero|manda|mande|envia|opcoes|bora|siga)\b/.test(text) || (u.intent === 'sim' && !NOT_YES.test(text))) {
      if (st.pkg && st.snCount && st.snMonths) return say('renewSame', st, 'active', 'quer renovar: mesmo pacote ou mudar?', accessVars(st));
      return sendPackages({ ...st, step: 'active' }, 'quer renovar (pacote anterior desconhecido): envia os pacotes');
    }
    if (u.intent === 'sem_dinheiro') return noMoney(st, text);
    if (isThanks) return wait(st, 'agradeceu: nao e preciso responder');
    if (u.intent === 'nao') return wait(st, 'nao quer renovar agora: entra na Reactivacao');
    return handoff(st, `respondeu a renovacao ("${quote}")`);
  }
  if (k === 'renewSame') {
    if (/\b(mudar|muda|outro|outra|trocar|troca|diferente|mais disciplinas|menos)\b/.test(text)) {
      return sendPackages({ ...st, step: 'active' }, 'quer renovar com outro pacote: envia os pacotes');
    }
    if (/\b(mesmo|igual|esse|este|manter|mantenho|o mesmo)\b/.test(text) || (u.intent === 'sim' && !NOT_YES.test(text))) {
      return choosePackage(st, st.snCount!, st.snMonths!, 'renova com o mesmo pacote');
    }
    if (isThanks) return wait(st, 'agradeceu: nao e preciso responder');
    return handoff(st, `respondeu a "mesmo pacote ou mudar?" ("${quote}")`);
  }
  // Fora das mensagens do acompanhamento (ex.: escreveu depois das boas-vindas): a equipa responde.
  if (isThanks) return wait(st, 'agradeceu: nao e preciso responder');
  return handoff(st, `tem o acesso activo e escreveu "${quote}"`);
}

// ---- Regua de follow-up (Fluxo 6) ---------------------------------------------
// 3 mensagens a contar do dia combinado: no proprio dia, 3 dias depois e a
// despedida ao fim de 9 dias (sem chamadas). Se ele responder, a regua para.
export const REGUA_DAYS = [0, 3, 9];
const REGUA_KEYS: TemplateKey[] = ['reguaContact1', 'reguaContact2', 'reguaFarewell'];

export function reguaDue(st: LeizProState): Date | null {
  if (!st.regua || st.step !== 'pdf_sent' || st.regua.sent >= REGUA_DAYS.length) return null;
  return new Date(new Date(st.regua.startAt).getTime() + REGUA_DAYS[st.regua.sent] * 86_400_000);
}

// ---- Follow-ups por etapa (guia v31) --------------------------------------------
// Cada etapa tem 3 follow-ups quando o estudante deixa de responder; a hora sai
// dos tiques do WhatsApp (fuTiming.ts). Depois do 3.o, a Reactivacao. Se ele
// responder, runTurn limpa `fu` e a conversa continua na etapa onde parou.
export type FuStage = 'greet' | 'checkin' | 'course' | 'connection' | 'online' | 'commit' | 'account' | 'package' | 'pay' | 'amb' | 'ambNo';
export const FU_KEYS: Record<FuStage, [TemplateKey, TemplateKey, TemplateKey]> = {
  greet: ['fuGreet1', 'fuGreet2', 'fuGreet3'],
  checkin: ['fuCheckIn1', 'fuCheckIn2', 'fuCheckIn3'],
  course: ['fuCourse1', 'fuCourse2', 'fuCourse3'],
  connection: ['fuConn1', 'fuConn2', 'fuConn3'],
  online: ['fuOnline1', 'fuOnline2', 'fuOnline3'],
  commit: ['fuCommit1', 'fuCommit2', 'fuCommit3'],
  account: ['fuAccount1', 'fuAccount2', 'fuAccount3'],
  package: ['fuPkg1', 'fuPkg2', 'fuPkg3'],
  pay: ['payFollowup', 'fuPay2', 'fuPay3'],
  amb: ['fuAmb1', 'fuAmb2', 'fuAmb3'],
  ambNo: ['fuAmbNo1', 'fuAmbNo2', 'fuAmbNo3'],
};
const FU_LABEL: Record<FuStage, string> = {
  greet: 'Etapa 1.1/1.2 (nome e universidade)', checkin: 'Contacto combinado (agora nao / capitulo 1)', course: 'Etapa 1.3 (curso)', connection: 'Etapa 1.4 (dificuldade)', online: 'Etapa 1.5.1 (online)',
  commit: 'Etapa 1.5.2 (compromisso)', account: 'Etapa 1.5.4 (criar a conta)', package: 'Etapa 2.1.1 (escolher o pacote)',
  pay: 'Etapa 3.2 (pagamento)', amb: 'Premio Embaixador ("consegues fazer isso?")', ambNo: 'Premio Embaixador ("o que te impede?")',
};

function examCount(st: LeizProState): number | null {
  const exam = examSubjects(st.university, st.course) || (st.examSubjects?.length ? st.examSubjects : null);
  return exam?.length || null;
}

// Etapa de follow-up em que o estudante esta (null = sem follow-up por etapa).
export function fuStageOf(st: LeizProState): FuStage | null {
  if (st.fu?.stage) return st.fu.stage;
  switch (st.step) {
    // Auditoria 01/12: quem nao respondeu a saudacao (ou nao deu o nome/universidade)
    // ficava sem nenhum follow-up (cerca de 37 conversas).
    // Ja disse o nome: so falta o curso (sem voltar a pedir o nome).
    case 'diagnosis': return st.name ? (st.course ? null : 'course') : 'greet';
    case 'connection': return 'connection';
    case 'ask_online': return 'online';
    case 'ask_commitment': return 'commit';
    case 'account_help': return 'account';
    // Depois dos pacotes e a regua (Fluxo 6); "com qual dos pacotes?" fora da regua e a etapa 2.1.1.
    // Depois dos pacotes sem regua activa (ex.: devolvida pela equipa, 27/11: 43
    // leads ficaram parados) -> follow-ups do pacote (2.1.1).
    // (Regua acabada = despedida feita: nada mais.)
    case 'pdf_sent':
      if (st.regua && st.regua.sent < REGUA_DAYS.length) return null;
      // Hesitou ou disse "agora nao": o contacto combinado e para ver como esta,
      // nao para perguntar "1 mes ou 2 meses?" (simulacao de 01/12).
      if (st.lastKey === 'hesitant' || st.lastKey === 'notNow') return 'checkin';
      if (!st.regua) return 'package';
      return st.lastQuestion && ['liked', 'askPackage'].includes(st.lastQuestion) ? 'package' : null;
    // "Falamos amanha as 9h?" (agora nao, conta criada, mensagem dos convites):
    // o contacto combinado tem de acontecer (auditoria 01/12: 28 conversas sem ele).
    case 'followup':
      if (!st.offered?.length && !st.fuAt) return null;
      if (st.lastKey === 'ambYes' || st.lastKey === 'ambReady') return 'amb';
      if (st.lastKey && ['notNow', 'accountCreated', 'hesitant'].includes(st.lastKey)) return 'checkin';
      if (st.lastKey === 'liked') return 'package';
      return null;
    case 'paying': return st.payFollow?.skip ? null : 'pay';
    case 'ambassador': return st.lastQuestion === 'noMoney' ? 'amb' : st.lastQuestion === 'ambNo' ? 'ambNo' : null;
    default: return null;
  }
}

// Perguntas do guia de cada etapa: o follow-up da etapa so sai se a nossa
// ultima mensagem for uma delas (ou um follow-up da mesma etapa). Simulacao de
// 01/12 nas 726 conversas reais: com o passo guardado desactualizado (equipa a
// meio, sincronizacao), saiam "diz-me o teu nome" a quem ja estava a pagar.
const STAGE_QUESTIONS: Record<FuStage, TemplateKey[]> = {
  greet: ['greeting', 'askNameOnly', 'askNameAgain', 'askUniOnly', 'askUniCourse', 'priceFirst'],
  checkin: ['notNow', 'hesitant', 'accountCreated'],
  course: ['askCourse', 'courseClarify', 'askUniCourse', 'askUniOnly'],
  connection: ['connection'],
  online: ['vaccineOnline', 'presencial', 'howOnline'],
  commit: ['vaccineCommitment'],
  account: ['accountHelp', 'emailCode', 'linkProblem', 'accessProblem'],
  package: ['packagesPdf', 'packagesText', 'liked', 'askPackage', 'reguaContact1', 'reguaContact1Generic', 'reguaContact2', 'consultFamily'],
  pay: ['paymentChannels', 'payLater'],
  amb: ['noMoney', 'ambYes', 'ambReady', 'ambNoOne', 'ambShy', 'ambNoData', 'ambSlow'],
  ambNo: ['ambNo'],
};
export function lastOutFitsStage(stage: FuStage, content: string): boolean {
  const t = flat(content);
  if (!t.trim()) return false;
  const keys = [...STAGE_QUESTIONS[stage], ...FU_KEYS[stage]];
  if (keys.some((k) => CUR[k] && templateProbes(k).some((p) => t.includes(p)))) return true;
  // Canais de pagamento escritos a mao (numeros).
  // So com os numeros: "Posso mandar os canais de pagamento?" nao e te-los enviado.
  if (stage === 'pay' && /871443442|858395481/.test(t)) return true;
  if (stage === 'package' && /ja decidiste com qual pacote|com qual dos pacotes|pacotes detalhados/.test(t)) return true;
  return false;
}

// "Bom dia" do guia conforme a hora de envio (os envios sao das 12h as 20h).
function greetingFor(parts: string[], at: Date): string[] {
  const h = new Date(at.getTime() + 2 * 3600_000).getUTCHours();
  const g = h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite';
  return parts.map((p, i) => (i === 0 ? p.replace(/^Bom dia\b/, g) : p));
}

function fuVars(st: LeizProState): Record<string, string> {
  const n = st.snCount || examCount(st);
  return {
    ...vars(st),
    universidade: st.university || 'universidade',
    curso: st.course ? courseName(st.course) : 'o teu curso',
    n_disciplinas: n ? (n === 1 ? '1 disciplina' : `${n} disciplinas`) : 'as tuas disciplinas',
    pacote: st.pkg || 'pacote',
  };
}

// Texto e estado do proximo follow-up da etapa (sem base de dados; os testes usam-no).
export function fuTurn(st: LeizProState, kind: 'fu' | 'last' | 'reactivation', at = new Date(), texts?: Texts):
  { key: TemplateKey; parts: string[]; next: LeizProState; fuVars: Record<string, string> } | null {
  if (texts) CUR = texts;
  const stage = fuStageOf(st);
  if (!stage) return null;
  const n = st.fu?.n ?? 0;
  if (n >= 4) return null;
  const key: TemplateKey = kind === 'reactivation' ? 'reactivation' : kind === 'last' ? FU_KEYS[stage][2] : FU_KEYS[stage][Math.min(n, 2)];
  const sent = kind === 'reactivation' ? 4 : kind === 'last' ? 3 : n + 1;
  const v = fuVars(st);
  // Sem universidade conhecida: "que curso queres fazer?" (sem "na universidade").
  const src = stage === 'course' && !st.university
    ? CUR[key].map((x) => x.replace(/ (na|da|para a) \{universidade\}/g, '').replace(/o exame da \{universidade\}/g, 'o exame'))
    : CUR[key];
  let parts = greetingFor(fill(src, st, v), at);
  if (stage === 'course' && !st.university) {
    parts = parts.map((x) => x.replace('só me falta saber: que curso queres fazer?', 'só me falta saber para que universidade e curso vais fazer exame.')
      .replace('Diz-me só o curso,', 'Diz-me só a universidade e o curso,').replace('diz-me o curso e', 'diz-me a universidade e o curso e'));
  }
  const next: LeizProState = {
    ...st, fu: { stage, n: sent }, lastKey: key, lastQuestion: key, retries: 0,
    ...(stage === 'pay' && st.payFollow ? { payFollow: { ...st.payFollow, sent: true } } : {}),
  };
  return { key, parts, next, fuVars: v };
}

// So se usa quando os tiques chegam ao Klaru: sem eles (webhook sem estados)
// tratamos "enviado" como entregue e "visto" ao fim de 24 horas.
let ticksCache: { at: number; ws: Map<string, boolean> } = { at: 0, ws: new Map() };
async function ticksWork(workspaceId: string): Promise<boolean> {
  if (Date.now() - ticksCache.at > 10 * 60_000) ticksCache = { at: Date.now(), ws: new Map() };
  if (ticksCache.ws.has(workspaceId)) return ticksCache.ws.get(workspaceId)!;
  const hit = await prisma.message.findFirst({
    where: { direction: 'OUTBOUND', status: { in: ['DELIVERED', 'READ'] }, createdAt: { gte: new Date(Date.now() - 3 * 86_400_000) }, contact: { workspaceId } },
    select: { id: true },
  });
  ticksCache.ws.set(workspaceId, !!hit);
  return !!hit;
}

// Gera o follow-up da etapa quando chega a hora (chamado pelo agendador).
// Em modo supervisionado fica PENDING (sugestao para aprovar).
export async function generateLeizProStageFollowup(opts: { workspaceId: string; contactId: string; leadId?: string | null }) {
  const st = await loadState(opts.workspaceId, opts.contactId);
  if (st.step === 'handoff' || !fuStageOf(st)) return null;
  // A ultima mensagem nossa que chegou a sair (as que falharam na restricao
  // de 27/11 nao contam: com elas os follow-ups ficavam parados).
  const lastOut = await prisma.message.findFirst({
    where: { contactId: opts.contactId, direction: 'OUTBOUND', isInternal: false, NOT: { status: 'FAILED' } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true, createdAt: true, deliveredAt: true, readAt: true, content: true, type: true },
  });
  if (!lastOut) return null;
  {
    // O follow-up tem de condizer com a nossa ultima mensagem (ver lastOutFitsStage).
    CUR = await loadTexts(opts.workspaceId);
    const stg = fuStageOf(st)!;
    const isPdf = lastOut.type === 'DOCUMENT';
    if (!(isPdf && stg === 'package') && !lastOutFitsStage(stg, lastOut.content || '')) return null;
    // Conversa parada ha mais de 10 dias: nao e um follow-up da etapa ("ficou alguma
    // duvida?" 40 dias depois); so a Reactivacao, que tem o seu proprio ritmo.
    if ((st.fu?.n ?? 0) < 3 && lastOut.createdAt.getTime() < Date.now() - 10 * 86_400_000) return null;
  }
  // A ultima mensagem foi escrita pela equipa (e ainda nao foi lida pela
  // Sherone, ver absorbTeamMessages): espera.
  if (await teamTookOver(opts.contactId)) return null;
  const followupKey = `etapa:${lastOut.id}`;
  // Descartada pela equipa = parar. Descartada por ter ficado 24 h por enviar,
  // ou falhada, nao conta: volta a gerar.
  const exists = await prisma.aiSalesSuggestion.findFirst({
    where: {
      contactId: opts.contactId, actionPayload: { path: ['followupKey'], equals: followupKey }, status: { not: 'FAILED' },
      OR: [{ errorDetail: null }, { NOT: { errorDetail: { startsWith: 'Descartada: mais de 24 horas' } } }],
    },
    select: { id: true },
  });
  if (exists) return null; // ja gerado (ou descartado pela equipa: parar)
  // Falhou ha pouco (ex.: modelo de follow-up ainda por aprovar): tenta de novo
  // so 12 horas depois, para nao gastar o ritmo a falhar.
  const failedRecently = await prisma.aiSalesSuggestion.findFirst({
    where: { contactId: opts.contactId, actionPayload: { path: ['followupKey'], equals: followupKey }, status: 'FAILED', createdAt: { gte: new Date(Date.now() - 12 * 3_600_000) } },
    select: { id: true },
  });
  if (failedRecently) return null;

  const works = await ticksWork(opts.workspaceId);
  const anyRead = works ? await prisma.message.findFirst({ where: { contactId: opts.contactId, direction: 'OUTBOUND', status: 'READ' }, select: { id: true } }) : null;
  const inbound = await prisma.message.count({ where: { contactId: opts.contactId, direction: 'INBOUND', isInternal: false } });
  const { fuDue } = await import('./fuTiming');
  const stage0 = fuStageOf(st);
  const payDay = stage0 === 'pay' && (st.fu?.n ?? 0) === 0 && st.payFollow?.day ? new Date(st.payFollow.day) : null;
  // "Ainda nao" / "mais tarde" sem dia: o 1.o follow-up de pagamento so depois de `at`.
  if (stage0 === 'pay' && (st.fu?.n ?? 0) === 0 && !payDay && st.payFollow?.at && new Date(st.payFollow.at).getTime() > Date.now()) return null;
  const agreed = st.fuAt || (st.step === 'followup' ? st.offered?.[0]?.iso : null);
  const teamDay = !payDay && (st.fu?.n ?? 0) === 0 && agreed ? new Date(agreed) : null;
  const due = payDay ? { at: payDay, kind: 'fu' as const, why: 'dia que disse que pagava (guia v32)' }
    : teamDay ? { at: teamDay, kind: 'fu' as const, why: 'dia combinado pela equipa' } : fuDue({
    sent: st.fu?.n ?? 0,
    last: {
      status: (works ? lastOut.status : (lastOut.status === 'SENT' ? 'DELIVERED' : lastOut.status)) as any,
      createdAt: lastOut.createdAt, deliveredAt: lastOut.deliveredAt, readAt: lastOut.readAt,
    },
    receiptsOff: !works || (!anyRead && inbound >= 2),
    ...(stage0 === 'pay' ? { pace: 'pay' as const } : {}),
  });
  if (!due || due.at.getTime() > Date.now()) return null;

  CUR = await loadTexts(opts.workspaceId);
  const t = fuTurn(st, due.kind, new Date());
  if (!t || hasPlaceholders(t.parts)) return null;
  const stage = fuStageOf(st)!;
  const suggestion = await prisma.aiSalesSuggestion.create({
    data: {
      workspaceId: opts.workspaceId,
      contactId: opts.contactId,
      leadId: opts.leadId || null,
      parts: t.parts as any,
      action: 'send_text',
      productFileIds: [] as any,
      actionPayload: { leizpro: t.next, followupKey, fuKey: t.key, fuVars: t.fuVars, fuAt: new Date().toISOString() } as any,
      reasoning: due.kind === 'reactivation'
        ? `Reactivacao: 3 follow-ups sem resposta na ${FU_LABEL[stage]}; ${due.why}.`
        : `Follow-up por etapa, ${FU_LABEL[stage]}: ${t.next.fu!.n} de 3 (${due.why}).`,
      principlesUsed: [] as any,
      modelUsed: stage === 'pay' ? 'leizpro:pagamento' : 'leizpro:etapa',
      status: 'PENDING',
    },
  });
  await syncStage(opts.workspaceId, opts.contactId, t.next);
  return suggestion;
}

// "Licenciatura em lingua francesa" -> "Lingua francesa"
function courseName(c: string): string {
  const t = c.replace(/^(licenciatura|curso|lic\.?)\s+(em|de)\s+/i, '').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// Contacto 1 (modelo da Deise): variante e campos conforme o curso dele.
// Contexto para a regua: curso e disciplinas do exame (editais ou o que ele
// disse). Sem isto a regua nao e enviada (a equipa recebe um aviso).
export function reguaContext(st: LeizProState): { course: string; subjects: string[] } | null {
  if (!st.course) return null;
  const opts = examOptions(st.university, st.course);
  // So disciplinas com conteudo (auditoria 01/12: a regua propos um "Pacote D
  // (Portugues e Ingles)" com o Ingles ainda em producao).
  const all = opts && opts[0].length ? opts[0] : (st.examSubjects || []);
  const subjects = all.filter(isAvailable).slice(0, 2);
  return subjects.length ? { course: st.course, subjects } : null;
}

function joinE(list: string[]): string {
  return list.length <= 1 ? (list[0] || '') : `${list.slice(0, -1).join(', ')} e ${list[list.length - 1]}`;
}

function reguaContact1(st: LeizProState): { key: TemplateKey; vars: Record<string, string> } {
  const ctx = reguaContext(st)!;
  const subs = ctx.subjects;
  const disciplina = st.hardSubject && subs.includes(st.hardSubject) ? st.hardSubject : subs[subs.length - 1];
  return {
    key: 'reguaContact1',
    vars: { curso: courseName(ctx.course), pacote: packageLabel(subs.length, 2), disciplinas: joinE(subs), duracao: '2 meses', disciplina },
  };
}

// Texto e estado do proximo contacto da regua (sem base de dados; o simulador usa-o).
export function reguaTurn(st: LeizProState, texts?: Texts): { parts: string[]; next: LeizProState } {
  if (texts) CUR = texts;
  const n = st.regua?.sent ?? 0;
  let key = REGUA_KEYS[n];
  let extra: Record<string, string> = {};
  if (key === 'reguaContact1') {
    if (reguaContext(st)) ({ key, vars: extra } = reguaContact1(st));
    else key = 'reguaContact1Generic';
  }
  const parts = fill(CUR[key], st, { ...vars(st), ...extra });
  const next: LeizProState = { ...st, regua: { startAt: st.regua?.startAt || new Date().toISOString(), sent: n + 1 }, lastKey: key, lastQuestion: key, retries: 0 };
  return { parts, next };
}

// Depois de editar os textos no painel: reescreve com o texto novo os
// follow-ups (regua e pagamento) que ainda estao por aprovar no Inbox.
export async function refreshPendingFollowups(workspaceId: string): Promise<number> {
  const rows = await prisma.aiSalesSuggestion.findMany({
    where: { workspaceId, status: 'PENDING', modelUsed: { in: ['leizpro:regua', 'leizpro:pagamento', 'leizpro:etapa'] } },
    select: { id: true, modelUsed: true, actionPayload: true },
    take: 500,
  });
  if (!rows.length) return 0;
  CUR = await loadTexts(workspaceId);
  let n = 0;
  for (const r of rows) {
    const next = (r.actionPayload as any)?.leizpro as LeizProState | undefined;
    if (!next) continue;
    let parts: string[];
    if (r.modelUsed === 'leizpro:regua') {
      if (!next.regua || next.regua.sent < 1) continue;
      const prev: LeizProState = { ...INITIAL_STATE, ...next, regua: { ...next.regua, sent: next.regua.sent - 1 } };
      parts = reguaTurn(prev).parts;
    } else {
      const p = r.actionPayload as any;
      const key = (p?.fuKey && p.fuKey in T ? p.fuKey : 'payFollowup') as TemplateKey;
      parts = greetingFor(fill(CUR[key], next, p?.fuVars || { ...vars(next), pacote: next.pkg || 'pacote' }), p?.fuAt ? new Date(p.fuAt) : new Date());
    }
    if (hasPlaceholders(parts)) continue;
    await prisma.aiSalesSuggestion.update({ where: { id: r.id }, data: { parts: parts as any } });
    n += 1;
  }
  return n;
}

// Aviso (uma vez por regua): nao fez o follow-up por falta de curso/disciplinas.
async function warnNoReguaContext(workspaceId: string, contactId: string, leadId: string | null, st: LeizProState, ctxState: LeizProState, sentGeneric = false) {
  if (!st.regua) return;
  const skipKey = `${st.regua.startAt}#sem-contexto`;
  const warned = await prisma.aiSalesSuggestion.findFirst({
    where: { contactId, actionPayload: { path: ['followupKey'], equals: skipKey } }, select: { id: true },
  });
  if (warned) return;
  const why = !ctxState.course
    ? 'nao sei o curso do estudante'
    : `o curso "${ctxState.course}" nao esta nos editais e o estudante nao disse as disciplinas do exame`;
  const notify = sentGeneric
    ? `o 1.o follow-up da regua saiu com o texto generico porque ${why}. Completa o curso e as disciplinas no contacto para os proximos.`
    : `nao fiz o follow-up da regua porque ${why}. Diz-me o curso e as disciplinas, ou faz o follow-up a mao.`;
  const rec = await prisma.aiSalesSuggestion.create({
    data: {
      workspaceId, contactId, leadId,
      parts: [] as any, action: 'wait', productFileIds: [] as any,
      actionPayload: { leizpro: sentGeneric ? st : { ...st, regua: null }, followupKey: skipKey, notify } as any,
      reasoning: sentGeneric ? `Regua: contacto 1 com o texto generico (${why}).` : `Regua de follow-up nao enviada: ${why}.`,
      principlesUsed: [] as any, modelUsed: 'leizpro:regua-sem-contexto', status: 'APPROVED', decidedAt: new Date(),
    },
  });
  await notifyHandoff(workspaceId, contactId, rec).catch(() => {});
  if (!sentGeneric) await syncStage(workspaceId, contactId, { ...st, regua: null });
}

// Limpeza (agendador): follow-ups da regua por aprovar, feitos antes desta
// regra, sem curso/disciplinas -> descartados e aviso a equipa; com contexto
// encontrado nas mensagens -> reescritos com o texto completo.
export async function cleanupPendingReguaWithoutContext(): Promise<number> {
  const rows = await prisma.aiSalesSuggestion.findMany({
    where: { status: 'PENDING', modelUsed: 'leizpro:regua' },
    select: { id: true, workspaceId: true, contactId: true, leadId: true, actionPayload: true },
    take: 500,
  });
  let n = 0;
  for (const r of rows) {
    const next = (r.actionPayload as any)?.leizpro as LeizProState | undefined;
    if (!next?.regua) continue;
    const prev: LeizProState = { ...INITIAL_STATE, ...next, regua: { ...next.regua, sent: Math.max(0, next.regua.sent - 1) } };
    if (reguaContext(prev)) continue;
    const ctx = await contextFromMessages(r.contactId, prev);
    if (reguaContext(ctx)) {
      CUR = await loadTexts(r.workspaceId);
      const { parts, next: n2 } = reguaTurn(ctx);
      if (!hasPlaceholders(parts)) {
        await prisma.aiSalesSuggestion.update({
          where: { id: r.id },
          data: { parts: parts as any, actionPayload: { ...(r.actionPayload as any), leizpro: { ...n2, course: ctx.course, examSubjects: ctx.examSubjects } } as any },
        });
      }
      continue;
    }
    await prisma.aiSalesSuggestion.update({
      where: { id: r.id },
      data: { status: 'DISCARDED', decidedAt: new Date(), reasoning: 'Descartada: follow-up da regua sem curso/disciplinas conhecidos (regra nova).' },
    });
    await warnNoReguaContext(r.workspaceId, r.contactId, r.leadId, prev, ctx);
    n += 1;
  }
  return n;
}

// until: so as mensagens ate a nossa ultima (ao devolver a Leiz, a mensagem do
// estudante ainda por responder fica para a resposta; senao os dados dela ja
// estavam no estado e a resposta "nao trazia nada de novo": 28/11, Dalva e Helena).
async function contextFromMessages(contactId: string, st: LeizProState, until?: Date): Promise<LeizProState> {
  const all = await prisma.message.findMany({
    where: { contactId, isInternal: false, type: 'TEXT', ...(until ? { createdAt: { lte: until } } : {}) },
    orderBy: { createdAt: 'asc' }, take: 80, select: { content: true, direction: true },
  });
  const msgs = all.filter((m) => m.direction === 'INBOUND');
  const texts = msgs.map((m) => m.content || '').filter(Boolean);
  // Nome e universidade: a resposta curta logo a seguir a nossa pergunta
  // ("Posso saber o seu nome e para que universidade..." -> "Rosa" / "UEM").
  let name = st.name;
  let university = st.university;
  let askedName = false;
  for (const m of all) {
    const c = (m.content || '').trim();
    if (m.direction === 'OUTBOUND') { askedName = /\bnome\b/.test(norm(c)); continue; }
    if (!university) university = findUniversityIn(c);
    if (!name && askedName && c.split(/\s+/).length <= 3) {
      const first = c.split(/[\n,]/)[0].trim();
      if (!findUniversityIn(first)) name = validName(first);
    }
  }
  st = { ...st, name, university };
  const course = st.course || findCourseIn(st.university, texts.join(' \n '));
  const subs = new Set(st.examSubjects || []);
  for (const t of texts) {
    const n = norm(t);
    const only = subjectListOnly(t);
    const said = /\b(exame|exames|disciplinas)\b/.test(n) ? findSubjects(t).subjects : [];
    for (const x of [...only, ...said]) subs.add(x);
  }
  return { ...st, course, examSubjects: subs.size ? [...subs] : null };
}

// Gera o proximo contacto da regua para um estudante (chamado pelo agendador).
// Em modo supervisionado fica PENDING (sugestao para aprovar).
export async function generateLeizProFollowup(opts: { workspaceId: string; contactId: string; leadId?: string | null }) {
  let st = await loadState(opts.workspaceId, opts.contactId);
  const due = reguaDue(st);
  if (!due || due.getTime() > Date.now()) return null;
  // 07/12: regua atrasada (parada dias e retomada): so sai o contacto mais recente
  // ja vencido, nunca dois seguidos (Miguel recebeu o 1 e o 2 com 3 minutos de
  // intervalo). A despedida nao sai como primeiro contacto.
  {
    const start = new Date(st.regua!.startAt).getTime();
    let latest = st.regua!.sent;
    while (latest + 1 < REGUA_DAYS.length && start + REGUA_DAYS[latest + 1] * 86_400_000 <= Date.now()
      && !(latest + 1 === REGUA_DAYS.length - 1 && st.regua!.sent === 0)) latest++;
    if (latest > st.regua!.sent) st = { ...st, regua: { ...st.regua!, sent: latest } };
  }
  // Nunca dois follow-ups automaticos a menos de 20 horas um do outro, sem o
  // estudante responder pelo meio (09/12: Isabel e Lucia responderam ao follow-up
  // do compromisso, receberam os pacotes com "hoje as 18h" e o contacto das 18h
  // ficou bloqueado pelo follow-up da manha).
  const lastIn = await prisma.message.findFirst({
    where: { contactId: opts.contactId, direction: 'INBOUND', isInternal: false },
    orderBy: { createdAt: 'desc' }, select: { createdAt: true },
  });
  const fuSince = Math.max(Date.now() - 20 * 3_600_000, lastIn?.createdAt.getTime() ?? 0);
  const recentFu = await prisma.aiSalesSuggestion.findFirst({
    where: {
      contactId: opts.contactId, modelUsed: { in: ['leizpro:regua', 'leizpro:etapa', 'leizpro:pagamento'] },
      status: { in: ['SENT', 'APPROVED', 'EDITED', 'PENDING'] }, createdAt: { gte: new Date(fuSince) },
    },
    select: { id: true },
  });
  if (recentFu) return null;
  const n = st.regua!.sent;
  const followupKey = `${st.regua!.startAt}#${n}`;
  // Ja gerado (ex.: descartado pela equipa = parar a regua): nao repetir.
  // Falhado (ex.: fora das 24 h com o modelo por aprovar) ou descartado por ter
  // ficado 24 h por enviar: volta a tentar, mas so 12 horas depois da falha.
  const exists = await prisma.aiSalesSuggestion.findFirst({
    where: {
      contactId: opts.contactId, actionPayload: { path: ['followupKey'], equals: followupKey }, status: { not: 'FAILED' },
      OR: [{ errorDetail: null }, { NOT: { errorDetail: { startsWith: 'Descartada: mais de 24 horas' } } }],
    },
    select: { id: true },
  });
  if (exists) return null;
  const failedRecently = await prisma.aiSalesSuggestion.findFirst({
    where: { contactId: opts.contactId, actionPayload: { path: ['followupKey'], equals: followupKey }, status: 'FAILED', createdAt: { gte: new Date(Date.now() - 12 * 3_600_000) } },
    select: { id: true },
  });
  if (failedRecently) return null;
  // A equipa escreveu ao estudante depois de a regua arrancar (ex.: respondeu
  // a mao com a Leiz desligada): a regua para, para nao repetir o que disse.
  if (await teamWroteAfterState(opts.workspaceId, opts.contactId)) return null;

  // Sem curso nem disciplinas (atendido a mao, ou curso fora dos editais sem as
  // disciplinas): procura nas mensagens dele; se nao houver, nao envia e avisa.
  // Sem contexto: o contacto 1 sai na mesma com o texto generico (auditoria 01/12:
  // 32 conversas ficaram paradas); a equipa recebe o aviso para completar o curso.
  let ctxState = st;
  if (!reguaContext(st)) ctxState = await contextFromMessages(opts.contactId, st);
  if (!reguaContext(ctxState) && n === 0) {
    await warnNoReguaContext(opts.workspaceId, opts.contactId, opts.leadId || null, st, ctxState, true);
  }

  CUR = await loadTexts(opts.workspaceId);
  const { parts, next: next0 } = reguaTurn(ctxState);
  const next = { ...next0, course: ctxState.course, examSubjects: ctxState.examSubjects };
  if (hasPlaceholders(parts)) return null;
  const suggestion = await prisma.aiSalesSuggestion.create({
    data: {
      workspaceId: opts.workspaceId,
      contactId: opts.contactId,
      leadId: opts.leadId || null,
      parts: parts as any,
      action: 'send_text',
      productFileIds: [] as any,
      actionPayload: { leizpro: next, followupKey } as any,
      reasoning: `Regua de follow-up (Fluxo 6): contacto ${n + 1} de ${REGUA_DAYS.length}, sem resposta desde os pacotes.`,
      principlesUsed: [] as any,
      modelUsed: 'leizpro:regua',
      status: 'PENDING',
    },
  });
  await syncStage(opts.workspaceId, opts.contactId, next);
  return suggestion;
}

// ---- PDF dos pacotes ------------------------------------------------------------
// Produto activo do catalogo cujo nome tem "pacote", com pelo menos um PDF.
export async function findPackagesPdf(workspaceId: string): Promise<{ productId: string; fileIds: string[] } | null> {
  const products = await prisma.product.findMany({
    where: { workspaceId, isActive: true, name: { contains: 'pacote', mode: 'insensitive' } },
    select: { id: true, files: { where: { mimeType: 'application/pdf' }, select: { id: true }, orderBy: { createdAt: 'desc' }, take: 1 } },
    orderBy: { updatedAt: 'desc' },
  });
  const p = products.find((x) => x.files.length > 0);
  return p ? { productId: p.id, fileIds: p.files.map((f) => f.id) } : null;
}

// ---- Concorrencia ---------------------------------------------------------------
// Espera depois da ultima mensagem antes de responder (80 a 100 s, ao acaso;
// eram 30 a 45 s ate a restricao do WhatsApp de 25/11),
// para nao responder enquanto o estudante ainda esta a escrever. Cada mensagem
// nova recomeca a espera (isLatestInbound) e a resposta junta todas.
// LEIZPRO_DEBOUNCE_MS fixa um valor (ex.: para testes).
const DEBOUNCE_FIXED = process.env.LEIZPRO_DEBOUNCE_MS ? Number(process.env.LEIZPRO_DEBOUNCE_MS) : null;
const contactLocks = new Map<string, Promise<void>>();

export async function debounceInbound(workspaceId?: string): Promise<void> {
  // API oficial (28/11): sem risco de restricao por ritmo; so a espera para o
  // estudante acabar de escrever (25 a 35 s).
  const { cloudPrimary } = await import('../metaCloud');
  const cloud = workspaceId ? await cloudPrimary(workspaceId).catch(() => false) : false;
  const ms = DEBOUNCE_FIXED ?? (cloud ? 25_000 + Math.floor(Math.random() * 10_000) : 80_000 + Math.floor(Math.random() * 20_000));
  return new Promise((r) => setTimeout(r, ms));
}

export async function isLatestInbound(contactId: string, messageId: string): Promise<boolean> {
  const last = await prisma.message.findFirst({
    where: { contactId, direction: 'INBOUND', isInternal: false },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  return !last || last.id === messageId;
}

// A equipa assumiu a conversa: a ultima mensagem nossa foi escrita por uma
// pessoa (nao saiu de uma sugestao da Sherone). Nesse caso a Sherone fica
// calada, para nao responder por cima da equipa (conversas reais de 22/11).
export async function teamTookOver(contactId: string): Promise<boolean> {
  const lastOut = await prisma.message.findFirst({
    where: { contactId, direction: 'OUTBOUND', isInternal: false },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true },
  });
  if (!lastOut) return false;
  // "Devolver a Leiz" depois da ultima mensagem da equipa: a Sherone volta.
  const back = await prisma.aiSalesSuggestion.findFirst({
    where: { contactId, modelUsed: 'leizpro:devolvida', createdAt: { gt: lastOut.createdAt } }, select: { id: true },
  });
  if (back) return false;
  const fromSherone = await prisma.aiSalesSuggestion.findFirst({
    where: { contactId, sentMessageIds: { array_contains: [lastOut.id] } },
    select: { id: true },
  });
  return !fromSherone;
}

// A equipa escreveu ao estudante depois do ultimo passo da Sherone (mensagens
// que nao sairam de nenhuma sugestao). Os 20 minutos a seguir a uns pacotes
// enviados a mao nao contam ("amanha as 18h" da equipa faz parte do envio).
export async function teamWroteAfterState(workspaceId: string, contactId: string): Promise<boolean> {
  const last = await prisma.aiSalesSuggestion.findFirst({
    where: { workspaceId, contactId, modelUsed: { startsWith: 'leizpro' }, status: { notIn: ['DISCARDED', 'FAILED'] } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, modelUsed: true },
  });
  if (!last) return false;
  const since = new Date(last.createdAt.getTime() + (last.modelUsed === 'leizpro:regua-manual' ? 20 * 60_000 : 0));
  const outs = await prisma.message.findMany({
    where: { contactId, direction: 'OUTBOUND', isInternal: false, createdAt: { gt: since } },
    select: { id: true }, take: 20,
  });
  for (const m of outs) {
    const fromSherone = await prisma.aiSalesSuggestion.findFirst({ where: { contactId, sentMessageIds: { array_contains: [m.id] } }, select: { id: true } });
    if (!fromSherone) return true;
  }
  return false;
}

// "Devolver a Leiz": a equipa atendeu a mao (Leiz desligada, passou a equipa)
// e devolve a conversa. A Sherone le a conversa para saber em que passo esta:
// boas-vindas do acesso -> acesso activo; numeros de pagamento -> a pagar;
// PDF dos pacotes -> pacotes enviados; senao, o ultimo passo que ela conhecia.
// Nao manda nada por iniciativa propria; responde a proxima mensagem dele.
export async function handBackToLeiz(workspaceId: string, contactId: string, leadId: string | null, userId: string | null): Promise<{ step: Step; summary: string }> {
  let st = await loadState(workspaceId, contactId);
  if (st.step === 'handoff') {
    // O passo antes de passar a equipa.
    const hist = await prisma.aiSalesSuggestion.findMany({
      where: { workspaceId, contactId, modelUsed: { startsWith: 'leizpro' }, status: { notIn: ['DISCARDED', 'FAILED'] } },
      orderBy: { createdAt: 'desc' }, take: 40, select: { actionPayload: true },
    });
    const prev = hist.map((h) => (h.actionPayload as any)?.leizpro).find((s: any) => s && s.step && s.step !== 'handoff' && KNOWN_STEPS.includes(s.step));
    st = { ...st, step: prev ? prev.step : (st.name && st.university ? 'diagnosis' : 'start') };
  }
  const lastOutMsg = await prisma.message.findFirst({
    where: { contactId, direction: 'OUTBOUND', isInternal: false }, orderBy: { createdAt: 'desc' }, select: { createdAt: true },
  });
  st = await contextFromMessages(contactId, st, lastOutMsg?.createdAt);
  // O que a equipa (ou a Sherone) mandou nos ultimos 45 dias.
  const outs = await prisma.message.findMany({
    where: { contactId, direction: 'OUTBOUND', isInternal: false, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } },
    orderBy: { createdAt: 'desc' }, take: 80,
    select: { content: true, type: true, fileName: true, createdAt: true },
  });
  const { WELCOME_RE, parseWelcome, parseExtension, extendAccess } = await import('./access');
  const welcome = outs.find((m) => WELCOME_RE.test(m.content || ''));
  const payIdx = outs.findIndex((m) => /871443442|858395481|canais de pagamento/i.test(m.content || ''));
  const pdfIdx = outs.findIndex((m) => m.type === 'DOCUMENT' && /pacote/i.test(m.fileName || ''));
  let summary: string;
  let inferredHit = false;
  if (welcome) {
    let access = parseWelcome(welcome.content || '', welcome.createdAt, st.snMonths, st.examSubjects?.length ? st.examSubjects.join(' e ') : null);
    // Dias acrescentados pela equipa depois das boas-vindas (da mais antiga para a mais recente).
    for (const m of [...outs].reverse()) {
      const end = access && parseExtension(m.content || '', m.createdAt);
      if (access && end) access = extendAccess(access, end, m.createdAt) || access;
    }
    st = { ...st, step: access ? 'active' : 'followup', access: access || st.access };
    summary = access ? 'acesso activo (boas-vindas encontradas)' : 'boas-vindas sem data de fim: segue como conta criada';
  } else if (outs.some((m) => PAID_RE.test(m.content || ''))) {
    // A equipa ja confirmou o pagamento (auditoria 01/12: clientes pagos continuavam
    // "a pagar" e recebiam follow-ups de venda). A equipa acompanha ate as boas-vindas.
    st = { ...st, step: 'handoff', paidOnce: true, payFollow: null, regua: null };
    summary = 'pagamento ja confirmado pela equipa: sem follow-ups de venda (a equipa acompanha)';
  } else if (payIdx >= 0 && (pdfIdx < 0 || payIdx < pdfIdx)) {
    // Ja estava a pagar com um dia marcado (ex.: sincronizacao "paga 2026-11-30"): mantem o dia.
    const keep = st.step === 'paying' && st.payFollow && !st.payFollow.sent ? st.payFollow : null;
    st = { ...st, step: 'paying', payFollow: keep || { at: new Date(Date.now() + 86_400_000).toISOString(), sent: false } };
    summary = `a pagar${st.pkg ? ` (${st.pkg})` : ''}: recebeu os canais de pagamento`;
  } else if (pdfIdx >= 0) {
    st = { ...st, step: 'pdf_sent', lastKey: 'packagesPdf', lastQuestion: 'packagesPdf' };
    summary = 'recebeu os pacotes';
  } else {
    // A ultima pergunta nossa (da equipa ou da Sherone) diz onde a conversa
    // esta; o passo guardado pode ser de antes (28/11: conversas atendidas a mao
    // durante a restricao; a Leiz repetiu a apresentacao a quem ja a tinha).
    CUR = await loadTexts(workspaceId);
    const inferred = await inferStepFromHistory(contactId);
    if (inferred?.step) {
      st = { ...st, ...inferred };
      inferredHit = true;
      summary = `retoma na ultima pergunta enviada (passo "${st.step}")`;
    } else {
      summary = `continua no passo "${st.step}"`;
    }
  }
  // Nunca voltar a apresentacao a quem ja falou connosco (auditoria 01/12: clientes
  // e estudantes a pagar receberam outra vez "O meu nome e Sherone...").
  if (st.step === 'start' && outs.length) {
    st = { ...st, step: 'diagnosis' };
    summary += '; ja tinha conversa: continua no diagnostico (sem nova apresentacao)';
  }
  const keepKey = st.step === 'pdf_sent' || inferredHit;
  // A ultima mensagem nossa e um follow-up do guia enviado a mao: conta como feito.
  CUR = await loadTexts(workspaceId);
  const lastText = outs.find((m) => m.type === 'TEXT');
  const fuHit = lastText && lastText.createdAt.getTime() === outs[0]?.createdAt.getTime() ? matchFuKey(lastText.content || '') : null;
  if (fuHit) summary += `; o follow-up ${fuHit.n} de 3 da etapa já foi feito à mão`;
  // Depois dos pacotes: os contactos da regua ja enviados (pela Sherone ou a mao,
  // ex.: os 62 de 01/12) contam; a regua continua no contacto seguinte em vez de
  // recomecar ou passar aos follow-ups do pacote.
  let regua: LeizProState['regua'] = null;
  if (st.step === 'pdf_sent' && pdfIdx >= 0) {
    const REGUA_RE = /j[aá] decidiste com qual pacote|lembrei-me de ti|se agora n[aã]o for o momento|diz-me s[oó] "agora n[aã]o"|n[aã]o te vou (incomodar|insistir) mais/i;
    const sentAfter = outs.slice(0, pdfIdx).filter((m) => REGUA_RE.test(m.content || ''));
    if (sentAfter.length) {
      const first = sentAfter[sentAfter.length - 1].createdAt; // mais antigo (outs vem do mais recente)
      regua = { startAt: first.toISOString(), sent: Math.min(sentAfter.length, REGUA_DAYS.length) };
      summary += `; regua: ${regua.sent} de ${REGUA_DAYS.length} contactos ja enviados`;
    }
    // 07/12 (Helena, Paulo, Sadia): os pacotes foram mandados a mao com "Posso falar
    // contigo hoje as 18h...?" e a conversa voltou a Leiz sem regua: o contacto das
    // 18h nunca saia. A hora proposta nessa mensagem passa a ser o inicio da regua.
    if (!regua) {
      const ask = outs.slice(0, pdfIdx + 3).find((m) => /posso falar contigo (hoje|amanh[aã])/i.test(m.content || ''));
      const mm = ask && (ask.content || '').match(/posso falar contigo ((?:hoje|amanh[aã]) [aà]s? \d{1,2}(?:[h:]\d{0,2})?)/i);
      if (ask && mm) {
        const tc = parseTimeChoice(mm[1], null, ask.createdAt);
        // So se ainda nao passou mais de um dia (nao mandar contactos atrasados de uma vez).
        if (tc.kind === 'slot' && tc.at.getTime() > Date.now() - 86_400_000) {
          const label = slotLabel(tc.at);
          regua = { startAt: tc.at.toISOString(), sent: 0 };
          st = { ...st, offered: [{ iso: tc.at.toISOString(), label }] };
          summary += `; regua a partir de ${label}`;
        }
      }
    }
  }
  const next: LeizProState = {
    ...st, retries: 0, fu: regua ? null : fuHit, regua,
    ...(keepKey ? {} : { lastKey: null, lastQuestion: null }),
    ...(st.step === 'paying' ? {} : { payFollow: null }),
  };
  await prisma.aiSalesSuggestion.create({
    data: {
      workspaceId, contactId, leadId,
      parts: [] as any, action: 'wait', productFileIds: [] as any,
      actionPayload: { leizpro: next, handBackBy: userId } as any,
      reasoning: `Conversa devolvida à Leiz pela equipa: ${summary}. A Sherone responde à próxima mensagem do estudante.`,
      principlesUsed: [] as any, modelUsed: 'leizpro:devolvida', status: 'APPROVED', decidedAt: new Date(),
    },
  });
  return { step: next.step, summary };
}

// Sincronizacao em lote ("Aplicar etapas" com opcoes): a equipa diz em que
// etapa esta cada estudante (lido das conversas) e, se quiser, devolve-o a Leiz
// com o pacote e o dia em que disse que pagava. Nada e enviado agora.
export async function syncLeizFromTeam(workspaceId: string, contactId: string, leadId: string | null, o: {
  stageKey: string; pkg?: string | null; payDay?: Date | null; leiz: boolean; reactivate?: boolean;
}): Promise<string> {
  let st = await loadState(workspaceId, contactId);
  st = await contextFromMessages(contactId, st);
  let what = '';
  if (o.stageKey === 'paid') {
    st = { ...st, step: 'handoff', paidOnce: true, payFollow: null, regua: null };
    what = 'pago: a equipa acompanha (boas-vindas activam o acompanhamento do acesso)';
  } else if (o.stageKey === 'chosen' || o.stageKey === 'payFollowup') {
    const day = o.payDay ? nextSendTimeFor(o.payDay) : null;
    st = {
      ...st, step: 'paying', pkg: o.pkg || st.pkg, regua: null,
      payFollow: day ? { at: day.toISOString(), sent: false, day: day.toISOString() } : { at: new Date(Date.now() + 86_400_000).toISOString(), sent: false },
      lastKey: 'paymentChannels', lastQuestion: 'paymentChannels',
    };
    what = `a pagar${st.pkg ? ` (${st.pkg})` : ''}${day ? `: 1.o follow-up a ${day.toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' })} as ${day.toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo', hour: '2-digit', minute: '2-digit' })}` : ': follow-ups pelo compasso da Etapa 3.2'}`;
  } else if (['packages', 'regua1', 'regua2', 'regua3'].includes(o.stageKey)) {
    st = { ...st, step: 'pdf_sent', lastKey: 'packagesPdf', lastQuestion: 'packagesPdf', payFollow: null,
      regua: { startAt: decisionSlot().iso, sent: o.stageKey === 'regua1' ? 1 : o.stageKey === 'regua2' ? 2 : o.stageKey === 'regua3' ? 3 : 0 } };
    what = 'pacotes enviados: a regua continua';
  } else if (o.stageKey === 'presentation') {
    st = { ...st, step: st.step === 'ask_commitment' ? 'ask_commitment' : 'ask_online', lastKey: null, lastQuestion: null, payFollow: null, regua: null };
    what = 'apresentacao';
  } else {
    st = { ...st, step: st.name && st.university ? 'diagnosis' : 'start', payFollow: null, regua: null };
    what = 'diagnostico';
  }
  // Parado ha semanas: a proxima mensagem e a Reactivacao (os 3 follow-ups da etapa
  // contam como feitos), e nao um follow-up normal fora de tempo.
  const fuStage: FuStage = st.step === 'paying' ? 'pay' : st.step === 'pdf_sent' ? 'package' : st.step === 'ask_online' || st.step === 'ask_commitment' ? 'online' : 'course';
  if (o.reactivate) { st = { ...st, regua: null, payFollow: st.step === 'paying' ? { at: new Date().toISOString(), sent: true } : null }; what += ' · Reactivacao'; }
  let next: LeizProState = { ...st, retries: 0, fu: o.reactivate ? { stage: fuStage, n: 3 } : null };
  // Fica com a equipa: a Leiz nao manda regua nem follow-ups (27/11: contactos com
  // tarefa ficavam com a regua agendada e a Sherone ia escrever-lhes).
  if (!o.leiz && next.step !== 'handoff') {
    next = { ...next, step: 'handoff', regua: null, payFollow: null, fu: null };
    what += ' · fica com a equipa';
  }
  await prisma.aiSalesSuggestion.create({
    data: {
      workspaceId, contactId, leadId,
      parts: [] as any, action: 'wait', productFileIds: [] as any,
      actionPayload: { leizpro: next, syncedByTeam: true } as any,
      reasoning: `Sincronizado pela equipa (conversas lidas): ${what}.${o.leiz ? ' Devolvido à Leiz.' : ' Fica com a equipa.'}`,
      principlesUsed: [] as any,
      // "leizpro:devolvida" faz a Sherone voltar a falar nesta conversa.
      modelUsed: o.leiz ? 'leizpro:devolvida' : 'leizpro:sincronizada',
      status: 'APPROVED', decidedAt: new Date(),
    },
  });
  // Tarefas da regua e do pagamento conforme o novo estado (apaga as que ja nao valem).
  const { syncReguaTasks, syncPayTask } = await import('./reguaTasks');
  await syncReguaTasks(workspaceId, contactId, next);
  await syncPayTask(workspaceId, contactId, next);
  return what;
}

// Dia que disse que paga -> 12h desse dia (ou ja, se o dia passou: o
// agendador manda na proxima janela, respeitando o ritmo).
function nextSendTimeFor(day: Date): Date {
  // Dia seguinte ao prometido, as 12h de Maputo.
  const noon = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1, 10));
  return noon.getTime() < Date.now() ? new Date() : noon;
}

// Passo pela ultima pergunta nossa que corresponde a um texto do guia.
// Pagamento confirmado numa mensagem nossa.
// So frases que dizem que JA pagou. 03/12: "Assim que validarmos o pagamento, o teu
// acesso fica activo" (canais de pagamento) e "Assim que mandares o comprovativo,
// activamos o teu acesso" (follow-up) marcavam 21 estudantes como pagos quando a equipa
// mandava uma mensagem a mao, e a Leiz deixava de lhes responder.
const PAID_RE_BASE = /\b(pagamento (ja )?(foi |esta )(validado|confirmado|recebido)|recebemos o (teu )?pagamento|(o teu )?acesso (ja )?(esta|foi) (activ|ativ|liberad|desbloque)\w*|acesso ja (esta )?(activ|ativ)\w*)/i;
export const PAID_RE = {
  test(text: string): boolean {
    return norm(text || '').split(/[.!?\n]+/)
      .some((s) => !/\b(assim que|quando|logo que|apos|depois de|depois que|se (pagares|fizeres|mandares))\b/.test(s) && PAID_RE_BASE.test(s));
  },
};
const INFER_KEYS: Array<[TemplateKey, Step]> = [
  ['paymentChannels', 'paying'], ['askPackage', 'pdf_sent'], ['packagesPdf', 'pdf_sent'], ['liked', 'pdf_sent'],
  ['vaccineCommitment', 'ask_commitment'], ['vaccineOnline', 'ask_online'], ['presencial', 'ask_online'],
  ['connection', 'connection'], ['askCourse', 'diagnosis'], ['askUniCourse', 'diagnosis'], ['askUniOnly', 'diagnosis'],
  ['greeting', 'diagnosis'], ['accountHelp', 'account_help'],
];
// Pedaco caracteristico da pergunta final de um texto do guia. Procura nos textos
// do painel e nos originais (a equipa copia muitas vezes o original).
// Textos antigos do guia, para reconhecer mensagens enviadas antes das mudancas.
const LEGACY_PROBES: Partial<Record<TemplateKey, string[]>> = {
  vaccineCommitment: ['estas mesmo comprometido'],
  fuCommit1: ['estas pronto a para dar o teu melhor', 'estas pronto para dar o teu melhor'],
  fuCommit3: ['quando estiveres pronto'],
  reguaContact1: ['estive a ajudar uma estudante que tambem vai fazer'],
  isFree: ['o capitulo 1 de todas as disciplinas e gratis com videos'],
  // Textos do painel em uso (tratamento por "voce", 726 conversas de 01/12).
  greeting: ['posso saber o seu nome e para que universidade', 'posso saber qual e o teu nome', 'posso saber o teu nome'],
  askNameOnly: ['e qual e o seu nome', 'e qual e o teu nome'],
  askUniCourse: ['e para que universidade e curso pretende', 'e para que universidade pretende'],
  askCourse: ['e para que curso pretende candidatar', 'e para que curso te vais candidatar'],
  packagesPdf: ['posso falar contigo amanha as', 'posso falar contigo hoje as', 'caso tenha alguma duvida pode deixar ficar', 'assim que confirmes com qual dos pacotes'],
  notNow: ['falamos hoje as', 'falamos amanha as', 'nesse dia falo contigo para ver como estas', 'para ver como estas'],
  accountHelp: ['agora e so abrir o link e tocar em', 'manda me um print quando chegares'],
};
function templateProbes(key: TemplateKey): string[] {
  const out = new Set<string>(LEGACY_PROBES[key] || []);
  for (const src of [CUR, T]) {
    const parts = src[key] as readonly string[] | undefined;
    if (!parts?.length) continue;
    const last = norm(parts[parts.length - 1]).replace(/\[[^\]]*\]|\{[^}]*\}/g, '|');
    // Frases da pergunta final, sem pontuacao (o "(a)" e os emojis variam).
    for (const seg of last.split(/[|.!?\n]/).map((x) => x.replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim())) {
      if (seg.length >= 18) out.add(seg);
    }
  }
  return [...out];
}
const flat = (t: string) => norm(t).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ');
// Ja dissemos este texto (ou um paragrafo dele) numa das nossas mensagens? Compara o
// inicio e o fim de cada paragrafo com mais de 30 caracteres (sem acentos/pontuacao).
export function alreadySaid(text: string, history: string[]): boolean {
  const ours = history.filter((l) => l.startsWith('Zona Nerd:')).map((l) => flat(l));
  if (!ours.length) return false;
  const paras = String(text).split(/\n+/).map((p) => flat(p).trim()).filter((p) => p.length >= 30);
  if (!paras.length) return false;
  return paras.every((p) => {
    const head = p.slice(0, 45);
    const tail = p.slice(-45);
    return ours.some((l) => l.includes(head) || l.includes(tail));
  });
}
export async function inferStepFromHistory(contactId: string): Promise<Partial<LeizProState> | null> {
  const outs = await prisma.message.findMany({
    where: { contactId, direction: 'OUTBOUND', isInternal: false, type: 'TEXT' },
    orderBy: { createdAt: 'desc' }, take: 12, select: { content: true },
  });
  // So as nossas 2 ultimas mensagens: reconhecer uma pergunta antiga e retomar
  // dai repetia passos ja feitos (27/11, Rosa: compromisso feito a mao, a Leiz
  // voltou a pedir o nome). Sem reconhecer, a equipa decide.
  // A segunda so conta se a ultima for curta ("😊", "Ok").
  const look = outs.length > 1 && (outs[0].content || '').trim().length < 40 ? outs.slice(0, 2) : outs.slice(0, 1);
  for (const m of look) {
    const hit = matchInferKey(m.content || '');
    if (hit) return hit;
  }
  return null;
}

// Follow-up do guia enviado a mao pela equipa (29/11: a Leiz voltava a mandar o
// mesmo). Devolve a etapa e quantos ja foram contando com este.
export function matchFuKey(content: string): { stage: FuStage; n: number } | null {
  const t = flat(content);
  for (const stage of Object.keys(FU_KEYS) as FuStage[]) {
    for (let i = 0; i < 3; i++) {
      if (templateProbes(FU_KEYS[stage][i]).some((p) => t.includes(p))) return { stage, n: i + 1 };
    }
  }
  // Contactos da regua (do guia ou o texto curto "ja decidiste com qual pacote vais ficar?").
  if ((['reguaContact1', 'reguaContact2', 'reguaFarewell'] as TemplateKey[]).some((k) => templateProbes(k).some((p) => t.includes(p)))
    || /conseguiste ver os pacotes|ja decidiste com qual pacote/.test(t)) return { stage: 'package', n: 1 };
  return null;
}

// Que pergunta do guia esta mensagem nossa fez (exportada para os testes).
export function matchInferKey(content: string): Partial<LeizProState> | null {
  const t = flat(content);
  for (const [key, step] of INFER_KEYS) {
    if (templateProbes(key).some((probe) => t.includes(probe))) return { step, lastKey: key, lastQuestion: key, retries: 0 };
  }
  return null;
}

export async function lastIsOutbound(contactId: string): Promise<boolean> {
  const last = await prisma.message.findFirst({
    where: { contactId, isInternal: false },
    orderBy: { createdAt: 'desc' },
    select: { direction: true },
  });
  return last?.direction === 'OUTBOUND';
}

export async function withContactLock(contactId: string, fn: () => Promise<void>): Promise<void> {
  const prev = contactLocks.get(contactId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  contactLocks.set(contactId, tail);
  try { await run; } finally {
    if (contactLocks.get(contactId) === tail) contactLocks.delete(contactId);
  }
}

// Avisa donos/admins/gestores (passagem para a equipa, ou pagamento a validar).
export async function notifyHandoff(workspaceId: string, contactId: string, suggestion: { reasoning?: string | null; actionPayload?: any; parts?: any; action?: string; status?: string }) {
  const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { firstName: true, lastName: true } });
  const name = [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || 'um estudante';
  const notify = (suggestion.actionPayload as any)?.notify as string | undefined;
  const reason = notify || String(suggestion.reasoning || '').split(/ Passo |\. Intencao/)[0].slice(0, 200);
  // Quem quer comprar, diz que pagou ou tem o acesso trancado: URGENTE (auditoria
  // 01/12: "Quero ficar com o acesso completo" ficou 14 dias sem resposta).
  const urgent = /ja pagou|pagamento|pagar|comprovativo|nao abriu|trancad|acesso|chamada|URGENTE|escolheu o pacote|quer comprar/i.test(reason);
  const tag = urgent ? 'URGENTE: ' : '';
  const recipients = await prisma.user.findMany({
    where: { workspaceId, role: { in: ['OWNER', 'ADMIN', 'MANAGER'] }, isActive: true },
    select: { id: true },
  });
  if (!recipients.length) return;
  await prisma.notification.createMany({
    data: recipients.map((r) => ({
      userId: r.id,
      title: `${tag}${notify ? `Sherone: ${name} precisa da equipa` : `Sherone passou a conversa de ${name}`}`,
      body: reason || 'A conversa precisa de uma pessoa da equipa.',
      type: 'leizpro_handoff',
      link: '/inbox',
    })),
  });
  // Mensagem no WhatsApp para o contacto humano de handoff (Leizy > configuracao).
  try {
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
    const phone = (ws as any)?.aiHandoffContactPhone?.trim();
    if (ws && phone) {
      const c = await prisma.contact.findUnique({ where: { id: contactId }, select: { whatsapp: true, phone: true } });
      const num = c?.whatsapp || c?.phone || '';
      const { sendWhatsAppToDestination } = await import('../dailyTaskDigest');
      await sendWhatsAppToDestination(ws, phone,
        `${urgent ? '🚨 *URGENTE* ' : '🔔 '}*Sherone precisa de ti*\n👤 ${name}${num ? ` (${num})` : ''}\n📝 ${reason || 'A conversa precisa de uma pessoa da equipa.'}${decisionBlock(suggestion)}`);
    }
  } catch (e: any) {
    console.error('[leizpro] aviso por WhatsApp falhou:', e?.message || e);
  }
}

// Conversas passadas a equipa ha mais de 30 minutos sem resposta (das 7h as 21h
// de Maputo): um segundo aviso, uma so vez (auditoria 01/12: cerca de 49
// conversas ficaram horas a espera da equipa).
export async function remindStaleHandoffs(now = new Date()): Promise<number> {
  const h = new Date(now.getTime() + 2 * 3600_000).getUTCHours();
  if (h < 7 || h >= 21) return 0;
  const rows = await prisma.aiSalesSuggestion.findMany({
    where: {
      modelUsed: { startsWith: 'leizpro' }, action: 'handoff',
      createdAt: { lte: new Date(now.getTime() - 30 * 60_000), gte: new Date(now.getTime() - 12 * 3600_000) },
    },
    orderBy: { createdAt: 'desc' }, take: 200,
    select: { id: true, workspaceId: true, contactId: true, createdAt: true, reasoning: true, actionPayload: true },
  });
  let n = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.contactId)) continue;
    seen.add(r.contactId);
    if ((r.actionPayload as any)?.reminded) continue;
    const answered = await prisma.message.findFirst({
      where: { contactId: r.contactId, direction: 'OUTBOUND', isInternal: false, createdAt: { gt: r.createdAt } }, select: { id: true },
    });
    if (answered) continue;
    const mins = Math.round((now.getTime() - r.createdAt.getTime()) / 60_000);
    const why = String(r.reasoning || '').split(/ Passo |\. Intencao/)[0].slice(0, 160);
    await notifyHandoff(r.workspaceId, r.contactId, {
      reasoning: r.reasoning, actionPayload: { notify: `à espera de resposta há ${mins >= 90 ? `${Math.round(mins / 60)} h` : `${mins} min`}: ${why}` },
    }).catch(() => {});
    await prisma.aiSalesSuggestion.update({ where: { id: r.id }, data: { actionPayload: { ...((r.actionPayload as any) || {}), reminded: now.toISOString() } as any } });
    n += 1;
  }
  return n;
}

// Gera a sugestao da Leiz Pro. Devolve o mesmo formato que generateSalesSuggestion
// para o maybeTriggerSalesSuggestion poder tratar igual (socket, modo auto).
export async function generateLeizProSuggestion(opts: {
  workspaceId: string;
  contactId: string;
  leadId?: string | null;
  triggerMessageId?: string | null;
}) {
  let state = await loadState(opts.workspaceId, opts.contactId);
  if (state.step === 'handoff') return null;
  // Sem passo guardado mas a conversa ja vai a meio (contacto LID juntado,
  // atendido a mao, historico sincronizado): nunca recomecar com a saudacao.
  // Le as nossas ultimas mensagens e retoma na pergunta que fizemos; se nao
  // reconhecer nenhuma, passa a equipa (26/11: "Sim" ao compromisso recebeu
  // a apresentacao inicial).
  if (state.step === 'start') {
    const outs = await prisma.message.count({ where: { contactId: opts.contactId, direction: 'OUTBOUND', isInternal: false } });
    if (outs > 0) {
      CUR = await loadTexts(opts.workspaceId);
      const inferred = await inferStepFromHistory(opts.contactId);
      if (!inferred) {
        const d = handoff(state, 'a conversa ja tinha comecado mas a Sherone nao sabe em que passo esta (use "Devolver a Leiz" depois de responder)');
        const suggestion = await prisma.aiSalesSuggestion.create({
          data: {
            workspaceId: opts.workspaceId, contactId: opts.contactId, leadId: opts.leadId || null, triggerMessageId: opts.triggerMessageId || null,
            parts: d.parts as any, action: 'handoff', productFileIds: [] as any,
            actionPayload: { leizpro: d.next } as any, reasoning: d.reason, principlesUsed: [] as any,
            modelUsed: 'leizpro:regras', status: 'PENDING',
          },
        });
        return { suggestion, normalized: { action: 'handoff' }, notify: null };
      }
      state = await contextFromMessages(opts.contactId, { ...state, ...inferred });
    }
  }

  const text = await pendingInboundText(opts.contactId);
  if (!text.trim()) return null;

  // So comeca conversas que vieram do anuncio: a primeira mensagem do contacto
  // (ou a que chegou agora) tem de ser a de gatilho. Os outros ficam com a equipa.
  if (state.step === 'start' && !isTriggerText(text)) {
    const first = await prisma.message.findFirst({
      where: { contactId: opts.contactId, direction: 'INBOUND', isInternal: false },
      orderBy: { createdAt: 'asc' },
      select: { content: true },
    });
    // Contacto novo (a primeira mensagem de sempre e das ultimas 72 horas): a
    // Sherone tambem comeca (28/11). Contactos antigos sem passo ficam com a equipa.
    const firstAny = await prisma.message.findFirst({
      where: { contactId: opts.contactId, isInternal: false }, orderBy: { createdAt: 'asc' }, select: { createdAt: true },
    });
    const isNew = !!firstAny && firstAny.createdAt.getTime() > Date.now() - 72 * 3_600_000;
    if (!isTriggerText(first?.content || '') && !isNew) return null;
  }

  // Colega que vem da parte de alguem ("Vim da parte de Ana. (Codigo de convite:
  // ZN001)"): liga-o ao codigo e a Leiz le a mensagem sem o nome do dono.
  let ref: { text: string; askWho: boolean; code: string | null } = { text, askWho: false, code: null };
  try { ref = await handleInboundReferral(opts.workspaceId, opts.contactId, text); } catch (e: any) {
    console.error('[leizpro] codigo de convite falhou:', e?.message || e);
  }
  let { u, d, so } = await runTurn(state, ref.text, opts.workspaceId, await recentHistory(opts.contactId));
  // Sem codigo (ou com um que nao existe): "Quem te mandou a mensagem?" (guia v38).
  if (ref.askWho && ['start', 'diagnosis'].includes(state.step) && (d.action === 'send_text' || d.action === 'send_pdf')) {
    d = { ...d, parts: [...d.parts, ...fill(CUR.referralWho, d.next, vars(d.next))], reason: `${d.reason}; disse que veio da parte de alguem sem um codigo valido: perguntar quem mandou` };
  }
  // Premio Super Nerd por mensagem: gera o codigo de convite e o link.
  if (d.parts.some((p) => p.includes(CODE_MARK) || p.includes(LINK_MARK))) {
    try {
      const f = await fillReferralMarks(opts.workspaceId, opts.contactId, d.parts, d.next);
      if (f) d = { ...d, parts: f.parts, next: { ...d.next, refCode: f.code }, reason: `${d.reason} (codigo ${f.code})` };
    } catch (e: any) {
      d = handoff(state, `aceitou partilhar a mensagem, mas o codigo de convite nao foi gerado (${e?.message || e}): gerar e enviar a mao`);
    }
  }

  // PDF dos pacotes: do catalogo; sem ele, os pacotes em texto.
  let productId: string | null = null;
  let productFileIds: string[] = [];
  if (d.action === 'send_pdf') {
    const pdf = await findPackagesPdf(opts.workspaceId);
    if (pdf) {
      productId = pdf.productId;
      productFileIds = pdf.fileIds;
    } else {
      d = { ...d, action: 'send_text', parts: packagesTextParts(d.next), reason: `${d.reason} (sem PDF no catalogo: pacotes em texto)` };
    }
  }
  const action = d.action === 'send_pdf' ? 'send_product' : d.action;
  // Resposta escrita pelo Gemini: nos primeiros dias fica a espera de aprovacao
  // (LEIZPRO_IMPROVISE=approve). A equipa recebe o aviso para aprovar ou editar.
  const needsApproval = !!d.improvised && improviseMode() === 'approve';
  if (needsApproval) {
    d = { ...d, notify: `resposta escrita pelo Gemini à espera da tua aprovação: "${d.parts.join(' ').slice(0, 140)}"` };
  }

  const reasoning = [
    d.reason,
    `Passo ${state.step} -> ${d.next.step}.`,
    `Intencao: ${u.intent} (${u.intentSource}).`,
    u.modelError ? `Modelo local indisponivel: ${u.modelError}.` : '',
    so?.used ? `Segunda opiniao (${vertexModel()}): ${so.why}.` : '',
    so?.error ? `Gemini indisponivel (${so.error}): ficou a leitura do modelo local.` : '',
  ].filter(Boolean).join(' ');

  // Aviso a equipa com resposta para decidir no WhatsApp: codigo + rascunho.
  let code: string | null = null;
  let draft: { parts: string[]; next: LeizProState } | null = null;
  if (needsApproval || d.action === 'handoff') code = approvalCode();
  if (d.action === 'handoff' && !/suicid|risco de vida/i.test(d.reason)) {
    const dp = (so as any)?.draft as string[] | undefined;
    const parts = dp?.length ? dp : await writeDraft(state, ref.text, await recentHistory(opts.contactId));
    if (parts?.length) draft = { parts, next: { ...state, retries: 0 } };
  }

  const suggestion = await prisma.aiSalesSuggestion.create({
    data: {
      workspaceId: opts.workspaceId,
      contactId: opts.contactId,
      leadId: opts.leadId || null,
      triggerMessageId: opts.triggerMessageId || null,
      parts: d.parts as any,
      action,
      productId,
      productFileIds: productFileIds as any,
      actionPayload: { leizpro: d.next, understood: { ...u }, ...(so ? { secondOpinion: so } : {}), ...(d.improvised ? { improvised: true } : {}), ...(d.notify ? { notify: d.notify } : {}), ...(code ? { code } : {}), ...(draft ? { draft } : {}) } as any,
      reasoning,
      principlesUsed: [] as any,
      modelUsed: `leizpro:${so?.used ? vertexModel() : (u.modelUsed || 'regras')}`,
      // "Nao responder" nao precisa de decisao: fica ja resolvida.
      status: d.action === 'wait' ? 'APPROVED' : 'PENDING',
      ...(d.action === 'wait' ? { decidedAt: new Date() } : {}),
    },
  });
  // Pipeline (a passagem a equipa nao muda a etapa) e tarefas da regua.
  await syncStage(opts.workspaceId, opts.contactId, d.next);
  return { suggestion, normalized: { action }, notify: d.notify || null, needsApproval };
}

export { LEIZPRO_MODEL, AVAILABLE_SUBJECTS };

// Mensagens do Premio Super Nerd por mensagem enviadas pela pagina Convites
// (premios e ponto da situacao), com os textos do painel.
export async function referralMessage(workspaceId: string, key: TemplateKey, name: string | null, v: Record<string, string>): Promise<string[]> {
  CUR = await loadTexts(workspaceId);
  return fill(CUR[key], { ...INITIAL_STATE, name }, v).map(singularFalta);
}
// "Faltam 1 para..." (10/12): com 1 em falta o verbo fica no singular.
export function singularFalta(p: string): string {
  return p.replace(/\b([Ff])altam 1\b(?!\d)/g, (_m, f) => `${f}alta só 1`);
}

// Texto a decidir no WhatsApp (a resposta por aprovar, ou o rascunho da passagem).
function decisionBlock(s: { actionPayload?: any; parts?: any; action?: string; status?: string }): string {
  const p = s.actionPayload || {};
  const code = p.code as string | undefined;
  const pending = s.status === 'PENDING' && s.action !== 'handoff' && Array.isArray(s.parts) ? (s.parts as string[]).filter((x) => typeof x === 'string' && x.trim() && !x.startsWith('<<')) : [];
  const text = pending.length ? pending : (p.draft?.parts || []);
  if (!code) return '\n\nAbre o Klaru > Mensagens para responder.';
  const body = text.length ? `\n\n💬 *${pending.length ? 'Resposta à espera de aprovação' : 'Resposta que eu proponho'}:*\n${text.join('\n\n')}` : '\n\n(Sem resposta proposta.)';
  return `${body}\n\nResponde aqui:\n${text.length ? `*OK ${code}* = envia\n` : ''}*EDITAR ${code}* e o texto novo = envia o teu texto\n*NAO ${code}* = não envia nada`;
}

// ---- Mensagens da equipa (28/11) -------------------------------------------------
// A equipa escreveu (no telemovel ou no CRM) e a Sherone continua: le as
// mensagens dela (passo, pacotes, pagamento) e o dia combinado ("ficamos com
// quarta", "amanha as 18h") para agendar o proximo contacto.
export async function absorbTeamMessages(workspaceId: string, contactId: string, leadId: string | null): Promise<string> {
  const lastStep = await prisma.aiSalesSuggestion.findFirst({
    where: { workspaceId, contactId, modelUsed: { startsWith: 'leizpro' }, status: { notIn: ['DISCARDED', 'FAILED'] } },
    orderBy: { createdAt: 'desc' }, select: { createdAt: true },
  });
  const teamMsgs = await prisma.message.findMany({
    where: {
      contactId, direction: 'OUTBOUND', isInternal: false, type: 'TEXT', NOT: { status: 'FAILED' },
      ...(lastStep ? { createdAt: { gt: lastStep.createdAt } } : {}),
    },
    orderBy: { createdAt: 'desc' }, take: 4, select: { id: true, content: true, createdAt: true },
  });
  const r = await handBackToLeiz(workspaceId, contactId, leadId, null);
  // Dia combinado numa mensagem da equipa (ou na resposta do estudante a ela).
  // So conta uma marcacao: um dia com hora ("amanha as 18h", "quarta as 10h") ou
  // um verbo de marcacao ("falamos amanha", "ficamos com quarta"). Os textos da
  // regua e do guia ("Hoje estive a ajudar uma estudante...") nao sao marcacoes
  // (auditoria 01/12: reiniciavam a regua ou saltavam contactos).
  const DAY_RE = /amanh|hoje|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo/i;
  const HOUR_RE = /\b\d{1,2}\s*(h|horas)\b|\bàs? \d{1,2}\b/i;
  const BOOK_RE = /\b(falamos|falo contigo|ligo|ligamos|combinad[oa]|ficamos|marcad[oa]|volto a falar|voltamos a falar|pode ser|posso falar contigo|te ligo|contacto)\b/i;
  const GUIDE_RE = /estive a ajudar|lembrei-me de ti|já decidiste com qual pacote|canais de pagamento/i;
  const withDay = teamMsgs.find((m) => {
    const c = m.content || '';
    if (GUIDE_RE.test(c) || !DAY_RE.test(c)) return false;
    return HOUR_RE.test(c) || BOOK_RE.test(c);
  });
  if (!withDay) return r.summary;
  let tc = parseTimeChoice(withDay.content || '', null, withDay.createdAt);
  if (tc.kind === 'day_only') tc = parseTimeChoice(`${withDay.content} as 18h`, null, withDay.createdAt);
  if (tc.kind !== 'slot' || tc.at.getTime() < Date.now() - 3_600_000) return r.summary;
  const at = tc.at.toISOString();
  let st = await loadState(workspaceId, contactId);
  st = st.step === 'pdf_sent' ? { ...st, regua: { startAt: at, sent: 0 }, offered: [{ iso: at, label: slotLabel(tc.at, withDay.createdAt) }] }
    : st.step === 'paying' ? { ...st, payFollow: { at, sent: false, day: at } }
    : { ...st, fuAt: at };
  const label = slotLabel(tc.at, new Date());
  await prisma.aiSalesSuggestion.create({
    data: {
      workspaceId, contactId, leadId, parts: [] as any, action: 'wait', productFileIds: [] as any,
      actionPayload: { leizpro: st, teamDayFrom: withDay.id } as any,
      reasoning: `A equipa combinou com o estudante: próximo contacto ${label}.`,
      principlesUsed: [] as any, modelUsed: 'leizpro:devolvida', status: 'APPROVED', decidedAt: new Date(),
    },
  });
  if (st.step === 'pdf_sent' || st.step === 'paying') {
    const { syncReguaTasks, syncPayTask } = await import('./reguaTasks');
    await syncReguaTasks(workspaceId, contactId, st);
    await syncPayTask(workspaceId, contactId, st);
  }
  return `${r.summary}; próximo contacto ${label}`;
}

// ---- Aprovar pelo WhatsApp (02/12) ------------------------------------------------
// O aviso "Sherone precisa de ti" leva a resposta proposta (por aprovar, ou um
// rascunho quando passa a equipa) e um codigo de 4 digitos. A pessoa da equipa
// responde no WhatsApp "OK 1234", "NAO 1234" ou "EDITAR 1234 <texto>".
export function approvalCode(): string {
  return String(1000 + Math.floor(Math.random() * 9000));
}

// Rascunho para a equipa rever quando a Leiz passa a conversa (uma pessoa decide).
export async function writeDraft(st: LeizProState, rawText: string, history: string[]): Promise<string[] | null> {
  if (!vertexEnabled()) return null;
  try {
    const system = [
      SO_SYSTEM,
      'Desta vez uma pessoa da equipa vai rever a tua resposta antes de ela sair.',
      'Escreve a melhor resposta para a mensagem nova: 1 a 3 mensagens curtas de WhatsApp, em portugues de Mocambique, tratando por tu, no tom da Sherone (simpatica, directa, um emoji no maximo).',
      'Usa SO os factos do guia. Se a resposta precisa de algo que os factos nao dizem (ex.: confirmar um pagamento), diz que vais confirmar e voltas ja.',
      'Quando fizer sentido, termina a voltar a pergunta da etapa.',
      'Responde SO com JSON: {"resposta": [texto, ...]}.',
      `\n\nFACTOS DO GUIA:\n${guideFacts()}`,
    ].join(' ');
    const q = lastQuestionText(st);
    const prompt = [
      `Etapa: a equipa acabou de perguntar ${expectingFor(st)}.`,
      q ? `Pergunta da etapa: ${q}` : '',
      `Dados que ja temos: nome=${st.name || '?'}, universidade=${st.university || '?'}, curso=${st.course || '?'}, pacote=${st.pkg || '?'}.`,
      studentFacts(st),
      history.length ? `Conversa (da mais antiga para a mais recente):\n${history.join('\n')}` : '',
      `Mensagem nova do estudante:\n${rawText.slice(0, 1200)}`,
    ].filter(Boolean).join('\n');
    const r = await askVertex(system, prompt);
    const parts = (Array.isArray(r.json?.resposta) ? r.json.resposta : [r.json?.resposta])
      .map((p: unknown) => String(p ?? '').trim()).filter(Boolean).slice(0, 3);
    return parts.length ? parts : null;
  } catch (e: any) {
    console.error('[leizpro] rascunho para a equipa falhou:', e?.message || e);
    return null;
  }
}

const digits = (v: string | null | undefined) => String(v || '').replace(/\D/g, '').slice(-9);

// O contacto e a pessoa da equipa que recebe os avisos? (a Leiz nunca lhe responde)
export async function isHandoffContact(workspaceId: string, contactId: string): Promise<boolean> {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
  const phone = digits((ws as any)?.aiHandoffContactPhone);
  if (phone.length < 9) return false;
  const c = await prisma.contact.findUnique({ where: { id: contactId }, select: { phone: true, whatsapp: true } });
  return digits(c?.whatsapp) === phone || digits(c?.phone) === phone;
}

// O texto do EDITAR traz o proprio aviso colado (27/12: uma estudante recebeu
// "Sherone precisa de ti" com o numero dela)? Esse texto nunca vai ao estudante.
export function hasInternalAlertText(text: string): boolean {
  const t = String(text || '').normalize('NFD').replace(/[\u0300-\u036f*_]/g, '').toLowerCase();
  return /sherone precisa de ti|resposta a espera de aprovacao|a espera da tua aprovacao|resposta que eu proponho|responde aqui:|\b(ok|nao|editar)\s+\d{4}\s*(=|e o texto novo)/.test(t);
}

// Resposta da equipa no WhatsApp: "OK 1234", "NAO 1234", "EDITAR 1234 texto".
export async function handleTeamReply(workspaceId: string, text: string, io?: any): Promise<boolean> {
  const m = String(text || '').trim().match(/^(ok|sim|envia|enviar|n[aã]o|nao envia|editar|edita|edit)\s*[#:]?\s*(\d{4})\b[\s:,.-]*([\s\S]*)$/i);
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
  const phone = String((ws as any)?.aiHandoffContactPhone || '').trim();
  const { sendWhatsAppToDestination } = await import('../dailyTaskDigest');
  const reply = (body: string) => (phone ? sendWhatsAppToDestination(ws, phone, body).catch(() => false) : Promise.resolve(false));
  if (!m) {
    // So quando parece mesmo um comando ("ok 12", "editar ..."): um "Ok obrigado" nao.
    if (/^\s*(ok|sim|n[aã]o)\s*#?\d{2,6}\b|^\s*edita/i.test(text)) {
      await reply('Não encontrei o código. Responde assim: *OK 1234* (envia), *NAO 1234* (não envia) ou *EDITAR 1234* seguido do texto novo.');
      return true;
    }
    return false;
  }
  const cmd = m[1].toLowerCase().startsWith('n') ? 'nao' : m[1].toLowerCase().startsWith('edit') ? 'editar' : 'ok';
  const code = m[2];
  const edited = m[3].replace(/^[\s=]+/, '').trim(); // "EDITAR 1234 = texto": o "=" nao faz parte
  const rec = await prisma.aiSalesSuggestion.findFirst({
    where: { workspaceId, modelUsed: { startsWith: 'leizpro' }, actionPayload: { path: ['code'], equals: code }, createdAt: { gte: new Date(Date.now() - 3 * 86_400_000) } },
    orderBy: { createdAt: 'desc' },
    include: { contact: { select: { firstName: true, lastName: true } } },
  });
  if (!rec) { await reply(`Não encontrei nada com o código ${code} (só guardo 3 dias).`); return true; }
  const name = [rec.contact?.firstName, rec.contact?.lastName].filter(Boolean).join(' ') || 'o estudante';
  const p = (rec.actionPayload as any) || {};
  if (p.teamDecision) { await reply(`O ${code} (${name}) já tinha sido tratado.`); return true; }
  if (cmd === 'editar' && !edited) { await reply(`Escreve o texto novo a seguir ao código: *EDITAR ${code} o teu texto*.`); return true; }
  if (cmd === 'editar' && hasInternalAlertText(edited)) {
    // Nao marca como tratado: o codigo continua a servir para a segunda tentativa.
    await reply(`⚠️ Não enviei nada a ${name}: o texto traz o aviso interno colado. Escreve só o texto para o estudante: *EDITAR ${code} o teu texto*.`);
    return true;
  }
  // A conversa ja teve resposta (no CRM ou no telemovel) depois deste aviso: nao envia.
  const answered = await prisma.message.findFirst({
    where: { contactId: rec.contactId, direction: 'OUTBOUND', isInternal: false, createdAt: { gt: rec.createdAt } }, select: { id: true },
  });
  const mark = (v: string) => prisma.aiSalesSuggestion.update({ where: { id: rec.id }, data: { actionPayload: { ...p, teamDecision: v, teamDecisionAt: new Date().toISOString() } as any } });
  if (cmd === 'nao') {
    await mark('nao');
    if (rec.status === 'PENDING' && rec.action !== 'handoff') {
      await prisma.aiSalesSuggestion.update({ where: { id: rec.id }, data: { status: 'DISCARDED', decidedAt: new Date(), errorDetail: 'Descartada pela equipa (WhatsApp)' } });
    }
    await reply(`👍 Não enviei nada a ${name}. A conversa fica com a equipa.`);
    return true;
  }
  if (answered && cmd !== 'editar') { await mark('ja respondida'); await reply(`A conversa com ${name} já teve resposta depois do aviso: não enviei nada.`); return true; }
  const { autoDispatchSuggestion } = await import('../autoDispatchSalesSuggestion');
  const newParts = cmd === 'editar' ? edited.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean) : null;
  if (rec.action !== 'handoff' && rec.status === 'PENDING') {
    // Sugestao por aprovar: envia (ou edita e envia) a propria sugestao.
    if (newParts) await prisma.aiSalesSuggestion.update({ where: { id: rec.id }, data: { parts: newParts as any, reasoning: `${rec.reasoning || ''} [Editada pela equipa no WhatsApp]` } });
    await mark(cmd);
    await autoDispatchSuggestion(rec.id, io);
  } else if (rec.action === 'handoff' && (p.draft?.parts?.length || newParts)) {
    // Passagem a equipa com rascunho: cria a resposta e envia; a Leiz retoma a conversa.
    const parts = newParts || p.draft.parts;
    const next = p.draft?.next || p.leizpro;
    const created = await prisma.aiSalesSuggestion.create({
      data: {
        workspaceId, contactId: rec.contactId, leadId: rec.leadId, parts: parts as any, action: 'send_text', productFileIds: [] as any,
        actionPayload: { leizpro: next, fromHandoff: rec.id } as any,
        reasoning: `Resposta ${newParts ? 'escrita' : 'aprovada'} pela equipa no WhatsApp (passagem ${code}).`,
        principlesUsed: [] as any, modelUsed: 'leizpro:equipa-whatsapp', status: 'PENDING',
      },
    });
    await mark(cmd);
    await autoDispatchSuggestion(created.id, io);
  } else {
    await reply(`O ${code} (${name}) não tem texto para enviar. Escreve: *EDITAR ${code} o teu texto*.`);
    return true;
  }
  await reply(`✅ Enviado a ${name}.`);
  return true;
}
