import { Router, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { AuthRequest } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { propagateAssignee } from '../lib/propagateAssignee';
import prisma from '../lib/prisma';
import { getCreds, encryptForStore } from '../lib/integrationCrypto';
const router = Router();

// Helper: envia via Meta Graph API (Instagram DM ou Facebook Messenger)
async function sendMetaOut(workspaceId: string, channel: 'INSTAGRAM' | 'FACEBOOK', recipientId: string, content: string, type: string, mediaUrl?: string): Promise<{ ok: boolean; externalId?: string; error?: string }> {
  const integration = await prisma.integration.findFirst({
    where: { workspaceId, type: channel as any, isActive: true },
  });
  if (!integration) return { ok: false, error: `Integração ${channel} não configurada` };
  const creds: any = getCreds(integration);
  const accessToken = creds.accessToken || creds.pageAccessToken;
  const pageId = creds.pageId;
  if (!accessToken || !pageId) return { ok: false, error: 'accessToken ou pageId em falta' };

  let messagePayload: any;
  if (mediaUrl && type !== 'TEXT') {
    const metaType = type === 'IMAGE' ? 'image' : type === 'VIDEO' ? 'video' : type === 'AUDIO' ? 'audio' : 'file';
    messagePayload = { attachment: { type: metaType, payload: { url: mediaUrl, is_reusable: true } } };
  } else {
    messagePayload = { text: content };
  }

  try {
    const r = await fetch(`https://graph.facebook.com/v20.0/${pageId}/messages?access_token=${accessToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: recipientId }, message: messagePayload, messaging_type: 'RESPONSE' }),
    });
    const data = await r.json();
    if (!r.ok) return { ok: false, error: data?.error?.message || `HTTP ${r.status}` };
    return { ok: true, externalId: data.message_id };
  } catch (e: any) { return { ok: false, error: e.message }; }
}

// Helper: envia WhatsApp via canal disponível. Reexporta a implementacao
// partilhada em lib/whatsappSend para evitar duplicacao (havia duas copias
// desta funcao com codigo divergente, o que gerou bugs de envio de media
// - ex: base64 em formato Data URL so estava numa das copias).
import { sendWhatsAppOut } from '../lib/whatsappSend';
import { evoNumber, evoRemoteJid } from '../lib/phoneFormat';

const messageInclude = {
  sentBy: { select: { id: true, name: true, avatar: true } },
  contact: { select: { id: true, firstName: true, lastName: true } },
  replyTo: { select: { id: true, content: true, direction: true, sentBy: { select: { name: true } } } },
};

// GET /api/messages/conversations - lista de conversas (paginada)
// query: page, limit (default 100), channel, search, unreadOnly, unansweredOnly,
// unansweredWindowHours, combineByContact
router.get('/conversations', async (req: AuthRequest, res: Response, next) => {
  try {
    const { channel, search, unreadOnly, unansweredOnly, unansweredWindowHours, combineByContact, page = 1, limit = 100 } = req.query;
    const pageNum = Math.max(1, Number(page) || 1);
    const lim = Math.min(Math.max(1, Number(limit) || 100), 500);
    const messageWhere: any = {
      OR: [
        { contact: { workspaceId: req.user!.workspaceId } },
        { lead: { workspaceId: req.user!.workspaceId } },
      ],
      isInternal: false,
    };
    if (channel) messageWhere.channel = channel;

    // Visibilidade restrita: só vê conversas do próprio (lead atribuído ou conversa atribuída)
    if (req.user!.viewOnlyOwn && req.user!.role === 'AGENT') {
      const myMetas = await prisma.conversationMeta.findMany({
        where: { workspaceId: req.user!.workspaceId, assignedToId: req.user!.id },
        select: { contactId: true, channel: true },
      });
      const myContactIds = myMetas.map((m) => m.contactId).filter((x) => x) as string[];
      messageWhere.OR = [
        { lead: { workspaceId: req.user!.workspaceId, assignedToId: req.user!.id } },
        ...(myContactIds.length ? [{ contactId: { in: myContactIds } }] : []),
      ];
    }

    // Limite defensivo: workspaces com 100k+ mensagens ficavam congelados ao carregar a Inbox.
    // 5000 mensagens recentes cobrem facilmente milhares de conversas distintas para o modo normal.
    //
    // MODO PESQUISA: quando ha `search`, o limite recente perde contactos antigos
    // (ultima mensagem fora da janela nao aparece). Nesse caso fazemos primeiro
    // uma query DB-level para encontrar contactos que batem o texto (nome, telefone,
    // whatsapp, email) e depois puxamos a ultima mensagem de cada. Assim a pesquisa
    // encontra qualquer contacto do workspace, independentemente de ha quanto
    // tempo trocou a ultima mensagem.
    let messages: any[];
    if (search && typeof search === 'string' && search.trim()) {
      const q = search.trim();
      const qDigits = q.replace(/\D/g, '');
      const contactWhere: any = {
        workspaceId: req.user!.workspaceId,
        OR: [
          { firstName: { contains: q, mode: 'insensitive' } },
          { lastName: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
        ],
      };
      // Pesquisar por telefone/whatsapp se query tem digitos (>=3 evita ruido)
      if (qDigits.length >= 3) {
        contactWhere.OR.push(
          { phone: { contains: qDigits } },
          { whatsapp: { contains: qDigits } },
        );
      }
      // Nome completo tambem: "Joao Silva" bate firstName="Joao" OR lastName="Silva"
      const parts = q.split(/\s+/).filter(Boolean);
      if (parts.length > 1) {
        for (const p of parts) {
          contactWhere.OR.push(
            { firstName: { contains: p, mode: 'insensitive' } },
            { lastName: { contains: p, mode: 'insensitive' } },
          );
        }
      }
      const matchedContacts = await prisma.contact.findMany({
        where: contactWhere,
        select: { id: true },
        take: 500,
      });
      const contactIds = matchedContacts.map((c) => c.id);

      // Tambem pesquisar em conteudo de mensagens recentes (ultimos 20k) para
      // apanhar "sim confirmo" mesmo se o contacto nao bate texto.
      const contentMatches = await prisma.message.findMany({
        where: {
          ...messageWhere,
          content: { contains: q, mode: 'insensitive' },
        },
        select: { contactId: true },
        take: 1000,
      });
      for (const m of contentMatches) if (m.contactId) contactIds.push(m.contactId);

      const uniqueContactIds = Array.from(new Set(contactIds));
      if (uniqueContactIds.length === 0) {
        messages = [];
      } else {
        messages = await prisma.message.findMany({
          where: {
            ...messageWhere,
            contactId: { in: uniqueContactIds },
          },
          include: {
            contact: { select: { id: true, firstName: true, lastName: true, phone: true, whatsapp: true, email: true, avatar: true, type: true, assigneeCode: true } },
            lead: { select: { id: true, title: true } },
            sentBy: { select: { id: true, name: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 10000,
        });
      }
    } else {
      messages = await prisma.message.findMany({
        where: messageWhere,
        include: {
          contact: { select: { id: true, firstName: true, lastName: true, phone: true, whatsapp: true, email: true, avatar: true, type: true, assigneeCode: true } },
          lead: { select: { id: true, title: true } },
          sentBy: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 5000,
      });
    }

    const byKey: Record<string, any> = {};
    for (const m of messages) {
      let key: string;
      if (combineByContact === 'true' && m.contactId) {
        key = m.contactId;
      } else {
        key = m.contactId
          ? `${m.contactId}:${m.channel}`
          : m.leadId ? `lead:${m.leadId}:${m.channel}` : `none:${m.channel}`;
      }
      if (!byKey[key]) {
        byKey[key] = {
          key,
          contact: m.contact || null,
          leadId: m.leadId || null,
          channel: m.channel,
          channels: new Set([m.channel]),
          lastMessage: m,
          messages: [m],
          unread: 0,
          combined: combineByContact === 'true',
        };
      } else {
        byKey[key].messages.push(m);
        byKey[key].channels.add(m.channel);
      }
      if (m.direction === 'INBOUND' && !m.readAt) {
        byKey[key].unread++;
      }
    }

    let conversations = Object.values(byKey).map((c: any) => ({
      key: c.key,
      contact: c.contact,
      leadId: c.leadId,
      channel: c.channel,
      channels: Array.from(c.channels),
      lastMessage: c.lastMessage,
      unread: c.unread,
      total: c.messages.length,
      combined: c.combined,
    }));

    if (unreadOnly === 'true') conversations = conversations.filter((c: any) => c.unread > 0);
    // "Não respondidas": última mensagem foi do contacto (INBOUND), ou seja
    // ninguem da equipa respondeu depois disso. A janela de horas evita
    // encher a lista com conversas abandonadas ha meses — só mostra as que
    // ficaram sem resposta dentro do prazo configurado (default 48h).
    if (unansweredOnly === 'true') {
      const windowHours = Math.min(Math.max(Number(unansweredWindowHours) || 48, 1), 24 * 30);
      const cutoff = Date.now() - windowHours * 60 * 60 * 1000;
      // Uma reaccao da equipa (utilizador do CRM ou telemovel) na ultima
      // mensagem do contacto conta como resposta; a reaccao do proprio
      // contacto ('contact') nao.
      const reactedByTeam = (m: any) =>
        Object.values((m?.reactions as Record<string, string[]>) || {})
          .some((ids) => Array.isArray(ids) && ids.some((id) => id !== 'contact'));
      conversations = conversations.filter((c: any) =>
        c.lastMessage?.direction === 'INBOUND' &&
        !reactedByTeam(c.lastMessage) &&
        c.lastMessage?.createdAt && new Date(c.lastMessage.createdAt).getTime() >= cutoff,
      );
      // 03/12: a Leiz decidiu "nao e preciso responder" ("Esta bem", "Obrigada", "Sim"
      // a uma mensagem que ja marcava o proximo contacto). Nao conta como por
      // responder. Com includeLeizWaiting=true aparecem na mesma.
      if (req.query.includeLeizWaiting !== 'true') {
        const contactIds = [...new Set(conversations.map((c: any) => c.contact?.id).filter(Boolean))] as string[];
        if (contactIds.length) {
          const sugs = await prisma.aiSalesSuggestion.findMany({
            where: { workspaceId: req.user!.workspaceId, contactId: { in: contactIds }, createdAt: { gte: new Date(cutoff) } },
            orderBy: { createdAt: 'desc' },
            select: { contactId: true, action: true, createdAt: true },
          });
          const latest = new Map<string, { action: string; createdAt: Date }>();
          for (const s of sugs) if (s.contactId && !latest.has(s.contactId)) latest.set(s.contactId, s);
          conversations = conversations.filter((c: any) => {
            const s = c.contact?.id && latest.get(c.contact.id);
            return !(s && s.action === 'wait' && new Date(s.createdAt).getTime() >= new Date(c.lastMessage.createdAt).getTime());
          });
        }
      }
    }
    if (search) {
      // Normalizar removendo acentos para que "Joao" apanhe "João".
      const stripAccents = (s: string) =>
        (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
      const q = stripAccents((search as string).trim());
      const qDigits = (search as string).replace(/\D/g, '');
      conversations = conversations.filter((c: any) => {
        const name = c.contact ? stripAccents(`${c.contact.firstName || ''} ${c.contact.lastName || ''}`) : '';
        const last = stripAccents(c.lastMessage?.content || '');
        const phone = stripAccents(c.contact?.phone || '');
        const whatsapp = stripAccents(c.contact?.whatsapp || '');
        const email = stripAccents(c.contact?.email || '');
        if (name.includes(q) || last.includes(q) || phone.includes(q) || whatsapp.includes(q) || email.includes(q)) return true;
        if (qDigits.length >= 3) {
          const phoneDigits = (c.contact?.phone || '').replace(/\D/g, '');
          const waDigits = (c.contact?.whatsapp || '').replace(/\D/g, '');
          if (phoneDigits.includes(qDigits) || waDigits.includes(qDigits)) return true;
        }
        return false;
      });
    }

    // Ordenar por mensagem mais recente desc (mais usadas em cima)
    conversations.sort((a: any, b: any) => {
      const ta = a.lastMessage?.createdAt ? new Date(a.lastMessage.createdAt).getTime() : 0;
      const tb = b.lastMessage?.createdAt ? new Date(b.lastMessage.createdAt).getTime() : 0;
      return tb - ta;
    });

    const total = conversations.length;
    const start = (pageNum - 1) * lim;
    const paginated = conversations.slice(start, start + lim);

    // Devolve objecto com metadados para o frontend poder mostrar "Pag 1/5" etc.
    res.json({ conversations: paginated, total, page: pageNum, limit: lim, totalPages: Math.ceil(total / lim) });
  } catch (e) { next(e); }
});

// GET /api/messages
// Devolve as N mensagens mais recentes (em ordem cronológica) — antes devolvia
// as mais antigas em conversas longas, causando UX confusa e querys lentas.
router.get('/', async (req: AuthRequest, res: Response, next) => {
  try {
    const { leadId, contactId, allChannels, page = 1, limit = 200 } = req.query;
    const lim = Math.min(Number(limit) || 200, 500);
    const skip = (Number(page) - 1) * lim;
    const where: any = {};
    if (leadId) where.leadId = leadId;
    if (contactId) where.contactId = contactId;
    // Quando combinado por contacto, queremos todos os canais mas limita ao workspace
    if (!leadId && !contactId) {
      where.OR = [
        { contact: { workspaceId: req.user!.workspaceId } },
        { lead: { workspaceId: req.user!.workspaceId } },
      ];
    }
    // Apanha as mais recentes (desc) e devolve em ordem cronológica
    const messages = await prisma.message.findMany({
      where, skip, take: lim,
      orderBy: { createdAt: 'desc' },
      include: messageInclude,
    });
    res.json(messages.reverse());
  } catch (e) { next(e); }
});

// POST /api/messages
router.post('/', async (req: AuthRequest, res: Response, next) => {
  try {
    res.status(201).json(await createMessage(req.user!, req.body, req.app.get('io')));
  } catch (e) { next(e); }
});

// Cria (e envia) uma mensagem em nome do utilizador. Partilhado com o
// servidor MCP (lib/mcpTools.ts), para os dois enviarem da mesma maneira.
export async function createMessage(user: { id: string; workspaceId: string }, input: any, io: any) {
    const { content, channel, contactId, leadId, type, direction, mediaUrl, mediaType, replyToId, isInternal, fileName } = input;
    // Conteudo (a legenda/comentario) pode ficar vazio quando ha um anexo —
    // so e obrigatorio para mensagens de texto puro.
    if (!content && !mediaUrl) throw new AppError('Conteudo obrigatório', 400);
    if (!channel) throw new AppError('Canal obrigatório', 400);

    let externalId: string | undefined;
    let status = 'PENDING';
    let sendError: string | undefined;
    let sentText: string | undefined; // API oficial fora das 24 h: o texto do modelo

    // Enviar via canal externo se não for nota interna nem inbound
    const shouldSendExternal = !isInternal && (direction || 'OUTBOUND') === 'OUTBOUND' && contactId &&
      ['WHATSAPP', 'INSTAGRAM', 'FACEBOOK'].includes(channel);

    if (shouldSendExternal) {
      const contact = await prisma.contact.findUnique({ where: { id: contactId } });

      if (channel === 'WHATSAPP') {
        const phone = contact?.whatsapp || contact?.phone;
        if (!phone) {
          sendError = 'Contacto sem número de WhatsApp';
        } else {
          const result = await sendWhatsAppOut(user.workspaceId, phone, content, type || 'TEXT', mediaUrl, fileName);
          if (result.ok) { externalId = result.externalId; status = 'SENT'; sentText = result.renderedText; }
          else { sendError = result.error; status = 'FAILED'; }
        }
      } else if (channel === 'INSTAGRAM' || channel === 'FACEBOOK') {
        const recipientId = channel === 'INSTAGRAM' ? (contact as any)?.instagramId : (contact as any)?.facebookId;
        if (!recipientId) {
          sendError = `Contacto sem ID ${channel}`;
        } else {
          const result = await sendMetaOut(user.workspaceId, channel as any, recipientId, content, type || 'TEXT', mediaUrl);
          if (result.ok) { externalId = result.externalId; status = 'SENT'; }
          else { sendError = result.error; status = 'FAILED'; }
        }
      }
    } else {
      status = 'SENT';
    }

    const message = await prisma.message.create({
      data: {
        content: sentText || content || '',
        channel,
        type: type || 'TEXT',
        direction: direction || 'OUTBOUND',
        status: status as any,
        contactId: contactId || null,
        leadId: leadId || null,
        replyToId: replyToId || null,
        isInternal: !!isInternal,
        mediaUrl, mediaType,
        fileName: fileName || null,
        externalId,
        sentById: user.id,
      },
      include: messageInclude,
    });

    // Ao responder a uma conversa, marcar inbound anteriores como lidas (sempre) +
    // enviar read receipt ao remetente via Evolution (sempre que se responde)
    if (shouldSendExternal && contactId) {
      const inboundUnread = await prisma.message.findMany({
        where: { direction: 'INBOUND', readAt: null, contactId },
        include: { contact: { select: { whatsapp: true, phone: true } } },
      });
      if (inboundUnread.length > 0) {
        await prisma.message.updateMany({
          where: { direction: 'INBOUND', readAt: null, contactId },
          data: { readAt: new Date(), status: 'READ' },
        });
        evolutionMarkRead(user.workspaceId, inboundUnread).catch(() => {});
      }
    }

    if (message.leadId) io.to(`lead:${message.leadId}`).emit('message:new', message);
    io.to(`workspace:${user.workspaceId}`).emit('message:new', message);

    // Sugestoes da IA Vendedora ficam obsoletas quando o humano envia mensagem
    // manual: descarta-as para nao aparecerem como sugestao desactualizada no
    // Inbox da proxima vez que se abre a conversa.
    if (!message.isInternal && message.direction === 'OUTBOUND' && message.contactId) {
      try {
        const obsolete = await prisma.aiSalesSuggestion.findMany({
          where: { contactId: message.contactId, status: 'PENDING' },
          select: { id: true },
        });
        if (obsolete.length > 0) {
          await prisma.aiSalesSuggestion.updateMany({
            where: { id: { in: obsolete.map((s) => s.id) } },
            data: {
              status: 'DISCARDED',
              decidedAt: new Date(),
              decidedById: user.id,
              errorDetail: 'superseded: humano enviou mensagem manual',
            },
          });
          for (const s of obsolete) {
            io.to(`workspace:${user.workspaceId}`).emit('aiSales:decided', { id: s.id, status: 'DISCARDED' });
          }
        }
      } catch (e: any) {
        console.error('[aiSales] auto-discard PENDING failed:', e?.message || e);
      }
    }

    // Disparar automacoes message_sent so para mensagens OUTBOUND nao-internas
    // (notas internas nao sao mensagens reais, nao devem despoletar regras).
    if (!message.isInternal && message.direction === 'OUTBOUND') {
      const { triggerAutomations } = await import('../lib/automationEngine');
      triggerAutomations({
        type: 'message_sent', workspaceId: user.workspaceId,
        entityType: 'message', entityId: message.id,
      }).catch((e) => console.error('Automation message_sent error:', e));
    }

    return sendError ? { ...message, sendError } : message;
}

// PATCH /api/messages/:id - editar mensagem (conteudo + propagar para canal)
router.patch('/:id', async (req: AuthRequest, res: Response, next) => {
  try {
    const { content } = req.body;
    if (!content) throw new AppError('Conteudo obrigatório', 400);
    const existing = await prisma.message.findUnique({
      where: { id: req.params.id },
      include: { contact: { select: { whatsapp: true, phone: true } } },
    });
    if (!existing) throw new AppError('Mensagem não encontrada', 404);
    if (existing.sentById !== req.user!.id) {
      throw new AppError('Só podes editar mensagens que enviaste', 403);
    }

    // Tentar editar no canal externo (WhatsApp via Evolution)
    let editedExternal = false;
    if (existing.channel === 'WHATSAPP' && existing.externalId && existing.contactId) {
      const evo = await prisma.integration.findFirst({
        where: { workspaceId: req.user!.workspaceId, type: 'WEBHOOK', name: { contains: 'evolution', mode: 'insensitive' }, isActive: true },
      });
      if (evo) {
        const creds: any = getCreds(evo);
        const phone = existing.contact?.whatsapp || existing.contact?.phone;
        if (creds.baseUrl && creds.apiKey && creds.instanceName && phone) {
          try {
            const r = await fetch(`${creds.baseUrl.replace(/\/$/, '')}/chat/updateMessage/${creds.instanceName}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', apikey: creds.apiKey },
              body: JSON.stringify({
                number: evoNumber(phone),
                key: { id: existing.externalId, remoteJid: evoRemoteJid(phone), fromMe: true },
                text: content,
              }),
            });
            if (r.ok) editedExternal = true;
            else {
              const txt = await r.text();
              console.warn('Evolution updateMessage falhou:', txt.substring(0, 200));
            }
          } catch (e: any) { console.warn('Evolution updateMessage erro:', e.message); }
        }
      }
    }

    const message = await prisma.message.update({
      where: { id: req.params.id },
      data: { content, editedAt: new Date() },
      include: messageInclude,
    });

    const io = req.app.get('io');
    if (io) io.to(`workspace:${req.user!.workspaceId}`).emit('message:updated', message);

    res.json({ ...message, editedExternal });
  } catch (e) { next(e); }
});

