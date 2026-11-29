// Premio Super Nerd por mensagem (guia v38, Fluxo 5).
//
// Quem nao tem dinheiro e aceita partilhar recebe um codigo de convite (ZN001,
// ZN002...) e uma mensagem pronta com um link do WhatsApp. Os colegas escrevem-
// nos por esse link ("Ola! Vim da parte de [NOME]. (Codigo de convite: ZN001)").
//
// Um colega so e valido depois de dar o nome, a universidade e o curso.
//   7 dias:  5 validos
//   14 dias: 10 validos, e pelo menos 3 chegaram aos pacotes (receberam o PDF)
//   30 dias: 15 validos, e pelo menos 1 aderiu a um pacote
// Os dias sao o total e contam desde a activacao do 1.o premio. Contactos que
// ja estavam no CRM antes do codigo nao contam. A equipa activa o acesso na
// plataforma e confirma na pagina Convites; o Klaru envia a mensagem do premio.

import prisma from '../prisma';
import type { LeizProState } from './engine';

// Marcas que a decisao (sincrona) deixa no texto; o gerador troca-as pelo
// codigo e pelo link verdadeiros antes de gravar a sugestao.
export const CODE_MARK = '⟦CODIGO⟧';
export const LINK_MARK = '⟦LINK⟧';

export const LEVELS = [
  { days: 7, valid: 5, packages: 0, paid: 0 },
  { days: 14, valid: 10, packages: 3, paid: 0 },
  { days: 30, valid: 15, packages: 0, paid: 1 },
] as const;

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// ---- Mensagem do colega ---------------------------------------------------------
export function parseReferral(text: string): { code: string | null; claims: boolean } {
  const t = fold(text);
  const m = t.match(/\bzn\s*-?\s*(\d{1,4})\b/);
  const code = m ? `ZN${m[1].padStart(3, '0')}` : null;
  const claims = !!code || /\b(vim da parte d|da parte d[eoa]|codigo de convite|me (mandou|mandaram|indicou|indicaram|enviou) (esta |essa |a )?(mensagem|link|o link|numero|o numero|contacto|o contacto)?|fui indicad)/.test(t);
  return { code, claims };
}

// Tira "Vim da parte de Ana." e "(Codigo de convite: ZN001)" do texto que a Leiz
// le: o nome do dono do codigo nao e o nome do colega.
export function stripReferral(text: string): string {
  const out = text
    .replace(/\(?\s*c[oó]digo\s+de\s+convite\s*:?\s*ZN\s*-?\s*\d+\s*\)?\.?/gi, ' ')
    .replace(/\bvim\s+da\s+parte\s+d[eoa]\s+[^.!?()\n]*[.!]?/gi, ' ')
    .replace(/\bZN\s*-?\s*\d{1,4}\b/gi, ' ')
    .replace(/[ \t]+/g, ' ').trim();
  return /[a-z]{2,}/i.test(out) ? out : 'Olá';
}

// ---- Codigo e link ----------------------------------------------------------------
async function zonaNerdNumber(workspaceId: string): Promise<string | null> {
  try {
    const { cloudPrimary } = await import('../metaCloud');
    const c = await (cloudPrimary as any)(workspaceId);
    const n = String(c?.phoneId || '').replace(/\D/g, '');
    if (n.length >= 9) return n.startsWith('258') || n.length > 9 ? n : `258${n}`;
  } catch { /* sem API oficial */ }
  const env = String(process.env.LEIZPRO_ZN_NUMBER || '').replace(/\D/g, '');
  return env ? (env.length === 9 ? `258${env}` : env) : null;
}

export function inviteLinkFor(number: string, name: string, code: string): string {
  return `https://wa.me/${number}?text=${encodeURIComponent(`Olá! Vim da parte de ${name}. (Código de convite: ${code})`)}`;
}

function shortName(name: string | null | undefined): string {
  return String(name || '').trim().split(/\s+/).slice(0, 2).join(' ');
}

