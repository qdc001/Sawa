// Quando mandar o follow-up de uma etapa (guia v31, "Follow-ups por etapa").
//
// Olha para os tiques do WhatsApp da ultima mensagem nossa:
//  - ✓✓ azuis (viu e nao respondeu): 1.o follow-up 3 a 4 horas depois (ou no
//    dia seguinte, se ja for noite); 2.o no dia seguinte; 3.o dois dias depois.
//  - ✓✓ cinzentos (entregue, nao viu): nada no mesmo dia. Ao fim de 24 horas sem
//    ver, so o 1.o follow-up, a outra hora do dia. Se ao fim de 48 horas ainda
//    nao viu, uma ultima tentativa no dia seguinte e parar.
//  - ✓ um so tique (nao entregue): nada. O tempo conta a partir dos dois tiques.
//  - Nunca ficam azuis (confirmacao de leitura desligada): "viu" ao fim de 24 horas.
// Envia so das 8h as 9h, das 12h as 13h ou das 18h as 20h (hora de Maputo; 8h-9h desde 28/11).
// Maximo 3 por etapa; depois, a Reactivacao 2 a 3 semanas depois.
//
// Sem base de dados: o agendador e os testes usam exactamente esta funcao.

const OFFSET_MS = 2 * 3600_000; // Maputo = UTC+2
const HOUR = 3600_000;
const DAY = 24 * HOUR;

// Janelas de envio, em hora de Maputo: [inicio, fim).
// 03/12: janelas alargadas (8h-10h, 12h-14h, 17h-20h): com 40 envios por hora, as de
// 1 hora deixavam follow-ups acumulados de um dia para o outro.
export const SEND_WINDOWS: Array<[number, number]> = [[8, 10], [12, 14], [17, 20]];
export const REACTIVATION_DAYS = 16; // "2 a 3 semanas depois"

function localHour(d: Date): number {
  const l = new Date(d.getTime() + OFFSET_MS);
  return l.getUTCHours() + l.getUTCMinutes() / 60;
}

function windowOf(d: Date): number | null {
  const h = localHour(d);
  const i = SEND_WINDOWS.findIndex(([a, b]) => h >= a && h < b);
  return i < 0 ? null : i;
}

// Hora de Maputo (0-24, com minutos).
export function maputoHour(t = new Date()): number {
  return localHour(t);
}

// Agora dentro de uma janela de envio (12h-13h, 18h-20h de Maputo)?
export function inSendWindow(t = new Date()): boolean {
  return windowOf(t) !== null;
}

// Primeiro momento >= t dentro de uma janela de envio. avoid: indice de janela
// a evitar ("a outra hora do dia").
export function nextSendTime(t: Date, avoid: number | null = null): Date {
  const l = new Date(t.getTime() + OFFSET_MS);
  const y = l.getUTCFullYear(), m = l.getUTCMonth(), d = l.getUTCDate();
  for (let day = 0; day < 4; day++) {
    for (let i = 0; i < SEND_WINDOWS.length; i++) {
      if (i === avoid) continue;
      const [a, b] = SEND_WINDOWS[i];
      const start = new Date(Date.UTC(y, m, d + day, a) - OFFSET_MS);
      const end = new Date(Date.UTC(y, m, d + day, b) - OFFSET_MS);
      if (t.getTime() < start.getTime()) return start;
      if (t.getTime() < end.getTime()) return t;
    }
  }
  return t; // nao chega aqui
}

// Mesmo dia + n, a partir das 12h ("no dia seguinte", "dois dias depois").
function dayStart(t: Date, plusDays: number): Date {
  const l = new Date(t.getTime() + OFFSET_MS);
  return new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() + plusDays, 0) - OFFSET_MS);
}

// Guia v32 + decisao da equipa (26/11): o 1.o follow-up de pagamento sai no dia
// SEGUINTE ao que ele disse que pagava, as 12h. Le o dia da mensagem do estudante.
// das 12h desse dia (hora de Maputo). Sem dia concreto ("quando receber",
// "mais tarde"): null, e seguem-se as regras dos tiques.
const WEEKDAYS = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
export function payDayAt(text: string, now = new Date()): Date | null {
  const l = new Date(now.getTime() + OFFSET_MS);
  const y = l.getUTCFullYear(), m = l.getUTCMonth(), d = l.getUTCDate(), wd = l.getUTCDay();
  let plus: number | null = null;
  let dayOfMonth: number | null = null;
  if (/\bdepois de amanha\b/.test(text)) plus = 2;
  else if (/\bamanha\b/.test(text)) plus = 1;
  else if (/\bhoje\b/.test(text)) plus = 0;
  else if (/\b(proxima semana|semana que vem|semana seguinte)\b/.test(text)) plus = ((8 - wd) % 7) || 7;
  else if (/\b(fim|final) do mes\b/.test(text)) dayOfMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  else {
    const dm = text.match(/\bdia (\d{1,2})\b/);
    if (dm && +dm[1] >= 1 && +dm[1] <= 31) dayOfMonth = +dm[1];
    else {
      const i = WEEKDAYS.findIndex((w) => new RegExp(`\\b${w}\\b`).test(text));
      if (i >= 0) plus = ((i - wd + 7) % 7) || 7;
    }
  }
  let target: Date;
  // 1.o follow-up no dia SEGUINTE ao prometido, as 12h (decisao da equipa, 26/11).
  if (plus !== null) target = new Date(Date.UTC(y, m, d + plus + 1, 12) - OFFSET_MS);
  else if (dayOfMonth !== null) {
    const mm = dayOfMonth >= d ? m : m + 1;
    target = new Date(Date.UTC(y, mm, dayOfMonth + 1, 12) - OFFSET_MS);
  } else return null;
  // Hoje e ja passou das 12h: a janela seguinte (18h); depois das 20h, amanha.
  return target.getTime() < now.getTime() ? nextSendTime(now) : target;
}

