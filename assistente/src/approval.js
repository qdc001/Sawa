// Decide, sem IA, se uma mensagem do dono aprova envios. Qualquer duvida devolve
// null e a mensagem segue para o Claude, que nunca consegue enviar sozinho.

export const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

const APPROVE = new Set(['sim', 'envia', 'enviar', 'envie', 'manda', 'mandar', 'aprovo', 'aprovado', 'aprovada', 'aprovadas']);
const FILLER = new Set(['ok', 'certo', 'podes', 'pode', 'ja', 'agora', 'por', 'favor', 'e', 'a', 'o', 'as', 'os', 'da', 'do', 'das', 'dos',
  'numero', 'numeros', 'mensagem', 'mensagens', 'resposta', 'respostas', 'essa', 'essas', 'esta', 'estas', 'so', 'apenas']);
const ALL = new Set(['todas', 'todos', 'tudo']);

// items: propostas por enviar [{ n, name }]. confirm: numeros a espera de um "sim".
// awaiting: a ultima coisa que o dono leu foi o pedido de aprovacao. Sem isso, um
// "sim" sozinho pode estar a responder a outra pergunta.
export function parseApproval(text, { items, confirm = null, awaiting = false }) {
  if (!items.length) return null;
  // Perguntas e textos longos nunca sao aprovacoes.
  if (/\?/.test(text) || String(text).length > 160) return null;
  const words = norm(text).split(' ').filter(Boolean);
  if (!words.length) return null;

  const names = new Map();
  for (const it of items) {
    const first = norm(it.name).split(' ')[0];
    if (first && !/^\d/.test(first)) names.set(first, [...(names.get(first) || []), it.n]);
  }

  let approve = false, verb = false, all = false;
  const picked = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (APPROVE.has(w)) { approve = true; if (w !== 'sim') verb = true; }
    else if (ALL.has(w)) all = true;
    else if (/^\d{1,2}$/.test(w)) picked.push({ n: Number(w), plural: ['as', 'os'].includes(words[i - 1]) });
    // Um nome so conta depois de "da"/"do" e se for de uma so pessoa da lista.
    else if (['a', 'o', 'e', 'da', 'do'].includes(words[i - 1]) && names.get(w)?.length === 1) picked.push({ n: names.get(w)[0] });
    else if (!FILLER.has(w)) return null;
  }
  if (!approve || (!verb && !awaiting)) return null;

  const valid = items.map((i) => i.n);
  if (all) return picked.length ? null : valid;
  if (!picked.length) {
    if (confirm) return confirm.every((n) => valid.includes(n)) ? confirm : null;
    // "so essa", "envia a mensagem": com varias propostas nao se sabe qual e.
    if (valid.length > 1 && words.some((w) => ['a', 'o', 'essa', 'esta', 'so', 'apenas', 'mensagem', 'resposta'].includes(w))) return null;
    return valid;
  }
  // "envia as 9": o dono diz quantas sao. So vale se forem mesmo 9.
  if (picked.length === 1 && picked[0].plural) return picked[0].n === valid.length ? valid : null;
  const ns = [...new Set(picked.map((p) => p.n))];
  return ns.every((n) => valid.includes(n)) ? ns : null;
}