// PATCH /api/messages/:id/read
router.patch('/:id/read', async (req: AuthRequest, res: Response, next) => {
  try {
    const message = await prisma.message.update({
      where: { id: req.params.id },
      data: { readAt: new Date(), status: 'READ' },
    });
    res.json(message);
  } catch (e) { next(e); }
});

// POST /api/messages/:id/react
// body: { emoji: string | null } - null/'' remove a reacção do utilizador actual.
// Alterna: se o utilizador já reagiu com o mesmo emoji, remove-a; caso contrário substitui
// a reacção anterior desse utilizador (só uma reacção activa por pessoa, como no WhatsApp).
router.post('/:id/react', async (req: AuthRequest, res: Response, next) => {
  try {
    const { emoji } = req.body as { emoji?: string | null };
    const existing = await prisma.message.findUnique({
      where: { id: req.params.id },
      include: { contact: { select: { whatsapp: true, phone: true } } },
    });
    if (!existing) throw new AppError('Mensagem não encontrada', 404);

    const userId = req.user!.id;
    const reactions: Record<string, string[]> = { ...(existing.reactions as any || {}) };
    // remover qualquer reacção anterior deste utilizador
    let previousEmoji: string | null = null;
    for (const key of Object.keys(reactions)) {
      if (reactions[key].includes(userId)) {
        previousEmoji = key;
        reactions[key] = reactions[key].filter((id) => id !== userId);
        if (reactions[key].length === 0) delete reactions[key];
      }
    }
    const applying = emoji && emoji !== previousEmoji;
    if (applying) {
      reactions[emoji] = [...(reactions[emoji] || []), userId];
    }

    const hasReactions = Object.keys(reactions).length > 0;
    const reactionTimes: Record<string, string> = { ...(existing.reactionTimes as any || {}) };
    if (applying) reactionTimes[userId] = new Date().toISOString();
    else delete reactionTimes[userId];
    const message = await prisma.message.update({
      where: { id: req.params.id },
      data: {
        reactions: (hasReactions ? reactions : null) as any,
        reactionTimes: (Object.keys(reactionTimes).length ? reactionTimes : null) as any,
      },
      include: messageInclude,
    });

    const io = req.app.get('io');
    if (io) io.to(`workspace:${req.user!.workspaceId}`).emit('message:updated', message);

    // Reflectir a reacção (ou a remoção dela) no WhatsApp real via Evolution.
    // Enviar reaction:"" remove a reacção no telefone. Aguardamos aqui (em vez
    // de fire-and-forget) para conseguir devolver o motivo da falha ao frontend
    // em vez de esta ficar silenciosa nos logs do servidor.
    let reflectedToWhatsApp = false;
    let reflectError: string | null = null;
    if (existing.channel === 'WHATSAPP' && existing.externalId) {
      const phone = existing.contact?.whatsapp || existing.contact?.phone;
      if (!phone) {
        reflectError = 'Contacto sem número de WhatsApp associado';
      } else {
        try {
          const evo = await prisma.integration.findFirst({
            where: { workspaceId: req.user!.workspaceId, type: 'WEBHOOK', name: { contains: 'evolution', mode: 'insensitive' }, isActive: true },
          });
          if (!evo) {
            reflectError = 'Integração Evolution não encontrada ou inactiva';
          } else {
            const creds: any = getCreds(evo);
            if (!creds.baseUrl || !creds.apiKey || !creds.instanceName) {
              reflectError = 'Integração Evolution sem baseUrl/apiKey/instanceName configurados';
            } else {
              const cleanPhone = phone.replace(/\D/g, '');
              const r = await fetch(`${creds.baseUrl.replace(/\/$/, '')}/message/sendReaction/${creds.instanceName}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', apikey: creds.apiKey },
                body: JSON.stringify({
                  key: { remoteJid: evoRemoteJid(cleanPhone), fromMe: existing.direction === 'OUTBOUND', id: existing.externalId },
                  reaction: applying ? emoji : '',
                }),
              });
              if (r.ok) {
                reflectedToWhatsApp = true;
              } else {
                reflectError = (await r.text()).substring(0, 300);
                console.warn('Evolution sendReaction falhou:', reflectError);
              }
            }
          }
        } catch (e: any) {
          reflectError = e.message || String(e);
          console.warn('Evolution sendReaction erro:', e);
        }
      }
    }

    res.json({ ...message, reflectedToWhatsApp, reflectError });
  } catch (e) { next(e); }
});

// Helper: envia mark-as-read para a Evolution para que o ticker azul apareça no telefone do remetente
async function evolutionMarkRead(workspaceId: string, messages: Array<{ externalId: string | null; contact?: { whatsapp?: string | null; phone?: string | null } | null }>) {
  if (!messages.length) return;
  const evo = await prisma.integration.findFirst({
    where: { workspaceId, type: 'WEBHOOK', name: { contains: 'evolution', mode: 'insensitive' }, isActive: true },
  });
  if (!evo) return;
  const creds: any = getCreds(evo);
  if (!creds.baseUrl || !creds.apiKey || !creds.instanceName) return;

  // Agrupar por contacto
  const groups = new Map<string, string[]>();
  for (const m of messages) {
    if (!m.externalId) continue;
    const phone = m.contact?.whatsapp || m.contact?.phone;
    if (!phone) continue;
    const remote = evoRemoteJid(phone);
    if (!groups.has(remote)) groups.set(remote, []);
    groups.get(remote)!.push(m.externalId);
  }

  for (const [remoteJid, ids] of groups) {
    try {
      await fetch(`${creds.baseUrl.replace(/\/$/, '')}/chat/markMessageAsRead/${creds.instanceName}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: creds.apiKey },
        body: JSON.stringify({
          readMessages: ids.map((id) => ({ id, remoteJid, fromMe: false })),
        }),
      });
    } catch (e) {
      console.error('Evolution markMessageAsRead error:', e);
    }
  }
}

// POST /api/messages/mark-conversation-read
// body: { contactId, leadId, sendReceipt: boolean } - se sendReceipt=true, envia ticks azuis ao remetente via Evolution
router.post('/mark-conversation-read', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, leadId, sendReceipt } = req.body;
    const where: any = { direction: 'INBOUND', readAt: null };
    if (contactId) where.contactId = contactId;
    if (leadId) where.leadId = leadId;

    // Buscar mensagens antes de marcar (para ter externalIds)
    const inbound = sendReceipt ? await prisma.message.findMany({
      where, include: { contact: { select: { whatsapp: true, phone: true } } },
    }) : [];

    const result = await prisma.message.updateMany({ where, data: { readAt: new Date(), status: 'READ' } });

    if (sendReceipt && inbound.length > 0) {
      evolutionMarkRead(req.user!.workspaceId, inbound).catch(() => {});
    }

    res.json({ updated: result.count });
  } catch (e) { next(e); }
});

