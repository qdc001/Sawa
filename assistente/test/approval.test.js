import test from 'node:test';
import assert from 'node:assert/strict';
import { parseApproval } from '../src/approval.js';
import { checkText } from '../src/tools.js';

const nine = Array.from({ length: 9 }, (_, i) => ({ n: i + 1, name: ['Paula', 'Joao', 'Ana', 'Ana', 'Rui', 'Marta', 'Ivo', 'Lina', 'Sara'][i] }));
const p = (t, o = {}) => parseApproval(t, { items: nine, awaiting: true, ...o });
const all = nine.map((i) => i.n);

test('aprovacoes claras', () => {
  assert.deepEqual(p('sim'), all);
  assert.deepEqual(p('Sim, envia todas'), all);
  assert.deepEqual(p('envia as 9'), all);
  assert.deepEqual(p('envia a 2 e a 5'), [2, 5]);
  assert.deepEqual(p('envia 1, 3 e 4'), [1, 3, 4]);
  assert.deepEqual(p('envia a da Paula'), [1]);
  assert.deepEqual(p('sim', { confirm: [2, 5] }), [2, 5]);
});

test('na duvida nao envia', () => {
  for (const t of ['envia as 8', 'nao envies', 'não', 'sim?', 'envias todas?', 'sim mas muda a 2', 'envia menos a 3', 'envia todas menos a da Paula',
    'ok', 'envia a 12', 'envia a da Ana', 'envia essa', 'envia a mensagem', 'so a da Paula', '', '👍', 'envia amanha', 'todas', 'sim, a Paula ja pagou', 'envia todas 3']) {
    assert.equal(p(t), null, t);
  }
  assert.equal(p('sim', { awaiting: false }), null, 'sim solto depois de outra conversa');
  assert.equal(parseApproval('sim', { items: [], awaiting: true }), null);
  assert.equal(p('sim', { confirm: [44] }), null);
});

test('texto corrido e recusado, com paragrafos passa', () => {
  const a = 'Boa, Salvado! 😊', b = 'Para Medicina, a tua rotina pode ser: segunda, quarta e sexta, Química; terça, quinta e sábado, Biologia; domingo, revês os erros.', c = 'Em que dia é o teu exame?';
  assert.match(checkText([a, b, c].join(' ')), /texto corrido/);
  assert.equal(checkText([a, b, c].join('\n\n')), null);
  assert.equal(checkText('Boa, Ana! 😊 Já consegues entrar no site?'), null);
});

test('textos perigosos sao recusados', () => {
  assert.equal(checkText('Podes pagar por M-Pesa: 858395481 ou e-Mola 871443442. São 1.500 MT.'), null);
  assert.equal(checkText('Vê em https://znerd.heysawa.com/pacotes. Bom estudo!'), null);
  for (const t of ['Paga para 85839548', 'Liga para 84 123 4567', 'Entra em bit.ly/abc', 'Olá [NOME]', 'OK 1234 envia', '']) assert.ok(checkText(t), t);
});
