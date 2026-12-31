// Agendador da regua de follow-up da Leiz Pro (Fluxo 6 do guia).
//
// Corre a cada minuto:
//  1. Pacotes enviados a mao pela equipa (PDF com "pacote" no nome): arranca a
//     regua a contar do dia combinado na mensagem ("amanha as 18h") ou, sem
//     ele, do dia seguinte as 18h.
//  2. Para cada estudante que recebeu os pacotes e ainda nao respondeu, gera o
//     contacto da regua quando chega a hora (dia combinado, +3 dias, despedida
//     aos 9 dias). Em modo supervisionado fica como sugestao para aprovar; em
//     modo automatico e enviado logo.
//  3. Follow-ups por etapa (guia v31): da pergunta do curso ao comprovativo e
//     no Premio Embaixador, 3 por etapa, a hora conforme os tiques do WhatsApp
//     (fuTiming.ts), e a Reactivacao 2 a 3 semanas depois do 3.o. A etapa
//     "Follow-up de pagamento" muda quando o 1.o de pagamento e enviado.
//  4. Acesso activo (guia v34, Fluxo 7): quando a equipa manda as boas-vindas
//     ("O teu acesso ja esta activo ... ate [DATA DE FIM]"), le as datas e manda
//     a mensagem a meio do acesso e as duas de renovacao.
//
// Ritmo (para o WhatsApp nao restringir o numero, como a 25/11): as mensagens
// por iniciativa da Sherone (regua, follow-ups, acesso) saem so nas janelas
// das 12h-13h e 18h-20h, uma de cada vez, com 6 a 9 minutos entre elas, no
// maximo 8 por hora e 40 por dia (metade ate 03/12, depois da restricao). As
// respostas a quem escreveu nao contam. O que nao couber fica para a vez seguinte.

import prisma from '../prisma';
import {
  isLeizProWorkspace, loadState, reguaDue, accessTurn, loadTextsFor, generateLeizProFollowup, generateLeizProStageFollowup, fuStageOf, withContactLock, cleanupPendingReguaWithoutContext, remindStaleHandoffs, lastOutFitsStage, isHandoffContact,
  teamTookOver, teamWroteAfterState, absorbTeamMessages, lastIsOutbound,
} from './engine';
import { decisionSlot, parseTimeChoice, slotLabel } from './schedule';
import { moveToStage, syncStage, syncReguaStage, syncPayStage } from './pipeline';
import { syncReguaTasks, syncPayTask, tasksPaused, clearLeizTasks, clearOrphanLeizTasks } from './reguaTasks';

import { WELCOME_RE, EXTEND_HINT, parseWelcome, parseExtension, extendAccess, accessDue, accessStale } from './access';
import { inSendWindow } from './fuTiming';

// Mensagem do estudante "tratada": a Sherone decidiu nao responder (wait), ou a
// resposta dela ficou 24 h por aprovar e foi descartada (07/12: "Crt", "dou-te
// resposta amanha" a seguir aos pacotes -> a regua ficava parada para sempre;
// Deise, Skyny). Perguntas ("?") continuam a parar o follow-up.
const HANDLED_OR = [
  { action: 'wait', status: 'APPROVED' as const },
  { status: 'DISCARDED' as const, errorDetail: { startsWith: 'Descartada: mais de 24 horas' } },
];
const PROACTIVE = ['leizpro:regua', 'leizpro:etapa', 'leizpro:pagamento', 'leizpro:acesso-msg'];
const WARMUP_UNTIL = new Date('2026-12-03T00:00:00+02:00');
export const PACE = { gapMin: 6, gapJitter: 4, perHour: 8, perDay: 40 };

// Pode sair agora mais uma mensagem por iniciativa da Sherone neste workspace?
// API oficial (28/11): o limite e o da Meta (250 contactos novos por dia no
// nivel actual); so um espacamento curto e as janelas do guia.
export const CLOUD_PACE = { gapMin: 1, gapJitter: 2, perHour: 60, perDay: 200 };