// ==== Conversation metadata (favoritas, arquivadas, atribuir, tags) ====

// GET /api/messages/meta/:contactId/:channel - obter metadata
router.get('/meta/:contactId/:channelOrAll', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, channelOrAll } = req.params;
    const channel = channelOrAll === 'all' ? null : channelOrAll;
    const meta = await prisma.conversationMeta.findFirst({
      where: { workspaceId: req.user!.workspaceId, contactId, channel },
      include: { assignedTo: { select: { id: true, name: true } }, tags: { include: { tag: true } } },
    });
    res.json(meta);
  } catch (e) { next(e); }
});

// GET /api/messages/meta - listar todas (para mostrar badges nas conversas)
router.get('/meta', async (req: AuthRequest, res: Response, next) => {
  try {
    const metas = await prisma.conversationMeta.findMany({
      where: { workspaceId: req.user!.workspaceId },
      include: { assignedTo: { select: { id: true, name: true, avatar: true } }, tags: { include: { tag: true } } },
    });
    res.json(metas);
  } catch (e) { next(e); }
});

// POST /api/messages/meta - upsert
router.post('/meta', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, channel, isArchived, isPinned, assignedToId, tagIds, priority } = req.body;
    const finalChannel = channel === 'all' ? null : channel;
    const existing = await prisma.conversationMeta.findFirst({
      where: { workspaceId: req.user!.workspaceId, contactId, channel: finalChannel },
    });
    let meta;
    if (existing) {
      meta = await prisma.conversationMeta.update({
        where: { id: existing.id },
        data: {
          ...(isArchived !== undefined && { isArchived }),
          ...(isPinned !== undefined && { isPinned }),
          ...(assignedToId !== undefined && { assignedToId: assignedToId || null }),
          ...(priority !== undefined && { priority }),
        },
      });
    } else {
      meta = await prisma.conversationMeta.create({
        data: {
          workspaceId: req.user!.workspaceId,
          contactId,
          channel: finalChannel,
          isArchived: !!isArchived,
          isPinned: !!isPinned,
          priority: priority || 'NORMAL',
          assignedToId: assignedToId || null,
        },
      });
    }
    // Substituir tags se enviadas
    if (Array.isArray(tagIds)) {
      await prisma.tagOnConversation.deleteMany({ where: { conversationId: meta.id } });
      if (tagIds.length) {
        await prisma.tagOnConversation.createMany({
          data: tagIds.map((tagId: string) => ({ conversationId: meta.id, tagId })),
        });
      }
    }
    const result = await prisma.conversationMeta.findUnique({
      where: { id: meta.id },
      include: { assignedTo: { select: { id: true, name: true } }, tags: { include: { tag: true } } },
    });

    // Propagar responsável para Contact + outros ConversationMeta + Leads do mesmo contacto
    if (assignedToId !== undefined && contactId) {
      await propagateAssignee(req.user!.workspaceId, contactId, assignedToId || null, 'conversation');
    }

    res.json(result);
  } catch (e) { next(e); }
});

