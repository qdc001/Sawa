// Helper partilhado para enviar mensagens WhatsApp via canal disponivel.
// Tenta Evolution API primeiro (suporta audio nativo e grupos via JID),
// depois faz fallback para WhatsApp Cloud API (Meta).
//
// Extraido de routes/messages.ts para ser reutilizado pelo agente IA
// Vendedora (Fase 3) e por qualquer outro modulo que precise enviar
// mensagens fora do fluxo de Inbox.

import fs from 'fs';
import path from 'path';
import prisma from './prisma';
import { getCreds } from './integrationCrypto';
import { publicMediaUrl } from './evolutionMedia';
import { evoNumber } from './phoneFormat';
import { cloudPrimary, contactForPhone, getCloud, markRead, sendCloud, windowOpenFor } from './metaCloud';

// Acima disto, preferimos mandar URL em vez de base64. O base64 infla o
// payload em ~33% e vai tudo num unico JSON; ficheiros grandes (viram-se
// apresentacoes/relatorios na pratica, ja vimos .pptx de 1.2MB nos logs)
// ficam expostos a limites de payload e timeouts do lado da Evolution.
// So e possivel se PUBLIC_API_URL estiver configurada (senao nao ha URL
// publico para o ficheiro local).
const LARGE_MEDIA_THRESHOLD_BYTES = 5 * 1024 * 1024;

// Se o mediaUrl for local (/uploads/xxx.doc), le o ficheiro do disco e
// converte para base64. Evolution API aceita base64 no campo "media" e
// isto e mais fiavel que URL (nao depende de a Evolution conseguir
// aceder ao nosso host). Se o mediaUrl ja for absoluto (http/https), devolve
// null para o caller usar como URL directa.
//
// Devolve `missing: true` quando o path e local mas o ficheiro nao existe no
// disco (caso comum de mensagens migradas do M.E.T.A. antigo cujos ficheiros
// nao foram trazidos). O caller deve tratar como erro em vez de tentar enviar
// path relativo invalido para a Evolution.
function resolveMediaPayload(mediaUrl: string): { base64?: string; url?: string; missing?: boolean } {
  if (!mediaUrl) return {};
  // URL absoluto — usar como esta
  if (/^https?:\/\//i.test(mediaUrl)) {
    // Se aponta para o proprio backend em /uploads, tentar ler do disco para base64 (mais fiavel)
    const uploadsIdx = mediaUrl.indexOf('/uploads/');
    if (uploadsIdx >= 0) {
      const rel = mediaUrl.slice(uploadsIdx + '/uploads/'.length);
      const filePath = path.join(__dirname, '../../uploads', path.basename(rel));
      try {
        const buf = fs.readFileSync(filePath);
        if (buf.length > LARGE_MEDIA_THRESHOLD_BYTES && process.env.PUBLIC_API_URL) {
          return { url: publicMediaUrl(`/uploads/${path.basename(rel)}`) };
        }
        return { base64: buf.toString('base64') };
      } catch { /* fallback URL — o ficheiro pode estar acessivel via HTTP externo */ }
    }
    return { url: mediaUrl };
  }
  // URL relativo (/uploads/xxx) — ler do disco. Se nao existe, sinalizamos
  // explicitamente para o caller nao tentar enviar path relativo invalido.
  if (mediaUrl.startsWith('/uploads/')) {
    const filePath = path.join(__dirname, '../../uploads', path.basename(mediaUrl));
    try {
      const buf = fs.readFileSync(filePath);
      if (buf.length > LARGE_MEDIA_THRESHOLD_BYTES && process.env.PUBLIC_API_URL) {
        return { url: publicMediaUrl(mediaUrl) };
      }
      return { base64: buf.toString('base64') };
    } catch (e: any) {
      console.error('[whatsappSend] falha a ler ficheiro local:', filePath, e.message);
      return { missing: true };
    }
  }
  return { url: mediaUrl };
}

export type WhatsAppSendResult = {
  ok: boolean;
  externalId?: string;
  via?: string;
  error?: string;
  // API oficial com a janela de 24 h fechada: o texto saiu dentro do modelo
  // aprovado; e isto que o contacto recebeu (para gravar no CRM).
  renderedText?: string;
  windowClosed?: boolean;
};