export async function proactiveSlotFree(workspaceId: string, now = new Date()): Promise<boolean> {
  if (!inSendWindow(now)) return false;
  const { cloudPrimary } = await import('../metaCloud');
  const cloud = await cloudPrimary(workspaceId).catch(() => false);
  const P = cloud ? CLOUD_PACE : PACE;
  const warm = !cloud && now.getTime() < WARMUP_UNTIL.getTime();
  const perHour = warm ? P.perHour / 2 : P.perHour;
  const perDay = warm ? P.perDay / 2 : P.perDay;
  const recent = await prisma.aiSalesSuggestion.findMany({
    where: {
      workspaceId, modelUsed: { in: PROACTIVE }, action: { in: ['send_text', 'send_pdf', 'send_product'] },
      status: { notIn: ['DISCARDED', 'FAILED'] }, createdAt: { gte: new Date(now.getTime() - 86_400_000) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true },
  });
  if (recent.length >= perDay) return false;
  if (recent.filter((r) => r.createdAt.getTime() > now.getTime() - 3_600_000).length >= perHour) return false;
  const last = recent[0];
  if (last) {
    // 6 a 9 minutos (ate 03/12: 12 a 15), variando de mensagem para mensagem.
    const jitter = [...last.id].reduce((a, c) => a + c.charCodeAt(0), 0) % P.gapJitter;
    const gap = ((warm ? 2 * P.gapMin : P.gapMin) + jitter) * 60_000;
    if (now.getTime() - last.createdAt.getTime() < gap) return false;
  }
  return true;
}

// Reactivacoes (alunos parados ha semanas, sincronizados com "reactivar"):
// ritmo proprio, mais lento, porque sao numeros frios. No maximo 15 por dia,
// 40 a 45 minutos entre elas, das 9h as 20h de Maputo. Sozinhas, espalham-se
// pelos dias seguintes sem ser preciso aplicar por partes.
export const REACT_PACE = { perDay: 15, gapMin: 40, gapJitter: 6, fromHour: 9, toHour: 20 };
// Pela API oficial: ate 40 por dia, 8 a 13 minutos entre elas (numeros frios:
// cada bloqueio baixa a qualidade do numero na Meta).
export const REACT_PACE_CLOUD = { perDay: 40, gapMin: 8, gapJitter: 6, fromHour: 9, toHour: 20 };
export async function reactivationSlotFree(workspaceId: string, now = new Date()): Promise<boolean> {
  const { cloudPrimary } = await import('../metaCloud');
  const RP = (await cloudPrimary(workspaceId).catch(() => false)) ? REACT_PACE_CLOUD : REACT_PACE;
  const { maputoHour } = await import('./fuTiming');
  const h = maputoHour(now);
  if (h < RP.fromHour || h >= RP.toHour) return false;
  const recent = await prisma.aiSalesSuggestion.findMany({
    where: {
      workspaceId, modelUsed: { in: PROACTIVE }, actionPayload: { path: ['fuKey'], equals: 'reactivation' },
      status: { notIn: ['DISCARDED', 'FAILED'] }, createdAt: { gte: new Date(now.getTime() - 86_400_000) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true },
  });
  if (recent.length >= RP.perDay) return false;
  const last = recent[0];
  if (last) {
    const jitter = [...last.id].reduce((a, c) => a + c.charCodeAt(0), 0) % RP.gapJitter;
    if (now.getTime() - last.createdAt.getTime() < (RP.gapMin + jitter) * 60_000) return false;
  }
  return true;
}

// Sugestoes da Sherone por enviar que ja nao servem: a conversa avancou (alguem
// respondeu depois) ou tem mais de 24 horas (ex.: WhatsApp desligado a 25/11).
async function discardStalePending(): Promise<void> {
  const pend = await prisma.aiSalesSuggestion.findMany({
    where: { status: 'PENDING', modelUsed: { startsWith: 'leizpro' } },
    select: { id: true, contactId: true, createdAt: true },
    take: 500,
  });
  for (const p of pend) {
    const old = p.createdAt.getTime() < Date.now() - 24 * 3_600_000;
    // Mais de 15 minutos: uma sugestao a ser enviada agora (modo automatico) nao conta.
    const answered = !old && p.createdAt.getTime() < Date.now() - 15 * 60_000 && await prisma.message.findFirst({
      where: { contactId: p.contactId, direction: 'OUTBOUND', isInternal: false, createdAt: { gt: p.createdAt } }, select: { id: true },
    });
    if (old || answered) {
      await prisma.aiSalesSuggestion.update({
        where: { id: p.id },
        data: { status: 'DISCARDED', decidedAt: new Date(), errorDetail: old ? 'Descartada: mais de 24 horas por enviar' : 'Descartada: a conversa avançou (já foi respondida)' },
      });
    }
  }
}

// 09/12: os follow-ups pararam as 18h41 (as respostas continuaram): uma volta
// ficou presa (envio sem resposta) e "running" nunca voltou a false. Uma volta
// com mais de 15 minutos ja nao bloqueia as seguintes.
let running = false;
let runningSince = 0;
let runId = 0;
export const STUCK_RUN_MS = 15 * 60_000;

async function dispatch(io: any, workspaceId: string, suggestion: any): Promise<void> {
  if (io) io.to(`workspace:${workspaceId}`).emit('aiSales:suggestion', suggestion);
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { aiSalesMode: true } });
  if (ws?.aiSalesMode === 'auto') {
    const { autoDispatchSuggestion } = await import('../autoDispatchSalesSuggestion');
    await autoDispatchSuggestion(suggestion.id, io);
  }
}

