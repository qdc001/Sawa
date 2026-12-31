// Imagens das conversas para o Claude ver (ferramenta view_image). So ficheiros
// guardados em /uploads: nunca se vai buscar um endereco externo.

import fs from 'fs';
import path from 'path';
import prisma from './prisma';
import { AppError } from '../middleware/errorHandler';

const UPLOADS = path.join(__dirname, '../../uploads');
const MAX_BYTES = 5 * 1024 * 1024;

export const isImage = (m: { type?: string | null; mediaType?: string | null; mediaUrl?: string | null }) =>
  !!m.mediaUrl?.includes('/uploads/') && (m.type === 'IMAGE' || String(m.mediaType || '').startsWith('image/'));

// O tipo vem do conteudo do ficheiro, nao do nome.
function imageMime(b: Buffer): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export async function readMessageImage(workspaceId: string, messageId: string) {
  const m = await prisma.message.findFirst({
    where: { id: messageId, contact: { workspaceId } },
    select: { type: true, mediaType: true, mediaUrl: true, contactId: true },
  });
  if (!m) throw new AppError('Mensagem nao encontrada', 404);
  if (!isImage(m)) throw new AppError('Esta mensagem nao tem uma imagem guardada no Klaru', 400);
  const name = path.basename(m.mediaUrl!.split('/uploads/')[1].split(/[?#]/)[0]);
  const file = path.join(UPLOADS, name);
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!name || !stat?.isFile()) throw new AppError('A imagem ja nao esta no servidor', 404);
  if (stat.size > MAX_BYTES) throw new AppError('A imagem e grande demais para ler (mais de 5 MB)', 413);
  const buffer = await fs.promises.readFile(file);
  const mimeType = imageMime(buffer);
  if (!mimeType) throw new AppError('O ficheiro nao e uma imagem JPEG, PNG, WEBP ou GIF', 415);
  return { contactId: m.contactId, mimeType, data: buffer.toString('base64') };
}