export async function sendWhatsAppOut(
  workspaceId: string,
  phone: string,
  content: string,
  type: string,
  mediaUrl?: string,
  fileName?: string,
): Promise<WhatsAppSendResult> {
  // 0. API oficial da Meta como canal principal (Integracoes > WhatsApp oficial).
  const primary = await cloudPrimary(workspaceId);
  if (primary) {
    // Opcao "Fora das 24 h, enviar pela Evolution" (20/12): dentro da janela
    // vai pela API oficial (sem custo); fora dela, texto livre pela Evolution
    // em vez do modelo pago. Se a Evolution falhar, segue o modelo.
    if (primary.settings.closedWindowViaEvolution && !String(phone).includes('@g.us')) {
      const contact = await contactForPhone(workspaceId, String(phone));
      if (contact && !(await windowOpenFor(contact.id))) {
        await evolutionPace(workspaceId);
        const e = await sendViaEvolution(workspaceId, phone, content, type, mediaUrl, fileName);
        if (e?.ok) return e;
        console.warn(`[whatsappSend] fora das 24 h: Evolution ${e ? `falhou (${e.error})` : 'nao configurada'}; a enviar o modelo`);
      }
    }
    const r = await sendCloud(primary, phone, content, type, mediaUrl, fileName);
    // Janela fechada nao se resolve pelo fallback tecnico (ver a opcao acima).
    if (r.ok || r.windowClosed || !primary.settings.fallbackEvolution) return r;
    console.warn(`[whatsappSend] API oficial falhou (${r.error}); a tentar a Evolution`);
  }

  // 1. Tentar Evolution
  const viaEvo = await sendViaEvolution(workspaceId, phone, content, type, mediaUrl, fileName);
  if (viaEvo) return viaEvo;

  // 2. Fallback WhatsApp Cloud (Meta), quando nao e o principal
  if (!primary) {
    const cloud = await getCloud(workspaceId);
    if (cloud) return sendCloud(cloud, phone, content, type, mediaUrl, fileName);
  }

  return { ok: false, error: 'Sem integracao WhatsApp activa' };
}

// Envios fora das 24 h pela Evolution sao follow-ups a quem nao respondeu:
// e o tipo de mensagem que mais leva a denuncias. Entre dois envios destes
// (em qualquer conversa) passam pelo menos 30 a 40 s.
const EVO_GAP_MS = process.env.EVO_CLOSED_WINDOW_GAP_MS ? Number(process.env.EVO_CLOSED_WINDOW_GAP_MS) : 30_000;
const evoChain = new Map<string, Promise<void>>();
const evoLastAt = new Map<string, number>();
function evolutionPace(workspaceId: string): Promise<void> {
  const prev = evoChain.get(workspaceId) || Promise.resolve();
  const p = prev.then(async () => {
    const gap = EVO_GAP_MS + Math.floor(Math.random() * (EVO_GAP_MS / 3));
    const wait = (evoLastAt.get(workspaceId) || 0) + gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    evoLastAt.set(workspaceId, Date.now());
  });
  evoChain.set(workspaceId, p.catch(() => {}));
  return p;
}

