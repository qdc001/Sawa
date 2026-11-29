// Defaults e renderizacao de templates da funcionalidade auto-tarefa.
//
// A config e guardada em Workspace.autoTaskConfig (Json). Quando null,
// usamos os defaults abaixo. Os templates aceitam placeholders:
//
//   {nome}         nome do contacto
//   {assunto}      texto livre que o utilizador escreve
//   {tipo}         label do tipo de trabalho (ex: "monografia")
//   {artigo}       artigo definido do tipo ("a", "o", "os")
//   {possessivo}   possessivo do tipo ("tua", "teu", "teus")
//   {data}         data limite formatada DD/MM
//
// Concordancia: para portugues correcto ("da tua monografia" vs "do teu
// projecto"), cada tipo tem article + possessive editaveis.

export type WorkType = {
  key: string;
  label: string;
  article: string;       // 'a' | 'o' | 'os'
  possessive: string;    // 'tua' | 'teu' | 'teus' | 'tuas'
};

// Assunto frequente: agora tambem tem artigo/possessivo para concordancia
// em frases tipo "pedir feedback da versao preliminar" ou "envio o capitulo 1".
export type Subject = {
  label: string;
  article: string;
  possessive: string;
};

export type AutoTaskConfig = {
  workTypes: WorkType[];
  subjects: Subject[];
  announceTemplate: string;
  deliverTemplate: string;
  announceTaskTitleTemplate: string;
  followupTitleTemplate: string;
  followupDays: number;
  // Envio "quando pagar": quanto o valor pago do estudante tem de subir para o trabalho seguir (por defeito 4 500).
  paymentStep: number;
};

export const DEFAULT_AUTO_TASK_CONFIG: AutoTaskConfig = {
  workTypes: [
    { key: 'dissertacao', label: 'Dissertação', article: 'a', possessive: 'tua' },
    { key: 'monografia',  label: 'Monografia',  article: 'a', possessive: 'tua' },
    { key: 'projecto',    label: 'Projecto',    article: 'o', possessive: 'teu' },
    { key: 'slides',      label: 'Slides',      article: 'os', possessive: 'teus' },
    { key: 'artigo',      label: 'Artigo',      article: 'o', possessive: 'teu' },
    { key: 'outros',      label: 'Outros',      article: 'o', possessive: 'teu' },
  ],
  subjects: [
    { label: 'Capítulo 1',              article: 'o', possessive: 'teu' },
    { label: 'Capítulo 2',              article: 'o', possessive: 'teu' },
    { label: 'Capítulo 3',              article: 'o', possessive: 'teu' },
    { label: 'Introdução',              article: 'a', possessive: 'tua' },
    { label: 'Revisão',                 article: 'a', possessive: 'tua' },
    { label: 'Primeira versão',         article: 'a', possessive: 'tua' },
    { label: 'Versão final',            article: 'a', possessive: 'tua' },
    { label: 'Feedback do orientador',  article: 'o', possessive: 'teu' },
    { label: 'Sinopse',                 article: 'a', possessive: 'tua' },
  ],
  // Placeholders disponiveis:
  //   {artigo} + {possessivo}       — referem-se ao {tipo}
  //   {artigoAssunto} + {possAssunto} — referem-se ao {assunto}
  // "de + a" = "da"; "de + o" = "do". Contraccao aplicada pelo renderer via d{...}.
  announceTemplate: 'Olá {nome}, irei enviar {artigoAssunto} {assunto} d{artigo} {possessivo} {tipo} até {data}.',
  deliverTemplate: 'Olá {nome}, envio em anexo {artigoAssunto} {assunto}. Peço para analisares e depois deixares o teu feedback.',
  announceTaskTitleTemplate: 'Enviar {artigoAssunto} {assunto} d{artigo} {possessivo} {tipo}',
  followupTitleTemplate: 'Pedir feedback d{artigoAssunto} {assunto}',
  followupDays: 3,
  paymentStep: 4500,
};

