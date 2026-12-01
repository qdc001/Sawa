// Auto-dispatch de sugestoes da IA Vendedora em modo autonomo (Fase 4).
//
// Usado pelo maybeTriggerSalesSuggestion quando o workspace tem
// aiSalesMode='auto' e a accao da IA e send_text ou send_product.
//
// Logica espelha o endpoint /suggestions/:id/approve mas sem decisorId
// (sentById fica null para distinguir envios automaticos dos humanos)
// e marca o status como SENT.

import prisma from './prisma';
import { sendWhatsAppOut, sendWhatsAppPresence } from './whatsappSend';
import { triggerAutomations } from './automationEngine';
import { cloudPrimary, cloudPrimaryKnown, windowOpenFor } from './metaCloud';

// ---- Leiz Pro: menos mensagens e mais espacadas (restricao do WhatsApp, 25/11) ----
// 1. As partes de uma resposta vao numa so mensagem (com linhas em branco no
//    meio); o PDF continua a ir a parte, no sitio marcado por "<<PDF>>".
// 2. Entre duas mensagens enviadas pela Sherone (em qualquer conversa) passam
//    pelo menos 30 a 40 segundos: nos picos de anuncios as respostas ficam em
//    fila, em vez de sairem todas no mesmo minuto. Na mesma conversa a seguir
//    (ex.: "vou enviar os pacotes" -> PDF -> "qualquer duvida"), so 15 s antes
//    de um ficheiro e 10 s antes de um texto.
const SEND_GAP_MS = process.env.LEIZPRO_SEND_GAP_MS ? Number(process.env.LEIZPRO_SEND_GAP_MS) : 30_000;
const lastSendAt = new Map<string, number>();
const lastSendContact = new Map<string, string>();
const sendChain = new Map<string, Promise<void>>();

export function waitSendSlot(workspaceId: string, contactId: string, kind: 'text' | 'file' = 'text'): Promise<void> {
  const prev = sendChain.get(workspaceId) || Promise.resolve();
  const p = prev.then(async () => {
    const same = lastSendContact.get(workspaceId) === contactId;
    // API oficial: sem risco de restricao por ritmo; so uma pausa curta.
    const base = cloudPrimaryKnown(workspaceId) ? 4_000 : SEND_GAP_MS;
    const gap = cloudPrimaryKnown(workspaceId)
      ? (same ? 2_000 : base + Math.floor(Math.random() * 2_000))
      : same
      ? (kind === 'file' ? 15_000 : 10_000) * (SEND_GAP_MS / 30_000)
      : SEND_GAP_MS + Math.floor(Math.random() * (SEND_GAP_MS / 3));
    const wait = (lastSendAt.get(workspaceId) || 0) + gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastSendAt.set(workspaceId, Date.now());
    lastSendContact.set(workspaceId, contactId);
  });
  sendChain.set(workspaceId, p.catch(() => {}));
  return p;
}

// ["Ola!", "Pergunta?"] -> ["Ola!\n\nPergunta?"]; "<<PDF>>" fica separado.
export function joinParts(parts: string[]): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  for (const p of parts) {
    if (p.trim() === '<<PDF>>') {
      if (buf.length) out.push(buf.join('\n\n'));
      buf = [];
      out.push(p);
    } else if (p.trim() === '<<SEPARAR>>') {
      // Marca de mensagem separada (ex.: a mensagem para reencaminhar): nao e enviada.
      if (buf.length) out.push(buf.join('\n\n'));
      buf = [];
    } else if (p.trim()) buf.push(p.trim());
  }
  if (buf.length) out.push(buf.join('\n\n'));
  return out;
}

let leizProCache: { at: number; ids: Map<string, boolean> } = { at: 0, ids: new Map() };
async function isLeizPro(workspaceId: string): Promise<boolean> {
  if (Date.now() - leizProCache.at > 10 * 60_000) leizProCache = { at: Date.now(), ids: new Map() };
  if (!leizProCache.ids.has(workspaceId)) {
    const { isLeizProWorkspace } = await import('./leizpro/engine');
    leizProCache.ids.set(workspaceId, await isLeizProWorkspace(workspaceId));
  }
  return leizProCache.ids.get(workspaceId)!;
}

