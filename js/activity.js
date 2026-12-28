// Registro de atividade: cada gravação no repo de dados vira um commit com
// uma mensagem num formato padrão. O admin lê o histórico de commits para
// montar a linha do tempo, os números do dia/semana e os relatórios — mesmo
// depois que os pontos são apagados em 24 h.
//
// Formato:  "<Ação>: <alvo> — <quem> [<id>]"
// Exemplo:  "Ponto: Pivot 12 — João · P25 [20261218-101500-abc123]"

export const LABELS = {
  point: 'Ponto',
  photo: 'Foto',
  photo_del: 'Apaga foto',
  edit: 'Edita ponto',
  delete: 'Apaga ponto',
  expire: 'Expira ponto',
  farm_add: 'Importa fazenda',
  farm_del: 'Remove fazenda',
  farm_team: 'Fazenda da equipe',
  file_blob: 'Nuvem arquivo',
  file_add: 'Nuvem envia',
  file_rename: 'Nuvem renomeia',
  file_del: 'Nuvem apaga',
  file_team: 'Nuvem equipe',
  settings: 'Configuração',
  kick: 'Desconecta aparelho',
};

/** Tipos que não aparecem na linha do tempo (são parte de outra ação). */
export const HIDDEN = new Set(['photo', 'photo_del', 'file_blob', 'skip']);

const BY_LABEL = Object.fromEntries(Object.entries(LABELS).map(([k, v]) => [v, k]));

/** Quem fez: "Operador · Equipe", "Equipe" ou "Admin". */
export function whoOf(s) {
  if (!s) return '';
  if (s.role === 'admin') return 'Admin';
  return [s.operator, s.team_label].filter(Boolean).join(' · ');
}

const clean = (x) => String(x ?? '').replace(/[\r\n]+/g, ' ').replace(/ — /g, ' - ').replace(/[[\]]/g, '').trim();

export function msg(type, target, who, ref) {
  return `${LABELS[type]}: ${clean(target)}${who ? ` — ${clean(who)}` : ''}${ref ? ` [${clean(ref)}]` : ''}`;
}

/** Lê uma mensagem de commit. Entende o formato novo e o das versões antigas. */
export function parse(message) {
  const first = String(message || '').split('\n')[0];
  const m = first.match(/^([^:]+): (.*?)(?: — (.*?))?(?: \[([^\]]+)\])?$/);
  if (m && BY_LABEL[m[1]]) return { type: BY_LABEL[m[1]], target: m[2], who: m[3] || '', ref: m[4] || '' };
  // Mensagens das versões anteriores (sem "quem").
  const legacy = [
    [/^Ponto (.+)$/, 'point'],
    [/^Foto (.+)$/, 'photo'],
    [/^Atualiza (.+)$/, 'edit'],
    [/^Apaga pontos com mais de 24 h/, 'expire_batch'],
    [/^Apaga (.+) \(24 h\)(?: \(foto\))?$/, 'expire'],
    [/^Apaga (.+) \(foto\)$/, 'photo_del'],
    [/^Apaga foto (.+)$/, 'photo_del'],
    [/^Apaga (.+)$/, 'delete'],
    [/^Importa fazenda (.+)$/, 'farm_add'],
    [/^Área enviada pelo celular: (.+)$/, 'farm_add'],
    [/^Remove fazenda (.+)$/, 'farm_del'],
    [/^Nuvem: dados de (.+)$/, 'file_add'],
    [/^Nuvem: renomeia (.+)$/, 'file_rename'],
    [/^Nuvem: apaga (.+)$/, 'file_del'],
    [/^Nuvem: (.+)$/, 'file_blob'],
  ];
  for (const [re, type] of legacy) {
    const x = first.match(re);
    if (x) return { type, target: x[1] || '', who: '', ref: '', legacy: true };
  }
  return { type: 'skip', target: first, who: '', ref: '' };
}
