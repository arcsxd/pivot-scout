// Utilidades de interface compartilhadas.
import { getLang } from './i18n.js';
import { APP_VERSION } from './config.js';

export const $ = (sel, root = document) => root.querySelector(sel);

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

let toastTimer;
export function toast(msg, kind = '') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 2600);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function download(filename, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(getLang() === 'pt' ? 'pt-BR' : 'en-US', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Reduz a foto para no máximo `max` px no lado maior, em JPEG. */
export async function compressImage(file, max = 1600, quality = 0.72) {
  let src;
  try {
    src = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    src = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
  }
  const w = src.width;
  const h = src.height;
  const scale = Math.min(1, max / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.getContext('2d').drawImage(src, 0, 0, canvas.width, canvas.height);
  return new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
}

export function registerSW() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    const url = new URL(location.pathname.includes('/tools/') ? '../sw.js' : './sw.js', location.href);
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    // Versão nova instalada: recarrega uma vez para usar os arquivos novos
    // (só se não houver nenhuma janela aberta, para não perder o que está sendo digitado).
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      if ([...document.querySelectorAll('dialog')].some((d) => d.open)) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker
      .register(url, { updateViaCache: 'none' })
      .then((reg) => {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') reg?.update?.().catch(() => {});
        });
      })
      .catch(() => {});
  }
}

// ---------- Tema: automático (segue o aparelho), claro, escuro ou sol forte ----------
const THEME_KEY = 'ps-theme';
const THEME_ICON = { auto: 'contrast', light: 'sun', dark: 'moon', sun: 'sun-max' };
const THEME_LABEL = {
  pt: { auto: 'Tema: automático (segue o aparelho)', light: 'Tema: claro', dark: 'Tema: escuro', sun: 'Tema: sol forte (alto contraste, letras maiores)' },
  en: { auto: 'Theme: automatic (follows the device)', light: 'Theme: light', dark: 'Theme: dark', sun: 'Theme: bright sun (high contrast, larger text)' },
};
function getTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' || v === 'sun' ? v : 'auto';
  } catch {
    return 'auto';
  }
}
const BAR = { light: '#f7f3e9', dark: '#0b0c0a', sun: '#ffffff' };
function applyTheme(mode) {
  if (mode === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  // Cor da barra de status do celular igual à barra do topo do app.
  document.querySelectorAll('meta[name=theme-color]').forEach((m) => {
    const media = m.getAttribute('media') || '';
    const scheme = media.includes('light') ? 'light' : 'dark';
    m.setAttribute('content', mode === 'auto' ? BAR[scheme] : BAR[mode]);
  });
}
/** Liga o botão de tema: automático → claro → escuro → sol forte. */
export function bindThemeToggle(btn) {
  if (!btn) return;
  const render = () => {
    const mode = getTheme();
    btn.querySelector('use')?.setAttribute('href', `icons/sprite.svg#${THEME_ICON[mode]}`);
    const label = (THEME_LABEL[getLang()] || THEME_LABEL.pt)[mode];
    btn.title = label;
    btn.setAttribute('aria-label', label);
    return label;
  };
  render();
  btn.addEventListener('click', () => {
    const next = { auto: 'light', light: 'dark', dark: 'sun', sun: 'auto' }[getTheme()];
    try {
      if (next === 'auto') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, next);
    } catch { /* ok */ }
    applyTheme(next);
    toast(render());
  });
}

/** Mostra a versão do app em todo elemento [data-app-version]. */
export function showVersion() {
  document.querySelectorAll('[data-app-version]').forEach((el) => (el.textContent = APP_VERSION));
}
showVersion();
