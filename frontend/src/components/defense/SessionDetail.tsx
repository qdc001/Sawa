import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, FileText, Loader2, MessageSquare, Pencil, Send, Trash2, X } from 'lucide-react';
import api from '../../lib/api';
import { getSocket } from '../../lib/socket';
import { useAuthStore } from '../../store';
import { errMsg, Modal } from '../finance/shared';
import { DefenseComment, DefenseConfig, DefenseSession, hourLabel, roomLabel, sessionTitle, shortDay, weekdayName } from './types';
import { openSlides } from './slides';

const timeOf = (iso: string) => {
  const d = new Date(iso);
  return d.toLocaleString('pt-PT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Maputo' });
};

// Ao clicar numa sessao: detalhes, marcar se foi feita e os comentarios partilhados entre quem faz parte dela.
export default function SessionDetail({ cfg, session, today, onClose, onEdit, onChat, onChanged }: {
  cfg: DefenseConfig; session: DefenseSession; today: string;
  onClose: () => void; onEdit: () => void; onChat: () => void; onChanged: () => void;
}) {
  const { user } = useAuthStore();
  const [comments, setComments] = useState<DefenseComment[] | null>(null);
  const [canComment, setCanComment] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [marking, setMarking] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    api.get<{ canComment: boolean; comments: DefenseComment[] }>(`/defense/sessions/${session.id}/comments`)
      .then(({ data }) => { setComments(data.comments); setCanComment(data.canComment); })
      .catch((e) => { setComments([]); toast.error(errMsg(e)); });
  }, [session.id]);

  useEffect(() => {
    load();
    const socket = getSocket();
    const onComment = (p: { sessionId: string }) => { if (p?.sessionId === session.id) load(); };
    socket?.on('defense:comment', onComment);
    return () => { socket?.off('defense:comment', onComment); };
  }, [load, session.id]);

  // Desce para o comentario mais recente.
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [comments?.length]);

  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    setSending(true);
    try {
      const { data } = await api.post<DefenseComment>(`/defense/sessions/${session.id}/comments`, { text });
      setComments((c) => (c && !c.some((x) => x.id === data.id) ? [...c, data] : c));
      setDraft('');
      onChanged();
    } catch (e) { toast.error(errMsg(e)); } finally { setSending(false); }
  };
  const removeComment = async (c: DefenseComment) => {
    if (!window.confirm('Apagar este comentário?')) return;
    try { await api.delete(`/defense/sessions/${session.id}/comments/${c.id}`); load(); onChanged(); } catch (e) { toast.error(errMsg(e)); }
  };

  const isMember = cfg.canManage || session.participants.some((p) => p.userId === user?.id) || session.associate?.userId === user?.id;
  const canMark = isMember && session.day <= today;
  const mark = async (status: 'done' | 'not_done' | null) => {
    setMarking(true);
    try { await api.put(`/defense/sessions/${session.id}/status`, { status }); onChanged(); } catch (e) { toast.error(errMsg(e)); } finally { setMarking(false); }
  };
  const markedBy = session.statusById ? cfg.users.find((u) => u.id === session.statusById)?.name : null;

  return (
    <Modal title={sessionTitle(session)} onClose={onClose} wide>
      <div className="space-y-4">
        <div className="text-sm space-y-1">
          <p><b>{weekdayName(session.day)} {shortDay(session.day)}</b> · {hourLabel(session.hour)} · {roomLabel(cfg, session.room)}</p>
          {session.student && <p style={{ color: 'var(--text-secondary)' }}>{session.student.code} · {session.student.name}{session.student.project ? ` · ${session.student.project}` : ''}</p>}
          <p style={{ color: 'var(--text-secondary)' }}>
            Participantes: {session.participants.length ? session.participants.map((p) => p.name).join(', ') : 'ninguém ainda'}
            {session.associate ? ` · Responsável: ${session.associate.name}` : ''}
          </p>
          {session.notes && <p className="text-xs whitespace-pre-wrap" style={{ color: 'var(--text-muted)' }}>{session.notes}</p>}
          <div className="flex gap-2 flex-wrap pt-1">
            {session.contactId && <button className="btn btn-outline" style={{ fontSize: 12, padding: '4px 8px' }} onClick={onChat}><MessageSquare size={13} /> Chat do estudante</button>}
            {session.slidesUrl && <button className="btn btn-outline" style={{ fontSize: 12, padding: '4px 8px' }} onClick={() => openSlides(session.slidesUrl!, session.slidesName)}><FileText size={13} /> Slides</button>}
            {cfg.canManage && <button className="btn btn-outline" style={{ fontSize: 12, padding: '4px 8px' }} onClick={onEdit}><Pencil size={13} /> Editar sessão</button>}
          </div>
        </div>

        <div className="rounded p-3" style={{ background: 'var(--surface-2)' }}>
          <p className="text-xs font-medium mb-2" style={{ color: 'var(--text-secondary)' }}>A sessão foi feita?</p>
          <div className="flex gap-2 flex-wrap items-center">
            <button className="btn" disabled={!canMark || marking} onClick={() => mark(session.status === 'done' ? null : 'done')}
              style={{ fontSize: 13, background: session.status === 'done' ? '#059669' : 'var(--surface)', color: session.status === 'done' ? '#fff' : '#059669', border: '1px solid #059669' }}>
              <Check size={14} /> Feita
            </button>
            <button className="btn" disabled={!canMark || marking} onClick={() => mark(session.status === 'not_done' ? null : 'not_done')}
              style={{ fontSize: 13, background: session.status === 'not_done' ? '#DC2626' : 'var(--surface)', color: session.status === 'not_done' ? '#fff' : '#DC2626', border: '1px solid #DC2626' }}>
              <X size={14} /> Não foi feita
            </button>
            {marking && <Loader2 size={14} className="animate-spin" />}
            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {session.status && session.statusAt ? `Marcada${markedBy ? ` por ${markedBy}` : ''} em ${timeOf(session.statusAt)}. Clica outra vez para desmarcar.`
                : !isMember ? 'Só quem faz parte da sessão marca.' : session.day > today ? 'Marca-se no dia da sessão ou depois.' : 'Por marcar.'}
            </span>
          </div>
        </div>

        <div>
          <p className="text-sm font-semibold mb-2">Comentários da sessão</p>
          {!canComment && comments !== null ? (
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Os comentários só aparecem a quem faz parte desta sessão.</p>
          ) : (
            <>
              <div ref={listRef} className="space-y-2 rounded p-2" style={{ border: '1px solid var(--border)', maxHeight: 320, minHeight: 80, overflowY: 'auto' }}>
                {comments === null ? <div className="flex justify-center py-4"><Loader2 size={16} className="animate-spin" /></div>
                  : comments.length === 0 ? <p className="text-xs p-2" style={{ color: 'var(--text-muted)' }}>Ainda não há comentários. Escreve o primeiro: todos os da sessão vêem na hora.</p>
                  : comments.map((c) => {
                    const mine = c.userId === user?.id;
                    return (
                      <div key={c.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
                        <div className="rounded px-2.5 py-1.5 text-sm" style={{ maxWidth: '80%', background: mine ? 'var(--primary-light)' : 'var(--surface-2)' }}>
                          <div className="text-[11px] flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
                            <b>{mine ? 'Eu' : c.name}</b> {timeOf(c.createdAt)}
                            {(mine || cfg.canManage) && <button onClick={() => removeComment(c)} aria-label="Apagar comentário"><Trash2 size={11} /></button>}
                          </div>
                          <div className="whitespace-pre-wrap break-words">{c.text}</div>
                        </div>
                      </div>
                    );
                  })}
              </div>
              <div className="flex gap-2 mt-2 items-end">
                <textarea className="input-base flex-1" rows={2} maxLength={2000} placeholder="Escreve um comentário (Enter envia, Shift+Enter muda de linha)" value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
                <button className="btn btn-primary" disabled={sending || !draft.trim()} onClick={send} aria-label="Enviar comentário">
                  {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Enviar
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
