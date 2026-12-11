// Endpoints para envio de mensagem com criacao/actualizacao automatica de
// tarefa. Dois fluxos:
//
// 1) POST /api/auto-task/announce
//    "Vou enviar X do Y ate D" — envia mensagem WhatsApp + cria tarefa nova.
//
// 2) POST /api/auto-task/deliver
//    "Envio em anexo X, pede feedback" — envia mensagem WhatsApp + fecha a
//    tarefa antiga (se indicada) + cria nova tarefa de follow-up.
//
// A estrutura de tipos e os textos das mensagens sao configuraveis por
// workspace via Workspace.autoTaskConfig. Ver lib/autoTaskDefaults.ts para
// os defaults e o renderer de templates.

import path from 'path';
import fs from 'fs';
import { Router, Response, NextFunction } from 'express';
import { AuthRequest } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import prisma from '../lib/prisma';
import { deliveryTaskType, isMetaWorkspace } from '../lib/metaTasks';
import { taskOwnerFor } from '../lib/taskOwner';
import { sendWhatsAppOut } from '../lib/whatsappSend';
import {
  getEffectiveConfig,
  renderTemplate,
  formatDDMM,
  DEFAULT_AUTO_TASK_CONFIG,
  AutoTaskConfig,
} from '../lib/autoTaskDefaults';

const router = Router();

// Avisa os ecras abertos sempre que uma tarefa muda (criar, editar, concluir, reatribuir, apagar),
// para a lista de tarefas aparecer sem ser preciso actualizar a pagina.
router.use((req: AuthRequest, res: Response, next: NextFunction) => {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode < 400 && req.user) req.app.get('io')?.to(`workspace:${req.user.workspaceId}`).emit('task:changed', {});
    });
  }
  next();
});

function requireAdmin(req: AuthRequest) {
  if (!['OWNER', 'ADMIN'].includes(req.user!.role)) {
    throw new AppError('Apenas administradores podem editar a configuração', 403);
  }
}

// Converte DD/MM ou DD/MM/YYYY em Date que representa 23:59:59 no fuso
// horario dado. Ex: "04/07" em Africa/Maputo (UTC+2) devolve o instante
// UTC que corresponde a 04/07 23:59 em Maputo (ou seja, 04/07 21:59 UTC).
function ddmmToDate(ddmm: string, timezone: string): Date | null {
  const m = ddmm.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const month = parseInt(m[2], 10) - 1;
  let year = m[3] ? parseInt(m[3], 10) : new Date().getFullYear();
  if (year < 100) year += 2000;

  // Truque: cria a data como se 23:59 fosse UTC. Depois compara como esse
  // instante e formatado no timezone alvo vs em UTC para descobrir o offset
  // e ajusta.
  const naive = new Date(Date.UTC(year, month, day, 23, 59, 59, 999));
  try {
    const tzStr = naive.toLocaleString('en-US', { timeZone: timezone });
    const utcStr = naive.toLocaleString('en-US', { timeZone: 'UTC' });
    const offsetMs = new Date(utcStr).getTime() - new Date(tzStr).getTime();
    const adjusted = new Date(naive.getTime() + offsetMs);
    if (isNaN(adjusted.getTime())) return null;
    // Auto-avanca para o proximo ano se a data ficou no passado
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    if (adjusted < yesterday && !m[3]) {
      return ddmmToDate(`${m[1]}/${m[2]}/${year + 1}`, timezone);
    }
    return adjusted;
  } catch {
    // Timezone invalido: cai para local
    const d = new Date(year, month, day, 23, 59, 59, 999);
    return isNaN(d.getTime()) ? null : d;
  }
}

// GET /api/auto-task/config — devolve config actual do workspace com defaults aplicados
router.get('/config', async (req: AuthRequest, res: Response, next) => {
  try {
    const ws = await prisma.workspace.findUnique({
      where: { id: req.user!.workspaceId },
      select: { autoTaskConfig: true },
    });
    const config = getEffectiveConfig(ws?.autoTaskConfig);
    res.json({ config, isCustom: !!ws?.autoTaskConfig });
  } catch (e) { next(e); }
});

// PATCH /api/auto-task/config (admin) — grava config custom
router.patch('/config', async (req: AuthRequest, res: Response, next) => {
  try {
    requireAdmin(req);
    const body = req.body || {};
    // Aceita reset via { reset: true } que apaga a config custom
    if (body.reset === true) {
      await prisma.workspace.update({
        where: { id: req.user!.workspaceId },
        data: { autoTaskConfig: null as any },
      });
      return res.json({ config: DEFAULT_AUTO_TASK_CONFIG, isCustom: false });
    }
    const validated = getEffectiveConfig(body);
    await prisma.workspace.update({
      where: { id: req.user!.workspaceId },
      data: { autoTaskConfig: validated as any },
    });
    res.json({ config: validated, isCustom: true });
  } catch (e) { next(e); }
});

async function getConfig(workspaceId: string): Promise<AutoTaskConfig> {
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { autoTaskConfig: true },
  });
  return getEffectiveConfig(ws?.autoTaskConfig);
}

// Encontra o subject config com match case-insensitive por label.
// Se nao encontrar (texto livre em "Outros"), devolve defaults 'a'/'tua'.
function lookupSubject(config: AutoTaskConfig, subjectLabel: string): { artigo: string; possessivo: string } {
  const s = config.subjects.find((x) => x.label.trim().toLowerCase() === subjectLabel.trim().toLowerCase());
  return { artigo: s?.article || 'a', possessivo: s?.possessive || 'tua' };
}