// DELETE /api/messages/conversation - elimina TODAS as mensagens de uma conversa
// body: { contactId, channel? }
// IMPORTANTE: definido ANTES de /:id para não ser interpretado como ID
router.delete('/conversation', async (req: AuthRequest, res: Response, next) => {
  try {
    if (!['OWNER', 'ADMIN'].includes(req.user!.role)) {
      throw new AppError('Apenas o administrador pode eliminar conversas', 403);
    }
    const { contactId, channel } = req.body;
    if (!contactId) throw new AppError('contactId obrigatório', 400);

    const contact = await prisma.contact.findFirst({ where: { id: contactId, workspaceId: req.user!.workspaceId } });
    if (!contact) throw new AppError('Contacto não encontrado', 404);

    const where: any = { contactId };
    if (channel && channel !== 'all') where.channel = channel;

    const result = await prisma.message.deleteMany({ where });

    await prisma.conversationMeta.deleteMany({
      where: { workspaceId: req.user!.workspaceId, contactId, ...(channel && channel !== 'all' ? { channel } : {}) },
    }).catch(() => {});

    const io = req.app.get('io');
    if (io) io.to(`workspace:${req.user!.workspaceId}`).emit('conversation:deleted', { contactId, channel: channel || null });

    res.json({ deleted: result.count });
  } catch (e) { next(e); }
});

