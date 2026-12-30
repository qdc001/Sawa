import { Router, Response } from 'express';
import { propagateAssignee } from '../lib/propagateAssignee';
import { AuthRequest } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import prisma from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { buildSalesSystemPrompt } from '../lib/buildSalesSystemPrompt';
import { SALES_PRINCIPLES, SOURCE_BOOKS, DEFAULT_ACTIVE_PRINCIPLES } from '../data/salesKnowledge';
import { SECTOR_KNOWLEDGE, listSectorKeys } from '../data/sectorKnowledge';
import { generateSalesSuggestion, AgentError, AI_RESET_MARKER } from '../lib/aiSalesAgent';
import { dispatchSalesParts, executeSuggestionAction } from '../lib/autoDispatchSalesSuggestion';
import { consolidateWorkspaceMemory } from '../lib/salesLearningConsolidator';
import { isLeizProWorkspace } from '../lib/leizpro/engine';
import { TEXT_META, TEXT_KEYS, validateText, clearTextsCache } from '../lib/leizpro/texts';
import { T as LEIZPRO_DEFAULT_TEXTS } from '../lib/leizpro/guide';

const router = Router();

// Garante que so OWNER e ADMIN editam a config da IA Vendedora.
function requireAdmin(req: AuthRequest) {
  if (!['OWNER', 'ADMIN'].includes(req.user!.role)) {
    throw new AppError('Apenas administradores podem alterar a configuracao da Leizy', 403);
  }
}

// GET /api/sales-agent/config
// Devolve a configuracao actual da IA Vendedora para o workspace do utilizador.
router.get('/config', async (req: AuthRequest, res: Response, next) => {
  try {
    const ws = await prisma.workspace.findUnique({ where: { id: req.user!.workspaceId } });
    if (!ws) throw new AppError('Workspace nao encontrado', 404);
    res.json({
      sector: ws.sector,
      aiAgentName: ws.aiAgentName,
      aiAgentRole: ws.aiAgentRole,
      aiBrandVoice: ws.aiBrandVoice,
      aiAgentInstructions: ws.aiAgentInstructions,
      aiLearnedMemory: ws.aiLearnedMemory,
    });
  } catch (e) { next(e); }
});

// GET /api/sales-agent/config (campos extra da Fase 3)
// Acima ja devolve os campos de persona/sector. Para Fase 3, tambem
// devolvemos os campos de execucao: aiSalesEnabled, modo, conversas
// activas e palavras de handoff.
router.get('/runtime-config', async (req: AuthRequest, res: Response, next) => {
  try {
    const ws = await prisma.workspace.findUnique({ where: { id: req.user!.workspaceId } });
    if (!ws) throw new AppError('Workspace nao encontrado', 404);
    res.json({
      aiSalesEnabled: ws.aiSalesEnabled,
      aiSalesMode: ws.aiSalesMode,
      aiSalesEnabledConversationIds: ws.aiSalesEnabledConversationIds,
      aiSalesDisabledConversationIds: (ws as any).aiSalesDisabledConversationIds || [],
      aiSalesMaxParts: ws.aiSalesMaxParts,
      aiSalesHandoffTriggers: ws.aiSalesHandoffTriggers,
      aiHandoffContactName: ws.aiHandoffContactName,
      aiHandoffContactPhone: ws.aiHandoffContactPhone,
    });
  } catch (e) { next(e); }
});

// PATCH /api/sales-agent/config
// Actualiza persona, sector, voz da marca e instrucoes livres.
// Nao deixa o utilizador escrever directamente sobre a memoria aprendida
// (essa e gerada pelo job nocturno da Fase 4).
router.patch('/config', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const {
      sector, aiAgentName, aiAgentRole, aiBrandVoice, aiAgentInstructions,
      aiSalesEnabled, aiSalesMode, aiSalesEnabledConversationIds, aiSalesDisabledConversationIds,
      aiSalesMaxParts, aiSalesHandoffTriggers,
      aiHandoffContactName, aiHandoffContactPhone,
    } = req.body || {};

    const validSectors = listSectorKeys();
    const data: any = {};
    if (sector !== undefined) {
      if (!validSectors.includes(sector)) {
        throw new AppError(`Sector invalido. Use um de: ${validSectors.join(', ')}`, 400);
      }
      data.sector = sector;
    }
    if (aiAgentName !== undefined) data.aiAgentName = typeof aiAgentName === 'string' ? aiAgentName.trim().slice(0, 60) || null : null;
    if (aiAgentRole !== undefined) data.aiAgentRole = typeof aiAgentRole === 'string' ? aiAgentRole.trim().slice(0, 60) || null : null;
    if (aiBrandVoice !== undefined) data.aiBrandVoice = typeof aiBrandVoice === 'string' ? aiBrandVoice.trim().slice(0, 2000) || null : null;
    if (aiAgentInstructions !== undefined) data.aiAgentInstructions = typeof aiAgentInstructions === 'string' ? aiAgentInstructions.trim().slice(0, 8000) || null : null;
    // Campos da Fase 3
    if (aiSalesEnabled !== undefined) data.aiSalesEnabled = !!aiSalesEnabled;
    if (aiHandoffContactName !== undefined) {
      data.aiHandoffContactName = typeof aiHandoffContactName === 'string'
        ? aiHandoffContactName.trim().slice(0, 100) || null : null;
    }
    if (aiHandoffContactPhone !== undefined) {
      data.aiHandoffContactPhone = typeof aiHandoffContactPhone === 'string'
        ? aiHandoffContactPhone.trim().slice(0, 30) || null : null;
    }
    if (aiSalesMode !== undefined) {
      if (!['supervised', 'auto'].includes(aiSalesMode)) {
        throw new AppError('aiSalesMode deve ser "supervised" ou "auto"', 400);
      }
      // Guardrail: passagem a auto exige contacto humano de handoff configurado.
      // Aceita valores no proprio body (para nao precisar de 2 requests) ou
      // valida contra o estado actual do workspace se nao vieram no body.
      if (aiSalesMode === 'auto') {
        const finalName = data.aiHandoffContactName !== undefined
          ? data.aiHandoffContactName
          : (await prisma.workspace.findUnique({ where: { id: req.user!.workspaceId }, select: { aiHandoffContactName: true } }))?.aiHandoffContactName;
        const finalPhone = data.aiHandoffContactPhone !== undefined
          ? data.aiHandoffContactPhone
          : (await prisma.workspace.findUnique({ where: { id: req.user!.workspaceId }, select: { aiHandoffContactPhone: true } }))?.aiHandoffContactPhone;
        if (!finalName || !finalPhone) {
          throw new AppError('Para activar modo Autónomo, define primeiro o contacto humano de handoff (aiHandoffContactName + aiHandoffContactPhone)', 400);
        }
      }
      data.aiSalesMode = aiSalesMode;
    }
    if (aiSalesEnabledConversationIds !== undefined) {
      if (!Array.isArray(aiSalesEnabledConversationIds)) {
        throw new AppError('aiSalesEnabledConversationIds deve ser array', 400);
      }
      data.aiSalesEnabledConversationIds = aiSalesEnabledConversationIds
        .filter((x: any) => typeof x === 'string' && x.trim())
        .slice(0, 5000) as any;
    }
    if (aiSalesDisabledConversationIds !== undefined) {
      if (!Array.isArray(aiSalesDisabledConversationIds)) {
        throw new AppError('aiSalesDisabledConversationIds deve ser array', 400);
      }
      data.aiSalesDisabledConversationIds = aiSalesDisabledConversationIds
        .filter((x: any) => typeof x === 'string' && x.trim())
        .slice(0, 5000) as any;
    }
    if (aiSalesMaxParts !== undefined) {
      const n = Number(aiSalesMaxParts);
      if (!Number.isInteger(n) || n < 1 || n > 6) {
        throw new AppError('aiSalesMaxParts deve ser inteiro entre 1 e 6', 400);
      }
      data.aiSalesMaxParts = n;
    }
    if (aiSalesHandoffTriggers !== undefined) {
      if (!Array.isArray(aiSalesHandoffTriggers)) {
        throw new AppError('aiSalesHandoffTriggers deve ser array', 400);
      }
      data.aiSalesHandoffTriggers = aiSalesHandoffTriggers
        .filter((x: any) => typeof x === 'string' && x.trim())
        .map((x: string) => x.trim().toLowerCase())
        .slice(0, 50) as any;
    }

    const updated = await prisma.workspace.update({
      where: { id: req.user!.workspaceId },
      data,
    });
    res.json({
      sector: updated.sector,
      aiAgentName: updated.aiAgentName,
      aiAgentRole: updated.aiAgentRole,
      aiBrandVoice: updated.aiBrandVoice,
      aiAgentInstructions: updated.aiAgentInstructions,
      aiLearnedMemory: updated.aiLearnedMemory,
      aiSalesEnabled: updated.aiSalesEnabled,
      aiSalesMode: updated.aiSalesMode,
      aiSalesEnabledConversationIds: updated.aiSalesEnabledConversationIds,
      aiSalesDisabledConversationIds: (updated as any).aiSalesDisabledConversationIds || [],
      aiSalesMaxParts: updated.aiSalesMaxParts,
      aiSalesHandoffTriggers: updated.aiSalesHandoffTriggers,
      aiHandoffContactName: updated.aiHandoffContactName,
      aiHandoffContactPhone: updated.aiHandoffContactPhone,
    });
  } catch (e) { next(e); }
});

