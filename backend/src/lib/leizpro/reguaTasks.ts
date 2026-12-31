// Tarefas da regua de follow-up (Agenda > Tarefas).
//
// Quando a regua arranca, cria uma tarefa de Seguimento para cada contacto
// (dia combinado, +3 dias, despedida aos 9 dias), com a data e a hora. Quando a
// Sherone gera esse contacto, a tarefa fica concluida. Se a regua parar (o
// estudante respondeu, escolheu o pacote, passou a equipa...), as tarefas que
// faltam sao apagadas.

import prisma from '../prisma';
import type { LeizProState } from './engine';

const MARK = 'Régua Leiz Pro';
const DAYS = [0, 3, 9];
const TITLES = ['Régua 1/3: perguntar qual pacote', 'Régua 2/3: espaço para um "agora não"', 'Régua 3/3: despedida'];

// paused: a regua esta parada por agora (o estudante escreveu e espera resposta, a
// equipa escreveu por ultimo, ou a nossa ultima mensagem nao e dos pacotes): as
// tarefas por fazer saem e voltam a ser criadas se a regua retomar (01/12: 158
// tarefas atrasadas que ninguem ia fazer).
export async function syncReguaTasks(workspaceId: string, contactId: string, st: LeizProState, paused = false): Promise<void> {
  try {
    const existing = await prisma.task.findMany({
      where: { contactId, description: { contains: MARK } },
      select: { id: true, status: true, description: true },
    });
    const active = !paused && st.regua && st.step === 'pdf_sent' ? st.regua : null;

    // Regua parada: apagar as que faltam (as concluidas ficam no historico).
    if (!active) {
      const pending = existing.filter((t) => t.status !== 'COMPLETED').map((t) => t.id);
      if (pending.length) await prisma.task.deleteMany({ where: { id: { in: pending } } });
      return;
    }

    const tag = (n: number) => `[${MARK} ${active.startAt}#${n}]`;
    // Tarefas de outra regua (outro dia combinado) que ficaram por fazer: fora.
    const stale = existing.filter((t) => t.status !== 'COMPLETED' && !DAYS.some((_, n) => t.description?.includes(tag(n))));
    if (stale.length) await prisma.task.deleteMany({ where: { id: { in: stale.map((t) => t.id) } } });

    // So conta como feito o contacto que foi mesmo enviado ao estudante.
    const { reguaSentCount } = await import('./pipeline');
    // Tambem os contactos enviados a mao pela equipa (contados no estado ao devolver a Leiz).
    const sentCount = Math.max(await reguaSentCount(contactId, active.startAt), active.sent || 0);
    let assignee: string | null = null;
    let leadId: string | null = null;
    const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { firstName: true, lastName: true } });
    const name = [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || 'Estudante';

    for (let n = 0; n < DAYS.length; n++) {
      const t = existing.find((x) => x.description?.includes(tag(n)));
      const done = n < sentCount;
      if (t) {
        if (done && t.status !== 'COMPLETED') {
          await prisma.task.update({ where: { id: t.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
        }
        continue;
      }
      if (done) continue; // ja passou, sem tarefa: nao criar so para a fechar
      if (!assignee) {
        const lead = await prisma.lead.findFirst({ where: { workspaceId, contactId }, orderBy: { createdAt: 'desc' }, select: { id: true, assignedToId: true } });
        leadId = lead?.id || null;
        assignee = lead?.assignedToId || (await prisma.user.findFirst({
          where: { workspaceId, role: { in: ['OWNER', 'ADMIN'] } }, orderBy: { createdAt: 'asc' }, select: { id: true },
        }))?.id || null;
        if (!assignee) return;
      }
      const dueAt = new Date(new Date(active.startAt).getTime() + DAYS[n] * 86_400_000);
      await prisma.task.create({
        data: {
          title: `${TITLES[n]} · ${name}`,
          description: `A Sherone gera a mensagem a esta hora (em modo supervisionado fica no Inbox para aprovar). Se o estudante responder antes, a régua pára e esta tarefa desaparece.\n${tag(n)}`,
          type: 'FOLLOW_UP',
          status: 'PENDING',
          priority: n === 2 ? 'LOW' : 'MEDIUM',
          dueAt,
          contactId,
          leadId,
          assignedToId: assignee,
        },
      });
    }
  } catch (e: any) {
    console.error('[leizpro] tarefas da regua falharam para', contactId, e?.message || e);
  }
}

// Tarefa "Follow-up de pagamento": criada quando escolhe o pacote, concluida
// quando o follow-up e enviado, apagada se pagar/sair do passo de pagamento.
const PAY_MARK = 'Pagamento Leiz Pro';
export async function syncPayTask(workspaceId: string, contactId: string, st: LeizProState, paused = false): Promise<void> {
  try {
    const existing = await prisma.task.findMany({
      where: { contactId, description: { contains: PAY_MARK } },
      select: { id: true, status: true, description: true, createdAt: true },
    });
    const active = !paused && st.step === 'paying' && st.payFollow && !st.payFollow.skip ? st.payFollow : null;
    if (!active) {
      const pending = existing.filter((t) => t.status !== 'COMPLETED').map((t) => t.id);
      if (pending.length) await prisma.task.deleteMany({ where: { id: { in: pending } } });
      return;
    }
    const tag = `[${PAY_MARK} ${active.at}]`;
    // Outro dia de pagamento combinado: a tarefa do dia antigo sai (30/11 ficavam
    // duas abertas e o CRM nao deixava mexer em nenhuma).
    const stale = existing.filter((x) => x.status !== 'COMPLETED' && !x.description?.includes(tag)).map((x) => x.id);
    if (stale.length) await prisma.task.deleteMany({ where: { id: { in: stale } } });
    const t = existing.find((x) => x.description?.includes(tag));
    const { paySentAt } = await import('./pipeline');
    // Tambem conta a pergunta do pagamento feita a mao pela equipa depois da tarefa.
    const manual = t ? await prisma.message.findFirst({
      where: { contactId, direction: 'OUTBOUND', isInternal: false, createdAt: { gt: t.createdAt }, NOT: { status: 'FAILED' },
        OR: [{ content: { contains: 'pagamento', mode: 'insensitive' } }, { content: { contains: 'comprovativo', mode: 'insensitive' } }] },
      select: { id: true },
    }) : null;
    const sent = (await paySentAt(contactId)) || !!manual;
    // Reactivacao: o pagamento fica marcado como feito sem follow-up de pagamento
    // (a proxima mensagem e a Reactivacao), por isso nao ha tarefa de pagamento.
    const reactivation = active.sent && !sent;
    if (t) {
      if (sent && t.status !== 'COMPLETED') await prisma.task.update({ where: { id: t.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
      else if (reactivation && t.status !== 'COMPLETED') await prisma.task.delete({ where: { id: t.id } });
      return;
    }
    if (sent || reactivation) return;
    // 03/12: tarefa nova so se nao houve ja um follow-up de pagamento recente (a mao ou
    // fechado pela equipa). Antes, ao reler a conversa, recriava "Follow-up de pagamento"
    // com data antiga para quem tinha acabado de receber a pergunta (Keta, Samuel).
    const since = new Date(Date.now() - 2 * 86_400_000);
    const recentDone = existing.some((x) => x.status === 'COMPLETED' && x.createdAt >= since);
    // 07/12: tambem conta a pergunta do pagamento feita a mao depois do dia combinado,
    // ou ate 2 dias antes dele, mesmo ha mais de 2 dias (14 tarefas recriadas com a
    // data de 04-05/12 para quem tinha recebido a pergunta a 03/12).
    const agreed = new Date(new Date(active.at).getTime() - 2 * 86_400_000);
    const manualSince = agreed < since ? agreed : since;
    const recentManual = await prisma.message.findFirst({
      where: { contactId, direction: 'OUTBOUND', isInternal: false, createdAt: { gte: manualSince }, NOT: { status: 'FAILED' },
        OR: [{ content: { contains: 'pagamento', mode: 'insensitive' } }, { content: { contains: 'comprovativo', mode: 'insensitive' } }] },
      select: { id: true },
    });
    if (recentDone || recentManual) return;
    const lead = await prisma.lead.findFirst({ where: { workspaceId, contactId }, orderBy: { createdAt: 'desc' }, select: { id: true, assignedToId: true } });
    const assignee = lead?.assignedToId || (await prisma.user.findFirst({
      where: { workspaceId, role: { in: ['OWNER', 'ADMIN'] } }, orderBy: { createdAt: 'asc' }, select: { id: true },
    }))?.id;
    if (!assignee) return;
    const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { firstName: true, lastName: true } });
    const name = [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || 'Estudante';
    await prisma.task.create({
      data: {
        title: `Follow-up de pagamento · ${name}${st.pkg ? ` (${st.pkg})` : ''}`,
        description: `A Sherone pergunta se conseguiu pagar (em modo supervisionado fica no Inbox para aprovar). Se mandar o comprovativo antes, a tarefa desaparece.\n${tag}`,
        type: 'FOLLOW_UP', status: 'PENDING', priority: 'HIGH',
        dueAt: new Date(active.at), contactId, leadId: lead?.id || null, assignedToId: assignee,
      },
    });
  } catch (e: any) {
    console.error('[leizpro] tarefa de pagamento falhou para', contactId, e?.message || e);
  }
}

// Quando as tarefas de um contacto nao devem existir, porque o follow-up nao vai
// sair (28/12: 21 atrasadas que ninguem ia fazer).
export function tasksPaused(o: {
  lastInbound: boolean; lastText: string; handled: boolean; teamOn: boolean;
  lastOut: { type: string; createdAt: Date } | null; fitsPackage: boolean; fitsPay: boolean; fuStage: boolean; now?: Date;
}): { regua: boolean; pay: boolean } {
  // Uma pergunta do estudante pára sempre o follow-up, mesmo "tratada" (Guida: "??").
  const waiting = (o.lastInbound && (!o.handled || /\?/.test(o.lastText))) || o.teamOn;
  if (waiting || !o.lastOut) return { regua: true, pay: true };
  // Com follow-ups por etapa e sem mensagem nossa ha mais de 10 dias, so pode sair a
  // Reactivacao: a "Régua 3/3" ja nao acontece (Meldy, Sarima).
  const now = (o.now || new Date()).getTime();
  const etapaOver = o.fuStage && o.lastOut.createdAt.getTime() < now - 10 * 86_400_000;
  return { regua: etapaOver || (o.lastOut.type !== 'DOCUMENT' && !o.fitsPackage), pay: !o.fitsPay };
}

const OPEN_LEIZ_TASKS = {
  status: { not: 'COMPLETED' as const },
  OR: [{ description: { contains: `[${MARK} ` } }, { description: { contains: `[${PAY_MARK} ` } }],
};

// Leizy desligada nesta conversa (ou contacto sem follow-ups): as tarefas saem.
export async function clearLeizTasks(contactId: string): Promise<void> {
  await prisma.task.deleteMany({ where: { contactId, ...OPEN_LEIZ_TASKS } });
}

// Contactos que ja sairam dos 25 dias que o agendador revê: ninguem fecha as tarefas
// deles. So as atrasadas ha mais de 1 dia.
export async function clearOrphanLeizTasks(reviewedContactIds: string[], now = new Date()): Promise<number> {
  if (!reviewedContactIds.length) return 0;
  const r = await prisma.task.deleteMany({
    where: { contactId: { not: null, notIn: reviewedContactIds }, dueAt: { lt: new Date(now.getTime() - 86_400_000) }, ...OPEN_LEIZ_TASKS },
  });
  return r.count;
}
