// Servidor MCP remoto: deixa o dono responder as conversas de WhatsApp a partir
// do claude.ai (web e telemovel) com um conector personalizado.
//
// Transporte: Streamable HTTP sem sessoes (cada POST e independente).
// Acesso: chave propria em KLARU_MCP_KEY, enviada como "Authorization: Bearer".
// Actua como o utilizador KLARU_MCP_USER_EMAIL (OWNER ou ADMIN) e so chega as
// ferramentas de lib/mcpTools.ts. Sem as duas variaveis, o endpoint nao existe (404).

import { createHash, timingSafeEqual } from 'crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import prisma from '../lib/prisma';
import { buildMcpServer, McpUser } from '../lib/mcpTools';
import { ownerInbox, ownerReply } from '../lib/assistantOwner';

const MIN_KEY_LENGTH = 32;

const router = Router();

const rpcError = (res: Response, status: number, message: string) =>
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });

const limiter = (max: number) => rateLimit({
  windowMs: 60_000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => { rpcError(res, 429, 'Demasiados pedidos. Tenta daqui a um minuto.'); },
});
// Contadores separados: tentativas com a chave errada nao bloqueiam o dono
// (os pedidos do claude.ai saem todos dos mesmos IPs da Anthropic).
const failedLimiter = limiter(30);
const okLimiter = limiter(120);

const sha256 = (s: string) => createHash('sha256').update(s).digest();

async function mcpAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const key = (process.env.KLARU_MCP_KEY || '').trim();
    const email = (process.env.KLARU_MCP_USER_EMAIL || '').trim();
    if (key.length < MIN_KEY_LENGTH || !email) return rpcError(res, 404, 'Not found');

    const given = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization || '')?.[1] || '';
    // Comparar os hashes: tamanho sempre igual, tempo constante.
    if (!timingSafeEqual(sha256(given), sha256(key))) {
      return failedLimiter(req, res, () => {
        console.warn(`[mcp] chave recusada ip=${req.ip}`);
        res.setHeader('WWW-Authenticate', 'Bearer');
        rpcError(res, 401, 'Chave invalida ou em falta');
      });
    }

    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, isActive: true, role: { in: ['OWNER', 'ADMIN'] } },
      select: { id: true, workspaceId: true },
    });
    if (!user?.workspaceId) {
      console.error('[mcp] KLARU_MCP_USER_EMAIL nao corresponde a um OWNER/ADMIN activo');
      return rpcError(res, 403, 'O utilizador configurado no servidor nao esta activo ou nao e OWNER/ADMIN');
    }
    res.locals.mcpUser = user;
    return okLimiter(req, res, next);
  } catch (e) { next(e); }
}

router.use(mcpAuth);

router.post('/', express.json({ limit: '1mb' }), async (req: Request, res: Response) => {
  const server = buildMcpServer(res.locals.mcpUser as McpUser, req.app.get('io'));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e: any) {
    console.error('[mcp] pedido falhou:', e?.message || e);
    if (!res.headersSent) rpcError(res, 500, 'Erro interno do servidor');
  }
});

// Conversa do dono com o assistente (Claude Code num servidor), pelo WhatsApp.
router.get('/owner/inbox', async (req, res, next) => {
  try { res.json(await ownerInbox(res.locals.mcpUser as McpUser, String(req.query.after || ''))); } catch (e) { next(e); }
});
router.post('/owner/reply', express.json({ limit: '100kb' }), async (req, res, next) => {
  try { res.json(await ownerReply(res.locals.mcpUser as McpUser, req.body?.text, req.app.get('io'))); } catch (e) { next(e); }
});

// Sem sessoes nao ha stream para abrir (GET) nem sessao para fechar (DELETE).
router.all('/', (_req, res) => { res.setHeader('Allow', 'POST'); rpcError(res, 405, 'Method not allowed'); });

export default router;