// DELETE /api/messages/:id
router.delete('/:id', async (req: AuthRequest, res: Response, next) => {
  try {
    const existing = await prisma.message.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Mensagem não encontrada', 404);
    if (existing.sentById !== req.user!.id) {
      throw new AppError('Só podes eliminar mensagens que enviaste', 403);
    }
    await prisma.message.delete({ where: { id: req.params.id } });
    res.json({ message: 'Mensagem eliminada' });
  } catch (e) { next(e); }
});

// ── Transcrição de audio (Groq Whisper) ───────────────────────────
function guessAudioMime(p: string): string {
  const ext = p.split('.').pop()?.toLowerCase();
  const m: Record<string, string> = {
    ogg: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', mpeg: 'audio/mpeg',
    m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', webm: 'audio/webm', flac: 'audio/flac',
  };
  return (ext && m[ext]) || 'audio/ogg';
}

async function fetchAudio(mediaUrl: string): Promise<{ buffer: Buffer; filename: string; mime: string }> {
  // Ficheiros servidos em /uploads vivem no disco local — leitura directa (mesmo se o URL for absoluto).
  const idx = mediaUrl.indexOf('/uploads/');
  if (idx !== -1) {
    const rel = mediaUrl.slice(idx + '/uploads/'.length);
    const filePath = path.join(__dirname, '../../uploads', path.basename(rel));
    const buffer = await fs.promises.readFile(filePath);
    return { buffer, filename: path.basename(filePath), mime: guessAudioMime(filePath) };
  }
  const r = await fetch(mediaUrl);
  if (!r.ok) throw new AppError('Não foi possível obter o ficheiro de audio', 502);
  const ab = await r.arrayBuffer();
  return { buffer: Buffer.from(ab), filename: 'audio.ogg', mime: r.headers.get('content-type') || 'audio/ogg' };
}

