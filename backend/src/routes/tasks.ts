import { Router, Response, NextFunction } from 'express';
import { AuthRequest } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { triggerAutomations } from '../lib/automationEngine';
import { propagateAssignee } from '../lib/propagateAssignee';
import { taskOwnerFor } from '../lib/taskOwner';
import prisma from '../lib/prisma';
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

// Tarefas: todos podem ver e criar, mas so OWNER/ADMIN podem alterar
// (editar, mudar estado/data/responsavel, mover) ou eliminar.
// Os fluxos de entrega/criacao assistida (/auto-task) nao passam por aqui.
const TASK_ADMIN_ROLES = ['OWNER', 'ADMIN'];
function requireTaskAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user || !TASK_ADMIN_ROLES.includes(req.user.role)) {
    return res.status(403).json({ message: 'Só administradores podem alterar ou eliminar tarefas.' });
  }
  next();
}

const taskInclude = {
  assignedTo: { select: { id: true, name: true, avatar: true } },
  lead: { select: { id: true, title: true, pipelineId: true } },
  contact: { select: { id: true, firstName: true, lastName: true, phone: true, whatsapp: true, avatar: true } },
  subtasks: { orderBy: { createdAt: 'asc' as const } },
  tags: { include: { tag: true } },
};

// Regra: um contacto so pode ter uma tarefa aberta (PENDING ou IN_PROGRESS)
// de cada vez. Subtarefas (parentTaskId != null) e tarefas concluidas/canceladas
// nao contam. Excluir uma tarefa especifica por id (util no PATCH para nao
// bater com a propria tarefa que se esta a actualizar).
export async function findOpenTaskForContact(contactId: string, excludeId?: string) {
  return prisma.task.findFirst({
    where: {
      contactId,
      parentTaskId: null,
      status: { in: ['PENDING', 'IN_PROGRESS'] },
      ...(excludeId ? { NOT: { id: excludeId } } : {}),
    },
    include: taskInclude,
  });
}

router.get('/', async (req: AuthRequest, res: Response, next) => {
  try {
    const { leadId, contactId, status, type, priority, assignedToId, dueFrom, dueTo, search, tagId, parentOnly } = req.query;
    const where: any = { assignedTo: { workspaceId: req.user!.workspaceId } };
    if (leadId) where.leadId = leadId;
    if (contactId) where.contactId = contactId;
    if (status) where.status = status;
    if (type) where.type = type;
    if (priority) where.priority = priority;
    if (assignedToId) where.assignedToId = assignedToId;
    if (search) where.title = { contains: search as string, mode: 'insensitive' };
    if (tagId) where.tags = { some: { tagId: tagId as string } };
    if (parentOnly === 'true') where.parentTaskId = null;
    // Visibilidade restrita
    if (req.user!.viewOnlyOwn && req.user!.role === 'AGENT') where.assignedToId = req.user!.id;
    if (dueFrom || dueTo) {
      where.dueAt = {};
      if (dueFrom) where.dueAt.gte = new Date(dueFrom as string);
      if (dueTo) where.dueAt.lte = new Date(dueTo as string);
    }
    const tasks = await prisma.task.findMany({
      where,
      include: taskInclude,
      orderBy: { dueAt: 'asc' },
    });
    res.json(tasks);
  } catch (e) { next(e); }
});

// GET /api/tasks/:id — devolve uma tarefa (usado pelo TaskConflictDialog quando
// o utilizador aceita editar a tarefa existente e o frontend precisa carrega-la).
// Inicio do dia de hoje (e de amanha) no fuso do espaco.
function dayBounds(tz: string) {
  const now = new Date();
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    .formatToParts(now).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  const offset = asUtc - Math.floor(now.getTime() / 1000) * 1000;
  const start = new Date(Date.UTC(+p.year, +p.month - 1, +p.day) - offset);
  return { start, end: new Date(start.getTime() + 86400_000), day: `${p.year}-${p.month}-${p.day}` };
}

