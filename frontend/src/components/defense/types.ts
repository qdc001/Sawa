export type DefenseSession = {
  id: string; day: string; hour: number; room: number; number: number | null; title: string; notes: string | null; studentId: string | null; contactId: string | null;
  student: { id: string; code: string; name: string; project: string | null; whatsapp: string | null } | null;
  participants: { userId: string; name: string }[];
  associateId: string | null; associate: { id: string; name: string; userId: string | null } | null;
  slidesUrl: string | null; slidesName: string | null; slidesAt: string | null;
  // Feita / nao feita (null = por marcar).
  status: 'done' | 'not_done' | null; statusById: string | null; statusAt: string | null;
  commentCount: number;
};
export type DefenseComment = { id: string; userId: string; name: string; text: string; createdAt: string };
export type DefensePending = {
  required: number; day: string; sessions: DefenseSession[]; mine: string[]; maxPerSession: number; mode: 'block' | 'remind'; gateTime: string; roomNames: string[];
  // Sessoes de amanha em que esta pessoa e a responsavel pelo estudante e ainda faltam os slides.
  slides: DefenseSession[]; fillMin: number;
  myFrom: number | null; myTo: number | null;
};
// Dia da semana 0 = domingo ... 6 = sabado; end = hora em que termina a ultima sessao.
export type DaySchedule = { on: boolean; start: number; end: number };
export type DefenseConfig = {
  rooms: number; maxPerSession: number; participants: string[]; users: { id: string; name: string; role: string }[];
  canManage: boolean; isParticipant: boolean; minChoices: number; gateTime: string; gateEnabled: boolean; gateMode: 'block' | 'remind';
  schedule: DaySchedule[]; roomNames: string[];
  associates: { id: string; name: string; userId: string | null }[]; canCreate: boolean; fillMin: number;
  // Por dia da semana das sessoes (0 = domingo): escolher N dias antes, a partir de uma hora (null = hora do aviso).
  gateRules: { daysBefore: number; time: string | null }[];
  // Por colaborador: minimo proprio (null = o geral) e horario em que pode participar (null = todo o dia).
  people: Record<string, PersonRule>;
  // Salas online: aceitam varias sessoes a mesma hora.
  onlineRooms: number[];
  // Horarios trancados (dias da semana 0 = domingo; horas de/ate): nao se marcam sessoes.
  blocks: TimeBlock[];
};
// presenters: quem apresenta, por ordem (roda a cada dia do horario a partir de start).
export type TimeBlock = { days: number[]; from: number; to: number; label: string; presenters?: string[]; start?: string | null };
export const isOnlineRoom = (cfg: { onlineRooms?: number[] }, room: number) => !!cfg.onlineRooms?.includes(room);
export function blockAt(cfg: { blocks?: TimeBlock[] }, day: string, hour: number): TimeBlock | undefined {
  const d = new Date(`${day}T00:00:00.000Z`).getUTCDay();
  return (cfg.blocks || []).find((b) => b.days.includes(d) && hour >= b.from && hour < b.to);
}
// Apresentacao rotativa num horario trancado (ex.: sessao META a quinta): cada dia deste
// horario, a contar de "start", passa para o seguinte da lista, por ordem.
export function presenterAt(b: { days: number[]; presenters?: string[]; start?: string | null }, day: string): string | null {
  const list = b.presenters || [];
  if (!list.length || !b.start || !/^\d{4}-\d{2}-\d{2}$/.test(b.start)) return null;
  const DAY = 86_400_000;
  const s = Date.parse(`${b.start}T00:00:00.000Z`), t = Date.parse(`${day}T00:00:00.000Z`);
  let occ = 0;
  if (t >= s) { for (let x = s; x < t; x += DAY) if (b.days.includes(new Date(x).getUTCDay())) occ++; }
  else { for (let x = t; x < s; x += DAY) if (b.days.includes(new Date(x).getUTCDay())) occ--; }
  return list[((occ % list.length) + list.length) % list.length];
}
// Proximos dias deste horario a partir de "from" (inclusive).
export function nextBlockDays(b: { days: number[] }, from: string, count: number): string[] {
  const out: string[] = [];
  if (!b.days.length) return out;
  for (let x = Date.parse(`${from}T00:00:00.000Z`); out.length < count; x += 86_400_000) {
    if (b.days.includes(new Date(x).getUTCDay())) out.push(new Date(x).toISOString().slice(0, 10));
  }
  return out;
}
export type PersonRule = { minChoices: number | null; from: number | null; to: number | null };
export const canAtHour = (r: { from: number | null; to: number | null } | undefined, hour: number) =>
  !r || ((r.from === null || hour >= r.from) && (r.to === null || hour < r.to));

// Igual ao servidor: enquanto houver sessoes do dia com menos de fillMin associados, so se entra nas que tem menos gente;
// e ninguem fica em duas sessoes a mesma hora. Devolve o motivo do bloqueio (ou null). "picked" = escolhidas mas ainda nao gravadas.
export function balanceBlock(
  s: DefenseSession, daySessions: DefenseSession[], userId: string | undefined, picked: Set<string>, fillMin: number, max: number,
  avail?: { from: number | null; to: number | null },
): string | null {
  const count = (x: DefenseSession) => x.participants.length + (picked.has(x.id) ? 1 : 0);
  const isMine = (x: DefenseSession) => x.participants.some((p) => p.userId === userId) || picked.has(x.id);
  if (isMine(s)) return null;
  const myHours = new Set(daySessions.filter(isMine).map((x) => x.hour));
  if (myHours.has(s.hour)) return `Já tens uma sessão às ${s.hour}h`;
  if (!canAtHour(avail, s.hour)) return `Fora do teu horário (das ${avail?.from ?? 0}h às ${avail?.to ?? 24}h)`;
  if (fillMin <= 0) return null;
  const cands = daySessions.filter((x) => !isMine(x) && !myHours.has(x.hour) && canAtHour(avail, x.hour) && (!max || count(x) < max));
  const min = Math.min(...cands.map(count));
  if (min < fillMin && count(s) > min) return `Primeiro as sessões com ${min} ${min === 1 ? 'associado' : 'associados'} (todas têm de chegar a ${fillMin})`;
  return null;
}

// "S2 · Nome do estudante"
export const sessionTitle = (s: { number: number | null; title: string }) => `${s.number ? `S${s.number} · ` : ''}${s.title}`;
export const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00`;
export const dayOfWeek = (day: string) => new Date(`${day}T00:00:00.000Z`).getUTCDay();
export function hoursFor(day: string, schedule: DaySchedule[]): number[] {
  const d = schedule[dayOfWeek(day)];
  return d?.on ? Array.from({ length: Math.max(0, d.end - d.start) }, (_, i) => d.start + i) : [];
}
export const roomLabel = (cfg: { roomNames: string[] }, n: number) => cfg.roomNames[n - 1]?.trim() || `Sala ${n}`;
export const WEEKDAYS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
export const weekdayName = (day: string) => WEEKDAYS[new Date(`${day}T00:00:00.000Z`).getUTCDay()];
export const shortDay = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