async function transcribeWithGroq(buffer: Buffer, filename: string, mime: string, apiKey: string): Promise<string> {
  const model = process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3';
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
  form.append('model', model);
  form.append('language', 'pt');
  form.append('response_format', 'json');
  const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form as any,
  });
  if (!r.ok) {
    let detail = `HTTP ${r.status}`;
    try { const j: any = await r.json(); detail = j?.error?.message || detail; } catch {}
    if (r.status === 401) throw new AppError('GROQ_API_KEY invalida ou revogada.', 401);
    if (r.status === 429) throw new AppError('Servidor de IA ocupado. Tenta de novo em ~30 segundos.', 429);
    if (r.status === 413) throw new AppError('Audio demasiado grande para transcrever.', 413);
    throw new AppError(`Groq transcrição: ${detail}`, 502);
  }
  const data: any = await r.json();
  return (data.text || '').trim();
}

// POST /api/messages/transcribe-preview — transcreve um audio ainda nao
// enviado (gravado/carregado no composer, so existe como anexo pendente,
// sem Message criada). So aceita URLs da propria pasta /uploads/ do
// backend (onde /files/upload guarda o que o utilizador acabou de
// carregar) para nao virar um proxy de fetch para qualquer URL externa.
router.post('/transcribe-preview', async (req: AuthRequest, res: Response, next) => {
  try {
    const { mediaUrl } = req.body;
    if (!mediaUrl || typeof mediaUrl !== 'string' || !mediaUrl.includes('/uploads/')) {
      throw new AppError('mediaUrl invalido', 400);
    }

    const apiKey = process.env.GROQ_API_KEY || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new AppError('GROQ_API_KEY não configurada no backend', 500);

    const audio = await fetchAudio(mediaUrl);
    const text = await transcribeWithGroq(audio.buffer, audio.filename, audio.mime, apiKey);
    if (!text) throw new AppError('Não foi possível transcrever (audio vazio ou inaudivel)', 422);

    res.json({ transcription: text });
  } catch (e) { next(e); }
});

// POST /api/messages/:id/transcribe — transcreve o audio da mensagem
router.post('/:id/transcribe', async (req: AuthRequest, res: Response, next) => {
  try {
    res.json({ transcription: await transcribeMessage(req.user!.workspaceId, req.params.id) });
  } catch (e) { next(e); }
});

