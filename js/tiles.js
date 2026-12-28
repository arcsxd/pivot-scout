// Mapa de satélite offline: baixa as imagens (tiles) da área das fazendas
// para o celular enquanto tem internet. O service worker (sw.js) entrega
// essas imagens quando o mapa é aberto sem sinal.
export const TILE_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
export const TILES_CACHE = 'ps-tiles'; // o mesmo nome do sw.js; não é apagado ao atualizar o app
export const MIN_ZOOM = 10;
export const MAX_ZOOM = 18;
export const MAX_TILES = 4000; // limite por download (~100 MB)
export const KB_PER_TILE = 25; // média de uma imagem de satélite

export const tileUrl = (z, x, y) => TILE_URL.replace('{z}', z).replace('{y}', y).replace('{x}', x);

const lon2x = (lng, z) => Math.floor(((lng + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => {
  const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

/** Faixa de tiles que cobre os limites {south, west, north, east} no zoom z. */
export function tileRange(b, z) {
  return { z, x0: lon2x(b.west, z), x1: lon2x(b.east, z), y0: lat2y(b.north, z), y1: lat2y(b.south, z) };
}

export function countTiles(b, zMin, zMax) {
  let n = 0;
  for (let z = zMin; z <= zMax; z++) {
    const r = tileRange(b, z);
    n += (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
  }
  return n;
}

/** Maior zoom que cabe no limite de imagens (no mínimo 14). */
export function chooseMaxZoom(b, limit = MAX_TILES) {
  let z = MAX_ZOOM;
  while (z > 14 && countTiles(b, MIN_ZOOM, z) > limit) z--;
  return z;
}

/** Limites de todas as fazendas, com uma margem em metros. */
export function farmsBounds(farms, marginM = 400) {
  let south = Infinity, west = Infinity, north = -Infinity, east = -Infinity;
  const visit = (c) => {
    if (typeof c[0] === 'number') {
      west = Math.min(west, c[0]); east = Math.max(east, c[0]);
      south = Math.min(south, c[1]); north = Math.max(north, c[1]);
    } else c.forEach(visit);
  };
  for (const farm of farms || []) for (const f of farm.geojson?.features || []) if (f.geometry?.coordinates) visit(f.geometry.coordinates);
  if (!Number.isFinite(south)) return null;
  const dLat = marginM / 111320;
  const dLng = marginM / (111320 * Math.cos((((south + north) / 2) * Math.PI) / 180));
  return { south: south - dLat, west: west - dLng, north: north + dLat, east: east + dLng };
}

/** Plano do download: zoom máximo, quantidade de imagens e tamanho estimado. */
export function planDownload(farms) {
  const bounds = farmsBounds(farms);
  if (!bounds) return null;
  const maxZoom = chooseMaxZoom(bounds);
  const count = countTiles(bounds, MIN_ZOOM, maxZoom);
  return { bounds, minZoom: MIN_ZOOM, maxZoom, count, mb: Math.max(1, Math.round((count * KB_PER_TILE) / 1024)) };
}

function* tilesOf(plan) {
  for (let z = plan.minZoom; z <= plan.maxZoom; z++) {
    const r = tileRange(plan.bounds, z);
    for (let x = r.x0; x <= r.x1; x++) for (let y = r.y0; y <= r.y1; y++) yield tileUrl(z, x, y);
  }
}

async function fetchTile(url) {
  try {
    const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (res.ok) return res;
  } catch { /* tenta sem CORS */ }
  const res = await fetch(url, { mode: 'no-cors', credentials: 'omit' });
  return res.type === 'opaque' || res.ok ? res : null;
}

/**
 * Baixa as imagens do plano. onProgress(feitas, total, falhas).
 * signal.aborted interrompe. Retorna { done, failed, aborted }.
 */
export async function downloadTiles(plan, { onProgress = () => {}, signal } = {}) {
  try { await navigator.storage?.persist?.(); } catch { /* opcional */ }
  const cache = await caches.open(TILES_CACHE);
  const it = tilesOf(plan);
  let done = 0, failed = 0;
  const worker = async () => {
    for (let n = it.next(); !n.done; n = it.next()) {
      if (signal?.aborted) return;
      const url = n.value;
      try {
        if (!(await cache.match(url))) {
          let res = await fetchTile(url).catch(() => null);
          if (!res) res = await fetchTile(url).catch(() => null); // 2ª tentativa
          if (res) await cache.put(url, res);
          else failed++;
        }
      } catch {
        failed++;
      }
      done++;
      if (done % 10 === 0 || done === plan.count) onProgress(done, plan.count, failed);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  onProgress(done, plan.count, failed);
  return { done, failed, aborted: !!signal?.aborted };
}

export async function clearTiles() {
  await caches.delete(TILES_CACHE);
}

/** Quantas imagens estão guardadas (para conferir o mapa salvo). */
export async function countCachedTiles() {
  if (!(await caches.has(TILES_CACHE))) return 0;
  return (await (await caches.open(TILES_CACHE)).keys()).length;
}
