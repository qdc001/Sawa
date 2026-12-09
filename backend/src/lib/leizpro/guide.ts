// Textos da Leiz Pro (a assistente apresenta-se como Sherone), tirados do
// "Guia de Atendimento da Zona Nerd" (v31: follow-ups por etapa e Premio
// Embaixador para quem nao tem dinheiro).
//
// v26: o capitulo 1 de todas as disciplinas e gratis; do capitulo 2 em diante
// e o modo Super Nerd, vendido em 4 pacotes (PDF "Pacotes de Acesso Completo").
// A conversa no WhatsApp leva o estudante a receber o PDF, criar a conta, abrir
// o capitulo 1 e, quando quiser continuar, escolher um pacote e pagar.
// Trata-se sempre o estudante por "tu". Sem travessoes.
//
// Cada mensagem e um array de partes; cada parte sai como uma mensagem de
// WhatsApp separada. A parte "<<PDF>>" e substituida pelo PDF dos pacotes.
//
// Marcadores:
//   [NOME]  -> primeiro nome do estudante (removido com elegancia se nao houver)
//   {chave} -> preenchido pelo motor; se sobrar algum, a mensagem e bloqueada
//              e a conversa passa para um humano.

export const ASSISTANT_NAME = 'Sherone';

// Disciplinas com conteudo na plataforma. As outras estao em producao: a Sherone
// diz que ainda nao estao disponiveis e nao vende pacotes delas.
// 03/12 (PDF novo dos pacotes): Geografia ja se vende (23 capitulos, resumos e
// questoes; os videos estao a chegar).
export const AVAILABLE_SUBJECTS = [
  'Matemática', 'Física', 'Química', 'Biologia', 'Português', 'História', 'Filosofia', 'Geografia',
] as const;
export const IN_PRODUCTION_SUBJECTS = ['Inglês', 'Francês'] as const;

export const SITE = 'znerd.heysawa.com';

// Marcador do PDF dos pacotes dentro de uma mensagem.
export const PDF_MARK = '<<PDF>>';
// Parte so com esta marca: o que vem a seguir sai numa mensagem separada do
// WhatsApp (ex.: a mensagem para reencaminhar aos colegas, 01/12).
export const SPLIT_MARK = '<<SEPARAR>>';

// Modo Super Nerd (v26): 1 ou 2 disciplinas, 1 ou 2 meses; cada disciplina a
// mais +150 (1 mes) ou +320 (2 meses).
export const SUPER_NERD_PRICES: Record<1 | 2, Record<1 | 2, number>> = {
  1: { 1: 270, 2: 430 },
  2: { 1: 390, 2: 570 },
};
export const EXTRA_SUBJECT_PRICE: Record<1 | 2, number> = { 1: 150, 2: 320 };
// Pacote -> [disciplinas, meses]
export const PACKAGES: Record<'A' | 'B' | 'C' | 'D', [1 | 2, 1 | 2]> = {
  A: [1, 1], B: [2, 1], C: [1, 2], D: [2, 2],
};

// Horario em que a equipa fala com os estudantes (para "Falamos amanha as 18h?").
export const CALL_HOURS = { from: 8, to: 20 };