// GET /api/tasks/summary?userId=...|all=1 -> resumo de hoje: tarefas abertas para hoje e atrasadas, por tipo.
// Sem userId: as minhas. Com all=1: de cada pessoa da equipa.
router.get('/summary', async (req: AuthRequest, res: Response, next) => {
  try {
    const workspaceId = req.user!.workspaceId;
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { timezone: true } });
    const { start, end, day } = dayBounds(ws?.timezone || 'Africa/Maputo');
    const own = req.user!.viewOnlyOwn && req.user!.role === 'AGENT';
    const all = req.query.all === '1' && !own;
    const userId = own ? req.user!.id : (req.query.userId ? String(req.query.userId) : req.user!.id);
    const where: any = {
      assignedTo: { workspaceId }, parentTaskId: null, status: { in: ['PENDING', 'IN_PROGRESS'] }, dueAt: { lt: end },
      ...(all ? {} : { assignedToId: userId }),
    };
    const tasks = await prisma.task.findMany({ where, select: { type: true, dueAt: true, assignedToId: true, assignedTo: { select: { name: true } } } });
    const people = new Map<string, { userId: string; name: string; today: Record<string, number>; overdue: Record<string, number>; todayTotal: number; overdueTotal: number }>();
    if (!all) {
      const u = await prisma.user.findFirst({ where: { id: userId, workspaceId }, select: { id: true, name: true } });
      if (!u) throw new AppError('Colaborador não encontrado', 404);
      people.set(u.id, { userId: u.id, name: u.name, today: {}, overdue: {}, todayTotal: 0, overdueTotal: 0 });
    }
    for (const t of tasks) {
      if (!people.has(t.assignedToId)) people.set(t.assignedToId, { userId: t.assignedToId, name: t.assignedTo.name, today: {}, overdue: {}, todayTotal: 0, overdueTotal: 0 });
      const p = people.get(t.assignedToId)!;
      if (t.dueAt! >= start) { p.today[t.type] = (p.today[t.type] || 0) + 1; p.todayTotal++; }
      else { p.overdue[t.type] = (p.overdue[t.type] || 0) + 1; p.overdueTotal++; }
    }
    res.json({ day, people: [...people.values()].sort((a, b) => b.todayTotal + b.overdueTotal - (a.todayTotal + a.overdueTotal) || a.name.localeCompare(b.name)) });
  } catch (e) { next(e); }
});

router.get('/:id', async (req: AuthRequest, res: Response, next) => {
  try {
    const task = await prisma.task.findFirst({
      where: {
        id: req.params.id,
        assignedTo: { workspaceId: req.user!.workspaceId },
      },
      include: taskInclude,
    });
    if (!task) throw new AppError('Tarefa não encontrada', 404);
    res.json(task);
  } catch (e) { next(e); }
});

router.post('/', async (req: AuthRequest, res: Response, next) => {
  try {
    const { title, description, type, status, priority, dueAt, leadId, contactId: rawContactId, assignedToId, recurrence, parentTaskId, tags } = req.body;

    // Associação primária ao CONTACTO. Se vier um leadId explícito ainda o preservamos
    // (compatibilidade com automações antigas), mas não auto-ligamos lead a partir de contacto
    // — tarefas devem ficar ligadas só ao contacto a partir desta versão.
    let finalLeadId: string | null = leadId || null;
    let finalContactId: string | null = rawContactId || null;
    if (finalLeadId && !finalContactId) {
      // Se só veio leadId, popular contactId (mantém legacy de criar tarefa a partir do lead)
      const lead = await prisma.lead.findUnique({ where: { id: finalLeadId }, select: { contactId: true } });
      if (lead?.contactId) finalContactId = lead.contactId;
    }

    // Regra: um contacto so pode ter uma tarefa aberta. Subtarefas isentas.
    if (!parentTaskId && finalContactId) {
      const existing = await findOpenTaskForContact(finalContactId);
      if (existing) {
        return res.status(409).json({
          message: 'Este contacto já tem uma tarefa aberta. Conclui-a antes de criar outra.',
          existingTask: existing,
        });
      }
    }

    const task = await prisma.task.create({
      data: {
        title,
        description,
        type: type || 'CALL',
        status: status || 'PENDING',
        priority: priority || 'MEDIUM',
        dueAt: dueAt ? new Date(dueAt) : null,
        leadId: finalLeadId,
        contactId: finalContactId,
        recurrence: recurrence || null,
        parentTaskId: parentTaskId || null,
        // Sem responsavel escolhido: fica com o responsavel do contacto (nao com quem a criou).
        assignedToId: assignedToId || (parentTaskId ? req.user!.id : await taskOwnerFor(req.user!.workspaceId, finalContactId, req.user!.id)),
        tags: Array.isArray(tags) && tags.length
          ? { create: tags.map((tagId: string) => ({ tagId })) }
          : undefined,
      },
      include: taskInclude,
    });
    if (task.leadId && !parentTaskId) {
      await prisma.activity.create({
        data: { type: 'TASK_CREATED', description: `Tarefa "${task.title}" criada`, leadId: task.leadId, userId: req.user!.id },
      });
    }
    triggerAutomations({ type: 'task_created', workspaceId: req.user!.workspaceId, entityType: 'task', entityId: task.id }).catch(() => {});

    // Propagar so quando o utilizador escolheu explicitamente um responsável
    // no formulário (nao quando caiu no default "eu próprio") — criar uma
    // tarefa não deve silenciosamente mudar quem é dono do contacto/lead so
    // porque quem a criou nao mexeu no campo Responsável.
    if (assignedToId && finalContactId && !parentTaskId && (task.status === 'PENDING' || task.status === 'IN_PROGRESS')) {
      propagateAssignee(req.user!.workspaceId, finalContactId, assignedToId, 'task').catch(() => {});
    }

    res.status(201).json(task);
  } catch (e) { next(e); }
});

