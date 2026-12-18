// Configurações definidas pelo admin, guardadas no repo de dados em
// control/settings.json e lidas por celulares e painéis:
//   - regras: tempo até apagar os pontos, faixas de precisão do GPS, atualização do painel
//   - aviso para os operadores (faixa no topo do app)
//   - aparelhos desconectados pelo admin
import { ACC_GOOD, ACC_OK, POINT_TTL_MS } from './config.js';
import { utf8ToB64 } from './github.js';
import { msg } from './activity.js';

export const SETTINGS_PATH = 'control/settings.json';
const LS_KEY = 'ps-settings';

export const DEFAULTS = {
  ttl_hours: POINT_TTL_MS / 3600000,
  acc_good: ACC_GOOD,
  acc_ok: ACC_OK,
  refresh_seconds: 15,
  announcement: null, // { id, text, level: 'info'|'warn', until: ISO|null, updated_at }
  kicked: {}, // device_id -> ISO (sessões iniciadas antes disso saem)
  token_expiry: { data: null, admin: null }, // datas informadas pelo admin (AAAA-MM-DD)
};

const sane = (s) => {
  const out = { ...DEFAULTS, ...(s || {}) };
  out.ttl_hours = Math.min(24 * 30, Math.max(1, Number(out.ttl_hours) || DEFAULTS.ttl_hours));
  out.acc_good = Math.max(0.5, Number(out.acc_good) || DEFAULTS.acc_good);
  out.acc_ok = Math.max(out.acc_good, Number(out.acc_ok) || DEFAULTS.acc_ok);
  out.refresh_seconds = [10, 15, 30, 60].includes(Number(out.refresh_seconds)) ? Number(out.refresh_seconds) : DEFAULTS.refresh_seconds;
  out.kicked = out.kicked && typeof out.kicked === 'object' ? out.kicked : {};
  out.token_expiry = { ...DEFAULTS.token_expiry, ...(out.token_expiry || {}) };
  return out;
};

let current = (() => {
  try {
    return sane(JSON.parse(localStorage.getItem(LS_KEY)));
  } catch {
    return sane(null);
  }
})();
let currentSha = null;
const listeners = new Set();

export const getSettings = () => current;
export const ttlMs = () => current.ttl_hours * 3600000;
export const onSettings = (fn) => (listeners.add(fn), () => listeners.delete(fn));

function setCurrent(s, sha) {
  current = sane(s);
  currentSha = sha ?? currentSha;
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(current));
  } catch { /* ok */ }
  listeners.forEach((fn) => fn(current));
}

/** Busca as configurações (consulta condicional: sem mudança não gasta o limite da API). */
export async function fetchSettings(gh) {
  try {
    const f = await gh.getJSONCached(SETTINGS_PATH);
    if (!f) {
      setCurrent(null, null);
      return current;
    }
    if (f.sha !== currentSha || f.changed) setCurrent(f.data, f.sha);
  } catch { /* sem rede: usa as guardadas */ }
  return current;
}

/** Admin: grava uma alteração (lê a versão mais nova antes, para não perder nada). */
export async function saveSettings(gh, patch, what = 'regras') {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await gh.getJSON(SETTINGS_PATH);
    const next = sane(typeof patch === 'function' ? patch(sane(cur?.data)) : { ...sane(cur?.data), ...patch });
    next.updated_at = new Date().toISOString();
    try {
      const sha = await gh.putFile(SETTINGS_PATH, utf8ToB64(JSON.stringify(next, null, 2) + '\n'), msg(what === 'kick' ? 'kick' : 'settings', what === 'kick' ? 'aparelho' : what, 'Admin'), cur?.sha);
      setCurrent(next, sha);
      return next;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
    }
  }
  throw new Error('Não foi possível salvar: as configurações mudaram ao mesmo tempo. Tente de novo.');
}

/** Este aparelho foi desconectado depois de entrar? */
export function isKicked(deviceId, loginAt) {
  const at = current.kicked?.[deviceId];
  return !!at && Date.parse(at) > Date.parse(loginAt || 0);
}

/** Aviso ativo (ainda dentro do prazo), ou null. */
export function activeAnnouncement() {
  const a = current.announcement;
  if (!a?.text) return null;
  if (a.until && Date.now() > Date.parse(a.until)) return null;
  return a;
}