// GET /api/sales-agent/knowledge
// Devolve o conhecimento que sera injectado no system prompt da IA, util
// para debug e preview na pagina de configuracao. Aceita query
// ?principles=key1,key2 para experimentar conjuntos especificos.
router.get('/knowledge', async (req: AuthRequest, res: Response, next) => {
  try {
    const ws = await prisma.workspace.findUnique({ where: { id: req.user!.workspaceId } });
    if (!ws) throw new AppError('Workspace nao encontrado', 404);

    const principlesParam = typeof req.query.principles === 'string' ? req.query.principles : '';
    const activeKeys = principlesParam
      ? principlesParam.split(',').map((s) => s.trim()).filter((s) => SALES_PRINCIPLES[s])
      : DEFAULT_ACTIVE_PRINCIPLES;

    const systemPrompt = buildSalesSystemPrompt(ws, { activePrincipleKeys: activeKeys });

    res.json({
      sector: {
        key: ws.sector,
        label: SECTOR_KNOWLEDGE[ws.sector as keyof typeof SECTOR_KNOWLEDGE]?.label || 'Generico',
      },
      activePrinciples: activeKeys.map((k) => {
        const p = SALES_PRINCIPLES[k];
        return p ? { key: p.key, title: p.title, book: p.book, author: p.author, summary: p.summary } : null;
      }).filter(Boolean),
      sourceBooks: SOURCE_BOOKS,
      systemPrompt,
      // Estatisticas para a UI mostrar de relance.
      stats: {
        principlesAvailable: Object.keys(SALES_PRINCIPLES).length,
        principlesActive: activeKeys.length,
        sectorsAvailable: listSectorKeys().length,
      },
    });
  } catch (e) { next(e); }
});

// GET /api/sales-agent/principles
// Lista completa dos principios disponiveis, para a UI permitir escolha
// ou apresentacao em forma de catalogo.
router.get('/principles', async (_req: AuthRequest, res: Response, next) => {
  try {
    res.json({
      books: SOURCE_BOOKS,
      principles: Object.values(SALES_PRINCIPLES),
      defaults: DEFAULT_ACTIVE_PRINCIPLES,
    });
  } catch (e) { next(e); }
});

// GET /api/sales-agent/sectors
// Lista os sectores conhecidos com label e contagem de objeccoes.
router.get('/sectors', async (_req: AuthRequest, res: Response, next) => {
  try {
    const items = listSectorKeys().map((k) => ({
      key: k,
      label: SECTOR_KNOWLEDGE[k].label,
      objections: SECTOR_KNOWLEDGE[k].objections.length,
      discoveryQuestions: SECTOR_KNOWLEDGE[k].discoveryQuestions.length,
      closingTactics: SECTOR_KNOWLEDGE[k].closingTactics.length,
    }));
    res.json(items);
  } catch (e) { next(e); }
});

// =====================================================================
//                     FASE 3: SUGESTOES DA IA VENDEDORA
// =====================================================================

// POST /api/sales-agent/suggest
// Gera uma sugestao da IA para uma conversa especifica. Em modo
// supervisionado, fica PENDING ate o humano decidir. Util para testar
// via curl e para o botao "Sugerir resposta" no Inbox.
//
// Body: { contactId: string, leadId?: string, triggerMessageId?: string,
//         activePrincipleKeys?: string[], model?: string }
router.post('/suggest', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, leadId, triggerMessageId, activePrincipleKeys, model } = req.body || {};
    if (!contactId || typeof contactId !== 'string') {
      throw new AppError('contactId obrigatorio', 400);
    }

    // Verifica que o contacto e do workspace do utilizador.
    const contact = await prisma.contact.findFirst({
      where: { id: contactId, workspaceId: req.user!.workspaceId },
    });
    if (!contact) throw new AppError('Contacto nao encontrado neste workspace', 404);

    if (leadId) {
      const lead = await prisma.lead.findFirst({
        where: { id: leadId, workspaceId: req.user!.workspaceId },
      });
      if (!lead) throw new AppError('Lead nao encontrado neste workspace', 404);
    }

    try {
      // Zona Nerd: o botao "Sugerir resposta" tambem usa a Leiz Pro (modelo local).
      const leizpro = await import('../lib/leizpro/engine');
      if (await leizpro.isLeizProWorkspace(req.user!.workspaceId)) {
        const gen = await leizpro.generateLeizProSuggestion({
          workspaceId: req.user!.workspaceId,
          contactId,
          leadId: leadId || null,
          triggerMessageId: triggerMessageId || null,
        });
        if (!gen) throw new AppError('A Leiz Pro nao tem nada a responder (sem mensagens novas do estudante, ou a conversa foi passada para a equipa).', 400);
        const ioS = (global as any).io;
        if (ioS) ioS.to(`workspace:${req.user!.workspaceId}`).emit('aiSales:suggestion', gen.suggestion);
        return res.json(gen);
      }
      const { suggestion, normalized } = await generateSalesSuggestion({
        workspaceId: req.user!.workspaceId,
        contactId,
        leadId: leadId || null,
        triggerMessageId: triggerMessageId || null,
        activePrincipleKeys: Array.isArray(activePrincipleKeys) ? activePrincipleKeys : undefined,
        model: typeof model === 'string' ? model : undefined,
      });
      const io = (global as any).io;
      if (io) io.to(`workspace:${req.user!.workspaceId}`).emit('aiSales:suggestion', suggestion);
      res.json({ suggestion, normalized });
    } catch (e: any) {
      if (e instanceof AgentError) throw new AppError(e.message, e.status);
      throw e;
    }
  } catch (e) { next(e); }
});

