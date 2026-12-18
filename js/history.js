// Histórico de atividade a partir dos commits do repo de dados.
// Permite ver o que aconteceu (e quem fez) mesmo depois que os pontos somem.
import { parse, HIDDEN } from './activity.js';
import { b64ToUtf8 } from './github.js';

let defaultBranch = null;

/**
 * Lista os eventos entre `since` e `until` (Date), mais novos primeiro.
 * Cada evento: { sha, date, type, target, who, ref, legacy }
 */
export async function fetchEvents(gh, { since, until = new Date(), maxPages = 20, onPage } = {}) {
  defaultBranch ||= (await gh.repoInfo()).default_branch;
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const q = new URLSearchParams({ sha: defaultBranch, per_page: '100', page: String(page) });
    if (since) q.set('since', since.toISOString());
    if (until) q.set('until', until.toISOString());
    const list = await gh.req('GET', `commits?${q}`);
    for (const c of list) {
      const ev = parse(c.commit?.message);
      out.push({ sha: c.sha, date: c.commit?.author?.date || c.commit?.committer?.date, ...ev });
    }
    onPage?.(out.length);
    if (list.length < 100) break;
  }
  return out;
}

export const visible = (events) => events.filter((e) => !HIDDEN.has(e.type));

/** Os dados do ponto como estavam no commit da captura (funciona mesmo se já foi apagado). */
export async function pointAt(gh, ev) {
  let path = ev.ref ? `points/${ev.ref}.json` : null;
  if (!path) {
    // Commits antigos não traziam o id: descobre pelo arquivo alterado.
    const detail = await gh.req('GET', `commits/${ev.sha}`);
    path = detail.files?.find((f) => /^points\/.+\.json$/.test(f.filename))?.filename;
    if (!path) return null;
  }
  try {
    const j = await gh.req('GET', gh.contentsPath(path, ev.sha));
    return JSON.parse(b64ToUtf8(j.content || ''));
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

/** Busca vários pontos com no máximo `limit` consultas ao mesmo tempo. */
export async function pointsAt(gh, events, { limit = 4, onProgress } = {}) {
  const out = new Array(events.length);
  let i = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, events.length) }, async () => {
      while (i < events.length) {
        const idx = i++;
        try {
          out[idx] = await pointAt(gh, events[idx]);
        } catch {
          out[idx] = null;
        }
        onProgress?.(++done, events.length);
      }
    }),
  );
  return out;
}

/** Início do dia (hora local). */
export function startOfDay(d = new Date()) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