export async function transcribeMessage(workspaceId: string, messageId: string): Promise<string> {
    const message = await prisma.message.findFirst({
      where: {
        id: messageId,
        OR: [
          { contact: { workspaceId } },
          { lead: { workspaceId } },
        ],
      },
    });
    if (!message) throw new AppError('Mensagem não encontrada', 404);
    const isAudio = message.type === 'AUDIO' || (message.mediaType || '').startsWith('audio/');
    if (!message.mediaUrl || !isAudio) throw new AppError('Esta mensagem não tem audio para transcrever', 400);

    // Cache: se já foi transcrita, devolve logo
    if (message.transcription) return message.transcription;

    const apiKey = process.env.GROQ_API_KEY || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new AppError('GROQ_API_KEY não configurada no backend', 500);

    const audio = await fetchAudio(message.mediaUrl);
    const text = await transcribeWithGroq(audio.buffer, audio.filename, audio.mime, apiKey);
    if (!text) throw new AppError('Não foi possível transcrever (audio vazio ou inaudivel)', 422);

    const updated = await prisma.message.update({
      where: { id: message.id },
      data: { transcription: text },
    });
    return updated.transcription!;
}

// DUPLICADO (mantido para retro-compatibilidade — pode ser removido)
router.delete('/_old/conversation', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, channel } = req.body;
    if (!contactId) throw new AppError('contactId obrigatório', 400);
    const contact = await prisma.contact.findFirst({ where: { id: contactId, workspaceId: req.user!.workspaceId } });
    if (!contact) throw new AppError('Contacto não encontrado', 404);
    const where: any = { contactId };
    if (channel && channel !== 'all') where.channel = channel;
    const result = await prisma.message.deleteMany({ where });
    res.json({ deleted: result.count });
  } catch (e) { next(e); }
});

// GET /api/messages/calls - listar chamadas (mensagens SYSTEM com 📞)
router.get('/calls', async (req: AuthRequest, res: Response, next) => {
  try {
    const { page = 1, limit = 50, search } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const where: any = {
      type: 'SYSTEM',
      content: { contains: '📞', mode: 'insensitive' },
      contact: { workspaceId: req.user!.workspaceId },
    };
    if (search) {
      where.contact.OR = [
        { firstName: { contains: search as string, mode: 'insensitive' } },
        { lastName: { contains: search as string, mode: 'insensitive' } },
        { phone: { contains: search as string } },
        { whatsapp: { contains: search as string } },
      ];
    }

    const [calls, total] = await Promise.all([
      prisma.message.findMany({
        where, skip, take: Number(limit),
        orderBy: { createdAt: 'desc' },
        include: { contact: { select: { id: true, firstName: true, lastName: true, phone: true, whatsapp: true, avatar: true } } },
      }),
      prisma.message.count({ where }),
    ]);

    res.json({ calls, total, page: Number(page), pages: Math.ceil(total / Number(limit)) });
  } catch (e) { next(e); }
});

// GET /api/messages/export?contactId=&channel=&format=txt|json - exportar conversa
router.get('/export', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, channel, format = 'txt' } = req.query;
    if (!contactId) throw new AppError('contactId obrigatório', 400);

    const where: any = { contactId: contactId as string, isInternal: false };
    if (channel) where.channel = channel as string;

    const messages = await prisma.message.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      include: { sentBy: { select: { name: true } } },
    });

    const contact = await prisma.contact.findFirst({
      where: { id: contactId as string, workspaceId: req.user!.workspaceId },
    });
    if (!contact) throw new AppError('Contacto não encontrado', 404);

    const fullName = `${contact.firstName}${contact.lastName ? ' ' + contact.lastName : ''}`;
    const filename = `conversa_${fullName.replace(/[^\w]/g, '_')}_${Date.now()}`;

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.json"`);
      return res.json({ contact: { name: fullName, phone: contact.phone, whatsapp: contact.whatsapp }, messages });
    }

    // Default: TXT
    const lines: string[] = [];
    lines.push(`Conversa com ${fullName}`);
    lines.push(`Telefone: ${contact.phone || contact.whatsapp || '-'}`);
    lines.push(`Exportada em: ${new Date().toLocaleString('pt-PT')}`);
    lines.push('='.repeat(60));
    lines.push('');

    for (const m of messages) {
      const ts = new Date(m.createdAt).toLocaleString('pt-PT');
      const sender = m.direction === 'INBOUND' ? fullName : (m.sentBy?.name || 'Sistema');
      lines.push(`[${ts}] ${sender}:`);
      lines.push(m.content || '(sem texto)');
      if (m.mediaUrl) lines.push(`  Anexo: ${m.mediaUrl}`);
      lines.push('');
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.txt"`);
    res.send(lines.join('\n'));
  } catch (e) { next(e); }
});

