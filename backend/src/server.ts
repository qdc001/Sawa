import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createServer } from 'http';
import { Server as SocketServer } from 'socket.io';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

// Routes
import authRoutes from './routes/auth';
import userRoutes from './routes/users';
import workspaceRoutes from './routes/workspaces';
import pipelineRoutes from './routes/pipelines';
import stageRoutes from './routes/stages';
import leadRoutes from './routes/leads';
import contactRoutes from './routes/contacts';
import messageRoutes from './routes/messages';
import taskRoutes from './routes/tasks';
import noteRoutes from './routes/notes';
import tagRoutes from './routes/tags';
import automationRoutes from './routes/automations';
import chatbotRoutes from './routes/chatbots';
import templateRoutes from './routes/templates';
import integrationRoutes from './routes/integrations';
import webhookRoutes from './routes/webhooks';
import analyticsRoutes from './routes/analytics';
import chatAnalysisRoutes from './routes/chatAnalysis';
import financeRoutes from './routes/finance';
import defenseRoutes from './routes/defense';
import notificationRoutes from './routes/notifications';
import customFieldRoutes from './routes/customFields';
import fileRoutes from './routes/files';
import whatsappRoutes from './routes/whatsapp';
import broadcastRoutes from './routes/broadcasts';
import aiRoutes from './routes/ai';
import goalsRoutes from './routes/goals';
import csatRoutes, { publicRouter as csatPublicRoutes } from './routes/csat';
import teamsRoutes from './routes/teams';
import systemEmailTemplatesRoutes from './routes/systemEmailTemplates';
import productRoutes from './routes/products';
import quoteRoutes from './routes/quotes';
import sectorTemplateRoutes from './routes/sectorTemplates';
import salesAgentRoutes from './routes/salesAgent';
import aiCoachingRoutes from './routes/aiCoaching';
import aiUsageRoutes from './routes/aiUsage';
import autoTaskRoutes, { runScheduledDeliveries } from './routes/autoTask';
import billingRoutes from './routes/billing';
import appointmentRoutes from './routes/appointments';
import mcpRoutes from './routes/mcp';


// Middleware
import { errorHandler } from './middleware/errorHandler';
import { authMiddleware } from './middleware/auth';
import { rateLimiter, authLimiter, expensiveLimiter } from './middleware/rateLimiter';

// Lib
import { processExpiredDelays } from './lib/chatbotEngine';
import { checkOverdueTasks, processScheduledAutomations, checkNoResponseConversations, checkStagnantLeads } from './lib/automationEngine';
import { checkEvolutionInstances } from './lib/evolutionMonitor';
import { runDailyDigests } from './lib/dailyTaskDigest';
import { runDailyLearningConsolidation } from './lib/salesLearningConsolidator';
import { runDailyAutoLearn } from './lib/aiCoach';
import { runAppointmentReminders } from './lib/appointmentReminders';
// runBirthdayJob desactivado a pedido (aniversarios). Reactivacao e
// follow-up pos-consulta mantidos activos.
import { runReactivationJob, runPostConsultFollowupJob } from './lib/aiProactiveJobs';
import knowledgeRoutes from './routes/knowledge';
import { normalizeAssigneeCodes } from './lib/propagateAssignee';
import { fixOpenTaskOwners } from './lib/taskOwner';
import { fixVatEntries, repairNov2026Defense } from './lib/financeLedger';
import patientProfileRoutes from './routes/patientProfile';

const app = express();
const httpServer = createServer(app);
const io = new SocketServer(httpServer, {
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true,
  },
});

// Trust proxy do nginx / Easypanel para req.ip ser real (senao vem sempre
// como IP interno do container e rate limiting deixa de funcionar).
app.set('trust proxy', 1);

