// O dono fala com o assistente (Claude Code num servidor) escrevendo do seu
// WhatsApp para o numero da Zona Nerd. O assistente vem buscar essas mensagens e
// responde por aqui (rotas /api/mcp/owner/*, com a chave do conector).
// So conta o numero em KLARU_ASSISTANT_OWNER_PHONE; vazio = desligado.

import prisma from './prisma';
import { AppError } from '../middleware/errorHandler';
import { isImage } from './messageImage';
import { isHandoffContact } from './leizpro/engine';
import { createMessage, transcribeMessage } from '../routes/messages';

const last9 = (v?: string | null) => String(v || '').replace(/\D/g, '').slice(-9);
const ownerPhone = () => { const p = last9(process.env.KLARU_ASSISTANT_OWNER_PHONE); return p.length === 9 ? p : null; };

// O numero de WhatsApp vem do webhook; o telefone pode ser escrito a mao no CRM,
// por isso so conta quando nao ha WhatsApp.
export function isOwnerContact(c: { phone?: string | null; whatsapp?: string | null } | null | undefined): boolean {
  const owner = ownerPhone();
  return !!owner && !!c && !String(c.whatsapp || '').includes('@g.us') && last9(c.whatsapp || c.phone) === owner;
}

export async function isAssistantOwner(workspaceId: string, contactId: string): Promise<boolean> {
  if (!ownerPhone()) return false;
  return isOwnerContact(await prisma.contact.findFirst({ where: { id: contactId, workspaceId }, select: { phone: true, whatsapp: true } }));
}

async function ownerContactIds(workspaceId: string): Promise<string[]> {
  const owner = ownerPhone();
  if (!owner) throw new AppError('Assistente desligado: falta KLARU_ASSISTANT_OWNER_PHONE', 404);
  const rows = await prisma.contact.findMany({
    where: { workspaceId, OR: [{ whatsapp: { endsWith: owner } }, { phone: { endsWith: owner } }] },
    select: { id: true, phone: true, whatsapp: true },
  });
  return rows.filter(isOwnerContact).map((r) => r.id);
}

// "OK 1234", "NAO 1234", "EDITAR 1234 texto": sao para a Leiz (handleTeamReply).
const LEIZ_COMMAND = /^\s*(ok|sim|envia|enviar|n[aã]o|nao envia|editar|edita|edit)\s*[#:]?\s*\d{4}\b/i;
export const isLeizCommand = (text: string) => LEIZ_COMMAND.test(text || '');

// A hora de uma mensagem vem do WhatsApp e pode chegar atrasada: cada pedido volta
// atras 2 minutos e o assistente ignora os ids que ja viu.
const OVERLAP_MS = 120_000;

// Mensagens do dono depois da data `after` (ISO). Sem `after`, so devolve a hora
// de agora: o assistente comeca dai e nao responde a mensagens antigas.
export async function ownerInbox(user: { id: string; workspaceId: string }, after: string) {
  const ids = await ownerContactIds(user.workspaceId);
  const now = new Date();
  if (!after) return { cursor: now.toISOString(), messages: [] };
  const since = new Date(after);
  if (isNaN(since.getTime())) throw new AppError('after invalido', 400);
  const rows = ids.length ? await prisma.message.findMany({
    where: { contactId: { in: ids }, channel: 'WHATSAPP', direction: 'INBOUND', isInternal: false, createdAt: { gt: new Date(since.getTime() - OVERLAP_MS) } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 50,
    select: { id: true, contactId: true, content: true, type: true, mediaType: true, mediaUrl: true, transcription: true, createdAt: true },
  }) : [];
  const team = rows.length ? await isHandoffContact(user.workspaceId, rows[0].contactId!) : false;
  const messages: any[] = [];
  for (const m of rows) {
    const audio = m.type === 'AUDIO' || String(m.mediaType || '').startsWith('audio/');
    if (team && !audio && isLeizCommand(m.content)) continue;
    let text = m.content || '';
    if (audio) {
      try { text = m.transcription || await transcribeMessage(user.workspaceId, m.id); }
      catch { text = ''; }
    }
    messages.push({ id: m.id, at: m.createdAt.toISOString(), kind: audio ? 'audio' : isImage(m) ? 'image' : m.type === 'TEXT' ? 'text' : 'other', text });
  }
  return { cursor: new Date(Math.max(since.getTime(), ...rows.map((r) => r.createdAt.getTime()))).toISOString(), messages };
}

export async function ownerReply(user: { id: string; workspaceId: string }, text: unknown, io: any) {
  if (typeof text !== 'string' || !text.trim() || text.length > 4096) throw new AppError('Texto vazio ou longo demais', 400);
  const ids = await ownerContactIds(user.workspaceId);
  // Responde na conversa onde ele escreveu por ultimo.
  const last = ids.length ? await prisma.message.findFirst({
    where: { contactId: { in: ids }, channel: 'WHATSAPP', direction: 'INBOUND' }, orderBy: { createdAt: 'desc' }, select: { contactId: true },
  }) : null;
  if (!last?.contactId) throw new AppError('O dono ainda nao escreveu para este numero', 409);
  const msg: any = await createMessage(user, { content: text, channel: 'WHATSAPP', contactId: last.contactId }, io);
  return { sent: !msg.sendError, messageId: msg.id };
}