// Pausa proporcional ao comprimento da proxima mensagem para simular
// digitacao humana. Limites razoaveis: minimo 800ms (mostra typing pelo
// menos esse tempo), maximo 4500ms (nao deixa o lead a aguardar demais).
// Calculo: base 600ms + 30ms por caracter.
function typingDelayFor(text: string): number {
  const len = (text || '').length;
  const computed = 600 + len * 30;
  return Math.max(800, Math.min(4500, computed));
}

// Helper publico para ser reutilizado tambem por dispatchSuggestion no
// router (Fase 3): envia partes em sequencia com presence "composing"
// antes de cada uma e pausa proporcional ao tamanho da proxima mensagem.
// Cria entradas Message com direction OUTBOUND e emite socket message:new.
//
// sentById=null marca envio automatico (modo auto); humano define o seu id
// quando vier de aprovacao manual.
export async function dispatchSalesParts(opts: {
  workspaceId: string;
  contactId: string;
  contactPhone: string;
  leadId: string | null;
  parts: string[];
  productFiles: Array<{ id: string; url: string; type: string; name?: string | null }>;
  sentById: string | null;
  io: any;
}): Promise<{ sentMessageIds: string[]; failedAt?: number; error?: string }> {
  const { workspaceId, contactId, contactPhone, leadId, sentById, io } = opts;
  const sentMessageIds: string[] = [];
  const leiz = await isLeizPro(workspaceId);
  let parts = leiz ? joinParts(opts.parts) : opts.parts;
  let productFiles = opts.productFiles;

  // API oficial com a janela de 24 h fechada (follow-up, reactivacao): so pode
  // sair um modelo, e depois dele nada ate o contacto responder. Junta-se o
  // texto numa so mensagem e os ficheiros ficam para quando ele responder.
  if (await cloudPrimary(workspaceId) && !(await windowOpenFor(contactId))) {
    const text = parts.filter((p) => p.trim() !== '<<PDF>>' && p.trim() !== '<<SEPARAR>>').join(' ').trim();
    if (productFiles.length || parts.some((p) => p.trim() === '<<PDF>>')) {
      console.log(`[dispatch] janela fechada: ${productFiles.length} ficheiro(s) nao enviado(s) para ${contactId}`);
    }
    parts = text ? [text] : [];
    productFiles = [];
  }

  // A parte "<<PDF>>" (Leiz Pro) marca onde entram os anexos no meio das
  // mensagens; sem ela, os anexos vao no fim, como antes.
  let filesSent = false;
  for (let i = 0; i < parts.length; i++) {
    const text = parts[i];
    if (text.trim() === '<<PDF>>') {
      if (!filesSent) {
        filesSent = true;
        const fail = await sendFiles();
        if (fail) return fail;
      }
      continue;
    }
    // A mesma mensagem ja saiu para este contacto ha menos de 15 minutos (duas
    // mensagens seguidas do estudante geravam duas respostas iguais: 8 casos ate 01/12).
    if (leiz) {
      const dup = await prisma.message.findFirst({
        where: { contactId, direction: 'OUTBOUND', isInternal: false, content: text, createdAt: { gte: new Date(Date.now() - 15 * 60_000) }, NOT: { status: 'FAILED' } },
        select: { id: true },
      });
      if (dup) { console.log(`[dispatch] mensagem igual ha menos de 15 min: nao repete (${contactId})`); continue; }
    }
    if (leiz) await waitSendSlot(workspaceId, contactId, 'text');
    // Presence: "a escrever" + pausa proporcional ao texto.
    await sendWhatsAppPresence(workspaceId, contactPhone, 'composing', typingDelayFor(text));
    await new Promise((r) => setTimeout(r, typingDelayFor(text)));

    const result = await sendWhatsAppOut(workspaceId, contactPhone, text, 'TEXT');
    // Limpa typing apos enviar (no caso de haver mais partes, a proxima
    // iteracao volta a marcar composing).
    sendWhatsAppPresence(workspaceId, contactPhone, 'paused').catch(() => {});

    const msg = await prisma.message.create({
      data: {
        content: result.renderedText || text,
        type: 'TEXT',
        direction: 'OUTBOUND',
        channel: 'WHATSAPP',
        status: result.ok ? 'SENT' : 'FAILED',
        externalId: result.externalId,
        contactId,
        leadId: leadId || undefined,
        sentById: sentById || undefined,
      },
    });
    sentMessageIds.push(msg.id);
    if (io) {
      io.to(`workspace:${workspaceId}`).emit('message:new', msg);
      if (leadId) io.to(`lead:${leadId}`).emit('message:new', msg);
    }
    // Despoletar automacoes message_sent (ex: mover etapa ao enviar PDF)
    triggerAutomations({
      type: 'message_sent', workspaceId,
      entityType: 'message', entityId: msg.id,
    }).catch((e) => console.error('Automation message_sent (sales) error:', e));
    if (!result.ok) {
      return { sentMessageIds, failedAt: i, error: result.error };
    }
  }

  if (!filesSent) {
    const fail = await sendFiles();
    if (fail) return fail;
  }
  return { sentMessageIds };

  // Anexos de produto: tambem com pequena pausa entre cada para nao
  // bombardear o destinatario.
  async function sendFiles(): Promise<{ sentMessageIds: string[]; failedAt?: number; error?: string } | null> {
  for (const file of productFiles) {
    const mtype = file.type?.startsWith('image/') ? 'IMAGE'
      : file.type?.startsWith('video/') ? 'VIDEO'
      : file.type?.startsWith('audio/') ? 'AUDIO'
      : 'DOCUMENT';
    if (leiz) await waitSendSlot(workspaceId, contactId, 'file');
    await sendWhatsAppPresence(workspaceId, contactPhone, 'composing', 1500);
    await new Promise((r) => setTimeout(r, 1500));

    const result = await sendWhatsAppOut(workspaceId, contactPhone, file.name || 'Anexo', mtype, file.url, file.name || undefined);
    sendWhatsAppPresence(workspaceId, contactPhone, 'paused').catch(() => {});

    const msg = await prisma.message.create({
      data: {
        content: file.name || 'Anexo',
        type: mtype as any,
        direction: 'OUTBOUND',
        channel: 'WHATSAPP',
        status: result.ok ? 'SENT' : 'FAILED',
        externalId: result.externalId,
        mediaUrl: file.url,
        mediaType: file.type,
        contactId,
        leadId: leadId || undefined,
        sentById: sentById || undefined,
      },
    });
    sentMessageIds.push(msg.id);
    if (io) {
      io.to(`workspace:${workspaceId}`).emit('message:new', msg);
      if (leadId) io.to(`lead:${leadId}`).emit('message:new', msg);
    }
    // Despoletar automacoes message_sent (ex: mover etapa ao enviar PDF)
    triggerAutomations({
      type: 'message_sent', workspaceId,
      entityType: 'message', entityId: msg.id,
    }).catch((e) => console.error('Automation message_sent (sales) error:', e));
    if (!result.ok) {
      return { sentMessageIds, failedAt: parts.length, error: result.error };
    }
  }
  return null;
  }
}