export function getEffectiveConfig(saved: any): AutoTaskConfig {
  if (!saved || typeof saved !== 'object') return DEFAULT_AUTO_TASK_CONFIG;
  return {
    workTypes: Array.isArray(saved.workTypes) && saved.workTypes.length > 0
      ? saved.workTypes.map((t: any) => ({
          key: String(t.key || t.label || 'outros').toLowerCase(),
          label: String(t.label || 'Outros'),
          article: String(t.article || 'o'),
          possessive: String(t.possessive || 'teu'),
        }))
      : DEFAULT_AUTO_TASK_CONFIG.workTypes,
    subjects: Array.isArray(saved.subjects)
      ? saved.subjects
          .map((s: any): Subject | null => {
            // Retro-compat: aceitar array de strings antigas -> { label, article: 'a', possessive: 'tua' }
            if (typeof s === 'string' && s.trim()) {
              return { label: s.trim(), article: 'a', possessive: 'tua' };
            }
            if (s && typeof s === 'object' && typeof s.label === 'string' && s.label.trim()) {
              return {
                label: s.label.trim(),
                article: String(s.article || 'a'),
                possessive: String(s.possessive || 'tua'),
              };
            }
            return null;
          })
          .filter((s: Subject | null): s is Subject => !!s)
          .slice(0, 40)
      : DEFAULT_AUTO_TASK_CONFIG.subjects,
    announceTemplate: typeof saved.announceTemplate === 'string' && saved.announceTemplate.trim()
      ? saved.announceTemplate : DEFAULT_AUTO_TASK_CONFIG.announceTemplate,
    deliverTemplate: typeof saved.deliverTemplate === 'string' && saved.deliverTemplate.trim()
      ? saved.deliverTemplate : DEFAULT_AUTO_TASK_CONFIG.deliverTemplate,
    announceTaskTitleTemplate: typeof saved.announceTaskTitleTemplate === 'string' && saved.announceTaskTitleTemplate.trim()
      ? saved.announceTaskTitleTemplate : DEFAULT_AUTO_TASK_CONFIG.announceTaskTitleTemplate,
    followupTitleTemplate: typeof saved.followupTitleTemplate === 'string' && saved.followupTitleTemplate.trim()
      ? saved.followupTitleTemplate : DEFAULT_AUTO_TASK_CONFIG.followupTitleTemplate,
    followupDays: Number.isFinite(saved.followupDays) && saved.followupDays > 0 && saved.followupDays < 90
      ? Math.trunc(saved.followupDays) : DEFAULT_AUTO_TASK_CONFIG.followupDays,
    paymentStep: Number.isFinite(Number(saved.paymentStep)) && Number(saved.paymentStep) >= 1 && Number(saved.paymentStep) <= 10_000_000
      ? Math.round(Number(saved.paymentStep) * 100) / 100 : DEFAULT_AUTO_TASK_CONFIG.paymentStep,
  };
}

// Aplica contraccoes "de + artigo" para renderizar naturalmente.
//   d + a  -> da
//   d + o  -> do
//   d + os -> dos
//   d + as -> das
function contract(prefix: string, article: string): string {
  if (prefix === 'd') {
    if (article === 'a') return 'da';
    if (article === 'o') return 'do';
    if (article === 'os') return 'dos';
    if (article === 'as') return 'das';
  }
  return prefix + article;
}

// Preenche um template substituindo placeholders. Aplica contraccao
// quando ha um 'd' imediatamente antes de {artigo}.
export function renderTemplate(
  template: string,
  vars: {
    nome: string;
    assunto?: string;
    tipo?: string;
    artigo?: string;
    possessivo?: string;
    data?: string;
    artigoAssunto?: string;
    possAssunto?: string;
  },
): string {
  let out = template;

  // Contraccao: "d{artigo}" vira "da" ou "do" (refere-se ao tipo)
  if (vars.artigo) {
    out = out.replace(/d\{artigo\}/g, contract('d', vars.artigo));
    out = out.replace(/\{artigo\}/g, vars.artigo);
  } else {
    out = out.replace(/d\{artigo\}\s*/g, '');
    out = out.replace(/\{artigo\}\s*/g, '');
  }

  // Contraccao: "d{artigoAssunto}" vira "da" ou "do" (refere-se ao assunto)
  if (vars.artigoAssunto) {
    out = out.replace(/d\{artigoAssunto\}/g, contract('d', vars.artigoAssunto));
    out = out.replace(/\{artigoAssunto\}/g, vars.artigoAssunto);
  } else {
    out = out.replace(/d\{artigoAssunto\}\s*/g, '');
    out = out.replace(/\{artigoAssunto\}\s*/g, '');
  }

  const replacements: Record<string, string> = {
    '{nome}': vars.nome || '',
    '{assunto}': vars.assunto || '',
    '{tipo}': vars.tipo || '',
    '{possessivo}': vars.possessivo || '',
    '{possAssunto}': vars.possAssunto || '',
    '{data}': vars.data || '',
  };
  for (const [k, v] of Object.entries(replacements)) {
    out = out.split(k).join(v);
  }

  // Se nao houver tipo, remover a construcao "d{possessivo} {tipo}" que ficou vazia
  out = out.replace(/\s+d(a|o|os|as)\s+\s+/g, ' ');
  out = out.replace(/\s{2,}/g, ' ').trim();
  return out;
}

export function formatDDMM(d: Date): string {
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
}
