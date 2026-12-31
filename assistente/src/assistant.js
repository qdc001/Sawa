import { parseApproval } from './approval.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const label = (i) => `${i.name || 'Sem nome'} (…${i.last4 || '????'})`;
const list = (ns) => ns.join(', ').replace(/, (\d+)$/, ' e $1');

export function splitText(text, max = 3800) {
  const out = []; let cur = '';
  for (let par of String(text).split('\n\n')) {
    while (par.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(par.slice(0, max)); par = par.slice(max); }
    if (cur && cur.length + par.length + 2 > max) { out.push(cur); cur = par; } else cur = cur ? `${cur}\n\n${par}` : par;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

export class Assistant {
  constructor({ klaru, claude, store, gapMs = 12_000, closedGapMs = 35_000, deliveryMs = 60_000, recheckMs = 3_600_000, noticeMs = 25_000, news = null }) {
    Object.assign(this, { klaru, claude, store, gapMs, closedGapMs, deliveryMs, recheckMs, noticeMs, news });
  }
  get s() { return this.store.data; }

  async say(text) {
    // Tudo o que for dito depois do pedido de aprovacao tira o sentido a um "sim" sozinho.
    if (this.s.batch?.awaiting) { this.s.batch.awaiting = false; this.store.save(); }
    for (const part of splitText(text)) {
      try { await this.klaru.reply(part); } catch { await wait(2000); await this.klaru.reply(part); }
    }
  }

  async start() {
    const s = this.s;
    const unsure = (s.batch?.items || []).filter((i) => i.status === 'sending');
    for (const i of unsure) i.status = 'unknown';
    if (!s.cursor) s.cursor = (await this.klaru.inbox('')).cursor;
    if (this.news) {
      s.notes.push(`Foste actualizado desde a última conversa. O que mudou (se o dono perguntar, diz-lho):\n${this.news.text}`);
      s.newsSeen = this.news.id; this.news = null;
    }
    const wasBusy = s.busy; s.busy = false; this.store.save();
    if (unsure.length) await this.say(`Reiniciei a meio de um envio. Não sei se saiu: ${unsure.map(label).join(', ')}. Confirma no Klaru; eu não reenvio.`);
    else if (wasBusy) await this.say('Reiniciei a meio do teu pedido. Manda-o outra vez, por favor.');
  }

  async poll() {
    const s = this.s;
    const fresh = [];
    for (let i = 0; i < 4; i++) {
      const r = await this.klaru.inbox(s.cursor);
      const news = r.messages.filter((m) => !s.seen.includes(m.id) && !fresh.some((f) => f.id === m.id));
      s.cursor = r.cursor;
      if (!news.length) break;
      fresh.push(...news);
      await wait(this.debounceMs ?? 4000); // o dono pode escrever em varias mensagens
    }
    if (!fresh.length) return false;
    // Guardar antes de tratar: uma ordem nunca e executada duas vezes.
    s.seen = [...s.seen, ...fresh.map((m) => m.id)].slice(-500); s.busy = true; this.store.save();
    try { await this.handle(fresh); }
    catch (e) {
      console.error('[assistente]', e.message);
      await this.say(`Não consegui tratar o teu pedido: ${e.message}`).catch(() => {});
    } finally { s.busy = false; this.store.save(); }
    return true;
  }

  async handle(msgs) {
    const line = (m) => (m.kind === 'image'
      ? `[o dono enviou uma imagem: vê-a com ver_imagem, messageId ${m.id}]${m.text.trim() && m.text.trim() !== '[Imagem]' ? `\n${m.text.trim()}` : ''}` : m.text.trim());
    const unread = msgs.filter((m) => !line(m));
    const text = msgs.map(line).filter(Boolean).join('\n');
    if (!text) return this.say('Recebi, mas não consegui ler. Escreve em texto, por favor.');

    const b = this.s.batch;
    // So conta uma aprovacao escrita, e depois de a lista ter sido mostrada.
    if (b?.shownAt && Date.now() - b.shownAt < 12 * 3_600_000 && msgs.every((m) => m.kind === 'text' && Date.parse(m.at) >= b.shownAt - 1000)) {
      const ns = parseApproval(text, { items: b.items.filter((i) => i.status === 'pending'), confirm: b.confirm, awaiting: b.awaiting });
      if (ns) return this.execute(ns);
    }
    if (b?.confirm) { b.confirm = null; this.store.save(); }
    await this.think(text + (msgs.some((m) => m.kind === 'audio') ? '\n[transcrito de um áudio]' : '') + (unread.length ? `\n[mais ${unread.length} mensagem(ns) que não consegui ler]` : ''));
  }

  async think(text) {
    const s = this.s;
    const now = new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo', dateStyle: 'full', timeStyle: 'short' });
    const prompt = [`[${now}, hora de Maputo]`, ...s.notes.map((n) => `[programa] ${n}`), `Mensagem do dono:\n${text}`].join('\n');
    const before = s.batch;
    const notice = setTimeout(() => { this.say('Estou a ver. Já te respondo.').catch(() => {}); }, this.noticeMs);
    let r;
    try {
      try { r = await this.claude.run(prompt, s.sessionId); }
      catch (e) { if (!s.sessionId || !e.noSession) throw e; r = await this.claude.run(prompt, null); }
    } catch (e) { throw new Error(`o Claude não respondeu (${e.message})`); }
    finally { clearTimeout(notice); }
    s.sessionId = r.sessionId; s.notes = []; this.store.save();
    if (r.text) await this.say(r.text);
    if (s.batch && s.batch !== before) await this.show();
    else if (s.batch?.askConfirm) {
      s.batch.askConfirm = false; this.store.save();
      const items = s.batch.items.filter((i) => s.batch.confirm.includes(i.n));
      await this.say(`Vou enviar:\n${items.map((i) => `${i.n}. ${label(i)}`).join('\n')}\n\nResponde *sim* para enviar.`);
      s.batch.awaiting = true; this.store.save();
    } else if (!r.text) await this.say('Não tenho nada a acrescentar.');
  }

  // Os textos sao mostrados pelo programa, tal e qual vao sair.
  async show() {
    const b = this.s.batch;
    await this.say(b.items.map((i) => (i.kind === 'leiz'
      ? `*${i.n}. ${label(i)}*\n${i.enabled ? 'Ligar' : 'Desligar'} a Leiz nesta conversa.`
      : `*${i.n}. ${label(i)}*: ${i.context}${i.open24 ? '' : '\n⏳ Fora das 24 h'}${i.handBack ? '' : '\n👥 Fica com a equipa'}\n> ${i.text.replace(/\n/g, '\n> ')}`)).join('\n\n'));
    await this.say(b.items.length === 1 ? 'Envio? Responde *sim, envia*, ou diz-me o que mudar.'
      : `Envio as ${b.items.length}? Responde *sim, envia todas* ou, por exemplo, *envia 1 e 3*. Também podes pedir mudanças.`);
    b.shownAt = Date.now(); b.awaiting = true; this.store.save();
  }

  async execute(ns) {
    const s = this.s, b = s.batch;
    b.confirm = null; b.awaiting = false; this.store.save();
    const items = b.items.filter((i) => ns.includes(i.n));
    if (items.length > 3) await this.say(`Vou enviar ${items.length}, com intervalos. Aviso-te no fim.`);
    const done = [], failed = [], ids = [];
    for (const [k, i] of items.entries()) {
      if (k) await wait(items[k - 1].kind === 'leiz' ? 0 : i.open24 === false ? this.closedGapMs : this.gapMs);
      i.status = 'sending'; this.store.save();
      try {
        const r = i.kind === 'leiz'
          ? await this.klaru.tool('set_leiz_for_conversation', { contactId: i.contactId, enabled: i.enabled })
          : await this.klaru.tool('send_reply', { contactId: i.contactId, text: i.text, expectedLastMessageId: i.lastId, handBack: i.handBack });
        if (r.ok) {
          i.status = 'done'; done.push(i);
          if (r.json?.messageId) { s.sent = [...s.sent, { messageId: r.json.messageId, n: i.n, name: i.name, last4: i.last4 }].slice(-300); ids.push(r.json.messageId); }
          if (r.json?.handBackError) failed.push(`${label(i)}: enviada, mas não voltou à Leiz`);
        } else {
          const maybe = /PODE ter saido/i.test(r.text);
          i.status = maybe ? 'unknown' : 'failed';
          failed.push(`${label(i)}: ${maybe ? 'não sei se saiu, confirma no Klaru' : /escreveu entretanto/.test(r.text) ? 'escreveu entretanto' : /ja e nossa/.test(r.text) ? 'já tinha resposta' : (r.json?.error || 'o WhatsApp recusou')}`);
        }
      } catch (e) { i.status = 'unknown'; failed.push(`${label(i)}: a ligação caiu, não sei se saiu. Confirma no Klaru.`); }
      this.store.save();
    }
    const left = b.items.filter((i) => i.status === 'pending').map((i) => i.n);
    const lines = [done.length ? `✅ Feito: ${done.map(label).join(', ')}.` : 'Não saiu nenhuma.'];
    if (failed.length) lines.push(`⚠️ ${failed.join('\n⚠️ ')}`);
    if (left.length) lines.push(`Por enviar: ${list(left)}.`);
    s.notes.push(`O dono aprovou ${list(ns)}. ${lines.join(' ')}`); this.store.save();
    await this.say(lines.join('\n'));
    if (ids.length) await this.delivery(ids);
  }

  async delivery(ids) {
    await wait(this.deliveryMs);
    const all = [];
    for (let i = 0; i < ids.length; i += 20) {
      const r = await this.klaru.tool('check_delivery', { messageIds: ids.slice(i, i + 20) }).catch(() => null);
      all.push(...(r?.json?.messages || []));
    }
    const bad = all.filter((m) => m.status === 'FAILED').map((m) => `${m.name} (…${m.phoneLast4})`);
    const got = all.filter((m) => ['DELIVERED', 'READ'].includes(m.status)).length;
    const text = `📬 Chegaram ${got} de ${ids.length}.${bad.length ? ` Falharam: ${bad.join(', ')}.` : got < ids.length ? ' As outras saíram e ainda não têm confirmação.' : ''}`;
    // As que ainda nao chegaram voltam a ser vistas mais tarde.
    const open = ids.filter((id) => !['DELIVERED', 'READ', 'FAILED'].includes(all.find((m) => m.messageId === id)?.status));
    if (open.length) this.s.checks.push({ at: Date.now() + this.recheckMs, ids: open });
    this.s.notes.push(text); this.store.save();
    await this.say(text);
  }

  async recheck() {
    const s = this.s, c = s.checks[0];
    if (!c || Date.now() < c.at) return;
    // Um aviso agora tirava o sentido ao "sim" que o dono esta prestes a dar.
    if (s.batch?.awaiting && Date.now() - s.batch.shownAt < 1_800_000) return;
    const all = [];
    for (let i = 0; i < c.ids.length; i += 20) all.push(...((await this.klaru.tool('check_delivery', { messageIds: c.ids.slice(i, i + 20) })).json?.messages || []));
    const name = (m) => `${m.name || 'Sem nome'} (…${m.phoneLast4})`;
    const bad = all.filter((m) => m.status === 'FAILED').map(name);
    const open = all.filter((m) => !['DELIVERED', 'READ', 'FAILED'].includes(m.status)).map(name);
    const lost = c.ids.length - all.length;
    s.checks.shift();
    const lines = [];
    if (bad.length) lines.push(`Falharam: ${bad.join(', ')}.`);
    if (open.length) lines.push(`Continuam sem confirmação: ${open.join(', ')}.`);
    if (lost > 0) lines.push(`Não consegui ver o estado de ${lost}.`);
    s.notes.push(`Voltei a verificar as entregas. ${lines.join(' ') || 'As que faltavam já chegaram.'}`); this.store.save();
    if (lines.length) await this.say(`📬 Voltei a verificar as entregas. ${lines.join(' ')}`);
  }
}