// Executa a accao concreta associada a uma sugestao (book_appointment /
// create_task). Partilhada entre modo autonomo e aprovacao/edicao humana:
// o comportamento tem de ser o mesmo para o humano avaliar realmente o que
// a Leizy fara em auto.
//
// Devolve { createdEntity, executionError }:
//  - createdEntity: null se accao nao produz entidade (send_text, handoff,
//    wait, send_product) ou se falhou. Caso contrario { type, id }.
//  - executionError: string com detalhe humano do que correu mal, para
//    quem chama decidir se envia mensagem alternativa (auto) ou aborta
//    e devolve erro ao humano (approve/edit).
export async function executeSuggestionAction(
  suggestion: { id: string; workspaceId: string; contactId: string; leadId: string | null; action: string; actionPayload: any },
  io: any,
): Promise<{ createdEntity: { type: string; id: string } | null; executionError: string | null }> {
  let createdEntity: { type: string; id: string } | null = null;
  let executionError: string | null = null;

  if (suggestion.action === 'book_appointment' && suggestion.actionPayload) {
    try {
      const payload = suggestion.actionPayload as any;
      const startsAt = new Date(payload.startsAtISO);
      // Defesa: rejeitar datas invalidas ou no passado (LLM pode ignorar o
      // bloco temporal do prompt e devolver algo pre-2026).
      if (isNaN(startsAt.getTime())) {
        executionError = `startsAtISO invalido: "${payload.startsAtISO}".`;
      } else if (startsAt.getTime() < Date.now() - 60_000) {
        executionError = `Nao marco no passado (${startsAt.toISOString()} ja passou). Confirma o dia e hora certos com o paciente.`;
      }
      if (executionError) {
        return { createdEntity: null, executionError };
      }
      // Leiz Pro: o estudante mudou a hora da chamada. Cancela a chamada que a
      // IA tinha marcado antes (so as futuras ainda por acontecer).
      if (payload.replacePrevious) {
        await prisma.appointment.updateMany({
          where: {
            workspaceId: suggestion.workspaceId,
            contactId: suggestion.contactId,
            createdByAi: true,
            status: { in: ['SCHEDULED', 'CONFIRMED'] },
            startsAt: { gt: new Date() },
          },
          data: { status: 'CANCELED' },
        });
      }
      // Detectar conflitos: outra consulta do mesmo contacto na mesma hora
      // (janela de +/- 15min) e ja com estado activo.
      const existing = await prisma.appointment.findFirst({
        where: {
          workspaceId: suggestion.workspaceId,
          contactId: suggestion.contactId,
          status: { in: ['SCHEDULED', 'CONFIRMED'] },
          startsAt: {
            gte: new Date(startsAt.getTime() - 15 * 60_000),
            lte: new Date(startsAt.getTime() + 15 * 60_000),
          },
        },
      });
      if (existing) {
        executionError = `Ja ha marcacao proxima dessa hora (id=${existing.id}), nao criei nova para nao duplicar.`;
      } else {
        const appt = await prisma.appointment.create({
          data: {
            workspaceId: suggestion.workspaceId,
            contactId: suggestion.contactId,
            leadId: suggestion.leadId,
            title: String(payload.title || 'Consulta').slice(0, 200),
            startsAt,
            durationMin: Math.max(5, Math.min(240, Number(payload.durationMin) || 30)),
            notes: payload.notes ? String(payload.notes).slice(0, 500) : null,
            status: 'SCHEDULED',
            createdByAi: true,
          },
        });
        createdEntity = { type: 'appointment', id: appt.id };
        if (io) io.to(`workspace:${suggestion.workspaceId}`).emit('appointment:new', appt);
      }
    } catch (e: any) {
      executionError = `Falha a criar consulta: ${e.message || 'desconhecido'}`;
    }
  } else if (suggestion.action === 'create_task' && suggestion.actionPayload) {
    try {
      const payload = suggestion.actionPayload as any;
      // Respeita regra "1 tarefa aberta por contacto"
      const existing = await prisma.task.findFirst({
        where: {
          contactId: suggestion.contactId,
          parentTaskId: null,
          status: { in: ['PENDING', 'IN_PROGRESS'] },
        },
      });
      if (existing) {
        executionError = `Contacto ja tem tarefa aberta (id=${existing.id}), Leizy nao criou duplicada.`;
      } else {
        // Tasks precisam de assignedToId. Se a Leizy cria uma tarefa, atribuimos
        // ao primeiro OWNER/ADMIN do workspace por defeito. O admin pode reatribuir.
        const defaultAssignee = await prisma.user.findFirst({
          where: {
            workspaceId: suggestion.workspaceId,
            role: { in: ['OWNER', 'ADMIN'] },
            isActive: true,
          },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        if (!defaultAssignee) {
          executionError = 'Nenhum OWNER/ADMIN activo para atribuir a tarefa.';
        } else {
          const days = Math.max(0, Math.min(30, Number(payload.dueInDays) || 1));
          const due = new Date(Date.now() + days * 24 * 60 * 60_000);
          due.setHours(23, 59, 0, 0);
          const task = await prisma.task.create({
            data: {
              title: String(payload.title || 'Seguimento pedido pela Leizy').slice(0, 200),
              description: payload.description ? String(payload.description).slice(0, 1000) : null,
              type: 'OTHER',
              status: 'PENDING',
              priority: payload.priority || 'MEDIUM',
              dueAt: due,
              contactId: suggestion.contactId,
              leadId: suggestion.leadId,
              assignedToId: defaultAssignee.id,
            },
          });
          createdEntity = { type: 'task', id: task.id };
          if (io) io.to(`workspace:${suggestion.workspaceId}`).emit('task:new', task);
        }
      }
    } catch (e: any) {
      executionError = `Falha a criar tarefa: ${e.message || 'desconhecido'}`;
    }
  }

  return { createdEntity, executionError };
}

export async function autoDispatchSuggestion(suggestionId: string, io: any): Promise<void> {
  const suggestion = await prisma.aiSalesSuggestion.findUnique({
    where: { id: suggestionId },
    include: { contact: true },
  });
  if (!suggestion) return;
  if (suggestion.status !== 'PENDING') return;
  const supported = new Set(['send_text', 'send_product', 'book_appointment', 'create_task']);
  if (!supported.has(suggestion.action)) return;

  const phone = suggestion.contact.whatsapp || suggestion.contact.phone;
  if (!phone) {
    await prisma.aiSalesSuggestion.update({
      where: { id: suggestion.id },
      data: { status: 'FAILED', decidedAt: new Date(), errorDetail: 'Contacto sem numero de WhatsApp/telefone' },
    });
    return;
  }

  const partsArr = Array.isArray(suggestion.parts) ? (suggestion.parts as any[]).filter((p) => typeof p === 'string') : [];

  // Anexos de produto
  let productFiles: Array<{ id: string; url: string; type: string; name?: string | null }> = [];
  if (suggestion.action === 'send_product' && Array.isArray(suggestion.productFileIds)) {
    const ids = (suggestion.productFileIds as any[]).filter((x) => typeof x === 'string');
    if (ids.length > 0) {
      const files = await prisma.file.findMany({ where: { id: { in: ids } } });
      productFiles = files.map((f) => ({ id: f.id, url: f.url, type: f.mimeType, name: f.name }));
    }
  }

  // Executar accao concreta ANTES de enviar as parts. Se falhar (ex: choque
  // de horarios), a Leizy nao anuncia ao paciente algo que nao aconteceu.
  const { createdEntity, executionError } = await executeSuggestionAction(
    { id: suggestion.id, workspaceId: suggestion.workspaceId, contactId: suggestion.contactId, leadId: suggestion.leadId, action: suggestion.action, actionPayload: suggestion.actionPayload },
    io,
  );

  let effectiveParts = partsArr;
  if (executionError) {
    console.warn(`[autoDispatch] execution error for suggestion=${suggestion.id}: ${executionError}`);
    // Substituir por mensagem de handoff simples
    effectiveParts = ['Um momento, vou confirmar com a equipa e ja regresso.'];
  }

  const dispatch = await dispatchSalesParts({
    workspaceId: suggestion.workspaceId,
    contactId: suggestion.contactId,
    contactPhone: phone,
    leadId: suggestion.leadId,
    parts: effectiveParts,
    productFiles,
    sentById: null, // modo automatico
    io,
  });

  const updated = await prisma.aiSalesSuggestion.update({
    where: { id: suggestion.id },
    data: {
      // Se pelo menos uma parte saiu, o estudante recebeu a mensagem: conta como
      // enviada (auditoria 01/12: FALHOU com a mensagem entregue fazia a Leiz voltar
      // ao estado anterior e repetir o mesmo follow-up 2 a 4 vezes).
      status: executionError || (dispatch.error && !(dispatch.sentMessageIds || []).length) ? 'FAILED' : 'SENT',
      decidedAt: new Date(),
      // decidedById fica null: marca decisao automatica pela IA
      finalParts: effectiveParts as any,
      sentMessageIds: dispatch.sentMessageIds as any,
      errorDetail: executionError || dispatch.error || null,
      createdEntityType: createdEntity?.type || null,
      createdEntityId: createdEntity?.id || null,
    },
  });
  if (io) io.to(`workspace:${suggestion.workspaceId}`).emit('aiSales:decided', updated);
}