// POST /api/auto-task/announce
// Body: { contactId, subject, typeKey?, customTypeLabel?, dueDate (DD/MM), leadId? }
router.post('/announce', async (req: AuthRequest, res: Response, next) => {
  try {
    const { contactId, subject, typeKey, customTypeLabel, dueDate, leadId, updateTaskId } = req.body || {};
    if (!contactId) throw new AppError('contactId obrigatório', 400);
    if (!subject || typeof subject !== 'string' || !subject.trim()) throw new AppError('Assunto obrigatório', 400);
    if (!dueDate) throw new AppError('Data obrigatória (formato DD/MM)', 400);

    const workspace = await prisma.workspace.findUnique({
      where: { id: req.user!.workspaceId },
      select: { timezone: true },
    });
    const tz = workspace?.timezone || 'Africa/Maputo';

    const parsedDate = ddmmToDate(String(dueDate).trim(), tz);
    if (!parsedDate) throw new AppError('Data inválida. Usa DD/MM ou DD/MM/YYYY', 400);

    const contact = await prisma.contact.findFirst({
      where: { id: contactId, workspaceId: req.user!.workspaceId },
    });
    if (!contact) throw new AppError('Contacto não encontrado', 404);
    const phone = contact.whatsapp || contact.phone;
    if (!phone) throw new AppError('Contacto sem número de WhatsApp', 400);

    // Regra: 1 tarefa aberta por contacto. Se updateTaskId veio (o utilizador
    // escolheu "Actualizar existente" no dialog de conflito) reaproveitamos
    // essa tarefa. Caso contrario, se ja existe alguma aberta, 409.
    const openExisting = await prisma.task.findFirst({
      where: {
        contactId,
        parentTaskId: null,
        status: { in: ['PENDING', 'IN_PROGRESS'] },
      },
      include: {
        assignedTo: { select: { id: true, name: true, avatar: true } },
        contact: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    if (openExisting && (!updateTaskId || updateTaskId !== openExisting.id)) {
      return res.status(409).json({
        message: 'Este contacto já tem uma tarefa aberta. Conclui-a antes de criar outra.',
        existingTask: openExisting,
      });
    }

    const config = await getConfig(req.user!.workspaceId);
    const workType = typeKey ? config.workTypes.find((t) => t.key === typeKey) : null;
    // Se e "outros" com label customizada, usar essa label mantendo artigo/possessivo do tipo
    const effectiveTipo = customTypeLabel && workType?.key === 'outros'
      ? customTypeLabel.trim()
      : (workType?.label || '');
    const artigo = workType?.article || '';
    const possessivo = workType?.possessive || '';
    const contactName = contact.firstName || 'cliente';
    const subj = subject.trim();
    const dateDDMM = formatDDMM(parsedDate);
    const subjectMeta = lookupSubject(config, subj);

    const messageContent = ownMessage(req.body?.customMessage) || renderTemplate(config.announceTemplate, {
      nome: contactName,
      assunto: subj,
      tipo: effectiveTipo,
      artigo,
      possessivo,
      data: dateDDMM,
      artigoAssunto: subjectMeta.artigo,
      possAssunto: subjectMeta.possessivo,
    });
    const taskTitle = renderTemplate(config.announceTaskTitleTemplate, {
      nome: contactName,
      assunto: subj,
      tipo: effectiveTipo,
      artigo,
      possessivo,
      artigoAssunto: subjectMeta.artigo,
      possAssunto: subjectMeta.possessivo,
    });

    // 1. Enviar via WhatsApp
    const sendResult = await sendWhatsAppOut(req.user!.workspaceId, phone, messageContent, 'TEXT');
    if (!sendResult.ok) throw new AppError(`Falha a enviar: ${sendResult.error || 'desconhecido'}`, 502);

    // 2. Persistir mensagem
    const message = await prisma.message.create({
      data: {
        content: messageContent,
        type: 'TEXT',
        direction: 'OUTBOUND',
        channel: 'WHATSAPP',
        status: 'SENT',
        externalId: sendResult.externalId,
        contactId: contact.id,
        leadId: leadId || null,
        sentById: req.user!.id,
      },
    });

    // 3. Criar tarefa OU actualizar a existente (updateTaskId).
    let task;
    let taskWasUpdated = false;
    if (updateTaskId && openExisting && openExisting.id === updateTaskId) {
      task = await prisma.task.update({
        where: { id: updateTaskId },
        data: {
          title: taskTitle,
          description: messageContent,
          dueAt: parsedDate,
          status: 'PENDING',
        },
      });
      taskWasUpdated = true;
      console.log('[announce] tarefa existente actualizada', task.id);
    } else {
      task = await prisma.task.create({
        data: {
          title: taskTitle,
          description: messageContent,
          type: await deliveryTaskType(req.user!.workspaceId),
          status: 'PENDING',
          priority: 'MEDIUM',
          dueAt: parsedDate,
          contactId: contact.id,
          leadId: leadId || null,
          assignedToId: await taskOwnerFor(req.user!.workspaceId, contact.id, req.user!.id),
        },
      });
      console.log('[announce] tarefa criada', task.id);
    }

    const io = req.app.get('io');
    if (io) {
      io.to(`workspace:${req.user!.workspaceId}`).emit('message:new', message);
      io.to(`workspace:${req.user!.workspaceId}`).emit(taskWasUpdated ? 'task:updated' : 'task:new', task);
    }

    res.status(201).json({ message, task, taskWasUpdated, sentVia: sendResult.via });
  } catch (e) { next(e); }
});

// POST /api/auto-task/deliver
// Body: { contactId, subject, typeKey?, customTypeLabel?, taskToCompleteId?, leadId?, attachmentUrl?, attachmentName? }
// Envio da entrega (ficheiro + mensagem + fechar tarefa + follow-up). Usado pelo envio imediato e pelos agendados.
// Devolve { conflict } se o contacto tem outra tarefa aberta que nao vai ser fechada.
// M.E.T.A: cada envio fica ligado a um estudante e com o ICT (Indice de Conformidade do Trabalho, 0-100)
// e o motivo; sem ICT, o motivo de nao haver. strict = pedido feito por alguem (os envios automaticos antigos
// sem estes dados seguem na mesma e ficam registados sem ICT).
export async function deliveryRecordFields(workspaceId: string, contactId: string, b: any, strict: boolean) {
  if (!(await isMetaWorkspace(workspaceId))) return null;
  const linked = await prisma.financeStudent.findMany({ where: { workspaceId, contactId }, select: { id: true }, orderBy: { updatedAt: 'desc' } });
  let studentId: string | null = null;
  if (b.studentId) {
    if (linked.some((x) => x.id === String(b.studentId))) studentId = String(b.studentId);
    else if (strict) throw new AppError('Esse estudante não está ligado a este contacto. Liga-o primeiro.', 400);
  }
  if (!studentId) studentId = linked[0]?.id || null;
  if (!studentId && strict) throw new AppError('Este contacto não está ligado a nenhum estudante. Liga-o ao estudante antes de enviar o trabalho.', 400);
  let ict: number | null = null;
  if (b.ict !== undefined && b.ict !== null && b.ict !== '') {
    const v = Number(b.ict);
    if (!Number.isInteger(v) || v < 0 || v > 100) throw new AppError('O ICT é um número inteiro de 0 a 100', 400);
    ict = v;
  }
  const ictReason = typeof b.ictReason === 'string' && b.ictReason.trim() ? b.ictReason.trim().slice(0, 1000) : null;
  if (strict && !ictReason) throw new AppError(ict === null ? 'Diz porque não estás a indicar o ICT (ex.: não é a versão final).' : 'Escreve porque o ICT é esse.', 400);
  return { studentId, ict, ictReason };
}

// "Versão final" + monografia (a) -> "Versão final da monografia"
function workLabelOf(subject: string, tipo: string, artigo: string) {
  if (!tipo) return subject;
  const de = ({ a: 'da', o: 'do', as: 'das', os: 'dos' } as Record<string, string>)[artigo] || 'de';
  return `${subject} ${de} ${tipo.toLowerCase()}`;
}

export async function performDeliver(workspaceId: string, userId: string, body: any, io: any): Promise<any> {
    const { contactId, subject, typeKey, customTypeLabel, taskToCompleteId, leadId } = body || {};
    // Varios anexos (attachments) ou um so (attachmentUrl/attachmentName, envios antigos).
    const files = attachmentsOf(body);
    const attachmentUrl = files[0]?.url || null;
    let updateTaskId = body?.updateTaskId;
    console.log('[deliver] recebido', { contactId: !!contactId, subject, taskToCompleteId, updateTaskId, hasAttachment: !!attachmentUrl });
    if (!contactId) throw new AppError('contactId obrigatório', 400);
    if (!subject || typeof subject !== 'string' || !subject.trim()) throw new AppError('Assunto obrigatório', 400);

    const contact = await prisma.contact.findFirst({
      where: { id: contactId, workspaceId: workspaceId },
    });
    if (!contact) throw new AppError('Contacto não encontrado', 404);
    const phone = contact.whatsapp || contact.phone;
    if (!phone) throw new AppError('Contacto sem número de WhatsApp', 400);
    const record = await deliveryRecordFields(workspaceId, contact.id, body || {}, !body?.autoRun);

    // Regra: 1 tarefa aberta por contacto. O /deliver fecha a antiga (taskToCompleteId)
    // e cria um follow-up. Se ha alguma outra tarefa aberta que nao seja a que se vai
    // fechar, recusar para nao ficar com duas.
    const openTasks = await prisma.task.findMany({
      where: {
        contactId,
        parentTaskId: null,
        status: { in: ['PENDING', 'IN_PROGRESS'] },
      },
      include: {
        assignedTo: { select: { id: true, name: true, avatar: true } },
        contact: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    // Se o utilizador escolheu "Actualizar existente" no dialog de conflito,
    // reaproveitamos essa tarefa como follow-up (em vez de criar nova).
    const stillOpen = openTasks.filter((t) => t.id !== taskToCompleteId && t.id !== updateTaskId);
    // Envio automatico (agendado ou "quando pagar"): envia na mesma. A tarefa que esta aberta passa a ser o follow-up
    // (continua a haver uma so tarefa aberta) em vez de o envio falhar.
    if (stillOpen.length > 0 && body?.autoRun) {
      if (!updateTaskId) updateTaskId = stillOpen[0].id;
      console.log('[deliver] envio automatico com tarefa aberta: passa a follow-up', updateTaskId);
    } else if (stillOpen.length > 0) {
      return { conflict: {
        message: `Este contacto já tem uma tarefa aberta ("${stillOpen[0].title}") que não vai ser fechada. Conclui-a antes.`,
        existingTask: stillOpen[0],
      } };
    }

    const workspace = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { timezone: true },
    });
    const tz = workspace?.timezone || 'Africa/Maputo';

    const config = await getConfig(workspaceId);
    const workType = typeKey ? config.workTypes.find((t) => t.key === typeKey) : null;
    const effectiveTipo = customTypeLabel && workType?.key === 'outros'
      ? customTypeLabel.trim()
      : (workType?.label || '');
    const artigo = workType?.article || '';
    const possessivo = workType?.possessive || '';
    const contactName = contact.firstName || 'cliente';
    const subj = subject.trim();
    const subjectMeta = lookupSubject(config, subj);

    // Mensagem propria escrita por quem envia (em vez da mensagem padrao).
    const messageContent = ownMessage(body?.customMessage) || renderTemplate(config.deliverTemplate, {
      nome: contactName,
      assunto: subj,
      tipo: effectiveTipo,
      artigo,
      possessivo,
      artigoAssunto: subjectMeta.artigo,
      possAssunto: subjectMeta.possessivo,
    });
    const followupTitle = renderTemplate(config.followupTitleTemplate, {
      nome: contactName,
      assunto: subj,
      tipo: effectiveTipo,
      artigo,
      possessivo,
      artigoAssunto: subjectMeta.artigo,
      possAssunto: subjectMeta.possessivo,
    });

    // 1. Enviar. Se ha anexo: PRIMEIRO o ficheiro (sem caption), DEPOIS
    // a mensagem de texto em separado. Assim o destinatario ve o
    // documento como bloco distinto e a explicacao por baixo.
    const messages: any[] = [];
    for (const [fi, f] of files.entries()) {
      const fileResult = await sendWhatsAppOut(
        workspaceId,
        phone,
        '',
        'DOCUMENT',
        f.url,
        f.name,
      );
      if (!fileResult.ok) {
        const sentNames = files.slice(0, fi).map((x) => x.name).join(', ');
        throw new AppError(`Falha a enviar o ficheiro "${f.name}": ${fileResult.error || 'desconhecido'}${sentNames ? ` (já seguiram: ${sentNames})` : ''}`, 502);
      }
      const fileMsg = await prisma.message.create({
        data: {
          content: f.name || 'Anexo',
          type: 'DOCUMENT',
          direction: 'OUTBOUND',
          channel: 'WHATSAPP',
          status: 'SENT',
          externalId: fileResult.externalId,
          contactId: contact.id,
          leadId: leadId || null,
          sentById: userId,
          mediaUrl: f.url,
        },
      });
      messages.push(fileMsg);
    }

    const textResult = await sendWhatsAppOut(workspaceId, phone, messageContent, 'TEXT');
    if (!textResult.ok) {
      throw new AppError(`Falha a enviar mensagem: ${textResult.error || 'desconhecido'}`, 502);
    }
    const textMsg = await prisma.message.create({
      data: {
        content: messageContent,
        type: 'TEXT',
        direction: 'OUTBOUND',
        channel: 'WHATSAPP',
        status: 'SENT',
        externalId: textResult.externalId,
        contactId: contact.id,
        leadId: leadId || null,
        sentById: userId,
      },
    });
    messages.push(textMsg);

    // Alias para compatibilidade com codigo antigo do frontend que espera .message
    const message = textMsg;
    const sendResult = textResult;

    let closedTask = null;
    if (taskToCompleteId) {
      try {
        closedTask = await prisma.task.update({
          where: { id: taskToCompleteId },
          data: { status: 'COMPLETED', completedAt: new Date() },
        });
        console.log('[deliver] tarefa fechada', taskToCompleteId);
      } catch (err: any) {
        console.error('[deliver] falha a fechar tarefa', taskToCompleteId, err.message);
      }
    } else {
      console.warn('[deliver] taskToCompleteId ausente — nao vai fechar nada');
    }

    // Data do follow-up em fuso do workspace: hoje + N dias, 23:59 local
    const followupDaysN = config.followupDays || 3;
    const now = new Date();
    const nowTzStr = now.toLocaleString('en-US', { timeZone: tz });
    const nowTz = new Date(nowTzStr);
    const followupNaive = new Date(Date.UTC(
      nowTz.getFullYear(),
      nowTz.getMonth(),
      nowTz.getDate() + followupDaysN,
      23, 59, 59, 999,
    ));
    const followupTzStr = followupNaive.toLocaleString('en-US', { timeZone: tz });
    const followupUtcStr = followupNaive.toLocaleString('en-US', { timeZone: 'UTC' });
    const followupOffsetMs = new Date(followupUtcStr).getTime() - new Date(followupTzStr).getTime();
    const followupDue = new Date(followupNaive.getTime() + followupOffsetMs);

    let followupTask;
    let followupWasUpdated = false;
    if (updateTaskId && openTasks.some((t) => t.id === updateTaskId)) {
      followupTask = await prisma.task.update({
        where: { id: updateTaskId },
        data: {
          title: followupTitle,
          description: `Follow-up: confirmar se ${contactName} recebeu e analisou o material enviado.`,
          dueAt: followupDue,
          status: 'PENDING',
        },
      });
      followupWasUpdated = true;
      console.log('[deliver] tarefa existente actualizada como follow-up', followupTask.id);
    } else {
      followupTask = await prisma.task.create({
        data: {
          title: followupTitle,
          description: `Follow-up: confirmar se ${contactName} recebeu e analisou o material enviado.`,
          type: 'FOLLOW_UP',
          status: 'PENDING',
          priority: 'MEDIUM',
          dueAt: followupDue,
          contactId: contact.id,
          leadId: leadId || null,
          assignedToId: await taskOwnerFor(workspaceId, contact.id, userId),
          parentTaskId: closedTask?.id || null,
        },
      });
      console.log('[deliver] followup criado', followupTask.id, 'title=', followupTitle);
    }

    // Relatorio de envios e ICT (M.E.T.A).
    if (record) {
      const who = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
      await prisma.workDelivery.create({
        data: {
          workspaceId, studentId: record.studentId, contactId: contact.id, sentById: userId, sentByName: who?.name || null,
          subject: subj, workType: effectiveTipo || null, workLabel: workLabelOf(subj, effectiveTipo, artigo),
          ict: record.ict, ictReason: record.ictReason, attachmentName: files.map((f) => f.name).join(', ').slice(0, 500) || null, scheduled: !!body?.autoRun,
        },
      }).catch((e) => console.error('[deliver] falha a registar o envio no relatório', e.message));
    }

    if (io) {
      for (const m of messages) {
        io.to(`workspace:${workspaceId}`).emit('message:new', m);
      }
      if (closedTask) io.to(`workspace:${workspaceId}`).emit('task:updated', closedTask);
      io.to(`workspace:${workspaceId}`).emit(followupWasUpdated ? 'task:updated' : 'task:new', followupTask);
    }

    return { message, messages, closedTask, followupTask, followupWasUpdated, sentVia: sendResult.via };
}

// POST /api/auto-task/deliver
// Body: { contactId, subject, typeKey?, customTypeLabel?, taskToCompleteId?, leadId?, attachmentUrl?, attachmentName?, scheduleAt? }
// Com scheduleAt (data/hora ISO) nao envia agora: fica agendado e o servidor envia a essa hora.
// Com onPayment: fica a espera que o estudante ligado ao contacto pague (o valor pago sobe paymentStep ou mais).
router.post('/deliver', async (req: AuthRequest, res: Response, next) => {
  try {
    const b = req.body || {};
    if (b.onPayment || b.scheduleAt) {
      const sched: any = await scheduleDeliver(req, b);
      if (sched.conflict) return res.status(409).json(sched.conflict);
      return res.status(201).json({ scheduled: sched });
    }
    // autoRun so vale para os envios automaticos do servidor, nunca vindo do pedido.
    const r = await performDeliver(req.user!.workspaceId, req.user!.id, { ...b, autoRun: false }, req.app.get('io'));
    if (r.conflict) return res.status(409).json(r.conflict);
    res.status(201).json(r);
  } catch (e) { next(e); }
});

// Anexos do envio: lista "attachments" [{ url, name }] ou o anexo unico antigo (attachmentUrl/attachmentName).
const MAX_ATTACHMENTS = 10;
type Attachment = { url: string; name: string };
function attachmentsOf(b: any): Attachment[] {
  const raw: any[] = Array.isArray(b?.attachments) ? b.attachments
    : b?.attachmentUrl ? [{ url: b.attachmentUrl, name: b.attachmentName }] : [];
  if (raw.length > MAX_ATTACHMENTS) throw new AppError(`No máximo ${MAX_ATTACHMENTS} anexos por envio`, 400);
  return raw.filter((x) => x && x.url).map((x) => {
    const url = String(x.url);
    if (!/^\/uploads\/[^/]+$/.test(url)) throw new AppError('Anexo inválido', 400);
    return { url, name: String(x.name || 'Anexo').slice(0, 200) };
  });
}
// Como fica no envio agendado: a lista e, para compatibilidade, o primeiro (url) e os nomes.
function attachmentFields(files: Attachment[]) {
  return { attachments: files, attachmentUrl: files[0]?.url || null, attachmentName: files.length ? files.map((f) => f.name).join(', ') : null };
}

// Mensagem propria (em vez da padrao): texto limpo ou null.
function ownMessage(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\r\n/g, '\n').trim();
  return t ? t.slice(0, 4000) : null;
}

// ---------- Entregas agendadas ----------
const MAX_SCHEDULE_DAYS = 60;

async function scheduleDeliver(req: AuthRequest, b: any) {
  const workspaceId = req.user!.workspaceId;
  const onPayment = !!b.onPayment;
  let runAt: Date | null = null;
  if (!onPayment) {
    runAt = new Date(String(b.scheduleAt));
    if (isNaN(runAt.getTime())) throw new AppError('Data/hora do envio inválida', 400);
    if (runAt.getTime() < Date.now() + 60_000) throw new AppError('Escolhe uma hora no futuro (pelo menos daqui a 1 minuto)', 400);
    if (runAt.getTime() > Date.now() + MAX_SCHEDULE_DAYS * 86400_000) throw new AppError(`Só se pode agendar até ${MAX_SCHEDULE_DAYS} dias`, 400);
  }
  if (!b.contactId) throw new AppError('contactId obrigatório', 400);
  if (!b.subject || typeof b.subject !== 'string' || !b.subject.trim()) throw new AppError('Assunto obrigatório', 400);
  const files = attachmentsOf(b);
  const contact = await prisma.contact.findFirst({ where: { id: String(b.contactId), workspaceId } });
  if (!contact) throw new AppError('Contacto não encontrado', 404);
  if (!(contact.whatsapp || contact.phone)) throw new AppError('Contacto sem número de WhatsApp', 400);
  // O mesmo controlo do envio: outra tarefa aberta que nao vai ser fechada resolve-se ja, nao a hora do envio.
  const stillOpen = await prisma.task.findFirst({
    where: {
      contactId: contact.id, parentTaskId: null, status: { in: ['PENDING', 'IN_PROGRESS'] },
      id: { notIn: [b.taskToCompleteId, b.updateTaskId].filter(Boolean).map(String) },
    },
    include: { assignedTo: { select: { id: true, name: true, avatar: true } }, contact: { select: { id: true, firstName: true, lastName: true } } },
  });
  if (stillOpen) {
    return { conflict: { message: `Este contacto já tem uma tarefa aberta ("${stillOpen.title}") que não vai ser fechada. Conclui-a antes.`, existingTask: stillOpen } };
  }
  const record = await deliveryRecordFields(workspaceId, contact.id, b, true);
  const payload = {
    contactId: contact.id, subject: b.subject.trim(), typeKey: b.typeKey || null, customTypeLabel: b.customTypeLabel || null,
    taskToCompleteId: b.taskToCompleteId || null, leadId: b.leadId || null, updateTaskId: b.updateTaskId || null,
    ...attachmentFields(files),
    customMessage: ownMessage(b.customMessage),
    ...(record ? { studentId: record.studentId, ict: record.ict, ictReason: record.ictReason } : {}),
  };
  let pay: any = {};
  if (onPayment) {
    if (!files.length) throw new AppError('Anexa o trabalho: é ele que segue quando o estudante pagar.', 400);
    // O estudante (Financas) ligado a este contacto: o pedido pode escolher qual, se houver mais de um.
    const students = await prisma.financeStudent.findMany({
      where: { workspaceId, contactId: contact.id, ...(b.studentId ? { id: String(b.studentId) } : {}) },
      select: { id: true, name: true, paidAmount: true }, orderBy: { updatedAt: 'desc' },
    });
    if (!students.length) throw new AppError('Este contacto não está ligado a nenhum estudante nas Finanças. Liga-o na ficha do estudante (ou na agenda da preparação) e volta a tentar.', 400);
    const step = b.paymentStep !== undefined && b.paymentStep !== null && b.paymentStep !== '' ? Number(b.paymentStep) : (await getConfig(workspaceId)).paymentStep;
    if (!Number.isFinite(step) || step < 1 || step > 10_000_000) throw new AppError('Valor do pagamento inválido', 400);
    pay = { trigger: 'payment', studentId: students[0].id, baselinePaid: students[0].paidAmount, paymentStep: Math.round(step * 100) / 100 };
  }
  return prisma.scheduledDelivery.create({
    data: { workspaceId, createdById: req.user!.id, contactId: contact.id, contactName: [contact.firstName, contact.lastName].filter(Boolean).join(' '), payload, runAt, ...pay },
  });
}

// Envios "quando pagar": se o valor pago do estudante ja subiu o necessario, passam a "ja" (o ciclo de envio trata deles).
// Corre a cada minuto e logo a seguir a mudancas nas Financas.
export async function releasePaidDeliveries(workspaceId?: string) {
  const waiting = await prisma.scheduledDelivery.findMany({
    where: { status: 'PENDING', trigger: 'payment', runAt: null, ...(workspaceId ? { workspaceId } : {}) },
    select: { id: true, studentId: true, baselinePaid: true, paymentStep: true },
  });
  if (!waiting.length) return 0;
  const ids = [...new Set(waiting.map((w) => w.studentId).filter(Boolean) as string[])];
  const students = await prisma.financeStudent.findMany({ where: { id: { in: ids } }, select: { id: true, paidAmount: true } });
  const paid = new Map(students.map((s) => [s.id, s.paidAmount]));
  let n = 0;
  for (const w of waiting) {
    const now = w.studentId ? paid.get(w.studentId) : undefined;
    if (now === undefined) continue;
    if (now - (w.baselinePaid || 0) >= (w.paymentStep || 0) - 0.005) {
      const r = await prisma.scheduledDelivery.updateMany({ where: { id: w.id, status: 'PENDING', runAt: null }, data: { runAt: new Date() } });
      n += r.count;
    }
  }
  return n;
}

// GET /api/auto-task/scheduled?contactId=X -> agendados deste contacto (por enviar e falhados recentes)
router.get('/scheduled', async (req: AuthRequest, res: Response, next) => {
  try {
    const where: any = { workspaceId: req.user!.workspaceId };
    if (req.query.contactId) where.contactId = String(req.query.contactId);
    where.OR = [{ status: { in: ['PENDING', 'RUNNING'] } }, { status: 'FAILED', updatedAt: { gte: new Date(Date.now() - 7 * 86400_000) } }];
    const list = await prisma.scheduledDelivery.findMany({ where, orderBy: [{ runAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }], take: 50 });
    // Envios "quando pagar": quanto ja foi pago desde que se agendou.
    const ids = [...new Set(list.map((x) => x.studentId).filter(Boolean) as string[])];
    const students = ids.length ? await prisma.financeStudent.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, code: true, paidAmount: true } }) : [];
    const byId = new Map(students.map((s) => [s.id, s]));
    res.json(list.map((x) => {
      const st = x.studentId ? byId.get(x.studentId) : undefined;
      return { ...x, student: st ? { id: st.id, name: st.name, code: st.code, paidSince: Math.max(0, Math.round((st.paidAmount - (x.baselinePaid || 0)) * 100) / 100) } : null };
    }));
  } catch (e) { next(e); }
});