// Codigo do estudante (um por estudante; nunca se repete nem se reaproveita).
export async function ensureCode(workspaceId: string, contactId: string, st: LeizProState): Promise<{ code: string; link: string }> {
  const number = await zonaNerdNumber(workspaceId);
  if (!number) throw new Error('sem número oficial da Zona Nerd para o link');
  let row = await prisma.referralCode.findUnique({ where: { workspaceId_ownerContactId: { workspaceId, ownerContactId: contactId } } });
  if (!row) {
    const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { firstName: true, lastName: true, whatsapp: true, phone: true } });
    const name = shortName(st.name) || shortName([contact?.firstName, contact?.lastName].filter(Boolean).join(' '));
    const { examSubjectsFor } = await import('./engine');
    const subjects = examSubjectsFor(st).slice(0, 2);
    for (let i = 0; i < 5 && !row; i++) {
      const last = await prisma.referralCode.findFirst({ where: { workspaceId }, orderBy: { seq: 'desc' }, select: { seq: true } });
      const seq = (last?.seq || 0) + 1;
      try {
        row = await prisma.referralCode.create({
          data: {
            workspaceId, seq, code: `ZN${String(seq).padStart(3, '0')}`, ownerContactId: contactId,
            ownerName: name || null, ownerPhone: contact?.whatsapp || contact?.phone || null, subjects: subjects as any,
          },
        });
      } catch (e: any) {
        if (e?.code !== 'P2002') throw e;
        // Outro pedido gerou ao mesmo tempo: se foi para este estudante, usa esse.
        row = await prisma.referralCode.findUnique({ where: { workspaceId_ownerContactId: { workspaceId, ownerContactId: contactId } } });
      }
    }
    if (!row) throw new Error('não consegui gerar o código de convite');
  }
  return { code: row.code, link: inviteLinkFor(number, row.ownerName || 'um colega', row.code) };
}

// Troca as marcas pelo codigo e pelo link do estudante.
export async function fillReferralMarks(workspaceId: string, contactId: string, parts: string[], st: LeizProState): Promise<{ parts: string[]; code: string } | null> {
  if (!parts.some((p) => p.includes(CODE_MARK) || p.includes(LINK_MARK))) return null;
  const { code, link } = await ensureCode(workspaceId, contactId, st);
  return { parts: parts.map((p) => p.split(CODE_MARK).join(code).split(LINK_MARK).join(link)), code };
}