// Helper: calcular próxima ocorrência
function nextDueDate(dueAt: Date, recurrence: string): Date {
  const d = new Date(dueAt);
  switch (recurrence) {
    case 'DAILY': d.setDate(d.getDate() + 1); break;
    case 'WEEKLY': d.setDate(d.getDate() + 7); break;
    case 'MONTHLY': d.setMonth(d.getMonth() + 1); break;
  }
  return d;
}

router.patch('/:id', requireTaskAdmin, async (req: AuthRequest, res: Response, next) => {
  try {
    const { tags, ...rest } = req.body;
    const data: any = { ...rest };
    if (data.dueAt) data.dueAt = new Date(data.dueAt);
    if (data.status === 'COMPLETED') data.completedAt = new Date();
    if (data.status && data.status !== 'COMPLETED') data.completedAt = null;

    // Regra: um contacto so pode ter uma tarefa aberta. Bloqueia:
    //  a) mudar contactId para um contacto que ja tem tarefa aberta;
    //  b) reabrir uma tarefa (COMPLETED/CANCELLED -> PENDING/IN_PROGRESS)
    //     se o contacto ja tem outra tarefa aberta.
    // O findFirst valida tambem que a tarefa pertence ao workspace do
    // utilizador — sem isto qualquer id conhecido era editavel entre clinicas.
    const existingSelf = await prisma.task.findFirst({
      where: { id: req.params.id, assignedTo: { workspaceId: req.user!.workspaceId } },
      select: { contactId: true, status: true, parentTaskId: true },
    });
    if (!existingSelf) throw new AppError('Tarefa não encontrada', 404);
    if (existingSelf && !existingSelf.parentTaskId) {
      const targetContactId = data.contactId !== undefined ? data.contactId : existingSelf.contactId;
      const targetStatus = data.status || existingSelf.status;
      const isOpen = targetStatus === 'PENDING' || targetStatus === 'IN_PROGRESS';
      if (targetContactId && isOpen) {
        const conflict = await findOpenTaskForContact(targetContactId, req.params.id);
        if (conflict) {
          return res.status(409).json({
            message: 'Este contacto já tem uma tarefa aberta. Conclui-a antes.',
            existingTask: conflict,
          });
        }
      }
    }

    if (Array.isArray(tags)) {
      await prisma.tagOnTask.deleteMany({ where: { taskId: req.params.id } });
      if (tags.length) {
        await prisma.tagOnTask.createMany({
          data: tags.map((tagId: string) => ({ taskId: req.params.id, tagId })),
        });
      }
    }

    const before = await prisma.task.findUnique({ where: { id: req.params.id } });
    const task = await prisma.task.update({
      where: { id: req.params.id },
      data,
      include: taskInclude,
    });

    // Propagar a mudança de responsável para Contacto/Conversa/Lead do mesmo
    // contacto — so quando o campo veio mesmo no pedido (o utilizador mexeu
    // nele explicitamente) e a tarefa e a aberta desse contacto (nao uma
    // subtarefa nem uma tarefa ja fechada, cujo responsável e histórico).
    if (
      'assignedToId' in data && task.contactId && !task.parentTaskId &&
      (task.status === 'PENDING' || task.status === 'IN_PROGRESS')
    ) {
      propagateAssignee(req.user!.workspaceId, task.contactId, task.assignedToId, 'task').catch(() => {});
    }

    // Se concluiu uma tarefa recorrente, criar a próxima
    if (
      before && before.status !== 'COMPLETED' && task.status === 'COMPLETED' &&
      task.recurrence && task.dueAt && !task.parentTaskId
    ) {
      const nextDue = nextDueDate(task.dueAt, task.recurrence);
      await prisma.task.create({
        data: {
          title: task.title,
          description: task.description,
          type: task.type,
          status: 'PENDING',
          priority: task.priority,
          dueAt: nextDue,
          leadId: task.leadId,
          recurrence: task.recurrence,
          assignedToId: task.assignedToId,
        },
      });
    }

    if (req.body.status === 'COMPLETED' && task.leadId) {
      await prisma.activity.create({
        data: { type: 'TASK_COMPLETED', description: `Tarefa "${task.title}" concluída`, leadId: task.leadId, userId: req.user!.id },
      });
    }
    if (before && before.status !== 'COMPLETED' && task.status === 'COMPLETED') {
      triggerAutomations({ type: 'task_completed', workspaceId: req.user!.workspaceId, entityType: 'task', entityId: task.id }).catch(() => {});
    }
    res.json(task);
  } catch (e) { next(e); }
});