// GET /api/sales-agent/suggestions
// Lista sugestoes do workspace, filtros opcionais.
// Query: status (PENDING|APPROVED|EDITED|DISCARDED|SENT|FAILED|all)
//        contactId, leadId, limit (default 50, max 200)
router.get('/suggestions', async (req: AuthRequest, res: Response, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : 'PENDING';
    const contactId = typeof req.query.contactId === 'string' ? req.query.contactId : undefined;
    const leadId = typeof req.query.leadId === 'string' ? req.query.leadId : undefined;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    const where: any = { workspaceId: req.user!.workspaceId };
    if (status && status !== 'all') where.status = status;
    if (contactId) where.contactId = contactId;
    if (leadId) where.leadId = leadId;

    const items = await prisma.aiSalesSuggestion.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        contact: { select: { id: true, firstName: true, lastName: true, phone: true, whatsapp: true } },
        lead: { select: { id: true, title: true, value: true } },
        triggerMessage: { select: { id: true, content: true, createdAt: true } },
        decidedBy: { select: { id: true, name: true } },
      },
    });

    // Defensiva: se a query e por PENDING + contactId, descartar lazy as
    // sugestoes obsoletas (que ficaram pendentes mas ja ha mensagem OUTBOUND
    // posterior do humano ou da IA). Cobre sugestoes antigas, anteriores ao
    // auto-discard no envio.
    if (status === 'PENDING' && contactId && items.length > 0) {
      const filtered: typeof items = [];
      for (const sug of items) {
        const triggerAt = sug.triggerMessage?.createdAt || sug.createdAt;
        const laterOutbound = await prisma.message.findFirst({
          where: {
            contactId,
            direction: 'OUTBOUND',
            isInternal: false,
            createdAt: { gt: triggerAt },
          },
          select: { id: true },
        });
        if (laterOutbound) {
          await prisma.aiSalesSuggestion.update({
            where: { id: sug.id },
            data: {
              status: 'DISCARDED',
              decidedAt: new Date(),
              errorDetail: 'superseded: ja existe mensagem OUTBOUND posterior',
            },
          });
          continue;
        }
        filtered.push(sug);
      }
      return res.json(filtered);
    }

    res.json(items);
  } catch (e) { next(e); }
});

// GET /api/sales-agent/suggestions/pending-count
// Quantas sugestoes estao por decidir (para a limpeza geral no painel).
router.get('/suggestions/pending-count', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const where = { workspaceId: req.user!.workspaceId, status: 'PENDING' };
    const [count, contacts] = await Promise.all([
      prisma.aiSalesSuggestion.count({ where }),
      prisma.aiSalesSuggestion.findMany({ where, distinct: ['contactId'], select: { contactId: true } }),
    ]);
    res.json({ count, conversations: contacts.length });
  } catch (e) { next(e); }
});

// GET /api/sales-agent/suggestions/:id
router.get('/suggestions/:id', async (req: AuthRequest, res: Response, next) => {
  try {
    const item = await prisma.aiSalesSuggestion.findFirst({
      where: { id: req.params.id, workspaceId: req.user!.workspaceId },
      include: {
        contact: { select: { id: true, firstName: true, lastName: true, phone: true, whatsapp: true } },
        lead: { select: { id: true, title: true, value: true } },
        triggerMessage: { select: { id: true, content: true, createdAt: true, direction: true } },
        decidedBy: { select: { id: true, name: true } },
      },
    });
    if (!item) throw new AppError('Sugestao nao encontrada', 404);
    res.json(item);
  } catch (e) { next(e); }
});

// Wrapper compatibilidade: usa dispatchSalesParts (autoDispatchSalesSuggestion.ts)
// que ja inclui presence "composing" + pausa proporcional ao tamanho da proxima
// mensagem para simular digitacao humana.
async function dispatchSuggestion(
  workspaceId: string,
  contactPhone: string,
  contactId: string,
  leadId: string | null,
  parts: string[],
  productFiles: Array<{ id: string; url: string; type: string; name?: string | null }>,
  sentById: string | null,
  io: any,
): Promise<{ sentMessageIds: string[]; failedAt?: number; error?: string }> {
  return dispatchSalesParts({
    workspaceId, contactId, contactPhone, leadId, parts, productFiles, sentById, io,
  });
}