export const T = {
  // ---- Fluxo 1 ---------------------------------------------------------------
  // Passo 1.1
  greeting: [
    'Olá! 😊',
    `O meu nome é ${ASSISTANT_NAME}, faço parte da equipa da Zona Nerd.`,
    'Posso saber o teu nome e para que universidade estás a preparar o exame de admissão?',
  ],
  // Passo 1.2
  priceFirst: [
    'Compreendo! 😊',
    'O capítulo 1 de todas as disciplinas é grátis. Para continuar nos capítulos seguintes, há o modo Super Nerd, por 1 ou 2 meses.',
    'Diz-me o teu nome e quantas disciplinas tem o teu exame. Assim digo-te o valor certo para o teu caso.',
  ],
  askNameAgain: [
    'Para te orientar melhor, diz-me só o teu nome e a universidade a que te vais candidatar. 😊',
  ],
  askNameOnly: [
    'Obrigada! 😊',
    'E qual é o teu nome?',
  ],
  askUniOnly: [
    'Prazer, [NOME]! 😊',
    'E para que universidade estás a preparar o exame de admissão?',
  ],
  askUniCourse: [
    'Prazer, [NOME]! 😊',
    'E para que universidade e curso te vais candidatar?',
  ],
  // Passo 1.3
  askCourse: [
    'Prazer, [NOME]! 😊',
    'E para que curso te vais candidatar na {universidade}?',
  ],
  // "Como assim que curso?" (muitos vao para institutos, nao universidades)
  courseClarify: [
    'Sem problema, [NOME]. 😊 Quero só saber a área ou o curso que vais fazer lá, por exemplo Formação de Professores, Contabilidade ou Direito. Qual é o teu?',
  ],
  // Passo 1.4 (conexao)
  connection: [
    'Boa, [NOME]! 😊',
    'Já tentaste estudar para o exame antes? O que foi mais difícil?',
  ],
  // Passo 1.5.1 (vacina do online). A 1.a parte e a reaccao ao 1.4 (o motor
  // troca-a por "Óptimo" quando ele diz que nada foi dificil).
  vaccineOnline: [
    'Percebo, [NOME]. Muita gente passa por isso.',
    'Na Zona Nerd, temos conteúdos para as disciplinas do curso no qual pretendes admitir.',
    'Os estudos começam pelos tópicos mais simples e básicos e vão subindo, passo a passo, até às questões mais complexas. Assim, chegas ao exame com uma boa base.',
    'E podes treinar na hora o que acabaste de estudar, com perguntas tipo exame, e ver logo onde precisas de melhorar.',
    'Tudo isto é online, ao teu ritmo. Estás à vontade para estudar online, pelo telemóvel?',
  ],
  // Passo 1.5.2 (a pergunta vai na mesma mensagem do texto longo: numa conversa
  // real o estudante respondeu a meio do envio e a pergunta ainda nao tinha chegado)
  vaccineCommitment: [
    'Certo, [NOME]. 😊\n\nAntes de avançarmos, deixa-me ser sincera contigo.',
    'Na Zona Nerd exigimos compromisso. Quem entra tem de estar disposto a estudar com seriedade e a dedicar algumas horas por dia à tua admissão. Quem não estiver disposto a dar o máximo, infelizmente, não reúne condições para fazer parte da Zona Nerd.\n\nPor isso, a minha pergunta é: vais mesmo dar o teu melhor? 💪',
  ],
  // Passo 1.5.3 (envio dos pacotes). <<PDF>> e o PDF dos pacotes. O fecho marca
  // o dia combinado: a regua de follow-up (Fluxo 6) conta a partir dai.
  packagesPdf: [
    'Óptimo! 😊',
    'Vou enviar-te os pacotes detalhados agora mesmo.',
    'Assim que confirmes com qual dos pacotes vais ficar, iniciamos os teus estudos.',
    PDF_MARK,
    'Caso tenhas alguma dúvida, podes deixar ficar.',
    'Vê com calma e abre {capitulo1}. Posso falar contigo {opcao1} para me dizeres com qual pacote vais ficar?',
  ],
  // Se o PDF ainda nao estiver carregado no Klaru: os pacotes em texto.
  packagesText: [
    'Óptimo! 😊 Estes são os pacotes do modo Super Nerd, com todos os capítulos das disciplinas que escolheres:',
    '🏆 *Pacote D*: 2 disciplinas, 2 meses: *570 MZN*\n🎯 *Pacote C*: 1 disciplina, 2 meses: *430 MZN*\n📚 *Pacote B*: 2 disciplinas, 1 mês: *390 MZN*\n📘 *Pacote A*: 1 disciplina, 1 mês: *270 MZN*\n\nDisciplina a mais: +150 MZN (1 mês) ou +320 MZN (2 meses). Pagas uma vez e não renova sozinho.',
    'Assim que confirmes com qual dos pacotes vais ficar, iniciamos os teus estudos. Caso tenhas alguma dúvida, podes deixar ficar.',
    'Vê com calma e abre {capitulo1}. Posso falar contigo {opcao1} para me dizeres com qual pacote vais ficar?',
  ],
  // 1.5.2 hesitante: capitulo 1 sem conta e marcar contacto
  hesitant: [
    'Sem problema, [NOME]. 😊 Não precisas de decidir já.',
    `Podes ver o capítulo 1 sem conta: abre ${SITE} e toca em "Experimentar sem conta". Não precisas de e-mail nem de palavra-passe.`,
    'Falamos {opcao1} para me contares o que achaste?',
  ],
  // Quando diz que agora nao (depois dos pacotes)
  notNow: [
    'Sem problema, [NOME]. 😊',
    `Enquanto decides, podes estudar o capítulo 1 de todas as disciplinas, que é grátis: ${SITE}`,
    'Falamos {opcao1} para ver como estás?',
  ],
  // Passo 1.5.4 (ajudar a criar a conta)
  accountHelp: [
    'Boa, [NOME]! Vamos fazer juntos, passo a passo. 😊',
    `1. Abre ${SITE} (ou a app, se tiveres Android)\n2. Toca em criar conta: e-mail, palavra-passe e o código que chega ao teu e-mail\n3. Escolhe as disciplinas do teu exame`,
    'Manda-me um print quando chegares às disciplinas.',
  ],
  // Passo 1.5.5 (conta criada). {comeca_por}: a frase com a disciplina dificil.
  accountCreated: [
    'Já está, [NOME]! 🎉 A tua conta está criada.',
    '{comeca_por} Vê o vídeo e depois faz as perguntas.',
    'Uma coisa: no ecrã "Convidar" tens o teu link. Se 5 amigos criarem conta por ele, ganhas 7 dias do modo Super Nerd. 🎁\n\nQuem são 2 ou 3 colegas que também vão fazer exame? Toca em partilhar e manda-lhes já.',
    'Falamos {opcao1} para me contares como correu o capítulo 1? 😊',
  ],
  // Passo 2.1.1 (experimentou e gostou)
  liked: [
    'Óptimo, [NOME]! 😊',
    'Isso é apenas uma amostra. Nos pacotes tens todos os capítulos, do primeiro ao último, com vídeos, resumos e perguntas tipo exame.',
    'Com qual dos pacotes vais ficar?',
  ],

  // "Vou falar com a minha mana / o meu pai" depois dos pacotes: mantem o dia
  // combinado para saber o pacote. {quem}: "a tua mana", "o teu pai"...
  consultFamily: [
    'Claro, [NOME]! 😊 Fala com {quem} com calma.',
    'Posso falar contigo {opcao1} para me dizeres com qual pacote vais ficar?',
  ],

  // "Ainda a ver", "vou analisar", "deixa avaliar" logo depois dos pacotes: confirma o
  // contacto ja proposto (auditoria 08/12: recebia "agora nao" e outra hora).
  takeYourTime: [
    'Claro, [NOME]! 😊 Vê com calma. Falamos {opcao1} para me dizeres com qual pacote vais ficar.',
  ],
  // "Pacote 3", "o segundo pacote": o numero nao diz a letra (a ordem muda entre o PDF e o
  // texto), por isso confirma a letra com a lista (auditoria 08/12).
  pkgWhich: [
    'Só para confirmar, [NOME]: qual é a letra do pacote? 😊',
    '📘 *Pacote A*: 1 disciplina, 1 mês: *270 MZN*\n📚 *Pacote B*: 2 disciplinas, 1 mês: *390 MZN*\n🎯 *Pacote C*: 1 disciplina, 2 meses: *430 MZN*\n🏆 *Pacote D*: 2 disciplinas, 2 meses: *570 MZN*',
    'Diz-me só a letra: A, B, C ou D.',
  ],
  // "Nao quero", "nao estou interessado" depois dos pacotes: despedida, sem mais follow-ups.
  notInterested: [
    `Sem problema, [NOME]. 😊 Obrigada por me dizeres.\n\nO capítulo 1 de todas as disciplinas continua grátis em ${SITE}, para estudares quando quiseres.\n\nSe mudares de ideias, é só escreveres aqui. Boa preparação! 💪`,
  ],
  // Resposta durante a regua (ou "ja decidi"): volta a pergunta do pacote.
  askPackage: [
    'Boa, [NOME]! 😊 Com qual dos pacotes vais ficar?',
  ],

  // ---- Fluxo 6: regua de follow-up (sem resposta depois dos pacotes) ----------
  // Contacto 1, no dia combinado (modelo da conversa da Deise). Campos
  // preenchidos pelo Klaru a partir dos editais 2026.
  reguaContact1: [
    'Olá, [NOME]! 😊\n\nPara quem vai fazer {curso}, uma das opções de preparação é o {pacote}, que inclui {disciplinas}, com duração de {duracao}. É uma forma de organizar o estudo e avançar gradualmente pelos conteúdos. Em {disciplina}, por exemplo, já podes chegar ao capítulo 3.\n\nLembrei-me de ti. Já decidiste com qual pacote vais ficar?',
  ],
  // Na regua: "ainda nao decidi" (nao e "agora nao")
  stillDeciding: ['Sem problema, [NOME]! 😊 Ficou alguma dúvida sobre os pacotes que eu possa esclarecer?'],
  // "Tenho uma questao" sem a dizer
  askDoubt: ['Claro, [NOME]! 😊 Diz-me, qual é a tua dúvida?'],
  // So um cumprimento a meio da conversa
  greetBack: ['Olá, [NOME]! 😊 Diz-me, em que te posso ajudar?'],
  // A hora proposta nao da jeito ("9h e muito puxado para mim", 01/12)
  otherTime: ['Sem problema, [NOME]! 😊 A que horas te dá mais jeito?'],
  // Contacto 1 quando o curso nao esta nos editais e nao sabemos as disciplinas
  // (auditoria 01/12: sem isto a regua nao saia e o lead ficava parado).
  reguaContact1Generic: [
    'Olá, [NOME]! 😊\n\nJá viste os pacotes com calma? Já decidiste com qual pacote vais ficar?',
  ],
  // Etapa 3.2, 1.o follow-up (recebeu os canais e nao mandou o comprovativo).
  payFollowup: [
    'Olá, [NOME]! 😊 Conseguiste fazer o pagamento? Se tiveres alguma dificuldade com o M-Pesa ou o e-Mola, diz-me.',
  ],
  fuPay2: [
    'Bom dia, [NOME]! Assim que mandares o comprovativo, activamos o teu acesso no mesmo dia.',
    'Quando é que consegues?',
  ],
  fuPay3: [
    'Olá, [NOME]. Quando fizeres o pagamento, manda o comprovativo por aqui e eu activo logo. 😊',
    'Até lá, o capítulo 1 continua grátis.',
  ],
  // "JA DISSE QUANDO CONSIGO PAGAR" (Fluxo 5): a data vai para a equipa.
  payLater: [
    'Combinado, [NOME]! 😊 Fico à espera do teu comprovativo {quando}.',
    'Até lá, continuas a estudar o capítulo 1 de todas as disciplinas, grátis. E acompanha também as nossas redes:\n📘 Facebook: facebook.com/share/19ruvHyDHy\n📸 Instagram: @absalaolavimon\n🎵 TikTok: Absalao Mate | Zona Nerd',
    'Se tiveres alguma dificuldade com o pagamento, diz-me. 😊',
  ],

  // ---- Follow-ups por etapa (guia v31) -----------------------------------------
  // O agendador escolhe a hora pelos tiques do WhatsApp (fuTiming.ts). O 3.o
  // fecha a etapa; depois vem a Reactivacao.
  // Etapa 1.3: nao disse o curso
  // Contacto combinado depois de "agora nao", de hesitar ou da conta criada
  fuCheckIn1: ['Olá, [NOME]! 😊 Como está a correr o capítulo 1? Diz-me o que achaste.'],
  fuCheckIn2: ['[NOME], se tiveres alguma dúvida no capítulo 1 ou quiseres saber mais sobre os pacotes, estou aqui. 😊 Conseguiste estudar um pouco?'],
  fuCheckIn3: ['Olá, [NOME]. Vou deixar-te à vontade. 😊 O capítulo 1 continua grátis e, quando quiseres continuar, é só me escreveres.'],
  // Etapa 1.1/1.2: nao respondeu a saudacao ou nao deu o nome/universidade
  fuGreet1: ['Olá! 😊 Ainda queres saber como fazer parte da Zona Nerd? Diz-me só o teu nome e o curso que queres fazer, que eu explico-te por onde começar.'],
  fuGreet2: ['Olá! O capítulo 1 de todas as disciplinas é grátis na Zona Nerd, com vídeos, resumos e perguntas tipo exame. 😊 Para te mostrar por onde começar, diz-me só o teu nome e o curso que queres fazer.'],
  fuGreet3: ['Olá! Vou deixar-te à vontade. 😊 Quando quiseres começar a preparar o exame, escreve-me o teu nome e o curso e continuamos daí.'],
  fuCourse1: ['Olá, [NOME]! 😊 Para te orientar bem, só me falta saber: que curso queres fazer na {universidade}?'],
  fuCourse2: ['Bom dia, [NOME]! Ainda estás a preparar o exame da {universidade}? Diz-me só o curso, que eu digo-te por onde começar.'],
  fuCourse3: ['Olá, [NOME]. Vou deixar-te à vontade. 😊 Quando quiseres retomar, diz-me o curso e continuamos daí.'],
  // Etapa 1.4: nao respondeu sobre a dificuldade
  fuConn1: ['Olá, [NOME]! 😊 Responde só com uma palavra: o mais difícil para ti é a matéria, os exercícios ou a falta de tempo?'],
  fuConn2: ['Bom dia, [NOME]! Para {curso}, qual é a disciplina que te custa mais?'],
  fuConn3: ['Olá, [NOME]. Fico por aqui para não te incomodar. 😊 Quando quiseres, diz-me qual é a disciplina mais difícil e começamos por aí.'],
  // Etapa 1.5.1: nao respondeu a vacina do online
  fuOnline1: ['Olá, [NOME]! 😊 Ficou alguma dúvida sobre estudar online? Diz-me só se estás à vontade com o telemóvel, que eu mostro-te por onde começar.'],
  fuOnline2: ['Bom dia, [NOME]! Uma pergunta rápida: preferes estudar pelo telemóvel ou pelo computador?'],
  fuOnline3: [`Olá, [NOME]. Vou deixar-te à vontade. 😊 O capítulo 1 de todas as disciplinas é grátis em ${SITE}, se quiseres ver como é.`],
  // Etapa 1.5.2: nao respondeu ao compromisso
  fuCommit1: ['Olá, [NOME]! 😊 Responde só com "sim" ou "não": vais dar o teu melhor na preparação?'],
  fuCommit2: ['Bom dia, [NOME]! Quem se compromete agora chega ao exame com outra segurança. Posso contar contigo?'],
  fuCommit3: ['Olá, [NOME]. Respeito o teu tempo. 😊 Quando quiseres continuar, diz-me "sim".'],
  // Etapa 1.5.4: nao criou a conta
  fuAccount1: ['Olá, [NOME]! 😊 Em que passo ficaste: no site, no código do e-mail ou na escolha das disciplinas? Ajudo-te já.'],
  fuAccount2: ['Bom dia, [NOME]! Criar a conta demora uns 3 minutos. Queres fazer agora, comigo aqui?'],
  fuAccount3: ['Olá, [NOME]. Fico por aqui. 😊 Quando quiseres criar a conta, é só dizeres e fazemos juntos.'],
  // Etapa 2.1.1: experimentou mas nao escolheu o pacote. {n_disciplinas}: "2 disciplinas".
  fuPkg1: ['Olá, [NOME]! 😊 Ficou alguma dúvida sobre os pacotes? Para {n_disciplinas}, o que faz mais sentido para ti: 1 mês ou 2 meses?'],
  fuPkg2: ['Bom dia, [NOME]! Hoje é um bom dia para avançares para o capítulo 2. Com qual dos pacotes vais ficar?'],
  fuPkg3: ['Olá, [NOME]. Se agora não for o momento, diz-me só "agora não", sem problema. 😊 Assim não te incomodo.'],
  // ---- Acesso activo (guia v34, Fluxo 7) ----------------------------------------
  // As boas-vindas (Passo 4.2) sao mandadas pela equipa; daqui em diante, a Sherone.
  accessMid: [
    'Olá, [NOME]! 😊 Já passou metade do teu acesso. Como está a correr o estudo de {disciplinas}?',
    'Em que capítulo estás agora?',
  ],
  accessGood: [
    'Boa, [NOME]! 💪 Estás no bom ritmo. Continua assim e, se algum tema te custar, diz-me qual que eu ajudo-te.',
  ],
  renew1: [
    'Olá, [NOME]! O teu acesso a {disciplinas} termina no dia {data_fim}, daqui a 3 dias.',
    'Depois voltas ao capítulo 1 grátis, mas o teu progresso fica guardado: se renovares, continuas exactamente onde paraste.',
    'Queres continuar a estudar sem parar? Diz-me e mando-te as opções.',
  ],
  renew2: [
    '[NOME], o teu acesso termina hoje. 😊 Se quiseres continuar sem interromper o estudo, manda-me só "continuar" e envio-te os canais de pagamento.',
  ],
  renewSame: [
    'Boa, [NOME]! 😊 Ficas com o mesmo pacote ({pacote}) ou queres mudar?',
  ],
  // Reactivacao (2 a 3 semanas depois do 3.o follow-up sem resposta)
  reactivation: [
    'Olá, [NOME].\n\nComo está a preparação para o exame? 📚',
    'Se precisares de ajuda a decidir por onde começar, posso enviar-te uma pequena sugestão de rotina baseada no tempo que ainda tens até ao exame.',
    'É grátis e sem compromisso. Queres que te envie?',
  ],
  // Contacto 2 (3 dias depois): dar espaco para um "nao"
  reguaContact2: [
    'Olá, [NOME]. 😊\n\nSei que às vezes não é o momento certo. Se agora não quiseres avançar, diz-me só "agora não", sem problema nenhum. Assim não te incomodo.\n\nSe quiseres, continuo aqui para te ajudar a escolher.',
  ],
  // "Agora nao" durante a regua: agradecer e perguntar quando voltar a falar.
  reguaNotNow: [
    'Combinado, [NOME]! 😊 Sem problema nenhum, e obrigada por me dizeres.',
    `Até lá, continuas a estudar o capítulo 1 de todas as disciplinas, grátis, em ${SITE}.`,
    'Quando achas que podemos voltar a falar?',
  ],
  // Contacto 3 (fim dos 10 dias): despedida
  reguaFarewell: [
    `Olá, [NOME]. Como não consegui falar contigo, vou parar de te mandar mensagens, para não te incomodar. 😊\n\nO capítulo 1 de todas as disciplinas continua grátis em ${SITE}.\n\nQuando quiseres continuar, é só escreveres aqui. Boa preparação! 💪`,
  ],

  // ---- Fluxo 3: modo Super Nerd e pagamento ------------------------------------
  // Passo 3.1
  superNerdAsk: [
    'Claro, [NOME]! 😊 O modo Super Nerd dá-te:\n✅ Todos os capítulos das disciplinas que escolheres\n✅ Vidas sem limite (treinos sem parar)\n✅ Vídeos sem esperar pelas vidas\n✅ Baixar o conteúdo para estudar sem internet',
    'É por 1 mês ou 2 meses: pagas uma vez e não renova sozinho.',
    'Quantas disciplinas queres e por quanto tempo? Assim digo-te o valor certo.',
  ],
  snAskCount: [
    'E quantas disciplinas queres, [NOME]?',
  ],
  snAskMonths: [
    'E por quanto tempo: 1 mês ou 2 meses?',
  ],
  // Passo 3.1.1 (valor ja calculado pelo Klaru)
  superNerdPrice: [
    'Para {disciplinas} durante {duracao}, é o {pacote}: {valor} MZN, pagos uma vez.',
    'Não renova sozinho: quando acabar, voltas ao capítulo 1 grátis e o teu progresso fica guardado.',
  ],
  superNerdActivateQ: [
    'Queres que te explique como activar?',
  ],
  // Passo 3.2 (canais de pagamento, depois de confirmar o pacote)
  paymentChannels: [
    'Estes são os canais de pagamento 😊\n- 871443442 - Absalão Mate\n- 858395481 - Absalão Mate',
    'Após o pagamento, peço que mandes o comprovativo por aqui, no WhatsApp.',
    'Assim que validarmos o pagamento, o teu acesso fica activo.',
    'Quando é que consegues fazer o pagamento?',
  ],

  // ---- Fluxo 5: situacoes comuns ------------------------------------------------
  expensive: [
    'Compreendo, [NOME].',
    'Começa pelo capítulo 1 de todas as disciplinas, que é grátis, e vê se o método resulta contigo.',
    'Se quiseres continuar: 2 meses sai mais barato por mês, e não renova sozinho. E se 5 amigos entrarem pelo teu link de convite, ganhas 7 dias do modo Super Nerd.',
  ],
  // Serve para "e seguro?" e para "como posso confiar que vao mandar?" (auditoria 09/12).
  paymentSafe: [
    'Percebo a tua dúvida, [NOME]. 😊',
    'Pagas por M-Pesa ou e-Mola, directamente da operadora, e envias a foto do comprovativo. Assim que o recebermos, activamos o teu acesso, normalmente em poucos minutos.',
    'E não renova sozinho: só pagas quando quiseres.',
  ],
  friendReferral: [
    'Óptima notícia, [NOME]! 😊',
    'No ecrã "Convidar", toca em partilhar: o teu colega recebe o teu link e cria a conta por ele.',
    'Quando 5 amigos criarem conta pelo teu link, ganhas 7 dias do modo Super Nerd.\n\nConsegues enviar-lhe já?',
  ],
  coversExam: [
    'Boa pergunta, [NOME]. 🎯',
    'O nosso foco é ensinar bem a matéria de cada disciplina, do mais simples ao mais complexo, passo a passo. Para treinar, tens perguntas tipo exame, de exames anteriores.',
  ],
  willIPass: [
    'Vou ser sincera contigo, [NOME].',
    'A Zona Nerd dá o conteúdo, o método e a prática. Mas quem estuda és tu.\n\nSe dedicares algumas horas por dia, as tuas probabilidades aumentam muito.',
    'Não prometemos admissões garantidas. Prometemos uma preparação sólida e organizada.',
  ],
  noUniversity: [
    'Repara, [NOME]: a matéria das disciplinas de base (Biologia, Química, Física, Matemática) é praticamente a mesma em todas as universidades.',
    'Por isso a Zona Nerd serve como preparação de base, seja qual for a universidade. Depois podes complementar com os exames específicos da tua.',
  ],
  weakPhone: [
    'Entendo, [NOME].',
    'Os vídeos são curtos e os resumos em PDF são leves. Uma boa dica é estudar quando apanhares Wi-Fi.',
    'Se quiseres baixar o conteúdo para estudar sem internet, isso faz parte do modo Super Nerd.',
  ],
  shareAccount: [
    'A conta é individual, [NOME]. Se partilharem, o sistema pode bloquear.',
    'Mas não precisas: no ecrã "Convidar", toca em partilhar e envia o teu link ao teu amigo. Ele cria a conta dele por esse link.',
    'Quando 5 amigos criarem conta pelo teu link, ganhas 7 dias do modo Super Nerd.\n\nFica melhor para ti e para ele. Consegues enviar-lhe já?',
  ],
  payOtherPerson: [
    'Sim, podes. 😊',
    'Quando enviares o comprovativo, escreve no formulário o número que fez o pagamento (o da outra pessoa) e o valor exacto.',
    'Assim o pagamento fica associado à tua conta. Se tiveres dúvida nesse passo, fala comigo que eu oriento.',
  ],
  lives: [
    'Boa pergunta, [NOME]! 😊 Tens 5 vidas. Perdes uma em cada resposta errada nas perguntas, e volta 1 vida a cada 30 minutos, até às 5.',
    'No capítulo 1, os vídeos não precisam das vidas cheias. Nos outros capítulos, para ver um vídeo precisas das 5 vidas cheias. Partilhar o teu link no ecrã "Convidar" também pode recarregar as vidas.',
    'Com o modo Super Nerd, as vidas não acabam: treinos sem parar.',
  ],
  accessProblem: [
    'Obrigada por avisares, [NOME]! 😊 Vamos resolver.',
    'Diz-me onde estás a tentar: na app ou no site? E o que aparece no ecrã? Se der, manda-me um print.',
    'Enquanto isso, podes estudar o capítulo 1 sem conta: no ecrã inicial, toca em "Experimentar sem conta". 🤝',
  ],
  emailCode: [
    'Percebo, [NOME]. 😊 O código que é enviado para o e-mail não é a palavra-passe do e-mail. É só um número para confirmar que o e-mail é teu.',
    'Podes ler o código na notificação sem sair da app ou do site. Se voltar ao início, pede um código novo e usa o mais recente. Vê também no Spam.',
    'Se o e-mail estiver com problema, podes criar um Gmail novo agora, com a minha ajuda. Demora uns 3 minutos.',
  ],
  forgotPassword: [
    'Sem problema, [NOME]. 😊',
    'No ecrã de entrada, toca em "Esqueci a palavra-passe" e segue os passos que aparecem. Se não receberes nada, vê também no Spam do e-mail.',
    'Conseguiste? Se não, diz-me o que aparece.',
  ],
  changeSubjects: [
    'Percebo, [NOME]. 😊 O capítulo 1 está aberto em todas as disciplinas, por isso podes estudá-lo já em qualquer uma.',
    'E no modo Super Nerd escolhes as disciplinas no próprio pagamento. Qual é a disciplina que queres estudar?',
  ],
  accessEnded: [
    'Boa, [NOME]! 💪 O teu progresso está guardado: quando voltares a activar, continuas onde paraste.',
    'Queres o mesmo pacote ou preferes mudar? Diz-me e envio-te o valor.',
  ],
  linkProblem: [
    `Vamos tentar de outra forma, [NOME]. 😊\n\n1. Copia o link: ${SITE}\n2. Abre o Chrome (no iPhone, o Safari) e cola no endereço\n3. Toca em criar conta (ou em "Experimentar sem conta")`,
    'Confirma também se tens dados móveis ou Wi-Fi ligados. Se não abrir, diz-me o que aparece.',
  ],
  // "Queria presencial": pergunta o motivo; a seguir vem "como e estudar online".
  presencial: [
    'Não, [NOME], a Zona Nerd é 100% online. 😊',
    'A vantagem é que estudas quando quiseres, repetes o vídeo quantas vezes precisares e treinas logo com perguntas tipo exame, sem sair de casa.',
    'Posso saber porque preferes o presencial?',
  ],
  // "Como e estudar online?" / "Como funciona?"
  howOnline: [
    'Percebo, [NOME]. 😊\n\nEstudar online funciona assim:\n1. Escolhes a disciplina e abres o capítulo\n2. Vês o vídeo curto e lês o resumo em PDF\n3. Treinas logo com perguntas tipo exame e vês onde precisas de melhorar',
    'Não há horários fixos: estudas quando quiseres, pelo telemóvel, e repetes quantas vezes precisares.',
    `Para veres como é na prática, abre o capítulo 1, que é grátis: ${SITE}. Se quiseres, ajudo-te aqui, passo a passo.`,
  ],
  schedule: [
    'Não temos horário fixo, [NOME]. 😊 Estudas quando quiseres, ao teu ritmo, pelo telemóvel.',
    'Não é por videochamada. Se tiveres dúvidas, escreve-me aqui e eu oriento-te.',
    'E podes começar já pelo capítulo 1, que é grátis.',
  ],
  tooBasic: [
    'Boa, [NOME]! 😊 Isso mostra que tens boa base.',
    'O percurso começa pela base de propósito e vai subindo até às questões mais difíceis, que ficam nos capítulos seguintes, no modo Super Nerd.',
    'Faz as perguntas tipo exame do capítulo 1: elas mostram o teu nível real. 🎯 Diz-me depois quantas acertas.',
  ],
  // "NAO TENHO CONDICOES AGORA" (v38): Premio Super Nerd por mensagem. O
  // estudante reencaminha uma mensagem com o codigo de convite dele (ZN001...).
  noMoney: [
    'Entendo, [NOME], e obrigada pela sinceridade. 😊',
    'Para não ficares sem estudar, a alternativa que temos é esta: mando-te uma mensagem pronta e tu reencaminhas para colegas que também vão fazer exame. Por cada colega que nos escrever e disser que curso vai fazer, avanças no prémio:\n\n- 5 colegas: 7 dias de acesso completo, grátis\n- 10 colegas: 14 dias (pelo menos 3 deles têm de avançar até aos pacotes)\n- 15 colegas: 30 dias (pelo menos 1 deles tem de aderir a um pacote)',
    'E o capítulo 1 de todas as disciplinas continua grátis para ti.',
    'Consegues fazer isso?',
  ],
  fuAmb1: ['[NOME], muitos estudantes conseguem os 5 colegas só a pôr a mensagem no estado do WhatsApp e nos grupos da turma. 😊 Consegues fazer o mesmo hoje?'],
  fuAmb2: ['[NOME], se agora não for o momento para isto, podes me dizer sem problema. Prefiro saber, para não te estar a incomodar. 😊'],
  fuAmb3: ['[NOME], não te vou insistir mais com isto. 😊 Quando quiseres a mensagem para os teus colegas, é só pedires, e o capítulo 1 continua grátis. Até breve!'],
  // Disse que consegue: o CRM gera o codigo ({codigo}) e o link ({link}).
  ambYes: [
    'Boa, [NOME]! 💪 Vou mandar-te a mensagem a seguir. Reencaminha-a para os teus colegas e para os grupos do WhatsApp onde estás. Também a podes pôr no teu estado.',
    'O teu código de convite é {codigo}. Vai na mensagem e é assim que sabemos que os colegas vieram da tua parte. Eu vou contando e aviso-te quando chegares aos 5. Falamos {opcao1}?',
  ],
  // Logo a seguir, numa mensagem separada (e esta que ele reencaminha).
  ambReady: [
    'Olá! Estou a preparar o exame de admissão com a Zona Nerd. Tem vídeos, resumos e perguntas tipo exame, e o capítulo 1 de todas as disciplinas é grátis. 📚\n\nSe também vais fazer exame, manda mensagem à Zona Nerd por este link e eles ajudam-te a começar:\n{link}',
  ],
  // Disse que nao consegue
  ambNo: [
    'Oh, [NOME]. 😕 Neste momento, esta é a única forma que tenho de te ajudar.',
    'O que te impede de fazer isso?',
  ],
  fuAmbNo1: ['Olá, [NOME]! Se for por não conheceres ninguém que vai fazer exame, podes pôr a mensagem no teu estado do WhatsApp ou nos grupos onde estás. Queres que ta mande já?'],
  fuAmbNo2: ['[NOME], se partilhar a mensagem não der para ti agora, diz-me sem problema. Assim sei como te posso ajudar daqui para a frente. 😊'],
  fuAmbNo3: ['[NOME], não te vou insistir mais com isto. 😊 O capítulo 1 continua grátis para ti. Quando a situação mudar, é só me dizeres aqui.'],
  // Motivos
  ambNoOne: [
    'Não precisa de ser só da tua turma, [NOME]. Pode ser amigos, primos, vizinhos ou alguém do teu bairro que também vai fazer exame este ano.',
    'Podes pôr a mensagem no teu estado do WhatsApp e nos grupos onde estás. Consegues tentar hoje?',
  ],
  ambShy: [
    'Entendo, [NOME]. Mas não estás a pedir favor: estás a mostrar aos teus colegas uma forma de estudarem grátis o capítulo 1. Estás a ajudá-los também. 😊',
    'A mensagem já está pronta, só tens de reencaminhar. Consegues?',
  ],
  ambNoData: [
    'Reencaminhar uma mensagem gasta muito pouco, [NOME]. Podes fazer quando tiveres Wi-Fi ou um pouco de dados, e mandar para vários colegas de uma vez.',
    'Consegues fazer isso até {dia}?',
  ],
  ambSlow: [
    'Não precisas dos 5 de uma vez, [NOME]. Cada colega que nos escreve da tua parte já conta, e enquanto isso continuas a estudar o capítulo 1.',
    'Começa hoje com 2 ou 3 colegas. Falamos {opcao1} para ver quantos já entraram?',
  ],
  // Se mesmo assim nao conseguir: despedida calorosa e proximo contacto
  ambGiveUp: [
    'Está bem, [NOME], sem pressão. 😊 Continua a estudar o capítulo 1, que é grátis.',
    'Se a situação mudar ou conseguires os colegas, é só me dizeres aqui. Falo contigo {dia} para saber como vai o estudo, pode ser?',
  ],
  // Ponto da situacao (no contacto marcado). {n}: colegas validos; {faltam}: para os 5.
  ambStatus: [
    'Olá, [NOME]! 😊 Até agora {n} colegas já nos escreveram da tua parte e disseram o curso. Faltam {faltam} para ganhares os 7 dias. Consegues mandar a mensagem a mais alguns hoje?',
  ],
  // Premios (a equipa activa o acesso no painel e o Klaru envia). {disciplinas}: as 2 escolhidas.
  prize7: [
    'Boa notícia, [NOME]! 🎉 5 colegas já nos escreveram da tua parte. O teu acesso completo de 7 dias a {disciplinas} já está activo.',
    'Com mais 5, e se pelo menos 3 dos teus colegas avançarem até aos pacotes, passas para 14 dias. Continua a partilhar! 💪',
  ],
  prize14: [
    '[NOME], já são 10 colegas! 🎉 O teu acesso passou para 14 dias no total.',
    'Com mais 5, e se pelo menos 1 dos teus colegas aderir a um pacote, chegas aos 30 dias.',
  ],
  prize14Wait: [
    '[NOME], já tens 10 colegas! 🎉 Para os 14 dias, só falta que pelo menos 3 deles avancem connosco até aos pacotes. Já vão {n}.',
    'Se puderes, fala com eles e incentiva-os a continuar a conversa connosco. 💪',
  ],
  prize30: [
    '[NOME], chegaste aos 15 colegas e um deles já aderiu a um pacote! 🏆 Ganhaste 30 dias de acesso completo. Obrigada por ajudares os teus colegas a estudar.',
  ],
  prize30Wait: [
    '[NOME], já tens 15 colegas! 🎉 Para os 30 dias, só falta que pelo menos 1 deles adira a um pacote. Enquanto isso, continuas com os teus 14 dias.',
  ],
  // Colega que diz que veio da parte de alguem, sem codigo (ou com um que nao existe).
  referralWho: [
    'Quem te mandou a mensagem? Tens o código de convite dessa pessoa?',
  ],
  // "Onde ficam?", "onde estao localizados?" (auditoria 08/12: recebia "porque preferes o presencial?")
  whereOnline: [
    'A Zona Nerd é 100% online, [NOME]. 😊 Não há um sítio para ir: estudas pelo telemóvel, onde estiveres e quando quiseres.',
  ],
  // "Paga-se em prestacoes?" (so factos do guia: pagamento unico, nao renova, Pacote A o mais leve)
  installments: [
    'O pagamento é feito de uma só vez, [NOME], pelo pacote que escolheres (1 ou 2 meses), e não renova sozinho. 😊',
    'Se o valor for difícil de uma vez, o Pacote A (1 disciplina, 1 mês) é o mais leve: 270 MZN.',
  ],
  // "Quantas horas por dia tenho de estudar?" (so factos do guia: ao teu ritmo, algumas horas por dia)
  studyHours: [
    'Não há um horário fixo, [NOME]. 😊 Estudas ao teu ritmo, quando quiseres, mas o ideal é dedicares algumas horas por dia: um capítulo de cada vez, com o vídeo, o resumo e as perguntas tipo exame.',
  ],
  // Pergunta o preco antes dos pacotes (online/compromisso): o valor numa frase e segue o passo.
  priceShort: [
    'O capítulo 1 de todas as disciplinas é grátis, [NOME]. 😊 Para os capítulos seguintes há o modo Super Nerd: de 270 MZN (1 disciplina, 1 mês) a 570 MZN (2 disciplinas, 2 meses), pagos uma só vez.',
  ],
  // Pergunta o preco depois dos pacotes: a tabela, sem perguntar de novo quantas disciplinas.
  priceList: [
    'Claro, [NOME]! 😊 Estes são os pacotes do modo Super Nerd:',
    '🏆 *Pacote D*: 2 disciplinas, 2 meses: *570 MZN*\n🎯 *Pacote C*: 1 disciplina, 2 meses: *430 MZN*\n📚 *Pacote B*: 2 disciplinas, 1 mês: *390 MZN*\n📘 *Pacote A*: 1 disciplina, 1 mês: *270 MZN*\n\nDisciplina a mais: +150 MZN (1 mês) ou +320 MZN (2 meses). Pagas uma vez e não renova sozinho.',
    'Com qual dos pacotes vais ficar?',
  ],
  // "E gratis?", "tem taxas?", "afinal nao e mahala?"
  isFree: [
    'Boa pergunta, [NOME]! 😊 O capítulo 1 de todas as disciplinas é grátis, com vídeos, resumos e perguntas tipo exame.',
    'Para continuar do capítulo 2 em diante há o modo Super Nerd, por 1 ou 2 meses. Pagas uma vez e não renova sozinho.',
  ],

  // ---- Auxiliares --------------------------------------------------------------
  nonText: [
    'Obrigada, [NOME]! 😊',
    'Para eu te orientar melhor, consegues escrever-me a resposta aqui por mensagem?',
  ],
  whyAsk: [
    'Sim, [NOME]. 😊 Assim consigo orientar-te melhor para o teu caso.',
  ],
  clarifyPrefix: [
    'Sem problema, [NOME]. 😊 Vou explicar melhor:',
  ],
  repeatPrefix: [
    'Só para eu te orientar bem, [NOME]:',
  ],
} satisfies Record<string, string[]>;

export type TemplateKey = keyof typeof T;
