// Quem fica com uma tarefa nova de um contacto (11/12: os envios da Lucilia e do
// Dr. para estudantes do Alberto, Dilauro e Shirley punham o seguimento nas
// tarefas de quem enviou, nao do responsavel do estudante).
//
// Ordem: responsavel do contacto -> associado do estudante (Financas) -> quem criou.

import prisma from './prisma';

export async function taskOwnerFor(workspaceId: string, contactId: string | null | undefined, fallbackUserId: string): Promise<string> {
  if (!contactId) return fallbackUserId;
  try {
    const contact = await prisma.contact.findFirst({ where: { id: contactId, workspaceId }, select: { assignedToId: true } });
    const ids: string[] = [];
    if (contact?.assignedToId) ids.push(contact.assignedToId);
    const student = await prisma.financeStudent.findFirst({
      where: { workspaceId, contactId, associateId: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { associate: { select: { userId: true } } },
    });
    if (student?.associate?.userId) ids.push(student.associate.userId);
    for (const id of ids) {
      const u = await prisma.user.findFirst({ where: { id, workspaceId, isActive: true }, select: { id: true } });
      if (u) return u.id;
    }
  } catch (e: any) {
    console.error('[taskOwner] falhou para', contactId, e?.message || e);
  }
  return fallbackUserId;
}

// Arranque: tarefas abertas de um contacto que ficaram com quem as criou (envio,
// aviso ou tarefa nova sem responsavel escolhido) passam para o responsavel do
// contacto. Nao mexe em subtarefas nem nas tarefas das sessoes de defesa.
export async function fixOpenTaskOwners(): Promise<void> {
  try {
    const n = await prisma.$executeRaw`
      UPDATE "tasks" t
      SET "assignedToId" = c."assignedToId", "updatedAt" = NOW()
      FROM "contacts" c, "users" u
      WHERE t."contactId" = c."id"
        AND u."id" = c."assignedToId"
        AND u."workspaceId" = c."workspaceId"
        AND u."isActive" = true
        AND t."assignedToId" <> c."assignedToId"
        AND t."parentTaskId" IS NULL
        AND t."defenseSessionId" IS NULL
        AND t."status" IN ('PENDING', 'IN_PROGRESS')`;
    if (n > 0) console.log(`[taskOwner] ${n} tarefa(s) aberta(s) devolvida(s) ao responsavel do contacto`);
  } catch (e: any) {
    console.error('[taskOwner] correccao das tarefas falhou:', e?.message || e);
  }
}