// POST /api/sales-agent/suggestions/:id/approve
// Aceita a sugestao como esta e envia. Em handoff, atribui a conversa ao
// utilizador especificado em body.assignedToId (ou ao proprio approver).
router.post('/suggestions/:id/approve', async (req: AuthRequest, res: Response, next) => {
  try {
    const suggestion = await prisma.aiSalesSuggestion.findFirst({
      where: { id: req.params.id, workspaceId: req.user!.workspaceId },
      include: { contact: true },
    });
    if (!suggestion) throw new AppError('Sugestao nao encontrada', 404);
    if (suggestion.status !== 'PENDING') {
      throw new AppError(`Sugestao ja foi decidida (${suggestion.status})`, 400);
    }

    const partsArr = Array.isArray(suggestion.parts) ? (suggestion.parts as any[]).filter((p) => typeof p === 'string') : [];

    // Handoff puro: nao envia nada para o lead, atribui conversa.
    if (suggestion.action === 'handoff') {
      const assignedToId = req.body?.assignedToId || req.user!.id;
      await prisma.conversationMeta.upsert({
        where: { workspaceId_contactId_channel: { workspaceId: suggestion.workspaceId, contactId: suggestion.contactId, channel: 'WHATSAPP' } },
        create: { workspaceId: suggestion.workspaceId, contactId: suggestion.contactId, channel: 'WHATSAPP', assignedToId },
        update: { assignedToId },
      });
      await propagateAssignee(suggestion.workspaceId, suggestion.contactId, assignedToId, 'conversation');
      const updated = await prisma.aiSalesSuggestion.update({
        where: { id: suggestion.id },
        data: { status: 'APPROVED', decidedAt: new Date(), decidedById: req.user!.id, finalParts: partsArr as any },
      });
      const ioH = (global as any).io;
      if (ioH) ioH.to(`workspace:${suggestion.workspaceId}`).emit('aiSales:decided', updated);
      return res.json({ suggestion: updated, handoff: { assignedToId } });
    }

    // Wait: nao faz nada, marca como aprovada.
    if (suggestion.action === 'wait') {
      const updated = await prisma.aiSalesSuggestion.update({
        where: { id: suggestion.id },
        data: { status: 'APPROVED', decidedAt: new Date(), decidedById: req.user!.id, finalParts: [] as any },
      });
      const ioW = (global as any).io;
      if (ioW) ioW.to(`workspace:${suggestion.workspaceId}`).emit('aiSales:decided', updated);
      return res.json({ suggestion: updated });
    }

    // send_text / send_product / book_appointment / create_task: envia para o WhatsApp.
    const phone = suggestion.contact.whatsapp || suggestion.contact.phone;
    if (!phone) throw new AppError('Contacto sem numero de WhatsApp/telefone', 400);

    let productFiles: Array<{ id: string; url: string; type: string; name?: string | null }> = [];
    if (suggestion.action === 'send_product' && Array.isArray(suggestion.productFileIds)) {
      const ids = (suggestion.productFileIds as any[]).filter((x) => typeof x === 'string');
      if (ids.length > 0) {
        const files = await prisma.file.findMany({ where: { id: { in: ids } } });
        productFiles = files.map((f) => ({ id: f.id, url: f.url, type: f.mimeType, name: f.name }));
      }
    }

    const io = (global as any).io;

    // Executar accao concreta (book_appointment / create_task) ANTES de
    // enviar. Se falhar (ex: conflito de horario), abortar com 409 para
    // o humano poder ajustar (editar, descartar ou reset). Assim a Leizy
    // nao anuncia ao paciente algo que nao aconteceu.
    const { createdEntity, executionError } = await executeSuggestionAction(
      { id: suggestion.id, workspaceId: suggestion.workspaceId, contactId: suggestion.contactId, leadId: suggestion.leadId, action: suggestion.action, actionPayload: suggestion.actionPayload },
      io,
    );
    if (executionError) {
      await prisma.aiSalesSuggestion.update({
        where: { id: suggestion.id },
        data: { errorDetail: executionError },
      });
      throw new AppError(executionError, 409);
    }

    const dispatch = await dispatchSuggestion(
      suggestion.workspaceId,
      phone,
      suggestion.contactId,
      suggestion.leadId,
      partsArr,
      productFiles,
      req.user!.id,
      io,
    );

    const updated = await prisma.aiSalesSuggestion.update({
      where: { id: suggestion.id },
      data: {
        status: dispatch.error ? 'FAILED' : 'APPROVED',
        decidedAt: new Date(),
        decidedById: req.user!.id,
        finalParts: partsArr as any,
        sentMessageIds: dispatch.sentMessageIds as any,
        errorDetail: dispatch.error || null,
        createdEntityType: createdEntity?.type || null,
        createdEntityId: createdEntity?.id || null,
      },
    });
    if (io) io.to(`workspace:${suggestion.workspaceId}`).emit('aiSales:decided', updated);
    res.json({ suggestion: updated, dispatch, createdEntity });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/suggestions/:id/edit
// Substitui as partes pela versao editada do humano e envia.
// Body: { parts: string[] }
router.post('/suggestions/:id/edit', async (req: AuthRequest, res: Response, next) => {
  try {
    const finalParts = Array.isArray(req.body?.parts)
      ? req.body.parts.filter((p: any) => typeof p === 'string' && p.trim()).map((p: string) => p.trim())
      : [];
    if (finalParts.length === 0) throw new AppError('parts (array de strings) obrigatorio e nao vazio', 400);

    const suggestion = await prisma.aiSalesSuggestion.findFirst({
      where: { id: req.params.id, workspaceId: req.user!.workspaceId },
      include: { contact: true },
    });
    if (!suggestion) throw new AppError('Sugestao nao encontrada', 404);
    if (suggestion.status !== 'PENDING') {
      throw new AppError(`Sugestao ja foi decidida (${suggestion.status})`, 400);
    }

    const phone = suggestion.contact.whatsapp || suggestion.contact.phone;
    if (!phone) throw new AppError('Contacto sem numero de WhatsApp/telefone', 400);

    // Em edit, mantemos a accao original (provavelmente send_text). Se o
    // humano quiser tirar o anexo de produto, edita as partes apenas.
    let productFiles: Array<{ id: string; url: string; type: string; name?: string | null }> = [];
    if (suggestion.action === 'send_product' && req.body?.keepProductFiles !== false && Array.isArray(suggestion.productFileIds)) {
      const ids = (suggestion.productFileIds as any[]).filter((x) => typeof x === 'string');
      if (ids.length > 0) {
        const files = await prisma.file.findMany({ where: { id: { in: ids } } });
        productFiles = files.map((f) => ({ id: f.id, url: f.url, type: f.mimeType, name: f.name }));
      }
    }

    const io = (global as any).io;

    // Se accao original era book_appointment / create_task, executar
    // tambem no edit: o humano ajustou o texto mas a intencao mantem-se.
    // Se o humano quiser suprimir a accao concreta, pode passar
    // skipAction=true no body.
    let createdEntity: { type: string; id: string } | null = null;
    if (req.body?.skipAction !== true) {
      const result = await executeSuggestionAction(
        { id: suggestion.id, workspaceId: suggestion.workspaceId, contactId: suggestion.contactId, leadId: suggestion.leadId, action: suggestion.action, actionPayload: suggestion.actionPayload },
        io,
      );
      if (result.executionError) {
        await prisma.aiSalesSuggestion.update({
          where: { id: suggestion.id },
          data: { errorDetail: result.executionError },
        });
        throw new AppError(result.executionError, 409);
      }
      createdEntity = result.createdEntity;
    }

    const dispatch = await dispatchSuggestion(
      suggestion.workspaceId,
      phone,
      suggestion.contactId,
      suggestion.leadId,
      finalParts,
      productFiles,
      req.user!.id,
      io,
    );

    const updated = await prisma.aiSalesSuggestion.update({
      where: { id: suggestion.id },
      data: {
        status: dispatch.error ? 'FAILED' : 'EDITED',
        decidedAt: new Date(),
        decidedById: req.user!.id,
        finalParts: finalParts as any,
        sentMessageIds: dispatch.sentMessageIds as any,
        errorDetail: dispatch.error || null,
        createdEntityType: createdEntity?.type || null,
        createdEntityId: createdEntity?.id || null,
      },
    });
    if (io) io.to(`workspace:${suggestion.workspaceId}`).emit('aiSales:decided', updated);
    res.json({ suggestion: updated, dispatch, createdEntity });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/suggestions/discard-pending
// Limpeza geral: descarta todas as sugestoes por decidir (nao envia nada).
// Nao mexe na aprendizagem: a memoria so aprende com as EDITADAS.
router.post('/suggestions/discard-pending', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const workspaceId = req.user!.workspaceId;
    const r = await prisma.aiSalesSuggestion.updateMany({
      where: { workspaceId, status: 'PENDING' },
      data: { status: 'DISCARDED', decidedAt: new Date(), decidedById: req.user!.id, errorDetail: 'Descartada: limpeza geral das sugestoes por decidir' },
    });
    const io = (global as any).io;
    if (io) io.to(`workspace:${workspaceId}`).emit('aiSales:bulkDiscarded', { count: r.count });
    res.json({ discarded: r.count });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/suggestions/:id/discard
// Rejeita sem enviar nada. Body opcional: { reason: string }
router.post('/suggestions/:id/discard', async (req: AuthRequest, res: Response, next) => {
  try {
    const suggestion = await prisma.aiSalesSuggestion.findFirst({
      where: { id: req.params.id, workspaceId: req.user!.workspaceId },
    });
    if (!suggestion) throw new AppError('Sugestao nao encontrada', 404);
    if (suggestion.status !== 'PENDING') {
      throw new AppError(`Sugestao ja foi decidida (${suggestion.status})`, 400);
    }
    const updated = await prisma.aiSalesSuggestion.update({
      where: { id: suggestion.id },
      data: {
        status: 'DISCARDED',
        decidedAt: new Date(),
        decidedById: req.user!.id,
        errorDetail: typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null,
      },
    });
    const ioD = (global as any).io;
    if (ioD) ioD.to(`workspace:${suggestion.workspaceId}`).emit('aiSales:decided', updated);
    res.json({ suggestion: updated });
  } catch (e) { next(e); }
});

// GET /api/sales-agent/learned-memory
// Devolve a memoria aprendida actual do workspace (texto livre) e ultima
// data de actualizacao (deduzida do updatedAt do workspace).
router.get('/learned-memory', async (req: AuthRequest, res: Response, next) => {
  try {
    const ws = await prisma.workspace.findUnique({
      where: { id: req.user!.workspaceId },
      select: { aiLearnedMemory: true, updatedAt: true },
    });
    res.json({
      aiLearnedMemory: ws?.aiLearnedMemory || '',
      updatedAt: ws?.updatedAt || null,
    });
  } catch (e) { next(e); }
});

// PATCH /api/sales-agent/learned-memory
// Permite ao admin editar manualmente a memoria aprendida (substituir
// ou limpar). Util quando o output da consolidacao automatica precisa
// de afinacao humana.
router.patch('/learned-memory', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const text = typeof req.body?.aiLearnedMemory === 'string' ? req.body.aiLearnedMemory : '';
    const updated = await prisma.workspace.update({
      where: { id: req.user!.workspaceId },
      data: { aiLearnedMemory: text.slice(0, 2000) || null },
      select: { aiLearnedMemory: true, updatedAt: true },
    });
    res.json(updated);
  } catch (e) { next(e); }
});

// POST /api/sales-agent/consolidate-now
// Forca a consolidacao da memoria do workspace actual fora da janela
// nocturna. Devolve resultado (updated, samples, reason).
router.post('/consolidate-now', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const result = await consolidateWorkspaceMemory(req.user!.workspaceId);
    res.json(result);
  } catch (e) { next(e); }
});

// POST /api/sales-agent/reset-context
// "Esquece" o historico anterior da IA Vendedora para um contacto especifico.
// Cria uma Message marker (isInternal=true, content=__AI_CONTEXT_RESET__) que
// serve de ponto de corte: geracoes futuras so consideram mensagens criadas
// DEPOIS deste momento. Util para testes (numero pessoal usado varias vezes)
// e para recomecar uma conversa do zero apos uma mudanca de produto/posicionamento.
//
// Tambem descarta sugestoes PENDING desse contacto para o painel nao mostrar
// uma sugestao baseada em historico ja "esquecido".
//
// Body: { contactId: string, leadId?: string }
router.post('/reset-context', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, leadId } = req.body || {};
    if (!contactId || typeof contactId !== 'string') {
      throw new AppError('contactId obrigatorio', 400);
    }
    const contact = await prisma.contact.findFirst({
      where: { id: contactId, workspaceId: req.user!.workspaceId },
    });
    if (!contact) throw new AppError('Contacto nao encontrado neste workspace', 404);

    // 1. Cria o marker como mensagem interna
    const marker = await prisma.message.create({
      data: {
        content: AI_RESET_MARKER,
        channel: 'INTERNAL',
        type: 'TEXT',
        direction: 'OUTBOUND',
        status: 'SENT',
        contactId,
        leadId: leadId || null,
        isInternal: true,
        sentById: req.user!.id,
      },
    });

    // 2. Descarta sugestoes PENDENTES desse contacto (para nao mostrar
    //    sugestao baseada em contexto ja esquecido)
    const discarded = await prisma.aiSalesSuggestion.updateMany({
      where: { workspaceId: req.user!.workspaceId, contactId, status: 'PENDING' },
      data: {
        status: 'DISCARDED', decidedAt: new Date(), decidedById: req.user!.id,
        errorDetail: 'Descartada por reset de contexto',
      },
    });

    // 3. Emite socket para o frontend limpar o painel + adicionar a "mensagem" marker
    const io = (global as any).io;
    if (io) {
      io.to(`workspace:${req.user!.workspaceId}`).emit('aiSales:contextReset', {
        contactId, leadId: leadId || null, at: marker.createdAt,
      });
    }

    res.json({ ok: true, markerId: marker.id, at: marker.createdAt, discardedSuggestions: discarded.count });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/leizpro/send-packages
// Botao "Enviar pacotes" no Inbox: manda o PDF dos pacotes do catalogo (o mesmo
// que a Sherone envia) sem ter de procurar o ficheiro no computador.
// Body: { contactId: string, leadId?: string, text?: string (mensagem depois do PDF) }
router.post('/leizpro/send-packages', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, leadId, text } = req.body || {};
    if (!contactId || typeof contactId !== 'string') throw new AppError('contactId obrigatorio', 400);
    const workspaceId = req.user!.workspaceId;
    const contact = await prisma.contact.findFirst({ where: { id: contactId, workspaceId }, select: { id: true, whatsapp: true, phone: true } });
    if (!contact) throw new AppError('Contacto nao encontrado neste workspace', 404);
    const phone = contact.whatsapp || contact.phone;
    if (!phone) throw new AppError('O contacto nao tem numero de WhatsApp', 400);
    const { findPackagesPdf } = await import('../lib/leizpro/engine');
    const pdf = await findPackagesPdf(workspaceId);
    if (!pdf) throw new AppError('Nao ha PDF dos pacotes no catalogo (produto com "pacote" no nome e um PDF)', 400);
    const files = await prisma.file.findMany({ where: { id: { in: pdf.fileIds } } });
    const { dispatchSalesParts } = await import('../lib/autoDispatchSalesSuggestion');
    const after = typeof text === 'string' && text.trim() ? [text.trim().slice(0, 1500)] : [];
    const r = await dispatchSalesParts({
      workspaceId, contactId, contactPhone: phone, leadId: leadId || null,
      parts: ['<<PDF>>', ...after],
      productFiles: files.map((f) => ({ id: f.id, url: f.url, type: f.mimeType, name: f.name })),
      sentById: req.user!.id, io: (global as any).io,
    });
    if (r.error) throw new AppError(`Nao chegou ao destinatario: ${r.error}`, 502);
    res.json({ ok: true, sent: r.sentMessageIds.length });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/leizpro/hand-back
// "Devolver a Leiz": a equipa atendeu a mao e devolve a conversa a Sherone.
// Ela le a conversa (pacotes, pagamento, boas-vindas do acesso) para retomar no
// passo certo, volta a ficar ligada nesta conversa e, se a ultima mensagem e do
// estudante, responde-lhe. Nao repete o que a equipa ja disse.
// Body: { contactId: string, leadId?: string }
router.post('/leizpro/hand-back', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, leadId } = req.body || {};
    if (!contactId || typeof contactId !== 'string') throw new AppError('contactId obrigatorio', 400);
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) throw new AppError('Disponivel so no workspace da Leiz Pro', 400);
    const contact = await prisma.contact.findFirst({ where: { id: contactId, workspaceId }, select: { id: true } });
    if (!contact) throw new AppError('Contacto nao encontrado neste workspace', 404);

    const out = await handBackAndReply(workspaceId, contactId, leadId || null, req.user!.id);
    res.json({ ok: true, ...out });
  } catch (e) { next(e); }
});

