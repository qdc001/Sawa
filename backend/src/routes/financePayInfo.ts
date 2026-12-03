import { Router, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import prisma from '../lib/prisma';
import { adminOnly } from '../lib/financeCommon';

// Dados de pagamento de cada colaborador (M-Pesa, e-Mola, conta no banco e o titular de cada um).
// Cada pessoa ve e muda so os seus. Os de todos so aparecem ao dono/administradores, nos pagamentos dos colaboradores.
const router = Router();

const PREFERRED = ['M-pesa', 'E-mola', 'BIM'];
const FIELDS = ['preferred', 'mpesaNumber', 'mpesaHolder', 'emolaNumber', 'emolaHolder', 'bankName', 'bankAccount', 'bankNib', 'bankHolder', 'notes'] as const;
type PayInfo = Partial<Record<(typeof FIELDS)[number], string | null>>;

const str = (v: any, label: string, max = 120): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new AppError(`${label} inválido`, 400);
  const t = v.trim().replace(/\s+/g, ' ');
  if (t.length > max) throw new AppError(`${label}: no máximo ${max} caracteres`, 400);
  return t || null;
};

// Numero de Mocambique: aceita espacos, "+258" ou "258" a frente; guarda os 9 digitos.
function phone(v: any, label: string, prefixes: string[]): string | null {
  const t = str(v, label, 30);
  if (!t) return null;
  let d = t.replace(/[\s\-().]/g, '').replace(/^\+/, '');
  if (/^258\d{9}$/.test(d)) d = d.slice(3);
  if (!/^\d{9}$/.test(d)) throw new AppError(`${label}: escreve os 9 dígitos (ex.: ${prefixes[0]}1234567)`, 400);
  if (!prefixes.some((p) => d.startsWith(p))) throw new AppError(`${label}: tem de começar por ${prefixes.join(' ou ')}`, 400);
  return d;
}

export function parsePayInfo(b: any): PayInfo {
  const out: PayInfo = {
    mpesaNumber: phone(b.mpesaNumber, 'Número M-Pesa', ['84', '85']),
    mpesaHolder: str(b.mpesaHolder, 'Titular do M-Pesa'),
    emolaNumber: phone(b.emolaNumber, 'Número e-Mola', ['86', '87']),
    emolaHolder: str(b.emolaHolder, 'Titular do e-Mola'),
    bankName: str(b.bankName, 'Banco', 60),
    bankAccount: str(b.bankAccount, 'Número da conta', 40),
    bankNib: null,
    bankHolder: str(b.bankHolder, 'Titular da conta'),
    notes: str(b.notes, 'Observação', 500),
    preferred: null,
  };
  const nib = str(b.bankNib, 'NIB', 40);
  if (nib) {
    const d = nib.replace(/[\s.-]/g, '');
    if (!/^\d{21}$/.test(d)) throw new AppError('NIB: são 21 dígitos', 400);
    out.bankNib = d;
  }
  if (out.bankAccount && !/^[0-9][0-9 .\-/]*$/.test(out.bankAccount)) throw new AppError('Número da conta: só algarismos', 400);
  if (out.mpesaNumber && !out.mpesaHolder) throw new AppError('Escreve o nome do titular do M-Pesa', 400);
  if (out.emolaNumber && !out.emolaHolder) throw new AppError('Escreve o nome do titular do e-Mola', 400);
  if ((out.bankAccount || out.bankNib) && !out.bankHolder) throw new AppError('Escreve o nome do titular da conta', 400);
  if ((out.bankAccount || out.bankNib) && !out.bankName) out.bankName = 'BIM';
  if (b.preferred) {
    if (!PREFERRED.includes(b.preferred)) throw new AppError('Forma preferida inválida', 400);
    const has = b.preferred === 'M-pesa' ? out.mpesaNumber : b.preferred === 'E-mola' ? out.emolaNumber : out.bankAccount || out.bankNib;
    if (!has) throw new AppError('A forma preferida tem de ter os dados preenchidos', 400);
    out.preferred = b.preferred;
  }
  return out;
}

const pick = (r: any) => (r ? Object.fromEntries(['updatedAt', ...FIELDS].map((k) => [k, r[k] ?? null])) : null);

// GET /api/finance/pay-info/me -> os meus dados
router.get('/me', async (req: AuthRequest, res: Response, next) => {
  try {
    const r = await prisma.financePayInfo.findUnique({ where: { userId: req.user!.id } });
    res.json(pick(r && r.workspaceId === req.user!.workspaceId ? r : null));
  } catch (e) { next(e); }
});

// PUT /api/finance/pay-info/me -> guardar os meus dados (so os meus)
router.put('/me', async (req: AuthRequest, res: Response, next) => {
  try {
    const data = parsePayInfo(req.body || {});
    const workspaceId = req.user!.workspaceId;
    const r = await prisma.financePayInfo.upsert({
      where: { userId: req.user!.id },
      create: { ...data, userId: req.user!.id, workspaceId },
      update: { ...data, workspaceId },
    });
    res.json(pick(r));
  } catch (e) { next(e); }
});

// GET /api/finance/pay-info -> os de todos os colaboradores (so dono/administradores)
router.get('/', adminOnly, async (req: AuthRequest, res: Response, next) => {
  try {
    const workspaceId = req.user!.workspaceId;
    const [users, infos, associates] = await Promise.all([
      prisma.user.findMany({ where: { workspaceId }, select: { id: true, name: true, isActive: true }, orderBy: { name: 'asc' } }),
      prisma.financePayInfo.findMany({ where: { workspaceId } }),
      prisma.financeAssociate.findMany({ where: { workspaceId, userId: { not: null } }, select: { id: true, name: true, userId: true } }),
    ]);
    const byUser = new Map(infos.map((i) => [i.userId, i]));
    res.json(users.map((u) => ({
      userId: u.id, name: u.name, isActive: u.isActive,
      associates: associates.filter((a) => a.userId === u.id).map((a) => ({ id: a.id, name: a.name })),
      info: pick(byUser.get(u.id)),
    })));
  } catch (e) { next(e); }
});

export default router;
