// Novidades da versão: aparecem uma única vez depois que o app atualiza,
// só no app do celular (operador).
// AO PUBLICAR UMA VERSÃO NOVA: acrescente uma entrada no topo (mesmo número
// de APP_VERSION em config.js), com frases curtas e SÓ o que muda para o
// operador no celular. Nada de admin, painel do PC ou detalhes técnicos.
// Versão sem nada para o operador: entrada com pt: [] (a janela não abre).
import { APP_VERSION } from './config.js';
import { getLang, t } from './i18n.js';
const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const CHANGELOG = [
  {
    v: 'v26',
    pt: ['Modo sol forte: toque no botão de tema (no topo) até aparecer o sol cheio. Fundo branco, letras pretas maiores e mais grossas, para ler no campo debaixo do sol.'],
    en: ['Bright sun mode: tap the theme button (at the top) until the full sun shows. White background, larger and bolder black text, to read in the field under the sun.'],
  },
  {
    v: 'v25',
    pt: ['A nuvem de arquivos agora é só da sua equipe: outras equipes não veem os arquivos que vocês enviam.'],
    en: ["The file cloud is now your team's only: other teams don't see the files you upload."],
  },
  {
    v: 'v24',
    pt: ['Para reler as novidades, toque em "Novidades" no rodapé do app.'],
    en: ['To read the release notes again, tap "What\'s new" at the bottom of the app.'],
  },
  {
    v: 'v23',
    pt: [
      'Dá para dar zoom na miniatura do mapa com dois dedos ou nos botões + e −. Um toque nela abre o mapa em tela cheia.',
      'A tela inicial não amplia mais sem querer ao encostar dois dedos ou tocar duas vezes.',
    ],
    en: [
      'You can zoom the map thumbnail with two fingers or the + and − buttons. Tap it to open the full map.',
      'The home screen no longer zooms by accident with two fingers or a double tap.',
    ],
  },
  {
    v: 'v22',
    pt: ['O mapa mostra só as fazendas da sua equipe.'],
    en: ["The map shows only your team's farms."],
  },
  {
    v: 'v21',
    pt: [
      'Miniatura do mapa na tela inicial: toque nela para abrir o mapa em tela cheia.',
      'Longe da fazenda, o mapa abre mostrando a fazenda. Botão novo "Ver fazendas".',
    ],
    en: ['Map thumbnail on the home screen: tap it to open the full map.', 'Far from the farm, the map opens showing the farm. New "Show farms" button.'],
  },
  {
    v: 'v20',
    pt: [
      'Mapa do operador: sua posição ao vivo com direção, o KML da fazenda, o talhão onde você está e a distância até o ponto mais próximo.',
      'Mapa offline: baixe o satélite da fazenda no Wi-Fi e use no campo sem sinal.',
    ],
    en: ['Operator map: live position with heading, the farm KML, the field you are in and the distance to the nearest point.', 'Offline map: download the farm satellite imagery on Wi-Fi and use it in the field without signal.'],
  },
  {
    v: 'v19',
    pt: ['A nuvem de arquivos aceita qualquer tipo de arquivo (fotos, PDF, planilhas…), até 25 MB.'],
    en: ['The file cloud accepts any file type (photos, PDF, spreadsheets…), up to 25 MB.'],
  },
];

const SEEN_KEY = 'ps-seen-version';
const num = (v) => Number(String(v || '').replace(/\D/g, '')) || 0;

/**
 * Entradas que esta pessoa ainda não viu (mais nova primeiro, no máximo 3).
 * Quem nunca viu nenhuma (primeiro uso) vê só a da versão atual.
 */
export function unseenNotes(seen, current = APP_VERSION, log = CHANGELOG) {
  if (num(seen) >= num(current)) return [];
  const from = seen ? num(seen) : num(current) - 1;
  return log.filter((e) => e.pt?.length && num(e.v) > from && num(e.v) <= num(current)).sort((a, b) => num(b.v) - num(a.v)).slice(0, 3);
}

function readSeen() {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

function markSeen() {
  try {
    localStorage.setItem(SEEN_KEY, APP_VERSION);
  } catch { /* sem armazenamento: aparece de novo, sem problema */ }
}

/** Monta e abre a janela com as entradas dadas. */
function openDialog(notes, title, { history = false } = {}) {
  const lang = getLang() === 'pt' ? 'pt' : 'en';
  let dlg = document.getElementById('whats-new');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'whats-new';
    dlg.className = 'whats-new';
    document.body.appendChild(dlg);
  }
  dlg.classList.toggle('history', history);
  dlg.innerHTML = `
    <div class="wn-head">
      <span class="wn-badge">${escapeHtml(APP_VERSION)}</span>
      <h2>${escapeHtml(title)}</h2>
    </div>
    <div class="wn-body">
    ${notes
      .map(
        (e) => `<section class="wn-ver">
      ${notes.length > 1 ? `<h3>${escapeHtml(e.v)}${e.v === APP_VERSION && history ? ` · ${escapeHtml(t('wn.current'))}` : ''}</h3>` : ''}
      <ul>${(e[lang] || e.pt).map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
    </section>`,
      )
      .join('')}
    </div>
    <button id="wn-ok" class="btn-primary" type="button">${escapeHtml(t(history ? 'wn.close' : 'wn.ok'))}</button>`;
  dlg.querySelector('#wn-ok').addEventListener('click', () => {
    markSeen();
    dlg.close();
  });
  dlg.addEventListener('close', markSeen, { once: true });
  dlg.showModal();
}

/** Mostra a janela de novidades se houver algo que a pessoa não viu. */
export function showWhatsNew() {
  const notes = unseenNotes(readSeen());
  if (!notes.length) {
    markSeen();
    return false;
  }
  openDialog(notes, t('wn.title'));
  return true;
}

/** Todas as versões com novidades para o operador (mais nova primeiro). */
export const historyNotes = (current = APP_VERSION, log = CHANGELOG) =>
  log.filter((e) => e.pt?.length && num(e.v) <= num(current)).sort((a, b) => num(b.v) - num(a.v));

/** Abre o histórico completo (link "Novidades" no rodapé). */
export function showChangelog() {
  openDialog(historyNotes(), t('wn.history'), { history: true });
}
