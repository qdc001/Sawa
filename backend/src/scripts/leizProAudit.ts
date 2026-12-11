// Testes das correcoes da auditoria de 01/12/2026 (486 conversas reais).
// Cada caso e um erro visto nas conversas; nao pode voltar a acontecer.
//
// Uso: OLLAMA_URL=http://127.0.0.1:1 DATABASE_URL=postgresql://x:y@localhost:5432/z \
//      npx ts-node --transpile-only src/scripts/leizProAudit.ts

import { runTurn, reguaTurn, reguaDue, checkImprovised, fuStageOf, singularFalta, INITIAL_STATE, type LeizProState } from '../lib/leizpro/engine';
import { proposeSlots } from '../lib/leizpro/schedule';
import { understand, recommendPackage } from '../lib/leizpro/understand';
import { splitForTemplate } from '../lib/metaCloud';

let fails = 0;
let total = 0;
function ok(cond: boolean, label: string, extra = '') {
  total += 1;
  if (!cond) fails += 1;
  console.log(`${cond ? 'OK   ' : 'FALHA'} ${label}${!cond && extra ? `\n      -> ${extra}` : ''}`);
}

const B: LeizProState = { ...INITIAL_STATE, name: 'Ana', university: 'UEM', course: 'Direito' };
const AT = new Date(Date.now() + 6 * 3600_000).toISOString();
const AFTER_PDF: LeizProState = {
  ...B, step: 'pdf_sent', lastKey: 'packagesPdf', lastQuestion: 'packagesPdf',
  regua: { startAt: AT, sent: 0 },
  offered: [{ iso: AT, label: 'hoje às 18h' }],
};
const M = (h: number, min = 0) => new Date(Date.UTC(2026, 11, 1, h - 2, min)); // hora de Maputo