// DELETE /api/auto-task/scheduled/:id -> cancela (so por enviar; quem agendou ou administrador)
router.delete('/scheduled/:id', async (req: AuthRequest, res: Response, next) => {
  try {
    const d = await prisma.scheduledDelivery.findFirst({ where: { id: req.params.id, workspaceId: req.user!.workspaceId } });
    if (!d) throw new AppError('Envio agendado não encontrado', 404);
    if (d.createdById !== req.user!.id && !['OWNER', 'ADMIN'].includes(req.user!.role)) throw new AppError('Só quem agendou (ou um administrador) pode cancelar', 403);
    const r = await prisma.scheduledDelivery.updateMany({ where: { id: d.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    if (!r.count) throw new AppError('Este envio já não está por enviar', 409);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// PATCH /api/auto-task/scheduled/:id -> editar um envio por enviar (quem agendou ou administrador):
// assunto, tipo, anexo, tarefa a fechar e quando (data/hora ou "quando pagar" com o valor).
router.patch('/scheduled/:id', async (req: AuthRequest, res: Response, next) => {
  try {
    const workspaceId = req.user!.workspaceId;
    const d = await prisma.scheduledDelivery.findFirst({ where: { id: req.params.id, workspaceId } });
    if (!d) throw new AppError('Envio agendado não encontrado', 404);
    if (d.createdById !== req.user!.id && !['OWNER', 'ADMIN'].includes(req.user!.role)) throw new AppError('Só quem agendou (ou um administrador) pode editar', 403);
    if (d.status !== 'PENDING' || (d.trigger === 'payment' && d.runAt)) throw new AppError('Este envio já não está por enviar', 409);
    const b = req.body || {};
    const p: any = { ...(d.payload as any) };
    if (b.subject !== undefined) {
      if (typeof b.subject !== 'string' || !b.subject.trim()) throw new AppError('Assunto obrigatório', 400);
      p.subject = b.subject.trim();
    }
    if (b.typeKey !== undefined) p.typeKey = b.typeKey || null;
    if (b.customTypeLabel !== undefined) p.customTypeLabel = b.customTypeLabel || null;
    if (b.taskToCompleteId !== undefined) p.taskToCompleteId = b.taskToCompleteId || null;
    if (b.ict !== undefined) p.ict = b.ict;
    if (b.ictReason !== undefined) p.ictReason = b.ictReason;
    if (b.studentId !== undefined) p.studentId = b.studentId || null;
    if (b.customMessage !== undefined) p.customMessage = ownMessage(b.customMessage);
    const record = await deliveryRecordFields(workspaceId, d.contactId, p, true);
    if (record) Object.assign(p, record);
    if (b.attachments !== undefined || b.attachmentUrl !== undefined) Object.assign(p, attachmentFields(attachmentsOf(b)));
    const data: any = { payload: p };
    const toPayment = b.onPayment !== undefined ? !!b.onPayment : d.trigger === 'payment';
    if (toPayment) {
      if (!p.attachmentUrl) throw new AppError('Anexa o trabalho: é ele que segue quando o estudante pagar.', 400);
      let studentId = d.studentId, baselinePaid = d.baselinePaid;
      if (d.trigger !== 'payment' || (b.studentId && b.studentId !== d.studentId)) {
        const st = await prisma.financeStudent.findFirst({
          where: { workspaceId, contactId: d.contactId, ...(b.studentId ? { id: String(b.studentId) } : {}) }, select: { id: true, paidAmount: true }, orderBy: { updatedAt: 'desc' },
        });
        if (!st) throw new AppError('Este contacto não está ligado a nenhum estudante nas Finanças.', 400);
        studentId = st.id; baselinePaid = st.paidAmount;
      }
      const step = b.paymentStep !== undefined && b.paymentStep !== null && b.paymentStep !== '' ? Number(b.paymentStep) : d.paymentStep ?? (await getConfig(workspaceId)).paymentStep;
      if (!Number.isFinite(step) || step < 1 || step > 10_000_000) throw new AppError('Valor do pagamento inválido', 400);
      Object.assign(data, { trigger: 'payment', runAt: null, studentId, baselinePaid, paymentStep: Math.round(step * 100) / 100 });
    } else {
      let runAt = d.trigger === 'time' ? d.runAt : null;
      if (b.scheduleAt !== undefined) runAt = new Date(String(b.scheduleAt));
      if (!runAt || isNaN(runAt.getTime())) throw new AppError('Data/hora do envio inválida', 400);
      if (b.scheduleAt !== undefined && runAt.getTime() < Date.now() + 60_000) throw new AppError('Escolhe uma hora no futuro (pelo menos daqui a 1 minuto)', 400);
      if (runAt.getTime() > Date.now() + MAX_SCHEDULE_DAYS * 86400_000) throw new AppError(`Só se pode agendar até ${MAX_SCHEDULE_DAYS} dias`, 400);
      Object.assign(data, { trigger: 'time', runAt, studentId: null, baselinePaid: null, paymentStep: null });
    }
    // So muda se ainda estiver por enviar (o ciclo de envio pode ter pegado nele entretanto).
    const r = await prisma.scheduledDelivery.updateMany({ where: { id: d.id, status: 'PENDING', updatedAt: d.updatedAt }, data });
    if (!r.count) throw new AppError('Este envio mudou entretanto (pode já ter seguido). Abre de novo para ver.', 409);
    res.json(await prisma.scheduledDelivery.findUnique({ where: { id: d.id } }));
  } catch (e) { next(e); }
});

// POST /api/auto-task/scheduled/:id/retry -> um envio que falhou volta a seguir ja (quem agendou ou administrador)
router.post('/scheduled/:id/retry', async (req: AuthRequest, res: Response, next) => {
  try {
    const d = await prisma.scheduledDelivery.findFirst({ where: { id: req.params.id, workspaceId: req.user!.workspaceId } });
    if (!d) throw new AppError('Envio agendado não encontrado', 404);
    if (d.createdById !== req.user!.id && !['OWNER', 'ADMIN'].includes(req.user!.role)) throw new AppError('Só quem agendou (ou um administrador) pode enviar de novo', 403);
    const r = await prisma.scheduledDelivery.updateMany({ where: { id: d.id, status: 'FAILED' }, data: { status: 'PENDING', runAt: new Date(), error: null } });
    if (!r.count) throw new AppError('Este envio não está falhado', 409);
    await runScheduledDeliveries();
    const after = await prisma.scheduledDelivery.findUnique({ where: { id: d.id } });
    res.json(after);
  } catch (e) { next(e); }
});

async function notifyUser(userId: string, title: string, body: string, contactId: string) {
  await prisma.notification.create({ data: { userId, title, body, type: 'scheduled_delivery', link: `/inbox?contactId=${contactId}` } }).catch(() => {});
  const io = (global as any).io;
  if (io) io.to(`user:${userId}`).emit('notification:new', { type: 'scheduled_delivery' });
}

// Corre de minuto a minuto: envia o que ja chegou a hora.
export async function runScheduledDeliveries() {
  // Um envio que ficou a meio (o servidor reiniciou) nao se repete sozinho: fica falhado para nao enviar duas vezes.
  await prisma.scheduledDelivery.updateMany({
    where: { status: 'RUNNING', updatedAt: { lt: new Date(Date.now() - 10 * 60_000) } },
    data: { status: 'FAILED', error: 'O envio foi interrompido (o servidor reiniciou). Confirma na conversa se chegou e, se não, envia de novo.' },
  });
  await releasePaidDeliveries();
  const due = await prisma.scheduledDelivery.findMany({ where: { status: 'PENDING', runAt: { lte: new Date() } }, orderBy: { runAt: 'asc' }, take: 20 });
  for (const d of due) {
    const claimed = await prisma.scheduledDelivery.updateMany({ where: { id: d.id, status: 'PENDING' }, data: { status: 'RUNNING' } });
    if (!claimed.count) continue;
    const p: any = d.payload || {};
    const who = d.contactName || 'o contacto';
    try {
      for (const f of attachmentsOf(p)) {
        const file = path.join(__dirname, '../../uploads', path.basename(f.url));
        if (!fs.existsSync(file)) throw new Error(`O ficheiro "${f.name}" já não está no servidor. Anexa-o de novo e envia.`);
      }
      const r = await performDeliver(d.workspaceId, d.createdById, { ...p, autoRun: true }, (global as any).io);
      if (r.conflict) throw new Error(r.conflict.message);
      await prisma.scheduledDelivery.update({ where: { id: d.id }, data: { status: 'SENT', sentAt: new Date(), error: null } });
      await notifyUser(d.createdById, `Entrega enviada a ${who}`, d.trigger === 'payment'
        ? `${who} pagou: "${p.subject}" foi enviado sozinho.` : `O envio agendado de "${p.subject}" foi enviado.`, d.contactId);
    } catch (e: any) {
      const msg = String(e?.message || e || 'erro').slice(0, 500);
      await prisma.scheduledDelivery.update({ where: { id: d.id }, data: { status: 'FAILED', error: msg } });
      await notifyUser(d.createdById, `Falhou o envio agendado a ${who}`, d.trigger === 'payment'
        ? `${who} pagou, mas "${p.subject}" não seguiu: ${msg} Envia o trabalho pelo chat.` : `"${p.subject}": ${msg}`, d.contactId);
    }
  }
}

// GET /api/auto-task/open-tasks?contactId=X
router.get('/open-tasks', async (req: AuthRequest, res: Response, next) => {
  try {
    const contactId = String(req.query.contactId || '');
    if (!contactId) throw new AppError('contactId obrigatório', 400);
    const tasks = await prisma.task.findMany({
      where: {
        contactId,
        status: { in: ['PENDING', 'IN_PROGRESS'] },
      },
      orderBy: { dueAt: 'asc' },
      take: 20,
      select: { id: true, title: true, dueAt: true, status: true },
    });
    res.json({ tasks });
  } catch (e) { next(e); }
});

// GET /api/auto-task/preview?typeKey=X&customTypeLabel=Y&subject=Z&dueDate=DD/MM
// Devolve preview renderizado sem enviar nada. Util para o modal mostrar
// ao user o que vai ser enviado usando a config actual.
router.get('/preview', async (req: AuthRequest, res: Response, next) => {
  try {
    const mode = String(req.query.mode || 'announce');
    const config = await getConfig(req.user!.workspaceId);
    const workType = req.query.typeKey ? config.workTypes.find((t) => t.key === req.query.typeKey) : null;
    const effectiveTipo = req.query.customTypeLabel && workType?.key === 'outros'
      ? String(req.query.customTypeLabel).trim()
      : (workType?.label || '');
    const subjText = String(req.query.subject || '');
    const subjectMeta = lookupSubject(config, subjText);
    const vars = {
      nome: String(req.query.nome || 'Nome'),
      assunto: subjText,
      tipo: effectiveTipo,
      artigo: workType?.article || '',
      possessivo: workType?.possessive || '',
      data: String(req.query.dueDate || ''),
      artigoAssunto: subjectMeta.artigo,
      possAssunto: subjectMeta.possessivo,
    };
    const message = renderTemplate(
      mode === 'deliver' ? config.deliverTemplate : config.announceTemplate,
      vars,
    );
    const taskTitle = renderTemplate(
      mode === 'deliver' ? config.followupTitleTemplate : config.announceTaskTitleTemplate,
      vars,
    );
    res.json({ message, taskTitle });
  } catch (e) { next(e); }
});

export default router;