// Global middleware
app.use(helmet({
  contentSecurityPolicy: false,  // frontend serve estatico separado; CSP fica no nginx
  crossOriginEmbedderPolicy: false,
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: false },
}));
// Servidor MCP (claude.ai). Antes do CORS e do json de 100 MB: nao e para browsers,
// e tem chave, limite de pedidos e limite de tamanho proprios. Ver docs/mcp-claude.md.
app.use('/api/mcp', mcpRoutes);
// CORS: aceita FRONTEND_URL e a versao staging. Nao usa '*' (com credentials
// seria rejeitado pelo browser de qualquer forma).
const allowedOrigins = [
  process.env.FRONTEND_URL || 'http://localhost:5173',
  process.env.FRONTEND_URL_STAGING,
].filter(Boolean) as string[];
app.use(cors({
  origin: (origin, cb) => {
    // Requests sem origin (mobile, curl, same-origin) passam.
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`Origin nao permitida: ${origin}`));
  },
  credentials: true,
}));
// rawBody so para o webhook da Meta (WhatsApp oficial): a assinatura
// X-Hub-Signature-256 e calculada sobre os bytes exactos do pedido.
app.use(express.json({
  limit: '100mb',
  verify: (req: any, _res, buf) => { if (req.originalUrl?.startsWith('/api/whatsapp/')) req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use('/uploads', express.static(path.join(__dirname, '../uploads'), {
  maxAge: '7d',
  setHeaders: (res, filePath) => {
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=604800');
    // Forçar Content-Type para alguns formatos comuns
    const ext = filePath.split('.').pop()?.toLowerCase();
    const mimes: Record<string, string> = {
      webm: 'audio/webm', ogg: 'audio/ogg', mp3: 'audio/mpeg', wav: 'audio/wav',
      m4a: 'audio/mp4', mp4: 'video/mp4', mov: 'video/quicktime',
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
      pdf: 'application/pdf',
    };
    if (ext && mimes[ext]) res.setHeader('Content-Type', mimes[ext]);
    // Download com o nome original do ficheiro: o disco guarda os anexos com
    // nome mangled (wa_<timestamp>_<random>.ext); o frontend passa o nome real
    // em ?filename= e aqui forçamos o Content-Disposition, para que o download
    // funcione correctamente com o nome certo mesmo que o fetch em JS falhe
    // (fallback window.open) ou seja feito por um <a href> simples.
    const rawName = String((res.req as any)?.query?.filename || '');
    if (rawName) {
      const safeName = rawName.replace(/[\r\n"]/g, '').slice(0, 200);
      const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_') || 'arquivo';
      res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    }
  },
}));
// Rate limit global. Webhooks (Evolution, Meta Cloud) ISENTOS porque
// podem enviar rajadas legitimas (import de historico, spikes de mensagens
// em horario de ponta). Rate limit em webhook = mensagens perdidas.
app.use((req, res, next) => {
  if (req.path.startsWith('/api/webhooks')) return next();
  return rateLimiter(req, res, next);
});

// Socket.io - real-time events
io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  socket.on('join:workspace', (workspaceId: string) => {
    socket.join(`workspace:${workspaceId}`);
  });

  socket.on('join:lead', (leadId: string) => {
    socket.join(`lead:${leadId}`);
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
});

// Make io available in routes
app.set('io', io);

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Public routes
// authLimiter estrito: bloqueia brute-force em /api/auth/login e /register.
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/csat-public', csatPublicRoutes);

// Protected routes
app.use('/api/users', authMiddleware, userRoutes);
app.use('/api/workspaces', authMiddleware, workspaceRoutes);
app.use('/api/pipelines', authMiddleware, pipelineRoutes);
app.use('/api/stages', authMiddleware, stageRoutes);
app.use('/api/leads', authMiddleware, leadRoutes);
app.use('/api/contacts', authMiddleware, contactRoutes);
app.use('/api/messages', authMiddleware, messageRoutes);
app.use('/api/tasks', authMiddleware, taskRoutes);
app.use('/api/notes', authMiddleware, noteRoutes);
app.use('/api/tags', authMiddleware, tagRoutes);
app.use('/api/automations', authMiddleware, automationRoutes);
app.use('/api/chatbots', authMiddleware, chatbotRoutes);
app.use('/api/templates', authMiddleware, templateRoutes);
app.use('/api/integrations', authMiddleware, integrationRoutes);
app.use('/api/analytics', authMiddleware, analyticsRoutes);
app.use('/api/chat-analysis', authMiddleware, chatAnalysisRoutes);
app.use('/api/finance', authMiddleware, financeRoutes);
app.use('/api/defense', authMiddleware, defenseRoutes);
app.use('/api/notifications', authMiddleware, notificationRoutes);
app.use('/api/custom-fields', authMiddleware, customFieldRoutes);
// expensiveLimiter em uploads e endpoints LLM: 30/min por IP evita
// abuso (esgotar disco ou queimar quota LLM em minutos).
app.use('/api/files', authMiddleware, expensiveLimiter, fileRoutes);
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/broadcasts', authMiddleware, broadcastRoutes);
app.use('/api/ai', authMiddleware, expensiveLimiter, aiRoutes);
app.use('/api/goals', authMiddleware, goalsRoutes);
app.use('/api/csat', authMiddleware, csatRoutes);
app.use('/api/teams', authMiddleware, teamsRoutes);
app.use('/api/system-email-templates', authMiddleware, systemEmailTemplatesRoutes);
app.use('/api/products', authMiddleware, productRoutes);
app.use('/api/quotes', authMiddleware, quoteRoutes);
app.use('/api/sector-templates', authMiddleware, sectorTemplateRoutes);
app.use('/api/sales-agent', authMiddleware, expensiveLimiter, salesAgentRoutes);
app.use('/api/ai-coaching', authMiddleware, expensiveLimiter, aiCoachingRoutes);
app.use('/api/ai-usage', authMiddleware, aiUsageRoutes);
app.use('/api/auto-task', authMiddleware, autoTaskRoutes);
app.use('/api/billing', authMiddleware, billingRoutes);
app.use('/api/appointments', authMiddleware, appointmentRoutes);
app.use('/api/knowledge', authMiddleware, knowledgeRoutes);
app.use('/api/patient-profile', authMiddleware, patientProfileRoutes);


// Error handler (must be last)
app.use(errorHandler);

const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, async () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV}`);
  normalizeAssigneeCodes().catch(() => {});
  fixOpenTaskOwners().catch(() => {});
  repairNov2026Defense().then(() => fixVatEntries()).catch(() => {});

  // Validação de config do WhatsApp/Evolution no arranque. Sem isto, um
  // EVOLUTION_API_URL mal formado ou PUBLIC_API_URL em falta só aparecia
  // como um "Erro 405" críptico minutos ou dias depois, quando alguém
  // tentasse ligar o WhatsApp de uma clínica.
  const evoUrl = process.env.EVOLUTION_API_URL;
  if (evoUrl) {
    const suspiciousSuffix = /\/(manager|api|dashboard)\/?$/i.test(evoUrl);
    if (suspiciousSuffix) {
      console.warn(
        `[startup] EVOLUTION_API_URL="${evoUrl}" parece incluir um sufixo de path (ex: /manager). ` +
        `A Evolution API espera a raiz do servidor (ex: https://evolution.exemplo.com). ` +
        `Isto costuma causar "Erro 405" ao criar instâncias.`
      );
    }
  } else {
    console.warn('[startup] EVOLUTION_API_URL não está definida — a integração WhatsApp via Evolution não vai funcionar para nenhum workspace.');
  }
  if (!process.env.PUBLIC_API_URL) {
    console.warn(
      '[startup] PUBLIC_API_URL não está definida. O webhook da Evolution e os URLs de anexos vão ' +
      'depender dos cabeçalhos do proxy (req.protocol/req.get("host")), o que é frágil atrás do Easypanel. ' +
      'Define PUBLIC_API_URL com o URL público deste backend.'
    );
  }

  // Uma so vez por workspace: os lancamentos de receita que ja existiam ficam "contrato enviado".
  // Os novos comecam "por enviar". A marca contractBackfillDone impede que se repita.
  try {
    const prismaOnce = (await import('./lib/prisma')).default;
    const pending = await prismaOnce.financeSettings.findMany({ where: { contractBackfillDone: false }, select: { workspaceId: true } });
    for (const fs of pending) {
      await prismaOnce.$transaction([
        prismaOnce.financeEntry.updateMany({ where: { workspaceId: fs.workspaceId, type: 'RECEITA', contractSent: false }, data: { contractSent: true } }),
        prismaOnce.financeSettings.update({ where: { workspaceId: fs.workspaceId }, data: { contractBackfillDone: true } }),
      ]);
    }
    if (pending.length) console.log(`[financas] contrato enviado marcado nos lancamentos existentes (${pending.length} workspace(s))`);
    // O contrato e do estudante: os estudantes que ja existiam ficam "contrato enviado" (uma so vez); os novos comecam por enviar.
    const pendingSt = await prismaOnce.financeSettings.findMany({ where: { studentContractBackfillDone: false }, select: { workspaceId: true } });
    for (const fs of pendingSt) {
      await prismaOnce.$transaction([
        prismaOnce.financeStudent.updateMany({ where: { workspaceId: fs.workspaceId, contractSent: false }, data: { contractSent: true } }),
        prismaOnce.financeSettings.update({ where: { workspaceId: fs.workspaceId }, data: { studentContractBackfillDone: true } }),
      ]);
    }
    if (pendingSt.length) console.log(`[financas] contrato enviado marcado nos estudantes existentes (${pendingSt.length} workspace(s))`);
  } catch (e: any) {
    console.error('Falha a marcar contratos existentes:', e.message);
  }

  // M.E.T.A: tipos de tarefa novos (Entrega, Reuniao, Onboarding, Seguimento, Sessao). Uma so vez.
  try {
    const { migrateMetaTasks } = await import('./lib/metaTasks');
    await migrateMetaTasks();
  } catch (e: any) {
    console.error('Falha a passar as tarefas do M.E.T.A para os tipos novos:', e.message);
  }

  // Comissoes dos estudantes com IVA passam a contar o valor todo (antes descontavam o IVA).
  // Idempotente; os meses com salarios ja pagos ficam como estavam.
  try {
    const { closedPeriods, recalcStudentLedger } = await import('./lib/financeLedger');
    const prismaV = (await import('./lib/prisma')).default;
    const vatStudents = await prismaV.financeStudent.findMany({ where: { vat: true }, select: { id: true, workspaceId: true } });
    const frozenBy = new Map<string, Set<string>>();
    for (const st of vatStudents) {
      if (!frozenBy.has(st.workspaceId)) frozenBy.set(st.workspaceId, await closedPeriods(prismaV, st.workspaceId));
      await recalcStudentLedger(prismaV, st.id, { frozen: frozenBy.get(st.workspaceId) });
    }
  } catch (e: any) {
    console.error('Falha a recalcular comissoes com IVA:', e.message);
  }

  // Conversas que perderam o passo da Leiz numa junção de contactos LID (versao
  // anterior apagava o historico): reconstruir a partir da conversa. Idempotente.
  setTimeout(() => {
    import('./lib/lidContacts')
      .then(({ repairLostLeizState }) => repairLostLeizState())
      .then((n) => { if (n) console.log(`[lid] passo da Leiz reconstruido em ${n} conversa(s)`); })
      .catch((e) => console.error('[lid] reparacao falhou:', e.message));
  }, 30_000);

  // Migrar credenciais de integrações legadas (plaintext) para o formato encriptado.
  // Idempotente: corre todos os arranques mas só toca nas que ainda não estão encriptadas.
  try {
    const { migrateAllCredentialsToEncrypted } = await import('./lib/integrationCrypto');
    const prismaSingleton = (await import('./lib/prisma')).default;
    await migrateAllCredentialsToEncrypted(prismaSingleton);
  } catch (e: any) {
    console.error('Falha a migrar credenciais para encriptado:', e.message);
  }
});

// Processa delays de chatbots expirados a cada 30 segundos
// (cobre casos em que o setTimeout in-memory se perdeu por reinício)
setInterval(() => {
  processExpiredDelays().catch((e) => console.error('processExpiredDelays error:', e));
}, 30_000);

// Entregas agendadas ("Envio com tarefa" com data/hora) — corre a cada minuto
setInterval(() => {
  runScheduledDeliveries().catch((e) => console.error('runScheduledDeliveries error:', e));
}, 60_000);

// Leiz Pro: depois de um reinicio (deploy), retoma as respostas que ficaram a meio
setTimeout(() => {
  import('./lib/leizpro/followups')
    .then((m) => m.resumeUnansweredAfterRestart(io))
    .catch((e) => console.error('resumeUnansweredAfterRestart error:', e));
}, 45_000);

// Leiz Pro: régua de follow-up depois dos pacotes (Fluxo 6) — corre a cada minuto
setInterval(() => {
  import('./lib/leizpro/followups')
    .then((m) => m.runLeizProFollowups(io))
    .catch((e) => console.error('runLeizProFollowups error:', e));
}, 60_000);

// Leiz Pro: arruma os estudantes no pipeline (inclui o que a equipa faz a mao) — de hora a hora
setInterval(() => {
  import('./lib/leizpro/organize')
    .then((m) => m.runOrganizeAll())
    .catch((e) => console.error('runOrganizeAll error:', e));
}, 60 * 60_000);

// Verifica tarefas atrasadas a cada minuto e dispara automações de task_overdue
setInterval(() => {
  checkOverdueTasks().catch((e) => console.error('checkOverdueTasks error:', e));
}, 60_000);

// Dispara automações com trigger schedule (every_X_minutes, daily_at, weekly_at, monthly_at)
setInterval(() => {
  processScheduledAutomations().catch((e) => console.error('processScheduledAutomations error:', e));
}, 60_000);

// Verifica conversas sem resposta (trigger no_response) — corre a cada 5 minutos
setInterval(() => {
  checkNoResponseConversations().catch((e) => console.error('checkNoResponseConversations error:', e));
}, 5 * 60_000);

// Verifica leads parados (trigger lead_stagnant) — corre a cada hora
setInterval(() => {
  checkStagnantLeads().catch((e) => console.error('checkStagnantLeads error:', e));
}, 60 * 60_000);

// Monitoriza instâncias Evolution (auto-reconnect + notificação de desconexão) — corre a cada 5 minutos
setInterval(() => {
  checkEvolutionInstances().catch((e) => console.error('checkEvolutionInstances error:', e));
}, 5 * 60_000);
// E primeira verificação 30s após o startup
setTimeout(() => {
  checkEvolutionInstances().catch(() => {});
}, 30_000);

// Digest diário de tarefas — corre a cada minuto. A função verifica se algum
// workspace tem o digest agendado para esta HH:MM e dispara só nesses casos.
setInterval(() => {
  runDailyDigests().catch((e) => console.error('runDailyDigests error:', e));
}, 60_000);

// IA Vendedora: consolidação nocturna da memória aprendida (Fase 4).
// Roda 1x por hora; a própria função só executa quando a hora local é 02.
setInterval(() => {
  runDailyLearningConsolidation().catch((e) => console.error('runDailyLearningConsolidation error:', e));
}, 60 * 60_000);

// Coach IA: auto-aprendizagem nocturna de regras a partir de conversas com
// sinal positivo. Corre a cada 15 min e a propria funcao so executa entre
// as 02:30 e as 02:59.
setInterval(() => {
  runDailyAutoLearn().catch((e) => console.error('runDailyAutoLearn error:', e));
}, 15 * 60_000);

// Lembretes automaticos de consultas — corre a cada 5 minutos. A funcao
// verifica todos os workspaces e envia mensagens para consultas cuja
// startsAt cai na janela [now + Xh - 5min, now + Xh + 5min].
setInterval(() => {
  runAppointmentReminders().catch((e) => console.error('runAppointmentReminders error:', e));
}, 5 * 60_000);

// Leizy proactiva (Sprint 3+4.2):
// Reactivacao: corre a cada hora, so executa 1x por dia por workspace
setInterval(() => {
  runReactivationJob().catch((e) => console.error('runReactivationJob error:', e));
}, 60 * 60_000);

// Aniversarios: DESACTIVADO a pedido. Mensagens automaticas de aniversario
// podem ser vistas como intrusivas em contexto clinico.
// setInterval(() => {
//   runBirthdayJob().catch((e) => console.error('runBirthdayJob error:', e));
// }, 15 * 60_000);

// Follow-up pos-consulta: corre de hora em hora
setInterval(() => {
  runPostConsultFollowupJob().catch((e) => console.error('runPostConsultFollowupJob error:', e));
}, 60 * 60_000);

(global as any).io = io;
export { io };
export default app;