// POST /messages/export-docx
// Exporta uma seleccao de mensagens de UMA conversa para um .docx. Aceita
// um array de messageIds no body (POST porque o numero de ids pode
// ultrapassar o limite de URL). Formato do documento:
//   - Titulo com nome do contacto e data de exportacao
//   - Por cada mensagem:
//       - Etiqueta "Recebido"/"Enviado" + data/hora (sem nome de utilizador)
//       - Se for IMAGE/VIDEO/DOCUMENT: imagem embutida (quando possivel);
//         caption por baixo se existir
//       - Se for AUDIO: mostra a transcricao se ja tiver sido feita
//       - Se for TEXT: apenas o texto
// Se as imagens estiverem no /uploads local, sao embutidas; se estiverem
// externas (URL), fica so a URL como referencia.
router.post('/export-docx', async (req: AuthRequest, res: Response, next) => {
  try {
    const { messageIds } = req.body as { messageIds?: string[] };
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      throw new AppError('Escolhe pelo menos uma mensagem para exportar.', 400);
    }
    if (messageIds.length > 500) {
      throw new AppError('Limite de 500 mensagens por exportacao.', 400);
    }

    // Buscar as mensagens filtrando pelo workspace do utilizador para nao
    // permitir exfiltrar mensagens de outra clinica sabendo ids.
    const messages = await prisma.message.findMany({
      where: {
        id: { in: messageIds },
        contact: { workspaceId: req.user!.workspaceId },
      },
      orderBy: { createdAt: 'asc' },
      include: { contact: { select: { firstName: true, lastName: true, phone: true, whatsapp: true } } },
    });

    if (messages.length === 0) {
      throw new AppError('Nenhuma mensagem encontrada (ou nao pertencem ao teu workspace).', 404);
    }

    // Validar que todas sao da mesma conversa (mesmo contactId) — o Word
    // agrupa por conversa, misturar contactos era confuso.
    const contactIds = new Set(messages.map((m) => m.contactId).filter(Boolean));
    if (contactIds.size > 1) {
      throw new AppError('Todas as mensagens tem de ser do mesmo contacto.', 400);
    }

    const contact = messages[0].contact;
    const fullName = contact ? `${contact.firstName}${contact.lastName ? ' ' + contact.lastName : ''}` : 'Sem contacto';

    // Import dinamico do docx: e uma dependencia pesada (~800KB) e so a
    // carregamos quando alguem realmente exporta, para nao inflar o startup.
    const {
      Document, Packer, Paragraph, TextRun, ImageRun, HeadingLevel, AlignmentType, PageBreak,
    } = await import('docx');

    // Helper: le uma imagem local (ex: /uploads/wa_xxx.jpg) e devolve o
    // buffer + tipo detectado. Devolve null se o ficheiro nao existir
    // ou se for uma URL externa (nesse caso caimos para o fallback de URL).
    const uploadsDir = path.join(__dirname, '../../uploads');
    const readLocalMedia = (mediaUrl: string | null | undefined): { buffer: Buffer; type: 'jpg' | 'png' | 'gif' } | null => {
      if (!mediaUrl) return null;
      const idx = mediaUrl.indexOf('/uploads/');
      if (idx < 0) return null;
      const fname = path.basename(mediaUrl.slice(idx + '/uploads/'.length));
      const filePath = path.join(uploadsDir, fname);
      try {
        const buffer = fs.readFileSync(filePath);
        const ext = (fname.split('.').pop() || '').toLowerCase();
        const type: 'jpg' | 'png' | 'gif' = ext === 'png' ? 'png' : ext === 'gif' ? 'gif' : 'jpg';
        return { buffer, type };
      } catch {
        return null;
      }
    };

    // Corpo do documento
    const children: any[] = [
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        alignment: AlignmentType.CENTER,
        children: [new TextRun({ text: `Conversa com ${fullName}`, bold: true })],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [new TextRun({
          text: `Exportado em ${new Date().toLocaleString('pt-PT')} · ${messages.length} mensagens`,
          italics: true, size: 20,
        })],
      }),
      new Paragraph({ text: '' }),
    ];

    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const ts = new Date(m.createdAt).toLocaleString('pt-PT', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit',
      });
      // Cabecalho: "Recebido · 29/08/2026 12:14" ou "Enviado · ..."
      // Nao inclui nome de utilizador de proposito (pedido explicito).
      const directionLabel = m.direction === 'INBOUND' ? 'Recebido' : 'Enviado';
      children.push(new Paragraph({
        spacing: { before: 200 },
        children: [new TextRun({
          text: `${directionLabel} · ${ts}`,
          bold: true, size: 20, color: m.direction === 'INBOUND' ? '2563EB' : '059669',
        })],
      }));

      // Corpo por tipo de mensagem
      if ((m.type === 'IMAGE' || m.type === 'VIDEO' || m.type === 'DOCUMENT') && m.mediaUrl) {
        const media = m.type === 'IMAGE' ? readLocalMedia(m.mediaUrl) : null;
        if (media) {
          // Imagem embutida (limite 500px de largura para caber na pagina).
          children.push(new Paragraph({
            children: [new ImageRun({
              data: media.buffer,
              transformation: { width: 400, height: 300 },
              type: media.type,
            } as any)],
          }));
        } else if (m.type === 'IMAGE') {
          // Nao conseguimos ler o ficheiro (URL externa, ou apagado do
          // disco); pomos so a referencia para o utilizador saber que
          // havia imagem.
          children.push(new Paragraph({
            children: [new TextRun({ text: `[Imagem: ${m.mediaUrl}]`, italics: true, size: 20 })],
          }));
        } else {
          // VIDEO/DOCUMENT: nao dá para embutir em Word de forma util,
          // pomos so o nome do ficheiro. Preferir o fileName original
          // guardado (ex: "relatorio.pdf") ao nome aleatorio no disco.
          const label = m.type === 'VIDEO' ? 'Video' : 'Documento';
          const fname = m.fileName || path.basename(m.mediaUrl);
          children.push(new Paragraph({
            children: [new TextRun({ text: `[${label}: ${fname}]`, italics: true, size: 20 })],
          }));
        }
        // Caption / comentario por baixo da imagem, se existir e nao for o
        // placeholder generico "[Imagem]" que o webhook gera para media sem
        // texto.
        const caption = (m.content || '').trim();
        const isPlaceholder = /^\[(Imagem|Video|Documento|Audio)\]$/i.test(caption);
        if (caption && !isPlaceholder) {
          children.push(new Paragraph({
            spacing: { before: 60 },
            children: [new TextRun({ text: caption, size: 22 })],
          }));
        }
      } else if (m.type === 'AUDIO') {
        // Audio: mostra transcricao se existir. Se nao tiver sido feita,
        // avisa o utilizador que so a referencia entra no Word.
        if (m.transcription && m.transcription.trim()) {
          children.push(new Paragraph({
            children: [new TextRun({ text: '🎙 ', size: 20 }), new TextRun({ text: m.transcription, size: 22 })],
          }));
        } else {
          children.push(new Paragraph({
            children: [new TextRun({
              text: '[Audio nao transcrito — usa "Transcrever audio" no chat antes de exportar]',
              italics: true, size: 20, color: '9CA3AF',
            })],
          }));
        }
      } else {
        // TEXT / outros
        const text = (m.content || '').trim();
        if (text) {
          children.push(new Paragraph({
            children: [new TextRun({ text, size: 22 })],
          }));
        }
      }
    }

    const doc = new Document({
      creator: 'Klaru',
      title: `Conversa com ${fullName}`,
      sections: [{ children }],
    });

    const buffer = await Packer.toBuffer(doc);
    const filename = `conversa_${fullName.replace(/[^\w]/g, '_')}_${new Date().toISOString().slice(0, 10)}.docx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (e) { next(e); }
});

export default router;