// Devolve a conversa a Leiz (descarta pendentes, religa-a nesta conversa) e,
// se a ultima mensagem for do estudante, a Sherone responde.
export async function handBackAndReply(workspaceId: string, contactId: string, leadId: string | null, userId: string) {
    // Sugestoes por enviar desta conversa ja nao servem.
    await prisma.aiSalesSuggestion.updateMany({
      where: { workspaceId, contactId, status: 'PENDING' },
      data: { status: 'DISCARDED', decidedAt: new Date(), decidedById: userId, errorDetail: 'Descartada: conversa devolvida a Leiz' },
    });
    const { handBackToLeiz } = await import('../lib/leizpro/engine');
    const r = await handBackToLeiz(workspaceId, contactId, leadId, userId);

    // Volta a ligar a Leiz nesta conversa (se tinha sido desligada).
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { aiSalesDisabledConversationIds: true } });
    const disabled = Array.isArray(ws?.aiSalesDisabledConversationIds) ? (ws!.aiSalesDisabledConversationIds as string[]) : [];
    if (disabled.includes(contactId)) {
      await prisma.workspace.update({ where: { id: workspaceId }, data: { aiSalesDisabledConversationIds: disabled.filter((x) => x !== contactId) } });
    }

    // A ultima mensagem e do estudante e ninguem respondeu: a Sherone responde.
    const last = await prisma.message.findFirst({
      where: { contactId, isInternal: false }, orderBy: { createdAt: 'desc' }, select: { id: true, direction: true, content: true },
    });
    let replying = false;
    if (last?.direction === 'INBOUND') {
      replying = true;
      const { maybeTriggerSalesSuggestion } = await import('../lib/aiSalesAgent');
      maybeTriggerSalesSuggestion({
        workspaceId, contactId, leadId: leadId, triggerMessageId: last.id, triggerMessageContent: last.content || null, io: (global as any).io,
      }).catch((e: any) => console.error('[leizpro] devolver: resposta falhou:', e?.message || e));
    }
  return { step: r.step, summary: r.summary, replying, reenabled: disabled.includes(contactId) };
}