router.delete('/:id', requireTaskAdmin, async (req: AuthRequest, res: Response, next) => {
  try {
    // deleteMany permite filtrar por workspace na mesma query — garante que
    // nao se apaga uma tarefa de outra clinica so por saber o id.
    const { count } = await prisma.task.deleteMany({
      where: { id: req.params.id, assignedTo: { workspaceId: req.user!.workspaceId } },
    });
    if (count === 0) throw new AppError('Tarefa não encontrada', 404);
    res.json({ message: 'Tarefa eliminada' });
  } catch (e) { next(e); }
});

// Bulk operations
router.post('/bulk-complete', requireTaskAdmin, async (req: AuthRequest, res: Response, next) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) throw new AppError('ids vazio', 400);
    const result = await prisma.task.updateMany({
      where: { id: { in: ids }, assignedTo: { workspaceId: req.user!.workspaceId } },
      data: { status: 'COMPLETED', completedAt: new Date() },
    });
    res.json({ updated: result.count });
  } catch (e) { next(e); }
});

router.post('/bulk-delete', requireTaskAdmin, async (req: AuthRequest, res: Response, next) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) throw new AppError('ids vazio', 400);
    const result = await prisma.task.deleteMany({
      where: { id: { in: ids }, assignedTo: { workspaceId: req.user!.workspaceId } },
    });
    res.json({ deleted: result.count });
  } catch (e) { next(e); }
});

router.post('/bulk-assign', requireTaskAdmin, async (req: AuthRequest, res: Response, next) => {
  try {
    const { ids, assignedToId } = req.body;
    if (!Array.isArray(ids) || ids.length === 0 || !assignedToId) throw new AppError('ids e assignedToId obrigatórios', 400);

    // Buscar antes de actualizar: precisamos do contactId de cada tarefa
    // aberta para propagar o novo responsável a Contacto/Conversa/Lead.
    const affected = await prisma.task.findMany({
      where: {
        id: { in: ids }, assignedTo: { workspaceId: req.user!.workspaceId },
        parentTaskId: null, status: { in: ['PENDING', 'IN_PROGRESS'] }, contactId: { not: null },
      },
      select: { contactId: true },
    });

    const result = await prisma.task.updateMany({
      where: { id: { in: ids }, assignedTo: { workspaceId: req.user!.workspaceId } },
      data: { assignedToId },
    });

    const uniqueContactIds = [...new Set(affected.map((t) => t.contactId!))];
    await Promise.all(
      uniqueContactIds.map((cid) => propagateAssignee(req.user!.workspaceId, cid, assignedToId, 'task').catch(() => {})),
    );

    res.json({ updated: result.count });
  } catch (e) { next(e); }
});

