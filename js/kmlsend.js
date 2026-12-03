// Envio de KML/KMZ do celular para o painel.
// O arquivo vira uma área em farms/<id>.json no repo de dados, igual à
// importação feita no painel. Sem internet, fica numa fila no celular.
import { readFarmFile } from './kml.js';
import { kvGet, kvSet } from './store.js';

const OUTBOX = 'kml_outbox';

export async function getOutbox() {
  return (await kvGet(OUTBOX)) || [];
}

async function saveOutbox(list) {
  await kvSet(OUTBOX, list);
}

/** Lê o arquivo e coloca na fila. Retorna o item criado (ou lança erro de leitura). */
export async function queueKml(file, name, who) {
  const { geojson } = await readFarmFile(file);
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const id = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
  const item = {
    id,
    name,
    file: file.name,
    imported_at: now.toISOString(),
    team_label: who.team_label,
    operator: who.operator || '',
    from: 'celular',
    geojson,
    sent: false,
  };
  const list = await getOutbox();
  list.unshift(item);
  await saveOutbox(list.slice(0, 30));
  return item;
}

/** Só lê o nome sugerido (nome do Document no KML ou do arquivo). */
export async function suggestName(file) {
  const { name } = await readFarmFile(file);
  return name || file.name.replace(/\.(kml|kmz)$/i, '');
}

let sending = false;

/** Envia o que estiver na fila. Retorna quantos foram enviados. */
export async function sendOutbox(gh) {
  if (sending || !navigator.onLine) return 0;
  sending = true;
  let sent = 0;
  try {
    const list = await getOutbox();
    for (const item of list.filter((i) => !i.sent)) {
      const { sent: _s, ...rec } = item;
      await gh.upsert(`farms/${item.id}.json`, utf8(JSON.stringify(rec, null, 2) + '\n'), `Área enviada pelo celular: ${item.name}`);
      item.sent = true;
      item.sent_at = new Date().toISOString();
      sent++;
      await saveOutbox(list);
    }
  } finally {
    sending = false;
  }
  return sent;
}

function utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Arquivo compartilhado com o app (Android: menu Compartilhar), guardado pelo service worker. */
export async function takeSharedFile() {
  if (!('caches' in window)) return null;
  const cache = await caches.open('ps-share');
  const res = await cache.match('shared-file');
  if (!res) return null;
  await cache.delete('shared-file');
  const name = decodeURIComponent(res.headers.get('x-name') || 'compartilhado.kml');
  return new File([await res.blob()], name);
}