export type Ticks = 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export type FuInput = {
  sent: number;                 // follow-ups desta etapa ja enviados (0..3; 4 = reactivacao feita)
  last: {                       // a ultima mensagem nossa (a pergunta da etapa ou o ultimo follow-up)
    status: Ticks;
    createdAt: Date;
    deliveredAt: Date | null;
    readAt: Date | null;
  };
  receiptsOff: boolean;         // o estudante responde mas as nossas mensagens nunca ficam azuis
  // Etapa 3.2 (guia v33): compasso proprio, mais espacado: 1.o um dia depois de
  // ver, 2.o 3 dias depois do 1.o, 3.o 5 dias depois do 2.o (fecha em ~9 dias).
  pace?: 'pay';
};

export type FuDue = { at: Date; kind: 'fu' | 'last' | 'reactivation'; why: string } | null;

export function fuDue(x: FuInput): FuDue {
  const { last } = x;
  if (x.sent >= 4) return null;
  // ✓ um so tique (ou falhou): nao mandar nada.
  if (last.status !== 'DELIVERED' && last.status !== 'READ') return null;
  const delivered = last.deliveredAt || last.readAt || last.createdAt;
  const seenAt = last.status === 'READ'
    ? (last.readAt || delivered)
    : x.receiptsOff ? new Date(delivered.getTime() + DAY) : null;

  if (x.sent === 3) {
    return { at: nextSendTime(new Date(last.createdAt.getTime() + REACTIVATION_DAYS * DAY)), kind: 'reactivation', why: `reactivacao, ${REACTIVATION_DAYS} dias depois do ultimo follow-up` };
  }

  if (x.pace === 'pay') {
    if (x.sent === 0) {
      if (seenAt) return { at: nextSendTime(dayStart(seenAt, 1)), kind: 'fu', why: 'pagamento: 1.o follow-up 1 dia depois de ver os canais' };
      return { at: nextSendTime(new Date(delivered.getTime() + DAY), windowOf(last.createdAt)), kind: 'fu', why: 'pagamento: nao viu (✓✓ cinzento), 1.o follow-up 24 horas depois' };
    }
    const gap = x.sent === 1 ? 3 : 5;
    return { at: nextSendTime(dayStart(last.createdAt, gap)), kind: seenAt ? 'fu' : 'last', why: `pagamento: ${x.sent + 1}.o follow-up, ${gap} dias depois do anterior${seenAt ? '' : ' (continua sem ver: ultima tentativa)'}` };
  }

  if (x.sent === 0) {
    if (seenAt) {
      return { at: nextSendTime(new Date(seenAt.getTime() + 3 * HOUR)), kind: 'fu', why: last.status === 'READ' ? 'viu (✓✓ azul) e nao respondeu: 3 a 4 horas depois' : 'confirmacao de leitura desligada: tratar como visto ao fim de 24 horas' };
    }
    // ✓✓ cinzento: 24 horas depois, a outra hora do dia.
    return { at: nextSendTime(new Date(delivered.getTime() + DAY), windowOf(last.createdAt)), kind: 'fu', why: 'nao viu (✓✓ cinzento): 1.o follow-up 24 horas depois, a outra hora do dia' };
  }

  // Do 2.o em diante, conta a partir do follow-up anterior (a ultima mensagem).
  // 02/12: "no dia seguinte" era as 8h do dia seguinte (12-13 horas depois de um
  // follow-up as 19h) e quem nao via recebia logo a despedida. Agora: pelo menos
  // 20 horas entre follow-ups; a despedida a quem nao viu so 48 horas depois.
  const atLeast = (t: Date, hours: number) => new Date(Math.max(t.getTime(), last.createdAt.getTime() + hours * HOUR));
  if (!seenAt) {
    return { at: nextSendTime(atLeast(dayStart(last.createdAt, 2), 48), windowOf(last.createdAt)), kind: 'last', why: 'continua sem ver (✓✓ cinzento) 48 horas depois: ultima tentativa e parar' };
  }
  if (x.sent === 1) return { at: nextSendTime(atLeast(dayStart(last.createdAt, 1), 20)), kind: 'fu', why: '2.o follow-up, no dia seguinte (pelo menos 20 horas depois)' };
  return { at: nextSendTime(atLeast(dayStart(last.createdAt, 2), 44)), kind: 'fu', why: '3.o follow-up (fecho da etapa), dois dias depois' };
}