// Tags
router.post('/:id/tags', requireTaskAdmin, async (req: AuthRequest, res: Response, next) => {
  try {
    const { tagId } = req.body;
    if (!tagId) throw new AppError('tagId obrigatório', 400);
    await prisma.tagOnTask.create({ data: { taskId: req.params.id, tagId } }).catch(() => {});
    const task = await prisma.task.findUnique({ where: { id: req.params.id }, include: taskInclude });
    res.json(task);
  } catch (e) { next(e); }
});

router.delete('/:id/tags/:tagId', requireTaskAdmin, async (req: AuthRequest, res: Response, next) => {
  try {
    await prisma.tagOnTask.deleteMany({ where: { taskId: req.params.id, tagId: req.params.tagId } });
    res.json({ message: 'Tag removida' });
  } catch (e) { next(e); }
});

// POST /api/tasks/bulk-import - importar lista de tarefas (ex: exportadas do Kommo)
// Aceita um array `tasks` com campos flexíveis. Faz match de lead/contact por nome,
// mapeia tipo/status/prioridade (PT e EN do Kommo), e usa o utilizador autenticado
// como assignedTo por defeito quando não há match.
router.post('/bulk-import', async (req: AuthRequest, res: Response, next) => {
  try {
    const { tasks } = req.body;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new AppError('Lista de tarefas vazia', 400);
    }
    const workspaceId = req.user!.workspaceId;
    const fallbackUserId = req.user!.id;

    // Caches para reduzir consultas
    const usersByName = new Map<string, string>();
    const users = await prisma.user.findMany({ where: { workspaceId }, select: { id: true, name: true, email: true } });
    users.forEach((u) => {
      usersByName.set(u.name.toLowerCase(), u.id);
      if (u.email) usersByName.set(u.email.toLowerCase(), u.id);
    });

    const norm = (v: any) => (v === undefined || v === null) ? '' : String(v).trim();
    const mapType = (raw: string): any => {
      const v = raw.toLowerCase();
      if (/chamada|call|liga[cç][aã]o|phone/.test(v)) return 'CALL';
      if (/email|e-mail|mail/.test(v)) return 'EMAIL';
      if (/reuni[aã]o|meet|encontro/.test(v)) return 'MEETING';
      if (/follow|seguimento/.test(v)) return 'FOLLOW_UP';
      if (/demo|apresenta/.test(v)) return 'DEMO';
      return 'OTHER';
    };
    const mapStatus = (raw: string): any => {
      const v = raw.toLowerCase();
      if (/conclu[ií]da|complet|done|fechad|finaliz/.test(v)) return 'COMPLETED';
      if (/cancel/.test(v)) return 'CANCELLED';
      if (/progress|andamento|a fazer|in[_ ]?progress/.test(v)) return 'IN_PROGRESS';
      return 'PENDING';
    };
    const mapPriority = (raw: string): any => {
      const v = raw.toLowerCase();
      if (/urgent/.test(v)) return 'URGENT';
      if (/alta|high/.test(v)) return 'HIGH';
      if (/baixa|low/.test(v)) return 'LOW';
      return 'MEDIUM';
    };
    const parseDate = (raw: string): Date | null => {
      if (!raw) return null;
      const s = norm(raw);
      // ISO directo
      let d = new Date(s);
      if (!isNaN(d.getTime())) return d;
      // DD/MM/YYYY [HH:MM]
      const m = s.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:[ T](\d{1,2}):(\d{2}))?/);
      if (m) {
        const [, dd, mm, yyyy, hh, mi] = m;
        const year = yyyy.length === 2 ? 2000 + Number(yyyy) : Number(yyyy);
        d = new Date(year, Number(mm) - 1, Number(dd), Number(hh || 9), Number(mi || 0));
        if (!isNaN(d.getTime())) return d;
      }
      return null;
    };

    let created = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const t of tasks) {
      try {
        const title = norm(t.title || t.text || t.Tarefa || t.descrição || t.Descrição || t.subject);
        if (!title) { skipped++; continue; }

        // Match de responsável
        const respRaw = norm(t.responsibleUser || t.responsible || t.Responsável || t.responsável || t.assignedTo);
        const assignedToId = (respRaw && usersByName.get(respRaw.toLowerCase())) || fallbackUserId;

        // Match de contacto (prioridade): 1) telefone exacto > 2) nome exacto > 3) nome parcial
        let contactId: string | null = null;
        const contactRaw = norm(t.contact || t.Contacto || t.contactName);
        const phoneRaw = norm(t.contactPhone || t.phone || t.Telefone).replace(/\D/g, '');

        // 1) Telefone (mantém o nome do CRM mesmo se diferente do nome importado)
        if (phoneRaw && phoneRaw.length >= 7) {
          const c = await prisma.contact.findFirst({ where: { workspaceId, OR: [{ whatsapp: phoneRaw }, { phone: { contains: phoneRaw } }] } });
          if (c) contactId = c.id;
        }

        // 2) Nome exacto (case-insensitive) em firstName, lastName ou firstName+lastName
        if (!contactId && contactRaw) {
          const all = await prisma.contact.findMany({
            where: { workspaceId },
            select: { id: true, firstName: true, lastName: true },
          });
          const target = contactRaw.toLowerCase();
          let match = all.find((c) => {
            const full = `${c.firstName || ''} ${c.lastName || ''}`.trim().toLowerCase();
            return full === target || (c.firstName || '').toLowerCase() === target;
          });
          // 3) Match parcial: target contém o firstName ou o firstName contém target
          if (!match) {
            match = all.find((c) => {
              const fn = (c.firstName || '').toLowerCase();
              if (!fn || fn.length < 3) return false;
              return target.includes(fn) || fn.includes(target);
            });
          }
          if (match) contactId = match.id;
        }

        // Match de lead por título
        let leadId: string | null = null;
        const leadRaw = norm(t.lead || t.Lead || t.leadTitle || t.deal);
        if (leadRaw) {
          const l = await prisma.lead.findFirst({ where: { workspaceId, title: { equals: leadRaw, mode: 'insensitive' } } });
          if (l) leadId = l.id;
        }
        // Se há contacto e nenhum lead explícito, tentar lead aberto desse contacto
        if (!leadId && contactId) {
          const l = await prisma.lead.findFirst({ where: { workspaceId, contactId, status: 'OPEN' } });
          if (l) leadId = l.id;
        }

        const description = norm(t.description || t.notes || t.Notas) || null;
        const taskType = mapType(norm(t.type || t.Tipo));
        const status = mapStatus(norm(t.status || t.Estado));
        const priority = mapPriority(norm(t.priority || t.Prioridade));
        const dueAt = parseDate(norm(t.dueAt || t.dueDate || t.completeTill || t['Complete till'] || t.deadline || t.data || t.Data));
        const completedAt = status === 'COMPLETED' ? parseDate(norm(t.completedAt || t.completed_at)) || new Date() : null;

        // Regra: 1 tarefa aberta por contacto. Se o import tenta criar uma
        // tarefa aberta (PENDING/IN_PROGRESS) e ja existe outra, saltar.
        if (contactId && (status === 'PENDING' || status === 'IN_PROGRESS')) {
          const conflict = await findOpenTaskForContact(contactId);
          if (conflict) { skipped++; continue; }
        }

        await prisma.task.create({
          data: {
            title,
            description,
            type: taskType,
            status,
            priority,
            dueAt,
            completedAt,
            assignedToId,
            leadId,
            contactId,
          },
        });
        created++;
      } catch (e: any) {
        skipped++;
        if (errors.length < 5) errors.push(`Linha ${created + skipped}: ${e.message}`);
      }
    }
    res.status(201).json({ created, skipped, total: tasks.length, errors });
  } catch (e) { next(e); }
});

export default router;