// ---- Colega que chega com codigo ----------------------------------------------------
// Devolve o texto que a Leiz deve ler e se deve perguntar quem mandou a mensagem.
export async function handleInboundReferral(workspaceId: string, contactId: string, text: string): Promise<{ text: string; askWho: boolean; code: string | null }> {
  const { code, claims } = parseReferral(text);
  if (!claims) return { text, askWho: false, code: null };
  const cleaned = stripReferral(text);
  const linked = await prisma.referralLead.findUnique({ where: { workspaceId_contactId: { workspaceId, contactId } } });
  if (linked) return { text: cleaned, askWho: false, code: null };
  const row = code ? await prisma.referralCode.findUnique({ where: { workspaceId_code: { workspaceId, code } } }) : null;
  if (!row) return { text: cleaned, askWho: true, code: null };
  if (row.ownerContactId === contactId) return { text: cleaned, askWho: false, code: null };
  // Ja estava no CRM antes de o codigo existir: nao conta.
  const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { createdAt: true } });
  const firstMsg = await prisma.message.findFirst({ where: { contactId, isInternal: false }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
  const since = new Date(Math.min(contact?.createdAt.getTime() ?? Date.now(), firstMsg?.createdAt.getTime() ?? Date.now()));
  if (since.getTime() < row.createdAt.getTime() - 60_000) {
    await internalNote(contactId, `Escreveu com o código ${row.code} (${row.ownerName || 'sem nome'}), mas já estava no CRM antes: não conta para o prémio.`);
    return { text: cleaned, askWho: false, code: row.code };
  }
  try {
    await prisma.referralLead.create({ data: { workspaceId, codeId: row.id, contactId } });
  } catch (e: any) {
    if (e?.code !== 'P2002') throw e;
  }
  await tagContact(workspaceId, contactId, `Indicado por ${row.code}`);
  await internalNote(contactId, `Indicado por ${row.code} (${row.ownerName || 'sem nome'}). Conta para o prémio quando disser o nome, a universidade e o curso.`);
  return { text: cleaned, askWho: false, code: row.code };
}

async function internalNote(contactId: string, content: string) {
  try {
    await prisma.message.create({ data: { contactId, content, channel: 'WHATSAPP', type: 'TEXT', direction: 'OUTBOUND', status: 'SENT', isInternal: true } as any });
  } catch (e: any) { console.error('[referral] nota interna falhou:', e?.message || e); }
}

async function tagContact(workspaceId: string, contactId: string, name: string) {
  try {
    let tag = await prisma.tag.findFirst({ where: { workspaceId, name } });
    if (!tag) tag = await prisma.tag.create({ data: { workspaceId, name, color: '#8B5CF6' } });
    await prisma.tagOnContact.upsert({
      where: { contactId_tagId: { contactId, tagId: tag.id } }, create: { contactId, tagId: tag.id }, update: {},
    });
  } catch (e: any) { console.error('[referral] etiqueta falhou:', e?.message || e); }
}

// ---- Progresso do colega (chamado a cada mudanca de estado da Leiz) -------------------
const PACKAGE_STEPS = ['pdf_sent', 'sn_choice', 'sn_activate', 'paying', 'active'];

export async function syncReferral(workspaceId: string, contactId: string, st: LeizProState): Promise<void> {
  try {
    const lead = await prisma.referralLead.findUnique({ where: { workspaceId_contactId: { workspaceId, contactId } } });
    if (!lead) return;
    const now = new Date();
    const data: Record<string, Date> = {};
    if (!lead.validAt && st.name && st.university && st.course) data.validAt = now;
    if (!lead.packagesAt && (PACKAGE_STEPS.includes(st.step) || (st.regua && st.step === 'pdf_sent'))) data.packagesAt = now;
    if (!lead.paidAt && (st.step === 'active' || !!st.access)) data.paidAt = now;
    if (!Object.keys(data).length) return;
    await prisma.referralLead.update({ where: { id: lead.id }, data });
    await evaluateCode(lead.codeId);
  } catch (e: any) {
    console.error('[referral] sync falhou:', e?.message || e);
  }
}

export type CodeProgress = { valid: number; packages: number; paid: number; total: number };

export async function progressOf(codeId: string): Promise<CodeProgress> {
  const leads = await prisma.referralLead.findMany({ where: { codeId }, select: { validAt: true, packagesAt: true, paidAt: true } });
  const valid = leads.filter((l) => l.validAt);
  return {
    total: leads.length,
    valid: valid.length,
    packages: valid.filter((l) => l.packagesAt).length,
    paid: valid.filter((l) => l.paidAt).length,
  };
}

// Nivel ganho (0, 7, 14, 30) e o que falta para o proximo.
// `base`: premio ja activado pela equipa (o proximo parte dai, mesmo que tenha
// sido dado antes das regras do v38, como o ZN001).
export function earnedLevel(p: CodeProgress, base = 0): { days: number; waiting: '14w' | '30w' | null; next: string } {
  let earned = 0;
  for (const l of LEVELS) {
    if (p.valid >= l.valid && p.packages >= l.packages && p.paid >= l.paid) earned = l.days;
    else break;
  }
  const days = Math.max(earned, base);
  let waiting: '14w' | '30w' | null = null;
  if (days === 7 && p.valid >= 10) waiting = '14w';
  if (days === 14 && p.valid >= 15) waiting = '30w';
  const f = (n: number, what: string) => `${n === 1 ? 'falta' : 'faltam'} ${n} ${n === 1 ? 'colega' : 'colegas'}${what}`;
  let next = '';
  if (days === 0) next = f(5 - p.valid, ' para os 7 dias');
  else if (days === 7) next = p.valid < 10 ? f(10 - p.valid, ' para os 14 dias') : f(3 - p.packages, ' chegar aos pacotes para os 14 dias');
  else if (days === 14) next = p.valid < 15 ? f(15 - p.valid, ' para os 30 dias') : 'falta 1 colega aderir a um pacote para os 30 dias';
  else next = 'prémio máximo';
  return { days: earned, waiting, next };
}

// Avisa a equipa quando um codigo chega a um nivel (ou fica a espera da etapa).
export async function evaluateCode(codeId: string): Promise<void> {
  const row = await prisma.referralCode.findUnique({ where: { id: codeId } });
  if (!row) return;
  const p = await progressOf(codeId);
  const { days, waiting } = earnedLevel(p, row.level);
  const notified = new Set<string>(Array.isArray(row.notified) ? (row.notified as string[]) : []);
  const events: string[] = [];
  for (const l of LEVELS) if (days >= l.days && l.days > row.level && !notified.has(String(l.days))) events.push(String(l.days));
  if (waiting && !notified.has(waiting)) events.push(waiting);
  if (!events.length) return;
  await prisma.referralCode.update({ where: { id: codeId }, data: { notified: [...notified, ...events] as any } });
  const subjects = (Array.isArray(row.subjects) ? (row.subjects as string[]) : []).join(' e ') || 'as 2 disciplinas que escolher';
  const who = `${row.code} · ${row.ownerName || 'sem nome'}`;
  const lines = events.map((ev) => ev === '14w'
    ? `${who}: já tem ${p.valid} colegas válidos, mas só ${p.packages} chegaram aos pacotes (faltam ${3 - p.packages} para os 14 dias).`
    : ev === '30w'
      ? `${who}: já tem ${p.valid} colegas válidos, mas nenhum aderiu a um pacote (falta 1 para os 30 dias).`
      : `${who}: chegou a ${p.valid} colegas válidos. Activa ${ev} dias de acesso completo a ${subjects} na plataforma e confirma no Klaru em Leizy > Convites (o Klaru envia a mensagem do prémio).`);
  await alertTeam(row.workspaceId, row.ownerContactId, '🎁 Prémio Super Nerd', lines.join('\n'));
}

async function alertTeam(workspaceId: string, contactId: string, title: string, body: string) {
  const recipients = await prisma.user.findMany({
    where: { workspaceId, role: { in: ['OWNER', 'ADMIN', 'MANAGER'] }, isActive: true }, select: { id: true },
  });
  if (recipients.length) {
    await prisma.notification.createMany({
      data: recipients.map((r) => ({ userId: r.id, title, body, type: 'leizpro_referral', link: '/sales-agent' })),
    });
  }
  try {
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
    const phone = (ws as any)?.aiHandoffContactPhone?.trim();
    if (ws && phone) {
      const { sendWhatsAppToDestination } = await import('../dailyTaskDigest');
      await sendWhatsAppToDestination(ws, phone, `*${title}*\n${body}`);
    }
  } catch (e: any) {
    console.error('[referral] aviso por WhatsApp falhou:', e?.message || e);
  }
  void contactId;
}

// ---- Registo de um codigo ja enviado a mao ---------------------------------------------
// Para codigos que a equipa mandou antes do sistema existir (29/11: Ester, ZN001).
// Os colegas indicados contam mesmo que tenham chegado antes do registo.
export async function registerExisting(workspaceId: string, o: {
  ownerContactId: string; code: string; level: number; activatedAt: Date | null; colleagues: string[];
}): Promise<{ code: string; linked: string[]; skipped: string[] }> {
  const m = o.code.toUpperCase().match(/^ZN(\d{3,})$/);
  if (!m) throw new Error('código inválido (ZN001, ZN002...)');
  const { loadState } = await import('./engine');
  const st = await loadState(workspaceId, o.ownerContactId);
  const contact = await prisma.contact.findUnique({ where: { id: o.ownerContactId }, select: { firstName: true, lastName: true, whatsapp: true, phone: true } });
  if (!contact) throw new Error('estudante não encontrado');
  const { examSubjectsFor } = await import('./engine');
  const notified = LEVELS.filter((l) => l.days <= o.level).map((l) => String(l.days));
  const row = await prisma.referralCode.create({
    data: {
      workspaceId, seq: Number(m[1]), code: `ZN${m[1]}`, ownerContactId: o.ownerContactId,
      ownerName: shortName(st.name) || shortName([contact.firstName, contact.lastName].filter(Boolean).join(' ')) || null,
      ownerPhone: contact.whatsapp || contact.phone || null, subjects: examSubjectsFor(st).slice(0, 2) as any,
      level: o.level, activatedAt: o.activatedAt, notified: notified as any,
    },
  });
  const linked: string[] = []; const skipped: string[] = [];
  for (const cid of o.colleagues) {
    if (cid === o.ownerContactId) { skipped.push(cid); continue; }
    try {
      await prisma.referralLead.create({ data: { workspaceId, codeId: row.id, contactId: cid } });
    } catch (e: any) {
      if (e?.code === 'P2002') { skipped.push(cid); continue; }
      throw e;
    }
    linked.push(cid);
    await tagContact(workspaceId, cid, `Indicado por ${row.code}`);
    await syncReferral(workspaceId, cid, await loadState(workspaceId, cid));
  }
  await evaluateCode(row.id);
  return { code: row.code, linked, skipped };
}

// ---- Pagina Convites ------------------------------------------------------------------
export async function listReferrals(workspaceId: string) {
  const rows = await prisma.referralCode.findMany({ where: { workspaceId }, orderBy: { seq: 'desc' } });
  const out = [];
  for (const r of rows) {
    const p = await progressOf(r.id);
    const e = earnedLevel(p, r.level);
    const endAt = r.activatedAt && r.level ? new Date(r.activatedAt.getTime() + r.level * 86_400_000) : null;
    out.push({
      id: r.id, code: r.code, name: r.ownerName, phone: r.ownerPhone, contactId: r.ownerContactId,
      subjects: Array.isArray(r.subjects) ? r.subjects : [], createdAt: r.createdAt,
      ...p, earned: e.days, waiting: e.waiting, next: e.next, level: r.level, activatedAt: r.activatedAt, endAt,
    });
  }
  return out;
}

export async function referralLeadsOf(workspaceId: string, codeId: string) {
  const leads = await prisma.referralLead.findMany({ where: { workspaceId, codeId }, orderBy: { createdAt: 'asc' } });
  const contacts = await prisma.contact.findMany({
    where: { id: { in: leads.map((l) => l.contactId) } }, select: { id: true, firstName: true, lastName: true },
  });
  const byId = new Map(contacts.map((c) => [c.id, [c.firstName, c.lastName].filter(Boolean).join(' ')]));
  return leads.map((l) => ({ contactId: l.contactId, name: byId.get(l.contactId) || '', createdAt: l.createdAt, validAt: l.validAt, packagesAt: l.packagesAt, paidAt: l.paidAt }));
}
