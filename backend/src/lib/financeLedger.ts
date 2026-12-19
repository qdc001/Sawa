import prisma from './prisma';

// Pacotes do M.E.T.A. A parte final do valor de cada pacote e da preparacao para defesa:
// quando o estudante ja pagou (total - parte), cada metical seguinte conta para o associado de defesa.
export const PACKAGE_TIERS = ['Completo', 'Intermédio', 'Essencial'] as const;
export const DEFAULT_DEFENSE_SHARES: Record<string, number> = { Completo: 5000, 'Intermédio': 4000, Essencial: 3000 };

export function defenseShares(s: { defenseShares?: any }): Record<string, number> {
  const out = { ...DEFAULT_DEFENSE_SHARES };
  const saved = s.defenseShares && typeof s.defenseShares === 'object' ? s.defenseShares : {};
  for (const t of PACKAGE_TIERS) {
    const v = Number(saved[t]);
    if (Number.isFinite(v) && v >= 0) out[t] = v;
  }
  return out;
}

// null = sem pacote; undefined = valor que nao e nenhum pacote.
export function normalizeTier(v: any): string | null | undefined {
  if (v === null || v === undefined || v === '') return null;
  const k = String(v).normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();
  if (k.startsWith('complet')) return 'Completo';
  if (k.startsWith('intermedi')) return 'Intermédio';
  if (k.startsWith('essencial') || k.startsWith('escencial')) return 'Essencial';
  return undefined;
}

// Quanto de cada pagamento (por ordem) cai na parte final [total - parte, total].
// "start" = o que ja estava pago antes destes pagamentos (estudantes vindos da planilha).
export function splitDefense(total: number, share: number, amounts: number[], start = 0): number[] {
  const part = Math.max(0, Math.min(share, total));
  const from = total - part;
  let paid = start;
  return amounts.map((a) => {
    const start = paid;
    paid += a;
    return part > 0 ? round2(Math.max(0, Math.min(paid, total) - Math.max(start, from))) : 0;
  });
}

const round2 = (n: number) => Math.round(n * 100) / 100;

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0] | typeof prisma;

// Recalcula um estudante a partir dos lancamentos ligados a ele.
// Com saldo automatico: valor pago, parcelas, estado e a divisao da comissao (normal / defesa).
// Sem saldo automatico (dados antigos da planilha) so desfaz uma divisao que tenha ficado de antes.
// Meses fechados: salarios marcados como pagos ou com algum pagamento de
// salario registado. Mudar a percentagem da comissao, a parte da defesa ou o
// IVA nas definicoes nao mexe nas comissoes desses meses (ja foram pagas).
export async function closedPeriods(tx: Tx, workspaceId: string): Promise<Set<string>> {
  const [rows, pays] = await Promise.all([
    tx.financePayroll.findMany({ where: { workspaceId }, select: { period: true, status: true, paidMpesa: true, paidEmola: true, paidBim: true } }),
    tx.financeSalaryPayment.findMany({ where: { workspaceId }, select: { period: true }, distinct: ['period'] }),
  ]);
  const out = new Set<string>(pays.map((p) => p.period));
  for (const r of rows) if (r.status === 'Pago' || r.paidMpesa || r.paidEmola || r.paidBim) out.add(r.period);
  return out;
}

// Os meses fechados nunca mudam aqui (19/12: pôr o pacote a um estudante depois de pagar
// novembro passou 1 000 da comissao do Caleb para a Shirley). "touch" = lancamentos que o
// utilizador acabou de criar ou editar: esses recalculam-se mesmo num mes fechado.
export async function recalcStudentLedger(tx: Tx, studentId: string, opts: { frozen?: Set<string>; touch?: string[] } = {}) {
  const st = await tx.financeStudent.findUnique({ where: { id: studentId } });
  if (!st) return;
  const frozenSet = opts.frozen || await closedPeriods(tx, st.workspaceId);
  const touched = new Set(opts.touch || []);
  const isFrozen = (e: { id: string; period: string }) => frozenSet.has(e.period) && !touched.has(e.id);
  const settings = await tx.financeSettings.findUnique({ where: { workspaceId: st.workspaceId } });
  const rate = settings?.commissionRate ?? 0.25;
  // IVA (11/12, pedido do dono): valor x taxa (ex.: 20 000 x 0,16 = 3 200). Sai da
  // receita da empresa, mas a comissao conta o valor todo (os comissionistas nao sofrem o IVA).
  const vatRate = st.vat ? settings?.vatRate ?? 0.16 : 0;
  const vatOf = (v: number) => (vatRate ? round2(v * vatRate) : 0);
  const entries = await tx.financeEntry.findMany({
    where: { studentId, type: 'RECEITA' },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  });

  if (!st.ledgerBalance) {
    for (const e of entries) {
      if (isFrozen(e)) continue;
      const vatAmount = vatOf(e.revenue);
      if (!e.defenseAmount && !e.defenseCommission && !e.defenseAssociateId && vatAmount === e.vatAmount) continue;
      await tx.financeEntry.update({
        where: { id: e.id },
        data: { defenseAmount: 0, defenseCommission: 0, defenseAssociateId: null, vatAmount, commission: e.associateId ? round2(e.revenue * rate) : 0 },
      });
    }
    return;
  }

  const share = st.packageTier && st.defenseAssociateId && settings ? defenseShares(settings)[st.packageTier] || 0 : 0;
  const parts = splitDefense(st.totalValue, share, entries.map((e) => e.revenue), st.openingPaid);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (isFrozen(e)) continue;
    const vatAmount = vatOf(e.revenue);
    // Pagamentos antes de "ledgerSince" ficam com a comissao que tinham (ja foi paga); so o IVA se acerta.
    if (st.ledgerSince && (!e.date || e.date < st.ledgerSince)) {
      if (vatAmount !== e.vatAmount) await tx.financeEntry.update({ where: { id: e.id }, data: { vatAmount } });
      continue;
    }
    const d = parts[i];
    const want = {
      defenseAmount: d,
      defenseCommission: d > 0 ? round2(d * rate) : 0,
      defenseAssociateId: d > 0 ? st.defenseAssociateId : null,
      commission: e.associateId ? round2((e.revenue - d) * rate) : 0,
      vatAmount,
    };
    if (want.defenseAmount !== e.defenseAmount || want.defenseCommission !== e.defenseCommission || want.vatAmount !== e.vatAmount
      || want.defenseAssociateId !== e.defenseAssociateId || want.commission !== round2(e.commission)) {
      await tx.financeEntry.update({ where: { id: e.id }, data: want });
    }
  }
  const paid = round2(st.openingPaid + entries.reduce((a, e) => a + e.revenue, 0));
  await tx.financeStudent.update({
    where: { id: st.id },
    data: {
      paidAmount: paid,
      installmentsPaid: st.openingInstallments + entries.length,
      // Se o valor pago nao mudou, mantem o estado que estava (ex.: "Pago" com desconto).
      status: st.totalValue > 0 && paid >= st.totalValue ? 'Pago' : paid === st.paidAmount ? st.status : 'Em aberto',
    },
  });
}