// 4a. Boas-vindas da equipa -> acesso activo (datas de inicio e fim).
async function startAccessFromWelcome(): Promise<void> {
  const since = new Date(Date.now() - 3 * 86_400_000);
  const msgs = await prisma.message.findMany({
    where: {
      direction: 'OUTBOUND', isInternal: false, createdAt: { gte: since },
      OR: [{ content: { contains: 'está activo', mode: 'insensitive' } }, { content: { contains: 'esta activo', mode: 'insensitive' } },
        { content: { contains: 'está ativo', mode: 'insensitive' } }, { content: { contains: 'esta ativo', mode: 'insensitive' } }],
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, contactId: true, content: true, createdAt: true, contact: { select: { workspaceId: true } } },
    take: 500,
  });
  const seen = new Set<string>();
  for (const m of msgs) {
    if (!m.contactId || seen.has(m.contactId) || !WELCOME_RE.test(m.content || '')) continue;
    seen.add(m.contactId);
    const workspaceId = m.contact?.workspaceId;
    if (!workspaceId || !(await isLeizProWorkspace(workspaceId))) continue;
    const done = await prisma.aiSalesSuggestion.findFirst({
      where: { contactId: m.contactId, actionPayload: { path: ['welcomeMsgId'], equals: m.id } }, select: { id: true },
    });
    if (done) continue;
    const st = await loadState(workspaceId, m.contactId);
    const access = parseWelcome(m.content || '', m.createdAt, st.snMonths, st.examSubjects?.length ? st.examSubjects.join(' e ') : null);
    const next = access
      ? { ...st, step: 'active' as const, access, lastKey: null, lastQuestion: null, retries: 0, fu: null, regua: null, payFollow: null }
      : st;
    const lead = await prisma.lead.findFirst({ where: { contactId: m.contactId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    await prisma.aiSalesSuggestion.create({
      data: {
        workspaceId, contactId: m.contactId, leadId: lead?.id || null,
        parts: [] as any, action: 'wait', productFileIds: [] as any,
        actionPayload: { leizpro: next, welcomeMsgId: m.id } as any,
        reasoning: access
          ? `Boas-vindas enviadas pela equipa: acesso de ${new Date(access.start).toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' })} a ${new Date(access.end).toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' })}${access.subjects ? ` (${access.subjects})` : ''}. A Sherone manda a mensagem a meio do acesso e a da renovação.`
          : 'Boas-vindas enviadas pela equipa, mas não consegui ler a data de fim ("até 24/12" ou "até 24 de dezembro") nem sei a duração do pacote: sem mensagens a meio do acesso e de renovação.',
        principlesUsed: [] as any,
        modelUsed: 'leizpro:acesso',
        status: 'APPROVED',
        decidedAt: new Date(),
      },
    });
    if (access) await syncStage(workspaceId, m.contactId, next);
  }
}

// 4a2. A equipa acrescentou dias ("... termina a 3 de Janeiro"): nova data de fim.
// So para quem ja tem acesso com data; os outros nao recebem mensagens de renovacao.
export async function extendAccessFromTeam(): Promise<void> {
  const msgs = await prisma.message.findMany({
    where: {
      direction: 'OUTBOUND', isInternal: false, status: { not: 'FAILED' }, createdAt: { gte: new Date(Date.now() - 3 * 86_400_000) },
      content: { contains: EXTEND_HINT, mode: 'insensitive' },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, contactId: true, content: true, createdAt: true, contact: { select: { workspaceId: true } } },
    take: 500,
  });
  const seen = new Set<string>();
  for (const m of msgs) {
    if (!m.contactId || seen.has(m.contactId)) continue;
    const end = parseExtension(m.content || '', m.createdAt);
    if (!end) continue;
    seen.add(m.contactId);
    const contactId = m.contactId;
    const workspaceId = m.contact?.workspaceId;
    if (!workspaceId || !(await isLeizProWorkspace(workspaceId))) continue;
    await withContactLock(contactId, async () => {
      const done = await prisma.aiSalesSuggestion.findFirst({
        where: { contactId, actionPayload: { path: ['extendMsgId'], equals: m.id } }, select: { id: true },
      });
      if (done) return;
      const st = await loadState(workspaceId, contactId);
      const access = st.access ? extendAccess(st.access, end, m.createdAt) : null;
      if (!access) return;
      // Um "obrigada" a este aviso nao e resposta a mensagem de renovacao.
      const wasRenew = st.lastKey === 'renew1' || st.lastKey === 'renew2';
      const next = { ...st, access, ...(st.step === 'active' && wasRenew ? { lastKey: null, lastQuestion: null, retries: 0 } : {}) };
      const lead = await prisma.lead.findFirst({ where: { contactId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
      await prisma.aiSalesSuggestion.create({
        data: {
          workspaceId, contactId, leadId: lead?.id || null,
          parts: [] as any, action: 'wait', productFileIds: [] as any,
          actionPayload: { leizpro: next, extendMsgId: m.id } as any,
          reasoning: `A equipa acrescentou dias ao acesso: termina a ${end.toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' })}. A renovação passa a contar desta data.`,
          principlesUsed: [] as any, modelUsed: 'leizpro:acesso', status: 'APPROVED', decidedAt: new Date(),
        },
      });
    });
  }
}

// 4b. A meio do acesso e renovacao.
async function runAccessMessages(io: any, disabled: (ws: string, c: string) => Promise<boolean>): Promise<void> {
  const since = new Date(Date.now() - 75 * 86_400_000);
  const rows = await prisma.aiSalesSuggestion.findMany({
    where: { modelUsed: { startsWith: 'leizpro:acesso' }, createdAt: { gte: since } },
    distinct: ['contactId'],
    orderBy: { createdAt: 'desc' },
    select: { workspaceId: true, contactId: true, leadId: true },
    take: 2000,
  });
  for (const r of rows) {
    try {
      if (!(await isLeizProWorkspace(r.workspaceId)) || (await disabled(r.workspaceId, r.contactId))) continue;
      const st = await loadState(r.workspaceId, r.contactId);
      if (st.step !== 'active' || !st.access) continue;
      // O estudante escreveu e ainda nao lhe respondemos: a conversa segue normalmente.
      const last = await prisma.message.findFirst({
        where: { contactId: r.contactId, isInternal: false }, orderBy: { createdAt: 'desc' }, select: { direction: true },
      });
      if (last?.direction !== 'OUTBOUND') continue;
      const replied = st.access.renewAt ? !!(await prisma.message.findFirst({
        where: { contactId: r.contactId, direction: 'INBOUND', isInternal: false, createdAt: { gt: new Date(st.access.renewAt) } }, select: { id: true },
      })) : false;
      const due = accessDue(st.access, replied);
      if (!due || due.at.getTime() > Date.now()) continue;
      const pending = await prisma.aiSalesSuggestion.findFirst({
        where: { contactId: r.contactId, modelUsed: { startsWith: 'leizpro' }, status: 'PENDING', action: { in: ['send_text', 'send_product'] } },
        select: { id: true },
      });
      if (pending) continue;
      const accessFor = `${due.key}:${st.access.end}`;
      const exists = await prisma.aiSalesSuggestion.findFirst({
        where: { contactId: r.contactId, actionPayload: { path: ['accessFor'], equals: accessFor } }, select: { id: true },
      });
      if (exists) continue;
      if (!accessStale(due.key, due.at, st.access) && !(await proactiveSlotFree(r.workspaceId))) continue;
      await withContactLock(r.contactId, async () => {
        await loadTextsFor(r.workspaceId);
        const t = accessTurn(st, due.key);
        // O dia passou (Klaru desligado, por exemplo): salta esta mensagem.
        const stale = accessStale(due.key, due.at, st.access!);
        const { hasPlaceholders } = await import('./engine');
        if (stale || hasPlaceholders(t.parts)) {
          await prisma.aiSalesSuggestion.create({
            data: {
              workspaceId: r.workspaceId, contactId: r.contactId, leadId: r.leadId || null,
              parts: [] as any, action: 'wait', productFileIds: [] as any,
              actionPayload: { leizpro: t.next, accessFor } as any,
              reasoning: stale ? `Acesso activo: a mensagem "${due.key}" já passou do dia (não enviada).` : `Acesso activo: a mensagem "${due.key}" ficou com campos por preencher (disciplinas?): não enviada.`,
              principlesUsed: [] as any, modelUsed: 'leizpro:acesso', status: 'APPROVED', decidedAt: new Date(),
            },
          });
          return;
        }
        const suggestion = await prisma.aiSalesSuggestion.create({
          data: {
            workspaceId: r.workspaceId, contactId: r.contactId, leadId: r.leadId || null,
            parts: t.parts as any, action: 'send_text', productFileIds: [] as any,
            actionPayload: { leizpro: t.next, accessFor } as any,
            reasoning: due.key === 'accessMid' ? 'Acesso activo: contacto a meio do acesso (Fluxo 7).'
              : due.key === 'renew1' ? 'Acesso activo: renovação, 3 dias antes do fim (Fluxo 7).'
              : 'Acesso activo: renovação, no último dia (não respondeu à anterior).',
            principlesUsed: [] as any, modelUsed: 'leizpro:acesso-msg', status: 'PENDING',
          },
        });
        await dispatch(io, r.workspaceId, suggestion);
      });
    } catch (e: any) {
      console.error('[leizpro] acesso activo falhou para', r.contactId, e?.message || e);
    }
  }
}

// 1. Pacotes enviados pela equipa -> regua
async function startReguaForManualPackages(): Promise<void> {
  const since = new Date(Date.now() - 3 * 86_400_000);
  const docs = await prisma.message.findMany({
    where: {
      direction: 'OUTBOUND', isInternal: false, type: 'DOCUMENT', createdAt: { gte: since },
      fileName: { contains: 'pacote', mode: 'insensitive' },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, contactId: true, createdAt: true, contact: { select: { workspaceId: true } } },
    take: 500,
  });
  const seen = new Set<string>();
  for (const doc of docs) {
    if (!doc.contactId || seen.has(doc.contactId)) continue;
    seen.add(doc.contactId);
    const workspaceId = doc.contact?.workspaceId;
    if (!workspaceId || !(await isLeizProWorkspace(workspaceId))) continue;
    // Enviado pela Sherone: a regua ja arrancou no envio.
    const bySherone = await prisma.aiSalesSuggestion.findFirst({
      where: { contactId: doc.contactId, sentMessageIds: { array_contains: [doc.id] } }, select: { id: true },
    });
    if (bySherone) continue;
    // Ja tratado (regua manual para este PDF).
    const done = await prisma.aiSalesSuggestion.findFirst({
      where: { contactId: doc.contactId, actionPayload: { path: ['manualPdfId'], equals: doc.id } }, select: { id: true },
    });
    if (done) continue;
    // O estudante ja respondeu depois do PDF: a conversa segue normalmente.
    const replied = await prisma.message.findFirst({
      where: { contactId: doc.contactId, direction: 'INBOUND', isInternal: false, createdAt: { gt: doc.createdAt } }, select: { id: true },
    });

    // Dia combinado: "amanha as 18h" numa mensagem da equipa ate 15 min depois do PDF.
    const near = await prisma.message.findMany({
      where: {
        contactId: doc.contactId, direction: 'OUTBOUND', isInternal: false, type: 'TEXT',
        createdAt: { gte: new Date(doc.createdAt.getTime() - 5 * 60_000), lte: new Date(doc.createdAt.getTime() + 15 * 60_000) },
      },
      select: { content: true },
    });
    const txt = near.map((m) => m.content || '').filter((c) => /amanh|hoje|\d{1,2}\s*h/i.test(c)).join(' ');
    let slot = decisionSlot(doc.createdAt);
    if (txt) {
      const tc = parseTimeChoice(txt, null, doc.createdAt);
      if (tc.kind === 'slot') slot = { iso: tc.at.toISOString(), label: slotLabel(tc.at, doc.createdAt) };
    }

    const st = await loadState(workspaceId, doc.contactId);
    const next = {
      ...st,
      step: 'pdf_sent' as const,
      regua: replied ? null : { startAt: slot.iso, sent: 0 },
      offered: [slot],
      lastKey: 'packagesPdf' as const,
      lastQuestion: 'packagesPdf' as const,
      retries: 0,
    };
    const lead = await prisma.lead.findFirst({ where: { contactId: doc.contactId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    await prisma.aiSalesSuggestion.create({
      data: {
        workspaceId, contactId: doc.contactId, leadId: lead?.id || null,
        parts: [] as any, action: 'wait', productFileIds: [] as any,
        actionPayload: { leizpro: next, manualPdfId: doc.id } as any,
        reasoning: replied
          ? 'Pacotes enviados pela equipa (o estudante ja respondeu: sem regua).'
          : `Pacotes enviados pela equipa: a regua de follow-up conta a partir de ${slot.label}.`,
        principlesUsed: [] as any,
        modelUsed: 'leizpro:regua-manual',
        status: 'APPROVED',
        decidedAt: new Date(),
      },
    });
    await syncStage(workspaceId, doc.contactId, next);
  }
}

export async function runLeizProFollowups(io: any): Promise<void> {
  if (running && Date.now() - runningSince < STUCK_RUN_MS) return;
  if (running) console.error(`[leizpro] follow-ups: a volta anterior esta presa ha ${Math.round((Date.now() - runningSince) / 60_000)} min; arranca uma nova`);
  running = true;
  runningSince = Date.now();
  const myRun = ++runId;
  try {
    await startReguaForManualPackages().catch((e) => console.error('[leizpro] regua manual falhou:', e?.message || e));
    await cleanupPendingReguaWithoutContext().catch((e) => console.error('[leizpro] limpeza da regua falhou:', e?.message || e));
    await startAccessFromWelcome().catch((e) => console.error('[leizpro] boas-vindas falhou:', e?.message || e));
    await extendAccessFromTeam().catch((e) => console.error('[leizpro] dias acrescentados falhou:', e?.message || e));
    await discardStalePending().catch((e) => console.error('[leizpro] limpeza de pendentes falhou:', e?.message || e));
    await remindStaleHandoffs().catch((e) => console.error('[leizpro] lembrete de passagens falhou:', e?.message || e));

    // Candidatos: contactos com sugestoes da Leiz Pro nos ultimos 25 dias (a
    // Reactivacao sai 16 dias depois do ultimo follow-up).
    const since = new Date(Date.now() - 25 * 86_400_000);
    // Um por contacto (02/12: com findMany + distinct + take 2000, so entravam os
    // contactos das ultimas 2000 sugestoes; os parados desde 27-30/11 nunca eram
    // revistos e as tarefas deles ficavam atrasadas para sempre).
    const groups = await prisma.aiSalesSuggestion.groupBy({
      by: ['workspaceId', 'contactId'],
      where: { modelUsed: { startsWith: 'leizpro' }, createdAt: { gte: since } },
      _max: { createdAt: true },
    });
    groups.sort((a, b) => (b._max.createdAt?.getTime() || 0) - (a._max.createdAt?.getTime() || 0));
    const leadRows = await prisma.lead.findMany({
      where: { contactId: { in: groups.map((g) => g.contactId) } },
      orderBy: { createdAt: 'desc' }, select: { id: true, contactId: true },
    });
    const leadOf = new Map<string, string>();
    for (const l of leadRows) if (l.contactId && !leadOf.has(l.contactId)) leadOf.set(l.contactId, l.id);
    const rows = groups.map((g) => ({ workspaceId: g.workspaceId, contactId: g.contactId, leadId: leadOf.get(g.contactId) || null }));
    await clearOrphanLeizTasks(rows.map((r) => r.contactId))
      .then((n) => { if (n) console.log(`[leizpro] tarefas: ${n} atrasada(s) de conversas antigas removida(s)`); })
      .catch((e) => console.error('[leizpro] limpeza de tarefas antigas falhou:', e?.message || e));
    const disabledBy = new Map<string, string[]>();
    for (const r of rows) {
      try {
        if (!(await isLeizProWorkspace(r.workspaceId))) continue;
        // Leizy desligada a mao nesta conversa: sem regua.
        if (!disabledBy.has(r.workspaceId)) {
          const ws = await prisma.workspace.findUnique({ where: { id: r.workspaceId }, select: { aiSalesDisabledConversationIds: true } });
          disabledBy.set(r.workspaceId, Array.isArray(ws?.aiSalesDisabledConversationIds) ? ws!.aiSalesDisabledConversationIds as string[] : []);
        }
        if (disabledBy.get(r.workspaceId)!.includes(r.contactId)) { await clearLeizTasks(r.contactId); continue; }
        // A pessoa da equipa que recebe os avisos: nunca follow-ups.
        if (await isHandoffContact(r.workspaceId, r.contactId)) continue;
        // Numeros da propria Zona Nerd (titular dos canais de pagamento): nunca follow-ups.
        {
          const ct = await prisma.contact.findUnique({ where: { id: r.contactId }, select: { phone: true, whatsapp: true } });
          const num = `${ct?.phone || ''} ${ct?.whatsapp || ''}`.replace(/\D/g, ' ');
          if (/(871443442|858395481)\b/.test(num)) continue;
        }
        const st = await loadState(r.workspaceId, r.contactId);
        let payOff = false;
        // Tarefas da regua (cria as que faltam a quem ja estava na regua).
        // Regua/pagamento parados por agora: estudante a espera de resposta, equipa a
        // escrever, ou a nossa ultima mensagem nao e dos pacotes -> sem tarefas atrasadas.
        {
          const lastAny = await prisma.message.findFirst({ where: { contactId: r.contactId, isInternal: false }, orderBy: { createdAt: 'desc' }, select: { direction: true, createdAt: true, content: true } });
          // "Sim" ao dia combinado (a Sherone decidiu nao responder) nao e estar a espera.
          const handledIn = lastAny?.direction === 'INBOUND' && !!(await prisma.aiSalesSuggestion.findFirst({
            where: { contactId: r.contactId, modelUsed: { startsWith: 'leizpro' }, createdAt: { gte: lastAny.createdAt }, OR: HANDLED_OR }, select: { id: true },
          }));
          const lo = await prisma.message.findFirst({
            where: { contactId: r.contactId, direction: 'OUTBOUND', isInternal: false, NOT: { status: 'FAILED' } },
            orderBy: { createdAt: 'desc' }, select: { content: true, type: true, createdAt: true },
          });
          const off = tasksPaused({
            lastInbound: lastAny?.direction === 'INBOUND', lastText: lastAny?.content || '', handled: handledIn, teamOn: await teamTookOver(r.contactId),
            lastOut: lo, fitsPackage: lastOutFitsStage('package', lo?.content || ''), fitsPay: lastOutFitsStage('pay', lo?.content || ''), fuStage: !!st.fu?.stage,
          });
          await syncReguaTasks(r.workspaceId, r.contactId, st, off.regua);
          // Pagamento: sem follow-up possivel (estudante/equipa a escrever, ou a nossa ultima
          // mensagem nao e dos canais nem um follow-up de pagamento) -> sem tarefa atrasada.
          payOff = off.pay;
          if (st.step === 'paying' && payOff) await syncPayTask(r.workspaceId, r.contactId, st, true);
        }
        if (st.step === 'pdf_sent') {
          // "Régua n" so quando o contacto foi mesmo enviado (aprovado ou automatico).
          await syncReguaStage(r.workspaceId, r.contactId, st);
        }

        const last = await prisma.message.findFirst({
          where: { contactId: r.contactId, isInternal: false },
          orderBy: { createdAt: 'desc' },
          select: { direction: true, createdAt: true },
        });
        // O estudante escreveu e ainda nao lhe respondemos: nao e follow-up.
        // Excepto quando a Sherone decidiu nao responder ("Sim" / "Ok" ao dia
        // combinado): sem isto a regua nunca saia a quem so confirmou (30/11).
        if (last && last.direction !== 'OUTBOUND') {
          // Uma pergunta do estudante sem resposta nunca leva um follow-up por cima
          // (simulacao de 01/12: "como e feito o pagamento?" ficou sem resposta).
          const lastIn = await prisma.message.findFirst({
            where: { contactId: r.contactId, direction: 'INBOUND', isInternal: false }, orderBy: { createdAt: 'desc' }, select: { content: true },
          });
          if (/\?/.test(lastIn?.content || '')) continue;
          const handled = await prisma.aiSalesSuggestion.findFirst({
            where: { contactId: r.contactId, modelUsed: { startsWith: 'leizpro' }, createdAt: { gte: last.createdAt }, OR: HANDLED_OR },
            select: { id: true },
          });
          if (!handled) continue;
        }

        // A equipa escreveu por ultimo (28/11): passados 5 minutos, a Sherone le
        // as mensagens dela (passo e dia combinado) e os follow-ups continuam.
        // Conversas que a equipa leva ha mais de 3 dias ficam com ela.
        if (st.step !== 'handoff' && ((await teamTookOver(r.contactId)) || (await teamWroteAfterState(r.workspaceId, r.contactId)))) {
          const age = Date.now() - last.createdAt.getTime();
          if (age < 5 * 60_000 || age > 3 * 86_400_000) continue;
          await withContactLock(r.contactId, async () => {
            const summary = await absorbTeamMessages(r.workspaceId, r.contactId, r.leadId || null);
            console.log(`[leizpro] follow-ups: a Sherone leu as mensagens da equipa (${r.contactId}): ${summary}`);
          });
          continue; // o follow-up sai numa proxima volta, ja com o estado novo
        }

        if (st.step === 'paying') {
          await syncPayStage(r.workspaceId, r.contactId, st);
          // Com o mesmo `payOff`: sem isto a tarefa apagada acima voltava a cada volta (28/12).
          await syncPayTask(r.workspaceId, r.contactId, st, payOff);
        }
        // 3. Follow-ups por etapa (inclui o pagamento e o Premio Embaixador).
        if (fuStageOf(st)) {
          const pendingFu = await prisma.aiSalesSuggestion.findFirst({
            where: { contactId: r.contactId, modelUsed: { startsWith: 'leizpro' }, status: 'PENDING', action: { in: ['send_text', 'send_product'] } },
            select: { id: true },
          });
          // A 4.a mensagem da etapa e a Reactivacao: ritmo das reactivacoes.
          const isReact = (st.fu?.n ?? 0) >= 3;
          if (!pendingFu && (isReact ? await reactivationSlotFree(r.workspaceId) : await proactiveSlotFree(r.workspaceId))) {
            await withContactLock(r.contactId, async () => {
              const suggestion = await generateLeizProStageFollowup({ workspaceId: r.workspaceId, contactId: r.contactId, leadId: r.leadId });
              if (!suggestion) return;
              if (io) io.to(`workspace:${r.workspaceId}`).emit('aiSales:suggestion', suggestion);
              const ws = await prisma.workspace.findUnique({ where: { id: r.workspaceId }, select: { aiSalesMode: true } });
              if (ws?.aiSalesMode === 'auto') {
                const { autoDispatchSuggestion } = await import('../autoDispatchSalesSuggestion');
                await autoDispatchSuggestion(suggestion.id, io);
              }
            });
          }
          continue;
        }

        const due = reguaDue(st);
        if (!due || due.getTime() > Date.now()) continue;
        {
          // A regua so continua se a nossa ultima mensagem for dos pacotes ou da regua
          // (a equipa perguntou outra coisa e esta a espera: simulacao de 01/12).
          const lo = await prisma.message.findFirst({
            where: { contactId: r.contactId, direction: 'OUTBOUND', isInternal: false, NOT: { status: 'FAILED' } },
            orderBy: { createdAt: 'desc' }, select: { content: true, type: true },
          });
          if (lo && lo.type !== 'DOCUMENT' && !lastOutFitsStage('package', lo.content || '')) continue;
        }

        // Ha uma mensagem da Sherone por aprovar: esperar pela equipa.
        const pending = await prisma.aiSalesSuggestion.findFirst({
          where: { contactId: r.contactId, modelUsed: { startsWith: 'leizpro' }, status: 'PENDING', action: { in: ['send_text', 'send_product'] } },
          select: { id: true },
        });
        if (pending) continue;
        if (!(await proactiveSlotFree(r.workspaceId))) continue;

        await withContactLock(r.contactId, async () => {
          const suggestion = await generateLeizProFollowup({ workspaceId: r.workspaceId, contactId: r.contactId, leadId: r.leadId });
          if (!suggestion) return;
          if (io) io.to(`workspace:${r.workspaceId}`).emit('aiSales:suggestion', suggestion);
          const ws = await prisma.workspace.findUnique({ where: { id: r.workspaceId }, select: { aiSalesMode: true } });
          if (ws?.aiSalesMode === 'auto') {
            const { autoDispatchSuggestion } = await import('../autoDispatchSalesSuggestion');
            await autoDispatchSuggestion(suggestion.id, io);
          }
        });
      } catch (e: any) {
        console.error('[leizpro] regua falhou para', r.contactId, e?.message || e);
      }
    }
    await runPayDayReport().catch((e) => console.error('[leizpro] relatorio de pagamentos falhou:', e?.message || e));
    const disabledCache = new Map<string, string[]>();
    await runAccessMessages(io, async (ws, c) => {
      if (!disabledCache.has(ws)) {
        const w = await prisma.workspace.findUnique({ where: { id: ws }, select: { aiSalesDisabledConversationIds: true } });
        disabledCache.set(ws, Array.isArray(w?.aiSalesDisabledConversationIds) ? w!.aiSalesDisabledConversationIds as string[] : []);
      }
      return disabledCache.get(ws)!.includes(c);
    }).catch((e) => console.error('[leizpro] acesso activo falhou:', e?.message || e));
  } finally {
    if (myRun === runId) running = false;
  }
}

// Depois de um reinicio do servidor (deploy): as respostas que estavam na
// espera de 25-35 s perdem-se. Retoma as conversas da ultima hora em que o
// estudante foi o ultimo a escrever e ainda nao ha resposta nem sugestao.
export async function resumeUnansweredAfterRestart(io: any): Promise<number> {
  const since = new Date(Date.now() - 60 * 60_000);
  const msgs = await prisma.message.findMany({
    where: { direction: 'INBOUND', isInternal: false, channel: 'WHATSAPP', createdAt: { gte: since }, contactId: { not: null } },
    orderBy: { createdAt: 'desc' }, distinct: ['contactId'],
    select: { id: true, contactId: true, leadId: true, content: true, createdAt: true, contact: { select: { workspaceId: true } } },
    take: 200,
  });
  const { maybeTriggerSalesSuggestion } = await import('../aiSalesAgent');
  let n = 0;
  for (const m of msgs) {
    const workspaceId = m.contact?.workspaceId;
    if (!workspaceId || !m.contactId || !(await isLeizProWorkspace(workspaceId))) continue;
    if (await lastIsOutbound(m.contactId)) continue;
    const after = await prisma.aiSalesSuggestion.findFirst({
      where: { contactId: m.contactId, createdAt: { gte: m.createdAt }, modelUsed: { not: 'leizpro:devolvida' } }, select: { id: true },
    });
    if (after) continue;
    n++;
    maybeTriggerSalesSuggestion({
      workspaceId, contactId: m.contactId, leadId: m.leadId, triggerMessageId: m.id, triggerMessageContent: m.content, io,
    }).catch((e: any) => console.error('[leizpro] retomar depois do reinicio falhou:', e?.message || e));
  }
  if (n) console.log(`[leizpro] reinicio: ${n} conversa(s) sem resposta retomada(s)`);
  return n;
}

// Relatorio do fim do dia (28/11): quantos estudantes disseram hoje quando
// pagam, e quais, para o numero de handoff (Leizy > configuracao). Sai uma vez
// por dia, entre as 20h30 e as 21h de Maputo.
const reportSentFor = new Map<string, string>();
export async function runPayDayReport(now = new Date()): Promise<void> {
  const { maputoHour } = await import('./fuTiming');
  const h = maputoHour(now);
  if (h < 20.5 || h >= 21) return;
  const dayKey = new Date(now.getTime() + 2 * 3_600_000).toISOString().slice(0, 10);
  const dayStart = new Date(`${dayKey}T00:00:00+02:00`);
  const { leizProWorkspaceIds } = await import('./engine');
  for (const workspaceId of await leizProWorkspaceIds()) {
    if (reportSentFor.get(workspaceId) === dayKey) continue;
    reportSentFor.set(workspaceId, dayKey);
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
    const phone = (ws as any)?.aiHandoffContactPhone?.trim();
    if (!ws || !phone) continue;
    const today = await prisma.aiSalesSuggestion.findMany({
      where: { workspaceId, modelUsed: { startsWith: 'leizpro' }, status: { notIn: ['DISCARDED', 'FAILED'] }, createdAt: { gte: dayStart } },
      orderBy: { createdAt: 'desc' },
      select: { contactId: true, createdAt: true, actionPayload: true },
    });
    const rows: Array<{ name: string; last4: string; pkg: string | null; day: Date }> = [];
    const seen = new Set<string>();
    for (const s of today) {
      if (seen.has(s.contactId)) continue;
      const st = (s.actionPayload as any)?.leizpro;
      const day = st?.step === 'paying' && st?.payFollow?.day ? new Date(st.payFollow.day) : null;
      if (!day) continue;
      seen.add(s.contactId);
      // Ja tinha este dia antes de hoje: nao e confirmacao nova.
      const before = await prisma.aiSalesSuggestion.findFirst({
        where: { contactId: s.contactId, modelUsed: { startsWith: 'leizpro' }, status: { notIn: ['DISCARDED', 'FAILED'] }, createdAt: { lt: dayStart } },
        orderBy: { createdAt: 'desc' }, select: { actionPayload: true },
      });
      if ((before?.actionPayload as any)?.leizpro?.payFollow?.day === st.payFollow.day) continue;
      const c = await prisma.contact.findUnique({ where: { id: s.contactId }, select: { firstName: true, lastName: true, whatsapp: true, phone: true } });
      rows.push({
        name: [c?.firstName, c?.lastName].filter(Boolean).join(' ') || 'Sem nome',
        last4: String(c?.whatsapp || c?.phone || '').replace(/\D/g, '').slice(-4),
        pkg: st.pkg || null, day,
      });
    }
    rows.sort((a, b) => a.day.getTime() - b.day.getTime());
    // 03/12: numeros do dia no topo. Leads novos = contactos cuja primeira mensagem
    // (do estudante) chegou hoje; pacote = a Leiz registou "escolheu o pacote" hoje.
    const inToday = await prisma.message.findMany({
      where: { direction: 'INBOUND', isInternal: false, createdAt: { gte: dayStart }, contact: { workspaceId } },
      distinct: ['contactId'], select: { contactId: true },
    });
    const inIds = inToday.map((m) => m.contactId).filter((x): x is string => !!x);
    const older = inIds.length ? await prisma.message.findMany({
      where: { contactId: { in: inIds }, createdAt: { lt: dayStart } },
      distinct: ['contactId'], select: { contactId: true },
    }) : [];
    const newLeads = inIds.length - older.length;
    const chose = await prisma.aiSalesSuggestion.findMany({
      where: { workspaceId, modelUsed: { startsWith: 'leizpro' }, status: { notIn: ['DISCARDED', 'FAILED'] }, createdAt: { gte: dayStart }, reasoning: { contains: 'escolheu o pacote' } },
      distinct: ['contactId'], select: { contactId: true },
    });
    const fmt = (d: Date) => d.toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo', weekday: 'short', day: '2-digit', month: '2-digit' });
    const head = `📊 *Resumo do dia (${fmt(now)})*\n` +
      `• Leads novos (mandaram mensagem pela 1.ª vez): *${newLeads}*\n` +
      `• Escolheram pacote: *${chose.length}*\n` +
      `• Confirmaram a data de pagamento: *${rows.length}*`;
    const body = rows.length
      ? `*Pagamentos combinados hoje:*\n` +
        rows.map((r) => `• ${r.name} (…${r.last4})${r.pkg ? ` · ${r.pkg}` : ''} · paga ${fmt(r.day)}`).join('\n')
      : 'Hoje nenhum estudante disse quando paga.';
    try {
      const { sendWhatsAppToDestination } = await import('../dailyTaskDigest');
      const ok = await sendWhatsAppToDestination(ws, phone, `${head}\n\n${body}`);
      console.log(`[leizpro] relatorio de pagamentos (${dayKey}): ${rows.length} estudante(s), enviado=${ok}`);
    } catch (e: any) {
      console.error('[leizpro] relatorio de pagamentos falhou:', e?.message || e);
    }
  }
}