// POST /api/sales-agent/leizpro/import-chat
// Conversas exportadas do telemovel ("Exportar conversa") do periodo em que o
// CRM nao recebeu mensagens (restricao da Evolution, 27-28/11). Grava as que
// faltam com a hora original (sem duplicar as que ja estao) e devolve a
// conversa a Leiz, que le o contexto (nome, universidade, passo) e responde se
// a ultima mensagem for do estudante. Nada e enviado alem dessa resposta.
router.post('/leizpro/import-chat', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) throw new AppError('Disponivel so no workspace da Leiz Pro', 400);
    const { phone, messages } = req.body || {};
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 8 || !Array.isArray(messages) || !messages.length) throw new AppError('phone e messages obrigatorios', 400);
    const { analysePhone } = await import('../lib/phoneFormat');
    const info = analysePhone(digits);
    let contact = await prisma.contact.findFirst({ where: { workspaceId, whatsapp: info.rawDigits } });
    if (!contact) {
      contact = await prisma.contact.create({ data: { firstName: info.display, whatsapp: info.rawDigits, phone: info.display, workspaceId, type: 'PERSON' } });
    }
    let lead = await prisma.lead.findFirst({ where: { contactId: contact.id, status: 'OPEN', workspaceId } });
    if (!lead) {
      const { newLeadTarget } = await import('../lib/leadTarget');
      const pipeline = await newLeadTarget(workspaceId);
      const owner = await prisma.user.findFirst({ where: { workspaceId, role: 'OWNER' } });
      if (pipeline?.stages[0] && owner) {
        lead = await prisma.lead.create({ data: {
          title: `WhatsApp - ${contact.firstName || ''}`.trim(), source: 'Anúncio WhatsApp', workspaceId,
          pipelineId: pipeline.id, stageId: pipeline.stages[0].id, contactId: contact.id, createdById: owner.id,
        } });
      }
    }
    const norm = (t: string) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    let added = 0, skipped = 0;
    for (const m of messages) {
      const at = new Date(m.at);
      const text = String(m.text || '').trim();
      const dir = m.dir === 'out' ? 'OUTBOUND' : 'INBOUND';
      if (!text || isNaN(at.getTime())) { skipped++; continue; }
      const near = await prisma.message.findMany({
        where: { contactId: contact.id, direction: dir as any, createdAt: { gte: new Date(at.getTime() - 15 * 60_000), lte: new Date(at.getTime() + 15 * 60_000) } },
        select: { content: true },
      });
      // "<Ficheiro nao revelado>" enviado por nos = o PDF dos pacotes (a Leiz
      // reconhece "pacotes enviados" por um documento com "pacote" no nome).
      const isPdf = dir === 'OUTBOUND' && /ficheiro n[aã]o revelado/i.test(text);
      if (near.some((x) => norm(x.content || '') === norm(isPdf ? '[Documento]' : text))) { skipped++; continue; }
      await prisma.message.create({ data: {
        content: isPdf ? '[Documento]' : text, type: isPdf ? 'DOCUMENT' : 'TEXT', direction: dir as any, channel: 'WHATSAPP',
        ...(isPdf ? { fileName: 'Pacotes de Acesso Completo.pdf', mediaType: 'application/pdf' } : {}),
        status: dir === 'OUTBOUND' ? 'SENT' : 'READ', leadId: lead?.id, contactId: contact.id, createdAt: at,
        externalId: `import:${contact.id}:${at.getTime()}:${added}`,
      } as any });
      added++;
    }
    const out = await handBackAndReply(workspaceId, contact.id, lead?.id || null, req.user!.id);
    res.json({ ok: true, contactId: contact.id, added, skipped, ...out });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/leizpro/resend-failed  { dryRun?: boolean, since?: ISO }
// Mensagens de WhatsApp que falharam (Evolution restringida). So reenvia as que
// ficaram no fim da conversa (ninguem escreveu depois delas); as outras ja
// foram ultrapassadas. Reenvia pelo canal actual (API oficial) e actualiza a
// propria mensagem (sem duplicar). Com dryRun so lista.
router.post('/leizpro/resend-failed', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const workspaceId = req.user!.workspaceId;
    const dryRun = req.body?.dryRun !== false;
    const since = new Date(req.body?.since || '2026-11-27T15:00:00Z');
    const failed = await prisma.message.findMany({
      where: { contact: { workspaceId }, channel: 'WHATSAPP', direction: 'OUTBOUND', status: 'FAILED', isInternal: false, createdAt: { gte: since } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, contactId: true, content: true, type: true, mediaUrl: true, fileName: true, createdAt: true },
    });
    const byContact = new Map<string, typeof failed>();
    for (const m of failed) { if (m.contactId) byContact.set(m.contactId, [...(byContact.get(m.contactId) || []), m]); }
    const { windowOpenFor } = await import('../lib/metaCloud');
    const { sendWhatsAppOut } = await import('../lib/whatsappSend');
    const report: any[] = [];
    const only: string[] | null = Array.isArray(req.body?.contactIds) ? req.body.contactIds : null;
    for (const [contactId, msgs] of byContact) {
      if (only && !only.includes(contactId)) continue;
      const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { firstName: true, whatsapp: true, phone: true } });
      const lastOk = await prisma.message.findFirst({
        where: { contactId, isInternal: false, NOT: { status: 'FAILED' } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true },
      });
      // Sem repetidas, sem "." e sem o que ja chegou ao estudante por outra via
      // (ex.: a Sherone voltou a gerar a mesma resposta e essa saiu).
      const okRecent = await prisma.message.findMany({
        where: { contactId, direction: 'OUTBOUND', isInternal: false, NOT: { status: 'FAILED' }, createdAt: { gte: new Date(Date.now() - 2 * 86_400_000) } },
        select: { content: true },
      });
      const key = (t: string | null) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const seenTxt = new Set(okRecent.map((x) => key(x.content)));
      const tail = msgs.filter((m) => !lastOk || m.createdAt > lastOk.createdAt).filter((m) => {
        if (m.type !== 'TEXT') return true;
        const k = key(m.content);
        if (k.replace(/[^\p{L}\p{N}]/gu, '').length < 2 || seenTxt.has(k)) return false;
        seenTxt.add(k);
        return true;
      });
      const phone = contact?.whatsapp || contact?.phone || '';
      const open = await windowOpenFor(contactId);
      const row: any = {
        contactId, name: contact?.firstName || '', last4: phone.replace(/\D/g, '').slice(-4),
        failed: msgs.length, toResend: tail.length, stale: msgs.length - tail.length, windowOpen: open,
        preview: tail.map((m) => (m.type === 'TEXT' ? (m.content || '').slice(0, 70) : `[${m.type}] ${m.fileName || ''}`)),
      };
      if (!dryRun && tail.length && phone) {
        let sent = 0; const errors: string[] = [];
        for (const m of tail) {
          const r = await sendWhatsAppOut(workspaceId, phone, m.content || '', m.type, m.mediaUrl || undefined, m.fileName || undefined);
          if (r.ok) {
            await prisma.message.update({ where: { id: m.id }, data: { status: 'SENT', externalId: r.externalId, content: r.renderedText || m.content, createdAt: new Date() } as any });
            sent++;
          } else { errors.push(r.error || 'erro'); break; }
          await new Promise((x) => setTimeout(x, 2000));
        }
        row.sent = sent; row.errors = errors;
      }
      report.push(row);
    }
    res.json({ ok: true, dryRun, contacts: report.length, report });
  } catch (e) { next(e); }
});