async function main() {
  console.log('== Proximo contacto (sem dinheiro / hesitante) ==');
  {
    const [a] = proposeSlots(M(11, 10));
    const h = new Date(a.iso).getUTCHours() + 2;
    ok(h - 11 >= 4 || !a.label.startsWith('hoje'), 'proposta de contacto nunca daqui a 1-2 horas', a.label);
    const [b] = proposeSlots(M(11, 10), true);
    ok(b.label.startsWith('amanhã'), 'notToday: sempre amanha', b.label);
  }
  for (const msg of ['consigo sim', 'Vou tentar']) {
    const st: LeizProState = { ...B, step: 'ambassador', lastKey: 'noMoney', lastQuestion: 'noMoney' };
    const r = await runTurn(st, msg);
    const txt = r.d.parts.join(' ');
    ok(!/\bhoje às\b/.test(txt), `sem dinheiro -> "${msg}": contacto nao e hoje`, txt.slice(0, 200));
  }

  console.log('\n== Depois dos pacotes ==');
  {
    const r = await runTurn(AFTER_PDF, 'Quero apenas História');
    ok(r.d.action !== 'wait', '"Quero apenas Historia" nao e "aceitou o dia"', r.d.reason);
    const r2 = await runTurn(AFTER_PDF, 'Sim, já decidi');
    ok(r2.d.next.lastKey === 'askPackage', '"Sim, ja decidi" -> com qual pacote', r2.d.reason);
    const r3 = await runTurn(AFTER_PDF, 'Sim');
    ok(r3.d.action === 'wait', '"Sim" ao dia combinado -> espera', r3.d.reason);
    const st4: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'liked', lastQuestion: 'liked' };
    const r4 = await runTurn(st4, 'Está bem');
    ok(r4.d.next.step !== 'account_help', '"Esta bem" depois dos pacotes nao e "criar a conta"', r4.d.reason);
  }

  console.log('\n== Preco e escolha do pacote ==');
  for (const q of ['Quantos meticais?', 'Quanto cobras?', 'E quanto?', 'Como é feito o pagamento?']) {
    const u = await understand(q, '', null as any, [], { skipModel: true } as any);
    ok(['pergunta_preco', 'quer_pagar'].includes(u.intent), `"${q}" e pergunta de preco/pagamento`, u.intent);
  }
  for (const [q, pkg] of [['vou ficar com b', 'B'], ['Vou ficar com o de 390', 'B'], ['quero o de 570', 'D']] as const) {
    const u = await understand(q, '', null as any, [], { skipModel: true } as any);
    ok(u.pkg === pkg, `"${q}" -> Pacote ${pkg}`, String(u.pkg));
  }
  {
    const r = recommendPackage(2, 1);
    ok(r.total === 390 && r.pkg === 'B', 'recommendPackage usa a tabela actual (B = 390)', JSON.stringify(r));
    const st: LeizProState = { ...AFTER_PDF, lastKey: 'liked', lastQuestion: 'liked' };
    const d = (await runTurn(st, 'Quero o pacote B')).d;
    ok(/390 MZN/.test(d.parts.join(' ')), 'canais de pagamento com o pacote e o valor', d.parts[0]);
  }
  {
    const st: LeizProState = { ...B, step: 'diagnosis', lastKey: 'priceFirst', lastQuestion: 'askCourse' };
    const d = (await runTurn(st, 'Paga-se?')).d;
    ok(!/^Sim\b/.test(d.parts[0] || ''), '"Paga-se?" nao recebe "Sim! ... e gratis"', d.parts[0]);
  }

  console.log('\n== Sim longo e compromisso ==');
  for (const msg of ['Claro que estou mesmo comprometido', 'Garanto que darei o meu melhor', 'Estou disposto a estudar com seriedade', '100%']) {
    const st: LeizProState = { ...B, step: 'ask_commitment', lastKey: 'vaccineCommitment', lastQuestion: 'vaccineCommitment' };
    const d = (await runTurn(st, msg)).d;
    ok(d.next.step === 'pdf_sent', `"${msg}" -> envia os pacotes`, d.reason);
  }
  {
    const st: LeizProState = { ...B, step: 'ask_online', lastKey: 'vaccineOnline', lastQuestion: 'vaccineOnline' };
    const d = (await runTurn(st, 'Não sei')).d;
    ok(d.next.lastKey !== 'presencial', '"Nao sei" ao online nao recebe o texto do presencial', d.reason);
  }

  console.log('\n== Nomes ==');
  for (const [txt, want] of [['Ana, UEM', 'Ana'], ['Lurdes 😊', 'Lurdes']] as const) {
    const u = await understand(txt, '', 'name' as any, [], { skipModel: true } as any);
    ok(u.name === want, `"${txt}" -> nome ${want}`, String(u.name));
  }
  for (const txt of ['Sofala', 'Cidade', 'Ul-enfermagem', 'Geografia']) {
    const u = await understand(txt, '', 'name' as any, [], { skipModel: true } as any);
    ok(!u.name, `"${txt}" nao e um nome`, String(u.name));
  }
  ok(splitForTemplate('Conseguiste ver?', 'Manuel_Znerd')[0] === 'tudo bem?', 'modelo da Meta sem nome do perfil "Manuel_Znerd"');
  ok(splitForTemplate('Conseguiste ver?', 'ameliacossa757')[0] === 'tudo bem?', 'modelo da Meta sem nome do perfil "ameliacossa757"');

  console.log('\n== Verificacao da resposta escrita pelo Gemini ==');
  ok(checkImprovised(['Combinado! Falamos amanhã às 18h.'], 'factos', 'amanha as 18h') === null, 'aceita a hora dita na conversa (18h)');
  ok(checkImprovised(['O Pacote D custa 999 MZN.'], 'Pacote D 570 MZN') !== null, 'recusa um preco inventado');

  console.log('\n== Regua e follow-ups ==');
  {
    const st: LeizProState = { ...B, course: 'Ensino de Coisas Raras', university: 'UniX', step: 'pdf_sent', regua: { startAt: new Date().toISOString(), sent: 0 } };
    const t = reguaTurn(st);
    ok(t.parts.length > 0 && !/\{|\[/.test(t.parts.join(' ')), 'regua sem curso nos editais: sai o contacto 1 generico', t.parts.join(' / '));
    ok(!/estive a ajudar/i.test(t.parts.join(' ')), 'regua sem estudante inventada');
  }
  ok(fuStageOf({ ...INITIAL_STATE, step: 'diagnosis', lastKey: 'greeting', lastQuestion: 'greeting' }) === 'greet', 'sem resposta a saudacao: ha follow-up');

  ok(fuStageOf({ ...B, step: 'pdf_sent', regua: null, lastKey: null, lastQuestion: null }) === 'package', 'devolvida depois dos pacotes sem regua: tem follow-up');
  ok(fuStageOf({ ...B, step: 'pdf_sent', regua: { startAt: new Date().toISOString(), sent: 3 }, lastKey: 'reguaFarewell', lastQuestion: 'reguaFarewell' }) === null, 'depois da despedida da regua: nada mais');
  ok(fuStageOf({ ...B, step: 'followup', lastKey: 'notNow', lastQuestion: 'notNow', offered: [{ iso: new Date().toISOString(), label: 'amanhã às 9h' }] }) === 'checkin', '"agora nao" com dia combinado: o contacto acontece (como esta a correr o capitulo 1)');
  {
    const st: LeizProState = { ...B, step: 'pdf_sent', regua: { startAt: new Date().toISOString(), sent: 0 }, course: 'Línguas', examSubjects: ['Inglês', 'Português'] };
    ok(!/Inglês/.test(reguaTurn(st).parts.join(' ')), 'regua nao propoe Ingles (em producao)');
  }
  {
    const st: LeizProState = { ...B, step: 'sn_choice', lastKey: 'superNerdAsk', lastQuestion: 'superNerdAsk' };
    const q = (await runTurn(st, 'hmm')).d;
    const last = q.parts[q.parts.length - 1] || 'x';
    const hist = [`Zona Nerd: ${last}`, 'Estudante: hmm', `Zona Nerd: ${last}`, 'Estudante: hmm'];
    const d = (await runTurn(st, 'hmm', undefined, hist)).d;
    ok(q.action !== 'send_text' || d.action === 'handoff', 'nunca a mesma pergunta pela 3.a vez', d.reason);
  }
  {
    const u = await understand('Quero testar antes', '', null as any, [], { skipModel: true } as any);
    ok(u.intent === 'gratis', '"Quero testar antes" -> capitulo 1 gratis (nao os canais de pagamento)', u.intent);
  }

  {
    const st: LeizProState = { ...INITIAL_STATE, step: 'diagnosis', name: 'Enoqueta', university: 'UP', lastKey: 'askCourse', lastQuestion: 'askCourse' };
    const d = (await runTurn(st, 'Geografia')).d;
    ok(!/ainda n[aã]o est[aá] dispon/i.test(d.parts.join(' ')), 'curso Geografia no diagnostico: sem aviso de disciplina em producao', d.parts.join(' / '));
    const st2: LeizProState = { ...B, step: 'sn_choice', lastKey: 'superNerdAsk', lastQuestion: 'superNerdAsk' };
    const d2 = (await runTurn(st2, 'Quero Inglês e Português')).d;
    const i = d2.parts.findIndex((p) => /em produ|ainda n[aã]o est/i.test(p));
    ok(i < 0 || !/^(Olá|Ola|Boa|Prazer|Óptimo|Certo|Combinado)\b/.test(d2.parts[i + 1] || ''), 'aviso de disciplina em producao nunca antes da saudacao', d2.parts.join(' / '));
  }

  {
    // 01/12, Enoqueta: "9h e sera muito puxado para mim" -> pergunta a hora; depois "as 15h" -> combinado.
    const nine = new Date(Date.now() + 20 * 3600_000); nine.setUTCHours(7, 0, 0, 0);
    if (nine.getTime() < Date.now()) nine.setUTCDate(nine.getUTCDate() + 1);
    const st: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'packagesPdf', lastQuestion: 'packagesPdf',
      regua: { startAt: nine.toISOString(), sent: 0 }, offered: [{ iso: nine.toISOString(), label: 'amanhã às 9h' }] };
    const d = (await runTurn(st, '9h é será muito puxado para mim')).d;
    ok(d.next.lastKey === 'otherTime' && !/9h/.test(d.parts.join(' ')), '"9h e muito puxado" -> pergunta a hora (sem voltar a propor as 9h)', d.parts.join(' / '));
    const d2 = (await runTurn(d.next, 'Às 15h')).d;
    ok(d2.action === 'wait' && !!d2.next.regua && new Date(d2.next.regua.startAt).getUTCHours() === 13, '"As 15h" -> contacto combinado para as 15h', `${d2.reason} ${d2.next.regua?.startAt}`);
  }

  console.log('\n== Varredura de objeccoes (01/12, respostas reais) ==');
  {
    const t9 = new Date(Date.now() + 20 * 3600_000); t9.setUTCHours(7, 0, 0, 0); if (t9.getTime() < Date.now()) t9.setUTCDate(t9.getUTCDate() + 1);
    const PDF: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'packagesPdf', lastQuestion: 'packagesPdf', regua: { startAt: t9.toISOString(), sent: 0 }, offered: [{ iso: t9.toISOString(), label: 'amanhã às 9h' }] };
    const LIKED: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'liked', lastQuestion: 'liked' };
    const REG: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'reguaContact1', lastQuestion: 'reguaContact1', regua: { startAt: new Date(Date.now() - 86_400_000).toISOString(), sent: 1 } };
    const COMMIT: LeizProState = { ...B, step: 'ask_commitment', lastKey: 'vaccineCommitment', lastQuestion: 'vaccineCommitment' };
    const PAY: LeizProState = { ...B, step: 'paying', lastKey: 'payFollowup', lastQuestion: 'payFollowup', pkg: 'Pacote B (390 MZN)', payFollow: { at: new Date().toISOString(), sent: true } };
    const AMB: LeizProState = { ...B, step: 'ambassador', lastKey: 'ambNo', lastQuestion: 'ambNo' };
    const cases: [LeizProState, string, (d: any) => boolean, string][] = [
      [PDF, 'Percebi, mas tenho uma questão.', (d) => /pede a duvida/.test(d.reason) && /qual é a tua dúvida/.test(d.parts.join(' ')), 'pede a duvida (nao "aceitou o dia")'],
      [PDF, 'Oi, Boa tarde!', (d) => /so cumprimentou/.test(d.reason) && /em que te posso ajudar/.test(d.parts.join(' ')), 'so cumprimento: "em que te posso ajudar?" (nao "a tarde")'],
      [PDF, 'Mesmo agora, pode ser!', (d) => d.next.lastKey === 'askPackage', '"mesmo agora" -> com qual dos pacotes'],
      [PDF, 'Sim, mas às 20h', (d) => d.action === 'wait', '"sim, mas as 20h" -> remarca'],
      [LIKED, 'Não consegui aderir ao link.', (d) => d.next.lastKey === 'linkProblem', 'problema no link (nao "agora nao")'],
      [LIKED, 'Não está aceitar entrar', (d) => d.next.lastKey === 'accessProblem', 'nao consegue entrar (nao "agora nao")'],
      [LIKED, 'Queria matemática infelizmente agora n tenho o dinheiro assim q conseguir irei entrar', (d) => !['accessProblem', 'linkProblem'].includes(d.next.lastKey), 'falta de dinheiro nao e problema de acesso'],
      [LIKED, 'Vou abrir e depois digo', (d) => d.action === 'wait', '"vou abrir e depois digo" -> espera'],
      [REG, 'Ainda nao decidi', (d) => d.next.lastKey === 'stillDeciding', 'ainda a decidir (nao "agora nao")'],
      [COMMIT, 'Darei o meu melhor', (d) => d.next.step === 'pdf_sent', '"darei o meu melhor" -> pacotes'],
      [COMMIT, 'Estou em dúvidas se vou ou não', (d) => d.next.step !== 'pdf_sent', '"estou em duvidas" nao e um sim'],
      [PAY, 'Ainda', (d) => d.next.lastKey === 'payLater', '"Ainda" a "conseguiste pagar?" -> combinado, sem pagamento'],
      [AMB, 'Só conheço uma pessoa', (d) => d.next.lastKey === 'ambNoOne', '"so conheco uma pessoa" -> resposta do guia'],
    ];
    for (const [st, msg, test, label] of cases) {
      const d = (await runTurn(st, msg)).d;
      ok(test(d), `"${msg}": ${label}`, `${d.action} ${d.next.lastKey} ${d.reason}`);
    }
  }

  console.log('\n== Audio ==');
  {
    const st: LeizProState = { ...B, step: 'connection', lastKey: 'connection', lastQuestion: 'connection' };
    const d = (await runTurn(st, '[AUDIO]')).d;
    ok(d.action === 'send_text' && d.next.lastKey === 'nonText', 'audio: pede logo para escrever', d.reason);
  }

  console.log('\n== 03/12: sticker, "O mesmo", repeticoes ==');
  {
    const pay: LeizProState = { ...B, step: 'paying', pkg: 'Pacote B (390 MZN)', lastKey: 'payChannels' } as unknown as LeizProState;
    const d = (await runTurn(pay, '[IMAGE] [Sticker]')).d;
    ok(d.action === 'wait', 'sticker depois dos canais: nao e comprovativo, nao responde', `${d.action} ${d.reason}`);
    const img = (await runTurn(pay, '[IMAGE] [Imagem]')).d;
    ok(img.action === 'handoff', 'imagem depois dos canais: continua a ir a equipa (comprovativo?)', img.action);
    const pdf: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'reguaContact1', name: 'Leonisia', course: 'Economia', university: 'UEM' } as LeizProState;
    const hist = ['Zona Nerd: Olá, Leonisia! 😊 Estive a ajudar uma estudante que também vai fazer Economia. Escolheu o Pacote D (Matemática e Português, 2 meses) e já vai no capítulo 3. Já decidiste com qual pacote vais ficar?'];
    const s = (await runTurn(pdf, 'O mesmo', undefined, hist)).d;
    ok(s.action === 'send_text' && /Pacote D/.test(s.parts.join(' ')) && /871443442/.test(s.parts.join(' ')), '"O mesmo" a regua com o Pacote D: fica com o D e recebe os canais', s.parts.join(' | ').slice(0, 120));
    const hist2 = ['Zona Nerd: Para 2 disciplinas há o Pacote B (1 mês) e o Pacote D (2 meses).'];
    const s2 = (await runTurn(pdf, 'O mesmo', undefined, hist2)).d;
    ok(!/871443442/.test(s2.parts.join(' ')), '"O mesmo" com dois pacotes na mensagem: nao adivinha', s2.reason);
    const { alreadySaid } = await import('../lib/leizpro/engine');
    const last = 'Zona Nerd: Caso tenhas alguma dúvida, podes deixar ficar. Vê com calma e abre o capítulo 1 de Português ou de História. Posso falar contigo hoje às 18h para me dizeres com qual pacote vais ficar?';
    ok(alreadySaid('Caso tenhas alguma dúvida, podes deixar ficar.\n\nVê com calma e abre o capítulo 1 de Português ou de História. Posso falar contigo hoje às 18h para me dizeres com qual pacote vais ficar?', [last]), 'repeticao: a mensagem anterior inteira e detectada');
    ok(!alreadySaid('Combinado, Juliana! 😊 Fico à espera do teu contacto às 18h então.', [last]), 'repeticao: uma resposta nova nao e cortada');
    const laura = 'Zona Nerd: Percebo, Laura. Muita gente passa por isso. Na Zona Nerd, temos conteúdos para as disciplinas do curso no qual pretendes admitir. Os estudos começam pelos tópicos mais simples. Estás à vontade para estudar online, pelo telemóvel?';
    ok(alreadySaid('Na Zona Nerd, temos conteúdos para as disciplinas do curso no qual pretendes admitir.\n\nOs estudos começam pelos tópicos mais simples.\n\nEstás à vontade para estudar online, pelo telemóvel?', [laura]), 'repeticao: paragrafos copiados da mensagem anterior sao detectados');
  }

  console.log('\n== 03/12: so "ja pagou" conta como pago ==');
  {
    const { PAID_RE } = await import('../lib/leizpro/engine');
    const notPaid = [
      'Estes são os canais de pagamento 😊 - 871443442 - Absalão Mate. Após o pagamento, peço que mandes o comprovativo por aqui, no WhatsApp. Assim que validarmos o pagamento, o teu acesso fica activo.',
      'Olá, Marta! 😊 Conseguiste fazer o pagamento? Assim que mandares o comprovativo, activamos o teu acesso no mesmo dia.',
      'Olá, Juvência. Quando fizeres o pagamento, manda o comprovativo por aqui e eu activo logo. 😊',
    ];
    const paid = [
      'Boas notícias, Afiza! 🎉 O teu pagamento já foi validado e o acesso está activo. Entra em znerd.heysawa.com',
      'Boas notícias, Maria! 🎉 O teu acesso já está activo: tens todos os capítulos de Matemática e Física até 31 de Dezembro.',
      'Recebemos o teu pagamento, obrigada!',
    ];
    for (const t of notPaid) ok(!PAID_RE.test(t), `nao e pago: "${t.slice(0, 50)}..."`);
    for (const t of paid) ok(PAID_RE.test(t), `pago: "${t.slice(0, 50)}..."`);
  }

  // 07/12: de manha (antes das 9h), "9h" sem dia lia-se "hoje as 9h" em vez da proposta.
  {
    console.log('\n== Hora da proposta sem dia, a qualquer hora do dia');
    const { parseTimeChoice } = await import('../lib/leizpro/schedule');
    const offer = [{ iso: '2026-12-08T07:00:00.000Z', label: 'amanhã às 9h' }];
    for (const nowIso of ['2026-12-07T06:10:00.000Z', '2026-12-07T13:00:00.000Z', '2026-12-07T19:30:00.000Z']) {
      const tc: any = parseTimeChoice('9h é será muito puxado para mim', offer, new Date(nowIso));
      ok(tc.kind === 'slot' && tc.at.toISOString() === offer[0].iso, `"9h" e a proposta (agora ${nowIso.slice(11, 16)} UTC)`, JSON.stringify(tc));
    }
    const tc2: any = parseTimeChoice('Às 15h', offer, new Date('2026-12-07T06:10:00.000Z'));
    ok(tc2.kind === 'slot' && tc2.at.toISOString() === '2026-12-07T13:00:00.000Z', '"As 15h" de manha -> hoje as 15h', JSON.stringify(tc2));
  }

  // 08/12 (Edimilson): depois de um follow-up, a pergunta colada era a mensagem inteira com "Ola, X!".
  {
    console.log('\n== Pergunta da etapa depois de um follow-up');
    const { followupQuestion } = await import('../lib/leizpro/engine');
    const cases: [string, string][] = [
      ['Olá, Edimilson! 😊 Já viste os pacotes com calma? Já decidiste com qual pacote vais ficar?', 'Já viste os pacotes com calma? Já decidiste com qual pacote vais ficar?'],
      ['Olá, Ana! 😊 Ficou alguma dúvida sobre os pacotes? Para 2 disciplinas, o que faz mais sentido para ti: 1 mês ou 2 meses?', 'Ficou alguma dúvida sobre os pacotes? Para 2 disciplinas, o que faz mais sentido para ti: 1 mês ou 2 meses?'],
      ['Olá, Ana! 😊\n\nEstive a ajudar uma estudante que também vai fazer Direito.\n\nLembrei-me de ti. Já decidiste com qual pacote vais ficar?\n\nSherone, Znerd.', 'Já decidiste com qual pacote vais ficar?'],
    ];
    for (const [t, want] of cases) { const got = followupQuestion(t); ok(got === want, `"${t.slice(0, 40)}..." -> so a pergunta`, String(got)); }
    ok(followupQuestion('Olá, Ana. Vou deixar-te à vontade. 😊 O capítulo 1 continua grátis.') === null, 'sem pergunta -> nada colado');
  }

  // 07/12: a resposta a "pago na terca" repete o dia ("Fico a espera do teu comprovativo na terca-feira").
  {
    console.log('\n== Dia prometido do pagamento na resposta');
    const { payPromiseLabel } = await import('../lib/leizpro/engine');
    const { payDayAt } = await import('../lib/leizpro/fuTiming');
    const now = new Date('2026-12-07T14:20:00.000Z'); // segunda, 16h20 em Maputo
    const cases: [string, string][] = [['na terca feira', 'amanhã'], ['amanha', 'amanhã'], ['so na sexta', 'na sexta-feira'],
      ['no sabado', 'no sábado'], ['dia 20', 'no dia 20'], ['no fim do mes', 'no fim do mês'], ['quando receber', 'quando conseguires']];
    for (const [t, want] of cases) {
      const got = payPromiseLabel(t, payDayAt(t, now), now);
      ok(got === want, `"${t}" -> "${want}"`, got);
    }
    const sat = new Date('2026-12-05T07:13:00.000Z'); // sabado de manha
    ok(payPromiseLabel('segunda', payDayAt('segunda', sat), sat) === 'na segunda-feira', '"Segunda" ao sabado -> "na segunda-feira"', payPromiseLabel('segunda', payDayAt('segunda', sat), sat));
    const d = runTurn({ ...B, step: 'paying', pkg: 'Pacote B (390 MZN)', lastKey: 'paymentChannels', lastQuestion: 'paymentChannels' } as any, 'Pago na sexta', undefined as any);
    const dd: any = d instanceof Promise ? await d : d;
    ok(dd.next?.lastKey !== 'payLater' || !dd.parts.some((p: string) => /\{quando\}/.test(p)), 'payLater sem {quando} por preencher', JSON.stringify(dd.parts));
  }

  // 07/12: sem o Gemini, "Vou sim!" / "Irei" / "Darei o meu maximo" iam para a equipa.
  {
    console.log('\n== Sim ao compromisso sem o modelo');
    for (const t of ['Vou sim!', 'Irei', 'Darei o meu máximo', 'Darei até o duplo', 'Irei sim']) {
      const u = await understand(t, '', null as any, [], { skipModel: true } as any);
      ok(u.intent === 'sim', `"${t}" e sim (deu ${u.intent})`);
    }
    for (const t of ['Vou tentar', 'Irei pensar', 'Irei sim, mas estou ocupado']) {
      const u = await understand(t, '', null as any, [], { skipModel: true } as any);
      ok(u.intent === 'nao', `"${t}" nao e sim (deu ${u.intent})`);
    }
    // 08/12 (Clotilde, Enola): frases de compromisso -> pacotes.
    const commit: LeizProState = { ...B, step: 'ask_commitment', lastKey: 'vaccineCommitment', lastQuestion: 'vaccineCommitment' };
    for (const t of ['Sim pretendo dar o melhor pra conseguir nos exames', 'Irei fazer de tudo para dar o melhor de mim', 'Farei de tudo']) {
      const dd: any = (await runTurn(commit, t)).d;
      ok(dd?.next?.step === 'pdf_sent', `"${t}" -> pacotes`, `${dd?.next?.step} ${dd?.reason}`);
    }
  }

  // Auditoria de 08/12 (745 conversas, 30 dias): respostas curtas lidas pela pergunta
  // anterior (P1) e perguntas respondidas antes de avancar (P6). Frases reais.
  {
    console.log('\n== Auditoria 08/12: respostas curtas e perguntas');
    const AT2 = new Date(Date.now() + 14 * 3600_000).toISOString();
    const PDF2: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'packagesPdf', lastQuestion: 'packagesPdf', regua: { startAt: AT2, sent: 0 }, offered: [{ iso: AT2, label: 'amanhã às 9h' }] };
    const HES: LeizProState = { ...PDF2, lastKey: 'hesitant', lastQuestion: 'hesitant' };
    const REG: LeizProState = { ...PDF2, lastKey: 'reguaContact1', lastQuestion: 'reguaContact1', regua: { startAt: new Date(Date.now() - 3600_000).toISOString(), sent: 1 } };
    const COM: LeizProState = { ...B, step: 'ask_commitment', lastKey: 'vaccineCommitment', lastQuestion: 'vaccineCommitment' };
    const ONL: LeizProState = { ...B, step: 'ask_online', lastKey: 'vaccineOnline', lastQuestion: 'vaccineOnline' };
    const run = async (st: LeizProState, t: string) => (await runTurn(st, t)).d;
    // "Posso falar contigo amanha as 9h?" -> confirmacao curta = aceitou (nao responder).
    for (const t of ['Tá bom', 'Crt', 'Certo.', 'Oksy', 'Está bm', 'Tudo bem... sem problemas', 'Ta certo', 'Podes crer', 'Haaa ta bem', 'Sim amanhã está bom']) {
      const d = await run(PDF2, t);
      ok(d.action === 'wait' && !!d.next.regua, `pacotes + "${t}" -> aceitou a hora (sem resposta)`, `${d.action} ${d.reason}`);
    }
    for (const t of ['Tá bom', 'Oksy', 'Está bm']) {
      const d = await run(HES, t);
      ok(d.action === 'wait', `hesitou + "${t}" -> aceitou falar depois`, `${d.action} ${d.reason}`);
    }
    // Ainda a ver / ja vi / paga depois.
    for (const t of ['Ainda a ver', 'Ainda não sei', 'Vou analisar']) {
      const d = await run(PDF2, t);
      ok(d.next.lastKey === 'takeYourTime' && d.parts.join(' ').includes('amanhã às 9h'), `pacotes + "${t}" -> ve com calma, falamos amanha as 9h`, `${d.action} ${d.reason}`);
    }
    for (const t of ['Ainda a ver', 'Ainda não sei']) {
      const d = await run(REG, t);
      ok(d.next.lastKey === 'stillDeciding', `regua + "${t}" -> ainda a decidir (nao "agora nao")`, `${d.action} ${d.reason}`);
    }
    for (const [st, t] of [[PDF2, 'Já vi'], [PDF2, 'Farei o pagamento esta semana'], [PDF2, '3 aulas e depois pago'], [REG, 'Farei o pagamento esta semana']] as const) {
      const d = await run(st, t);
      ok(d.next.lastKey === 'askPackage', `"${t}" -> com qual dos pacotes`, `${d.action} ${d.reason}`);
    }
    // Sem dinheiro com outras palavras.
    for (const t of ['Não estou preparado financeiramente', 'Estou falido', 'O dinheiro não está disponível']) {
      const d = await run(PDF2, t);
      ok(d.next.step === 'ambassador', `"${t}" -> Premio Embaixador`, `${d.action} ${d.reason}`);
    }
    ok((await run(PDF2, 'Não vou pagar nada')).next.step !== 'sn_choice', '"Nao vou pagar nada" nao e "quer pagar"');
    // Escolha do pacote.
    for (const [t, pk] of [['A', 'Pacote A'], ['Acho que vou ficar com b', 'Pacote B'], ['Vou ficar com 380', 'Pacote B']] as const) {
      const d = await run(PDF2, t);
      ok(d.next.step === 'paying' && String(d.next.pkg).startsWith(pk), `"${t}" -> ${pk}`, `${d.next.step} ${d.next.pkg}`);
    }
    // PDF que nao abre -> pacotes em texto.
    {
      const d = await run(PDF2, 'Não consigo abrir o ficheiro');
      ok(d.next.lastKey === 'packagesText' && d.parts.join(' ').includes('270 MZN'), '"Nao consigo abrir o ficheiro" -> pacotes em texto', `${d.action} ${d.reason}`);
    }
    // Compromisso.
    for (const t of ['Ta certo', 'Podes crer', 'Vou tentar dar o meu melhor', 'Espero!', 'Com tudo']) {
      const d = await run(COM, t);
      ok(d.action === 'send_pdf', `compromisso + "${t}" -> pacotes`, `${d.action} ${d.reason}`);
    }
    // Online.
    for (const t of ['Tudo bem.', 'Não tem problema', 'Tranquilo', 'Haaa ta bem']) {
      const d = await run(ONL, t);
      ok(d.next.step === 'ask_commitment', `online + "${t}" -> compromisso`, `${d.action} ${d.reason}`);
    }
    // P6: perguntas respondidas.
    {
      const d = await run(ONL, 'Sim. Quanto custa?');
      const txt = d.parts.join(' ');
      ok(d.next.step === 'ask_commitment' && /270 MZN/.test(txt) && /vais mesmo dar o teu melhor/.test(txt), '"Sim. Quanto custa?" no online -> valor + compromisso', `${d.next.step} ${txt.slice(0, 120)}`);
      const d2 = await run(ONL, 'Sim, é por chamada?');
      ok(d2.next.step === 'ask_commitment' && /videochamada/.test(d2.parts.join(' ')), '"Sim, e por chamada?" -> responde e segue', `${d2.next.step} ${d2.reason}`);
      const d3 = await run(ONL, 'Sim, mas como funciona?');
      ok(d3.next.step === 'ask_commitment' && /funciona assim/.test(d3.parts.join(' ')), '"Sim, mas como funciona?" -> responde e segue', `${d3.next.step} ${d3.reason}`);
    }
    for (const [st, t, key] of [[PDF2, 'Onde ficam?', 'whereOnline'], [ONL, 'Onde ficam localizados?', 'whereOnline'], [PDF2, 'Paga-se em prestações?', 'installments'], [PDF2, 'Quanto é?', 'priceList'], [PDF2, 'Tenho uma dúvida: é por chamada?', 'schedule']] as const) {
      const d = await run(st, t);
      ok(d.action === 'send_text' && d.next.lastKey === key, `"${t}" -> ${key}`, `${d.action} ${d.next.lastKey} ${d.reason}`);
    }
    {
      const d = await run(PDF2, 'Quanto é?');
      ok(/270 MZN/.test(d.parts.join(' ')) && /570 MZN/.test(d.parts.join(' ')), '"Quanto e?" depois dos pacotes -> tabela com os valores');
      const o = await run(ONL, 'Onde ficam localizados?');
      ok(!/presencial/i.test(o.parts.join(' ')), '"Onde ficam?" nao recebe o texto do presencial');
      const w = await run({ ...B, step: 'pdf_sent', lastKey: 'askPackage', lastQuestion: 'askPackage' }, 'Vou passar?');
      ok(!/honesto/.test(w.parts.join(' ')), 'Sherone no feminino ("sincera", nao "honesto")');
    }
    // "Pacote 3": confirma a letra; a resposta com a letra segue para o pagamento.
    {
      const d = await run(PDF2, 'Pacote 3');
      ok(d.next.lastKey === 'pkgWhich' && /A, B, C ou D/.test(d.parts.join(' ')), '"Pacote 3" -> confirma a letra', `${d.next.lastKey} ${d.reason}`);
      const d2 = await run(d.next, 'C');
      ok(d2.next.step === 'paying' && String(d2.next.pkg).startsWith('Pacote C'), '... "C" -> Pacote C e canais', `${d2.next.step} ${d2.next.pkg}`);
      const d3 = await run(PDF2, 'Quero o segundo pacote');
      ok(d3.next.lastKey === 'pkgWhich', '"Quero o segundo pacote" -> confirma a letra', d3.reason);
    }
    // "Nao quero": despedida e sem mais follow-ups.
    for (const [st, t] of [[PDF2, 'Não quero'], [REG, 'Não estou interessada'], [PDF2, 'Não vou pagar nada'], [REG, 'Não quero, obrigado']] as const) {
      const d = await run(st, t);
      ok(d.next.lastKey === 'notInterested' && fuStageOf(d.next) === null && !reguaDue(d.next), `"${t}" -> despedida, sem follow-ups`, `${d.next.lastKey} ${d.reason}`);
    }
    ok((await run(PDF2, 'Não quero agora')).next.lastKey !== 'notInterested', '"Nao quero agora" continua a ser "agora nao"');
    // "Sim + pergunta" com resposta no guia (exames anteriores, horas por dia).
    for (const [st, t, want, next] of [
      [COM, 'Sim. Mas vai ter exames anteriores?', /exames anteriores/, 'pdf_sent'],
      [COM, 'Sim, quantas horas por dia?', /algumas horas por dia/, 'pdf_sent'],
      [ONL, 'Sim, quantas horas por dia tenho de estudar?', /algumas horas por dia/, 'ask_commitment'],
    ] as const) {
      const d = await run(st, t);
      ok(d.next.step === next && want.test(d.parts.join(' ')), `"${t}" -> responde e segue`, `${d.next.step} ${d.reason}`);
    }
  }

  // ---------------------------------------------------------------------------
  {
    console.log('\n== Auditoria 09/12: nomes, universidade, confianca, modelo da Meta');
    const GREET: LeizProState = { ...INITIAL_STATE, step: 'diagnosis', lastKey: 'greeting', lastQuestion: 'greeting' };
    const run = async (st: LeizProState, t: string) => (await runTurn(st, t)).d;
    {
      const d = await run(GREET, 'Nome :Casaltina e prentedo ir pra\nEduardo molhane');
      ok(d.next.name === 'Casaltina' && d.next.university === 'UEM', '"Nome :Casaltina ... Eduardo molhane" -> Casaltina, UEM', `${d.next.name} ${d.next.university}`);
      const d2 = await run(GREET, 'Arquitetura, UEM');
      ok(d2.next.name !== 'Arquitetura' && !/Arquitetura!/.test(d2.parts.join(' ')), '"Arquitetura, UEM" -> o curso nao e o nome', `${d2.next.name} ${d2.parts.join(' ').slice(0, 60)}`);
      const d3 = await run(GREET, 'Sou Victor, uni lincungo');
      ok(d3.next.university === 'UniLicungo', '"uni lincungo" -> UniLicungo', `${d3.next.university}`);
      const d5 = await run(GREET, 'Edna,e estou a me preparar para U EM\nUniversidade pedagógica\nCorreção');
      ok(d5.next.name === 'Edna' && !/Correção/.test(d5.parts.join(' ')), '"Edna... / Universidade pedagogica / Correção" -> Edna (nao "Correção")', `${d5.next.name} ${d5.parts[0]}`);
      const d4 = await run(GREET, 'Jonasse Marcelino,estou a concorrer para Unilicongo...');
      ok(d4.next.university === 'UniLicungo', '"Unilicongo" -> UniLicungo', `${d4.next.university}`);
    }
    {
      const st: LeizProState = { ...INITIAL_STATE, step: 'diagnosis', name: 'Marla', lastKey: 'askUniCourse', lastQuestion: 'askUniCourse' };
      for (const t of ['Ainda estou a pensar no curso', 'Ainda não tenho o curso que quero fazer']) {
        const d = await run(st, t);
        ok(!d.next.university && !/candidatar na Ainda/.test(d.parts.join(' ')), `"${t}" nao e universidade`, `${d.next.university} ${d.parts.join(' ').slice(0, 80)}`);
      }
    }
    {
      const CONN: LeizProState = { ...B, step: 'connection', lastKey: 'connection', lastQuestion: 'connection' };
      const d = await run(CONN, 'Sim já tentei estudar \nE ainda estou a estudar, \nO mais difícil \nE resolver os exames passados');
      const txt = d.parts.join(' ');
      ok(!/Boa pergunta/.test(txt) && d.next.step !== 'connection', '"O mais dificil e resolver os exames passados" -> resposta, nao pergunta', `${d.next.step} ${txt.slice(0, 80)}`);
      const d2 = await run(CONN, 'Vai ter exames passados?');
      ok(/exames anteriores/.test(d2.parts.join(' ')), '"Vai ter exames passados?" continua a ser pergunta', d2.parts.join(' ').slice(0, 80));
    }
    {
      const COM: LeizProState = { ...B, step: 'ask_commitment', lastKey: 'vaccineCommitment', lastQuestion: 'vaccineCommitment' };
      const d = await run(COM, 'Podes confiar');
      ok(d.action === 'send_pdf', 'compromisso + "Podes confiar" -> pacotes (nao "o pagamento e seguro")', `${d.action} ${d.reason}`);
      const PAY: LeizProState = { ...B, step: 'paying', pkg: 'Pacote A', lastKey: 'paymentChannels', lastQuestion: 'paymentChannels' };
      const d2 = await run(PAY, 'Como posso confiar que vão mandar?');
      const txt = d2.parts.join(' ');
      ok(!/^É sim/.test(txt) && /activamos o teu acesso/.test(txt), '"Como posso confiar...?" -> sem "É sim"', txt.slice(0, 80));
    }
    {
      const PDF: LeizProState = { ...B, course: 'Direito', examSubjects: ['Português', 'História'], hardSubject: 'História', step: 'pdf_sent', lastKey: 'packagesPdf', lastQuestion: 'packagesPdf' };
      const d = await run(PDF, 'Fico com o pacote A.');
      ok(/Pacote A\*: História/.test(d.parts.join(' ')), 'Pacote A com a disciplina mais dificil (Historia, nao Portugues)', d.parts[0]);
      const d2 = await run({ ...PDF, hardSubject: null }, 'Fico com o pacote A.');
      ok(!/Pacote A\*: Português/.test(d2.parts.join(' ')), 'Pacote A sem disciplina mais dificil -> nao adivinha', d2.parts[0]);
    }
    {
      const ASK: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'askPackage', lastQuestion: 'askPackage' };
      const d = await run(ASK, '2');
      ok(d.next.lastKey === 'pkgWhich', '"Com qual dos pacotes?" + "2" -> confirma a letra', `${d.action} ${d.next.lastKey} ${d.reason}`);
      for (const t of ['B', 'D']) {
        const d2 = await run(d.next, t);
        ok(d2.next.step === 'paying' && String(d2.next.pkg).startsWith(`Pacote ${t}`), `... "${t}" -> Pacote ${t} e canais`, `${d2.next.step} ${d2.next.pkg}`);
      }
      const MON: LeizProState = { ...B, step: 'pdf_sent', lastKey: 'fuPkg1', lastQuestion: 'fuPkg1' };
      ok((await run(MON, '1')).next.lastKey !== 'pkgWhich', '"1 mes ou 2 meses?" + "1" nao pede a letra');
    }
    {
      ok(splitForTemplate('Daniel, muitos estudantes conseguem os 5 colegas.', 'Danilton').join(' | ') === 'Daniel! | Muitos estudantes conseguem os 5 colegas.', 'modelo da Meta: "Daniel, ..." usa Daniel (nao o perfil Danilton)', splitForTemplate('Daniel, muitos estudantes conseguem os 5 colegas.', 'Danilton').join(' | '));
      const s2 = splitForTemplate('Sem problema, Marla! 😊 A Zona Nerd prepara-te.', 'Marlajuliocumbe');
      ok(s2[0] === 'Marla!' && !/Marla/.test(s2[1]), 'modelo da Meta: "Sem problema, Marla!" sem nome repetido', s2.join(' | '));
      const s3 = splitForTemplate('Júlia, se agora não for o momento, diz-me.', 'Ju');
      ok(s3[0] === 'Júlia!', 'modelo da Meta: "Júlia, ..." usa Júlia (nao o perfil Ju)', s3.join(' | '));
    }
  }
  {
    // Ponto da situacao dos convites (10/12): "Faltam 1" -> "Falta só 1".
    ok(singularFalta('Faltam 1 para ganhares os 7 dias.') === 'Falta só 1 para ganhares os 7 dias.', 'ponto da situacao: "Faltam 1" fica no singular');
    ok(singularFalta('Faltam 3 para ganhares os 7 dias.') === 'Faltam 3 para ganhares os 7 dias.', 'ponto da situacao: "Faltam 3" fica igual');
    ok(singularFalta('Faltam 10 colegas.') === 'Faltam 10 colegas.', 'ponto da situacao: "Faltam 10" fica igual');
  }

  console.log(`\n==== ${total} verificacoes · ${fails} falhas`);
  if (fails) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
