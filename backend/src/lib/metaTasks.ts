import prisma from './prisma';
import { isMetaName } from './financeCommon';

// Tipos de tarefa do M.E.T.A. A entrega fica a vermelho para se notar.
export const META_TASK_TYPES = [
  { value: 'DELIVERY', label: 'Entrega', color: '#DC2626' },
  { value: 'MEETING', label: 'Reunião', color: '#10B981' },
  { value: 'ONBOARDING', label: 'Onboarding', color: '#8B5CF6' },
  { value: 'FOLLOW_UP', label: 'Seguimento / follow-up', color: '#F59E0B' },
  { value: 'SESSION', label: 'Sessão', color: '#2563EB' },
];

export async function isMetaWorkspace(workspaceId: string): Promise<boolean> {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true } });
  return isMetaName(ws?.name);
}

// Tipo da tarefa "Vou enviar": Entrega quando o espaco tem esse tipo.
export async function deliveryTaskType(workspaceId: string): Promise<string> {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { taskTypes: true } });
  const types = Array.isArray(ws?.taskTypes) ? (ws!.taskTypes as any[]) : [];
  return types.some((t) => t?.value === 'DELIVERY') ? 'DELIVERY' : 'OTHER';
}

// Hora de Maputo (UTC+2, sem hora de verao) -> instante.
const maputoAt = (day: string, hour: number) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hour - 2, 0, 0));
};

// Cada pessoa da sessao (participantes e o responsavel pelo estudante) tem uma tarefa "Sessão" a essa hora.
// Sai quem deixou de fazer parte; a sessao marcada como feita/nao feita fecha as tarefas.
// Sem contacto na tarefa: a regra "uma tarefa aberta por contacto" e para as entregas, nao para as sessoes.
export async function syncSessionTasks(sessionId: string, io?: any) {
  const s = await prisma.defenseSession.findUnique({
    where: { id: sessionId },
    include: { participants: { select: { userId: true } }, associate: { select: { userId: true } }, student: { select: { code: true, name: true } } },
  });
  if (!s) return;
  const members = new Set<string>(s.participants.map((p) => p.userId));
  if (s.associate?.userId) members.add(s.associate.userId);
  const users = await prisma.user.findMany({ where: { id: { in: [...members] }, workspaceId: s.workspaceId }, select: { id: true } });
  const valid = new Set(users.map((u) => u.id));
  const title = `Sessão: ${s.number ? `S${s.number} · ` : ''}${s.title}`;
  const h = (n: number) => `${String(n).padStart(2, '0')}:00`;
  const description = `Sessão de preparação para a defesa${s.student ? ` de ${s.student.code} · ${s.student.name}` : ''}, ${s.day.split('-').reverse().join('/')} das ${h(s.hour)} às ${h(s.hour + 1)}.`;
  const dueAt = maputoAt(s.day, s.hour);
  const status = s.status === 'done' ? 'COMPLETED' : s.status === 'not_done' ? 'CANCELLED' : null;
  const existing = await prisma.task.findMany({ where: { defenseSessionId: s.id }, select: { id: true, assignedToId: true, title: true, dueAt: true, status: true, description: true } });
  let changed = false;
  for (const t of existing) {
    if (!valid.has(t.assignedToId)) { await prisma.task.delete({ where: { id: t.id } }).catch(() => {}); changed = true; continue; }
    const data: any = {};
    if (t.title !== title) data.title = title;
    if (t.description !== description) data.description = description;
    if (t.dueAt?.getTime() !== dueAt.getTime()) data.dueAt = dueAt;
    if (status && t.status !== status) Object.assign(data, { status, completedAt: status === 'COMPLETED' ? (s.statusAt || new Date()) : null });
    if (Object.keys(data).length) { await prisma.task.update({ where: { id: t.id }, data }); changed = true; }
  }
  const have = new Set(existing.map((t) => t.assignedToId));
  for (const userId of valid) {
    if (have.has(userId)) continue;
    await prisma.task.create({
      data: {
        title, description, type: 'SESSION', status: status || 'PENDING', priority: 'MEDIUM', dueAt,
        completedAt: status === 'COMPLETED' ? new Date() : null, assignedToId: userId, defenseSessionId: s.id,
      },
    });
    changed = true;
  }
  if (changed && io) io.to(`workspace:${s.workspaceId}`).emit('task:changed', {});
}

// Uma so vez por espaco M.E.T.A: os tipos de tarefa passam a ser os 5 acima, as tarefas "Vou enviar" abertas
// passam a Entrega e as sessoes que ainda vao acontecer ganham as suas tarefas.
export async function migrateMetaTasks() {
  const all = await prisma.workspace.findMany({ select: { id: true, name: true } });
  for (const ws of all.filter((w) => isMetaName(w.name))) {
    const fs = await prisma.financeSettings.findUnique({ where: { workspaceId: ws.id }, select: { taskTypesV2Done: true } });
    if (fs?.taskTypesV2Done) continue;
    await prisma.workspace.update({ where: { id: ws.id }, data: { taskTypes: META_TASK_TYPES as any } });
    const moved = await prisma.task.updateMany({
      where: { assignedTo: { workspaceId: ws.id }, type: 'OTHER', title: { startsWith: 'Enviar' } },
      data: { type: 'DELIVERY' },
    });
    const today = new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
    const sessions = await prisma.defenseSession.findMany({ where: { workspaceId: ws.id, day: { gte: today } }, select: { id: true } });
    for (const s of sessions) await syncSessionTasks(s.id);
    await prisma.financeSettings.upsert({ where: { workspaceId: ws.id }, create: { workspaceId: ws.id, taskTypesV2Done: true }, update: { taskTypesV2Done: true } });
    console.log(`[tarefas] ${ws.name}: tipos novos, ${moved.count} tarefas de envio passaram a Entrega, ${sessions.length} sessões com tarefas`);
  }
}