// Envio pela Evolution. Devolve null se nao houver integracao Evolution activa
// e configurada (o caller decide o que fazer a seguir).
async function sendViaEvolution(
  workspaceId: string,
  phone: string,
  content: string,
  type: string,
  mediaUrl?: string,
  fileName?: string,
): Promise<WhatsAppSendResult | null> {
  const evo = await prisma.integration.findFirst({
    where: { workspaceId, type: 'WEBHOOK', name: { contains: 'evolution', mode: 'insensitive' }, isActive: true },
  });
  if (evo) {
    const creds: any = getCreds(evo);
    if (creds.baseUrl && creds.apiKey && creds.instanceName) {
      try {
        let path: string;
        // Contactos so com LID vao como "<lid>@lid" (ver evoNumber).
        const destination = evoNumber(phone);
        const isJid = destination.includes('@');
        // Numeros internacionais validos tem entre 8 e 15 digitos (E.164).
        // Sem esta verificacao, um numero corrompido na BD (prefixo
        // duplicado, dado migrado mal) so falha depois de uma chamada
        // completa a Evolution — vimos no log o mesmo numero invalido a
        // falhar 4 vezes seguidas em tentativas diferentes.
        if (!isJid && (destination.length < 8 || destination.length > 15)) {
          return { ok: false, error: `Número de telefone inválido: "${phone}" (${destination.length} dígitos após limpeza). Verifica o contacto.` };
        }
        let body: any = { number: destination };

        if (type === 'AUDIO' && mediaUrl) {
          path = `/message/sendWhatsAppAudio/${creds.instanceName}`;
          const resolved = resolveMediaPayload(mediaUrl);
          if (resolved.missing) {
            return { ok: false, error: 'Ficheiro de áudio não encontrado no disco. Se a mensagem foi importada do CRM antigo, os ficheiros não foram trazidos. Refaz o upload.' };
          }
          // Evolution v2 aceita base64 puro (sem prefixo data:) ou URL.
          body.audio = resolved.base64 || resolved.url || mediaUrl;
        } else if (type !== 'TEXT' && mediaUrl) {
          path = `/message/sendMedia/${creds.instanceName}`;
          body.mediatype = type === 'IMAGE' ? 'image' : type === 'VIDEO' ? 'video' : 'document';
          // Preferir base64 (le do disco) para nao depender de URL publica
          // acessivel pela Evolution. Evolution v2 exige base64 PURO (sem
          // prefixo "data:mime;base64,") ou URL absoluta. O mimetype vai
          // no campo separado body.mimetype.
          const resolved = resolveMediaPayload(mediaUrl);
          if (resolved.missing) {
            return { ok: false, error: 'Ficheiro não encontrado no disco. Se este anexo foi importado do CRM antigo (M.E.T.A.), o ficheiro não foi trazido. Refaz o upload para reenviar.' };
          }
          body.media = resolved.base64 || resolved.url || mediaUrl;
          body.caption = content && content !== 'Anexo' ? content : '';
          if (fileName && fileName.trim()) {
            body.fileName = fileName.trim();
          } else if (content && content !== 'Anexo' && !content.startsWith('[')) {
            body.fileName = content;
          } else {
            body.fileName = (mediaUrl || '').split('/').pop()
              ?.replace(/^\d+-[a-z0-9]+-/, '')
              ?.replace(/^wa_\d+_\w+\./, 'arquivo.') || 'arquivo';
          }
          // Evolution v2 exige mimetype para documentos (senao WhatsApp
          // rejeita ou entrega sem preview). Determinar a partir da extensao
          // do ficheiro.
          if (body.mediatype === 'document') {
            const ext = String(body.fileName).split('.').pop()?.toLowerCase() || '';
            body.mimetype =
              ext === 'pdf' ? 'application/pdf' :
              ext === 'doc' ? 'application/msword' :
              ext === 'docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' :
              ext === 'xls' ? 'application/vnd.ms-excel' :
              ext === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' :
              ext === 'ppt' ? 'application/vnd.ms-powerpoint' :
              ext === 'pptx' ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation' :
              ext === 'txt' ? 'text/plain' :
              ext === 'csv' ? 'text/csv' :
              ext === 'zip' ? 'application/zip' :
              ext === 'rar' ? 'application/vnd.rar' :
              'application/octet-stream';
          } else if (body.mediatype === 'image') {
            const ext = String(body.fileName || mediaUrl).split('.').pop()?.toLowerCase() || '';
            body.mimetype =
              ext === 'png' ? 'image/png' :
              ext === 'gif' ? 'image/gif' :
              ext === 'webp' ? 'image/webp' :
              'image/jpeg';
          } else if (body.mediatype === 'video') {
            body.mimetype = 'video/mp4';
          }
        } else {
          path = `/message/sendText/${creds.instanceName}`;
          body.text = content;
        }
        const mediaField: string = body.media || body.audio || '';
        const isUrl = /^https?:\/\//i.test(mediaField);
        console.log(`[whatsappSend] via evolution type=${type} to=${destination.slice(-4)} mode=${isUrl ? 'url' : (mediaField ? 'base64' : '-')} mime=${body.mimetype || '-'} file=${body.fileName || '-'}`);

        const url = `${creds.baseUrl.replace(/\/$/, '')}${path}`;
        const requestInit = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: creds.apiKey },
          body: JSON.stringify(body),
        };

        // Uma tentativa extra em falhas transitorias (rede, 5xx). Erros 4xx
        // (numero invalido, payload mal formado) nao se resolvem repetindo,
        // por isso nao entram no retry. Antes, qualquer falha perdia-se de
        // vez sem segunda oportunidade.
        let r: Response;
        let respText: string;
        try {
          r = await fetch(url, requestInit);
          respText = await r.text();
        } catch (networkErr: any) {
          console.error(`[whatsappSend] falha de rede, a tentar 1x: ${networkErr.message}`);
          await new Promise((res) => setTimeout(res, 1500));
          r = await fetch(url, requestInit);
          respText = await r.text();
        }
        if (!r.ok && r.status >= 500) {
          console.error(`[whatsappSend] HTTP ${r.status}, a tentar 1x`);
          await new Promise((res) => setTimeout(res, 1500));
          r = await fetch(url, requestInit);
          respText = await r.text();
        }

        let data: any = respText;
        try { data = JSON.parse(respText); } catch {}
        if (r.ok) {
          console.log(`[whatsappSend] ok externalId=${data?.key?.id || '?'}`);
          // O WhatsApp respondeu com o LID desta conversa: fica ligado ao contacto
          // (as respostas que chegarem so com o LID caem na mesma conversa).
          const respJid = String(data?.key?.remoteJid || '');
          if (respJid.endsWith('@lid')) {
            const digits = String(destination).split('@')[0].replace(/\D/g, '');
            prisma.contact.findFirst({ where: { workspaceId, whatsapp: digits }, select: { id: true } })
              .then(async (c) => {
                if (!c) return;
                const { attachLid } = await import('./lidContacts');
                await attachLid(workspaceId, c.id, respJid.split('@')[0]);
              })
              .catch((e) => console.error('[whatsappSend] ligar LID falhou:', e?.message || e));
          }
          return { ok: true, externalId: data?.key?.id, via: 'evolution' };
        }
        console.error(`[whatsappSend] falhou HTTP ${r.status} body=${respText.substring(0, 500)}`);
        // A Evolution devolve este formato quando o numero nao existe no
        // WhatsApp: {"response":{"message":[{"jid":"...","exists":false}]}}.
        // Vale a pena distinguir de um erro generico porque nao adianta
        // reenviar nem culpar a integracao — o numero em si esta errado.
        const notOnWhatsapp = Array.isArray(data?.response?.message) &&
          data.response.message.some((m: any) => m?.exists === false);
        if (notOnWhatsapp) {
          return { ok: false, error: `O número ${destination} não tem WhatsApp activo.` };
        }
        return { ok: false, error: data?.message || data?.error || `HTTP ${r.status}: ${respText.substring(0, 200)}` };
      } catch (e: any) {
        console.error('Evolution send exception:', e);
        return { ok: false, error: e.message };
      }
    }
  }
  return null;
}