// ---- Leiz Pro (Zona Nerd): textos da Sherone editaveis no painel ------------
// GET devolve cada mensagem com o texto do guia, o texto em uso e as regras.
router.get('/leizpro/texts', async (req: AuthRequest, res: Response, next) => {
  try {
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) return res.json({ enabled: false, items: [] });
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { leizProTexts: true } });
    const saved = (ws?.leizProTexts && typeof ws.leizProTexts === 'object') ? ws.leizProTexts as Record<string, unknown> : {};
    const items = TEXT_KEYS.map((key) => {
      const meta = TEXT_META[key];
      const custom = saved[key];
      const customOk = custom !== undefined && validateText(key, custom) === null;
      return {
        key,
        group: meta.group,
        label: meta.label,
        help: meta.help,
        vars: meta.vars || [],
        questionLast: !!meta.questionLast,
        defaultParts: LEIZPRO_DEFAULT_TEXTS[key],
        parts: customOk ? custom : LEIZPRO_DEFAULT_TEXTS[key],
        custom: customOk,
      };
    });
    res.json({ enabled: true, items });
  } catch (e) { next(e); }
});

// GET /leizpro/export?days=30&onlyAi=1 -> todas as conversas de WhatsApp num
// .txt, com as sugestoes da IA intercaladas (para analisar a Leiz Pro).
router.get('/leizpro/export', async (req: AuthRequest, res: Response, next) => {
  try {
    if (!['OWNER', 'ADMIN', 'MANAGER'].includes(req.user!.role)) {
      throw new AppError('Apenas donos, administradores e gestores podem descarregar todas as conversas', 403);
    }
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 30));
    const onlyWithAi = req.query.onlyAi === '1';
    const { buildConversationsExport } = await import('../lib/leizpro/exportConversations');
    const { text } = await buildConversationsExport({ workspaceId: req.user!.workspaceId, days, onlyWithAi });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="conversas_leizpro_${days}d_${stamp}.txt"`);
    res.send(text);
  } catch (e) { next(e); }
});

// POST { days } -> arruma no pipeline da Leiz Pro os estudantes ja atendidos.
router.post('/leizpro/organize', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) throw new AppError('A Leiz Pro nao esta activa neste workspace', 400);
    const days = Math.min(90, Math.max(1, Number(req.body?.days) || 30));
    const { organizeContacts } = await import('../lib/leizpro/organize');
    res.json(await organizeContacts(workspaceId, days));
  } catch (e) { next(e); }
});

// POST { phone? } -> envia uma mensagem de teste ao numero dos avisos (ou ao
// numero indicado), para confirmar que os avisos da Leizy chegam mesmo.
router.post('/handoff-test', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const ws = await prisma.workspace.findUnique({ where: { id: req.user!.workspaceId } });
    if (!ws) throw new AppError('Workspace nao encontrado', 404);
    const phone = String(req.body?.phone || (ws as any).aiHandoffContactPhone || '').trim();
    if (!phone) return res.json({ ok: false, reason: 'Escreve primeiro o número.' });
    const digits = phone.replace(/\D/g, '');
    if (!phone.includes('@') && digits.length < 11) {
      return res.json({ ok: false, reason: 'O número tem de ter o indicativo do país (ex.: 258 84 123 4567).' });
    }
    const evo = await prisma.integration.findFirst({
      where: { workspaceId: ws.id, type: 'WEBHOOK', name: { contains: 'evolution', mode: 'insensitive' }, isActive: true },
      select: { id: true },
    });
    if (!evo) return res.json({ ok: false, reason: 'O WhatsApp (Evolution) não está ligado neste workspace.' });
    const { sendWhatsAppToDestination } = await import('../lib/dailyTaskDigest');
    const ok = await sendWhatsAppToDestination(ws, phone,
      '🔔 *Teste dos avisos da Leizy*\n\nSe recebeste esta mensagem, os avisos da Sherone (conversa passada para a equipa, follow-up que não foi possível fazer, pagamentos) chegam a este número. ✅');
    res.json(ok ? { ok: true } : { ok: false, reason: 'O envio falhou. Verifica se a instância do WhatsApp está ligada e se o número está certo.' });
  } catch (e) { next(e); }
});

// POST { text } -> "ref = etapa" por linha (ref vem no ficheiro das conversas).
router.post('/leizpro/stages', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) throw new AppError('A Leiz Pro nao esta activa neste workspace', 400);
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    if (!text.trim()) throw new AppError('Cola pelo menos uma linha "ref = etapa"', 400);
    const { applyStages } = await import('../lib/leizpro/pipeline');
    res.json(await applyStages(workspaceId, text));
  } catch (e) { next(e); }
});

// PUT { texts: { chave: string[] | null } } -> null volta ao texto do guia.
router.put('/leizpro/texts', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) throw new AppError('A Leiz Pro nao esta activa neste workspace', 400);
    const incoming = req.body?.texts;
    if (!incoming || typeof incoming !== 'object') throw new AppError('Pedido invalido', 400);
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { leizProTexts: true } });
    const current: Record<string, string[]> = { ...((ws?.leizProTexts as any) || {}) };
    for (const [key, parts] of Object.entries(incoming)) {
      if (!(TEXT_KEYS as string[]).includes(key)) throw new AppError(`Mensagem desconhecida: ${key}`, 400);
      if (parts === null) { delete current[key]; continue; }
      const err = validateText(key as any, parts);
      if (err) throw new AppError(err, 400);
      const clean = (parts as string[]).map((p) => p.trim()).filter(Boolean);
      // Igual ao guia: nao guardar (assim futuras correccoes do guia aplicam-se).
      const def = LEIZPRO_DEFAULT_TEXTS[key as keyof typeof LEIZPRO_DEFAULT_TEXTS];
      if (JSON.stringify(clean) === JSON.stringify(def)) delete current[key];
      else current[key] = clean;
    }
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { leizProTexts: Object.keys(current).length ? (current as any) : Prisma.DbNull },
    });
    clearTextsCache(workspaceId);
    // Follow-ups por aprovar passam a ter o texto novo.
    const { refreshPendingFollowups } = await import('../lib/leizpro/engine');
    const refreshed = await refreshPendingFollowups(workspaceId).catch(() => 0);
    res.json({ ok: true, customized: Object.keys(current), refreshed });
  } catch (e) { next(e); }
});

// ---- Premio Super Nerd por mensagem (guia v38, Fluxo 5) ----------------------------
// GET /api/sales-agent/leizpro/referrals: codigos de convite e progresso.
router.get('/leizpro/referrals', async (req: AuthRequest, res: Response, next) => {
  try {
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) throw new AppError('Disponivel so no workspace da Leiz Pro', 400);
    const { listReferrals } = await import('../lib/leizpro/referral');
    res.json({ items: await listReferrals(workspaceId) });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/leizpro/referrals/register {ownerContactId, code, level?, activatedAt?, colleagues: contactId[]}
// Regista um codigo que a equipa ja mandou a mao, com os colegas indicados.
router.post('/leizpro/referrals/register', async (req: AuthRequest, res: Response, next) => {
  try {
    const workspaceId = req.user!.workspaceId;
    if (!(await isLeizProWorkspace(workspaceId))) throw new AppError('Disponivel so no workspace da Leiz Pro', 400);
    const b = req.body || {};
    if (typeof b.ownerContactId !== 'string' || typeof b.code !== 'string') throw new AppError('ownerContactId e code obrigatorios', 400);
    const colleagues = Array.isArray(b.colleagues) ? b.colleagues.filter((x: any) => typeof x === 'string') : [];
    const found = await prisma.contact.count({ where: { workspaceId, id: { in: [b.ownerContactId, ...colleagues] } } });
    if (found !== new Set([b.ownerContactId, ...colleagues]).size) throw new AppError('Contacto fora deste workspace', 400);
    const level = [0, 7, 14, 30].includes(Number(b.level)) ? Number(b.level) : 0;
    const { registerExisting } = await import('../lib/leizpro/referral');
    const out = await registerExisting(workspaceId, {
      ownerContactId: b.ownerContactId, code: b.code, level, activatedAt: b.activatedAt ? new Date(b.activatedAt) : null, colleagues,
    });
    res.json({ ok: true, ...out });
  } catch (e: any) {
    if (e?.code === 'P2002') return next(new AppError('Esse código ou esse estudante já estão registados', 400));
    next(e);
  }
});

// GET /api/sales-agent/leizpro/referrals/:id/leads: colegas de um codigo.
router.get('/leizpro/referrals/:id/leads', async (req: AuthRequest, res: Response, next) => {
  try {
    const { referralLeadsOf } = await import('../lib/leizpro/referral');
    res.json({ items: await referralLeadsOf(req.user!.workspaceId, req.params.id) });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/leizpro/referrals/:id {subjects}: as 2 disciplinas do premio.
router.post('/leizpro/referrals/:id', async (req: AuthRequest, res: Response, next) => {
  try {
    const subjects = Array.isArray(req.body?.subjects) ? req.body.subjects.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 2) : null;
    if (!subjects) throw new AppError('subjects obrigatorio', 400);
    const r = await prisma.referralCode.updateMany({ where: { id: req.params.id, workspaceId: req.user!.workspaceId }, data: { subjects } });
    if (!r.count) throw new AppError('Codigo nao encontrado', 404);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /api/sales-agent/leizpro/referrals/:id/send {kind}
//   prize7 | prize14 | prize30: a equipa activou o acesso na plataforma. Regista o
//     nivel (a data do 1.o premio fica guardada) e envia a mensagem do premio.
//   prize14Wait | prize30Wait | ambStatus: so envia a mensagem.
router.post('/leizpro/referrals/:id/send', async (req: AuthRequest, res: Response, next) => {
  try {
    const workspaceId = req.user!.workspaceId;
    const kind = String(req.body?.kind || '');
    const LEVEL: Record<string, number> = { prize7: 7, prize14: 14, prize30: 30 };
    if (![...Object.keys(LEVEL), 'prize14Wait', 'prize30Wait', 'ambStatus'].includes(kind)) throw new AppError('kind invalido', 400);
    const row = await prisma.referralCode.findFirst({ where: { id: req.params.id, workspaceId } });
    if (!row) throw new AppError('Codigo nao encontrado', 404);
    const { progressOf, earnedLevel } = await import('../lib/leizpro/referral');
    const p = await progressOf(row.id);
    const e = earnedLevel(p, row.level);
    const level = LEVEL[kind];
    if (level && e.days < level) throw new AppError(`Ainda não chegou a este prémio (${e.next})`, 400);
    if (kind === 'prize14Wait' && e.waiting !== '14w') throw new AppError('Este código não está à espera dos 14 dias', 400);
    if (kind === 'prize30Wait' && e.waiting !== '30w') throw new AppError('Este código não está à espera dos 30 dias', 400);
    const subjects = (Array.isArray(row.subjects) ? (row.subjects as string[]) : []);
    if (kind === 'prize7' && !subjects.length) throw new AppError('Escolhe primeiro as 2 disciplinas do prémio', 400);
    const { referralMessage } = await import('../lib/leizpro/engine');
    const vars: Record<string, string> = {
      disciplinas: subjects.join(' e '), n: String(kind === 'prize14Wait' ? p.packages : p.valid), faltam: String(Math.max(0, 5 - p.valid)),
    };
    const parts = await referralMessage(workspaceId, kind as any, row.ownerName, vars);
    const { sendTextToContact } = await import('../lib/contactMessage');
    for (const content of parts) {
      const r = await sendTextToContact({ io: (global as any).io, workspaceId, userId: req.user!.id, contactId: row.ownerContactId, content });
      if (!r.ok) throw new AppError(`Não foi possível enviar: ${r.error}`, 400);
    }
    if (level && level > row.level) {
      await prisma.referralCode.update({ where: { id: row.id }, data: { level, activatedAt: row.activatedAt || new Date() } });
    }
    // Registo de estado depois do envio: a Leiz nao trata estas mensagens como
    // escritas pela equipa (nao as absorve nem muda o passo do estudante).
    const { loadState } = await import('../lib/leizpro/engine');
    const st = await loadState(workspaceId, row.ownerContactId);
    await prisma.aiSalesSuggestion.create({
      data: {
        workspaceId, contactId: row.ownerContactId, parts: parts as any, action: 'wait', productFileIds: [] as any,
        actionPayload: { leizpro: st, referral: { code: row.code, kind } } as any,
        reasoning: `Prémio Super Nerd por mensagem (${row.code}): enviado pela página Convites (${kind}).`,
        principlesUsed: [] as any, modelUsed: 'leizpro:convite', status: 'APPROVED', decidedAt: new Date(), decidedById: req.user!.id,
      },
    });
    res.json({ ok: true, sent: parts.length });
  } catch (e) { next(e); }
});

export default router;