// Passa um estudante antigo (saldo da planilha) para o saldo pelos lancamentos sem mudar o valor pago:
// o que a planilha tem a mais do que os lancamentos ligados fica como "pago antes".
// Devolve null se os lancamentos ligados ja somam mais do que o valor pago (e preciso rever a mao).
export async function openingFor(tx: Tx, st: { id: string; paidAmount: number; installmentsPaid: number }) {
  const agg = await tx.financeEntry.aggregate({ where: { studentId: st.id, type: 'RECEITA' }, _sum: { revenue: true }, _count: { _all: true } });
  return openingFromSums(st, agg._sum.revenue || 0, agg._count._all);
}

export function openingFromSums(st: { paidAmount: number; installmentsPaid: number }, linkedSum: number, linkedCount: number) {
  const linked = round2(linkedSum);
  const openingPaid = round2(st.paidAmount - linked);
  if (openingPaid < -0.01) return { ok: false as const, linked, openingPaid: 0, openingInstallments: 0 };
  return { ok: true as const, linked, openingPaid: Math.max(0, openingPaid), openingInstallments: Math.max(0, st.installmentsPaid - linkedCount) };
}

// Arranque (19/12): repoe o pagamento de 25/11 da Mirela Satar (E758) como estava quando
// novembro foi pago (comissao toda do Caleb). O pacote foi posto depois e passou 4 000 para a
// parte da defesa da Shirley. Idempotente: so mexe se ainda tiver a parte da defesa.
export async function repairNov2026Defense(): Promise<void> {
  try {
    const rows = await prisma.financeEntry.findMany({
      where: { period: '2026-11', type: 'RECEITA', revenue: 6000, defenseAmount: 4000, date: { gte: new Date('2026-11-24T12:00:00Z'), lt: new Date('2026-11-25T23:59:59Z') }, student: { code: 'E758' } },
      select: { id: true, workspaceId: true, associateId: true, revenue: true },
    });
    for (const e of rows) {
      const s = await prisma.financeSettings.findUnique({ where: { workspaceId: e.workspaceId } });
      const rate = s?.commissionRate ?? 0.25;
      await prisma.financeEntry.update({
        where: { id: e.id },
        data: { defenseAmount: 0, defenseCommission: 0, defenseAssociateId: null, commission: e.associateId ? round2(e.revenue * rate) : 0 },
      });
      console.log('[finance] reposto o pagamento de 25/11 da Mirela Satar (novembro ja pago)');
    }
  } catch (e: any) {
    console.error('[finance] reposicao de novembro falhou:', e?.message || e);
  }
}

// Arranque: acerta o IVA dos estudantes que pagam IVA para a formula actual
// (valor x taxa). Os meses com salarios ja pagos ficam como estavam.
export async function fixVatEntries(): Promise<void> {
  try {
    const list = await prisma.financeStudent.findMany({ where: { vat: true }, select: { id: true, workspaceId: true } });
    const frozenBy = new Map<string, Set<string>>();
    for (const st of list) {
      if (!frozenBy.has(st.workspaceId)) frozenBy.set(st.workspaceId, await closedPeriods(prisma, st.workspaceId));
      await recalcStudentLedger(prisma, st.id, { frozen: frozenBy.get(st.workspaceId) });
    }
    if (list.length) console.log(`[finance] IVA recalculado para ${list.length} estudante(s)`);
  } catch (e: any) {
    console.error('[finance] recalculo do IVA falhou:', e?.message || e);
  }
}