// Envia "presence" (typing indicator) ao destinatario via Evolution API.
// Estados validos: 'composing' (a escrever), 'recording', 'paused', 'available'.
// WhatsApp Cloud (Meta) nao expoe presence directo via API: para esse canal
// esta funcao e no-op silencioso. Usa-se na IA Vendedora para mostrar ao
// lead que esta a ser preparada uma resposta.
export async function sendWhatsAppPresence(
  workspaceId: string,
  phone: string,
  presence: 'composing' | 'recording' | 'paused' | 'available',
  delayMs?: number,
): Promise<void> {
  try {
    // API oficial: o "a escrever" vai junto com o "lido" da ultima mensagem do
    // contacto (a Meta so o aceita assim, e dura no maximo 25 s).
    const cloud = await cloudPrimary(workspaceId);
    if (cloud) {
      if (presence !== 'composing') return;
      const c = await contactForPhone(workspaceId, String(phone));
      if (!c) return;
      const last = await prisma.message.findFirst({
        where: { contactId: c.id, direction: 'INBOUND', isInternal: false, externalId: { not: null } },
        orderBy: { createdAt: 'desc' }, select: { externalId: true, createdAt: true },
      });
      if (last?.externalId && Date.now() - last.createdAt.getTime() < 24 * 3600_000) await markRead(cloud, last.externalId, true);
      return;
    }
    const evo = await prisma.integration.findFirst({
      where: { workspaceId, type: 'WEBHOOK', name: { contains: 'evolution', mode: 'insensitive' }, isActive: true },
    });
    if (!evo) return;
    const creds: any = getCreds(evo);
    if (!creds.baseUrl || !creds.apiKey || !creds.instanceName) return;
    const destination = evoNumber(String(phone));
    await fetch(`${creds.baseUrl.replace(/\/$/, '')}/chat/sendPresence/${creds.instanceName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: creds.apiKey },
      body: JSON.stringify({ number: destination, presence, delay: delayMs ?? 1200 }),
    });
  } catch {
    // Best-effort: nunca bloqueia o envio.
  }
}
