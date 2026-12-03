// Nuvem de arquivos KML/KMZ, compartilhada entre celular e painel.
// Cada arquivo fica no repo de dados como:
//   files/<id>.kml|kmz  → o arquivo original (é o que se baixa)
//   files/<id>.json     → dados: nome, tamanho, quem enviou, quando
// Os arquivos são apagados 24 h depois do envio (como os pontos).
import { blobToB64, utf8ToB64 } from './github.js';
import { readFarmFile } from './kml.js';
import { isExpired } from './expiry.js';

export const MAX_BYTES = 25 * 1024 * 1024;
const MIME = { kml: 'application/vnd.google-earth.kml+xml', kmz: 'application/vnd.google-earth.kmz' };

export function extOf(name) {
  const m = /\.(kml|kmz)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : null;
}

/** Confere tipo, tamanho e se o KML abre. Lança erro com mensagem curta (chave i18n). */
export async function validateFile(file) {
  if (!extOf(file.name)) throw new Error('cloud.errType');
  if (file.size > MAX_BYTES) throw new Error('cloud.errSize');
  try {
    await readFarmFile(file);
  } catch {
    throw new Error('cloud.errInvalid');
  }
}

export function newCloudId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const rnd = crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${rnd}`;
}

/** Envia o arquivo e os dados. Retorna os dados gravados. */
export async function uploadFile(gh, { id, file, who, from }) {
  const ext = extOf(file.name);
  const path = `files/${id}.${ext}`;
  await gh.upsert(path, await blobToB64(file), `Nuvem: ${file.name}`);
  const meta = {
    id,
    name: file.name,
    path,
    ext,
    size: file.size,
    uploaded_at: new Date().toISOString(),
    from,
    team_label: who.team_label || '',
    operator: who.operator || '',
  };
  await gh.upsert(`files/${id}.json`, utf8ToB64(JSON.stringify(meta, null, 2) + '\n'), `Nuvem: dados de ${file.name}`);
  return meta;
}

const metaCache = new Map(); // sha -> meta

/** Lista os arquivos da nuvem (sem os vencidos), mais novos primeiro. */
export async function listFiles(gh) {
  const entries = (await gh.listDir('files')).filter((e) => e.type === 'file' && e.name.endsWith('.json'));
  const metas = [];
  for (const e of entries) {
    let meta = metaCache.get(e.sha);
    if (!meta) {
      const f = await gh.getFile(e.path);
      if (!f) continue;
      try {
        meta = { ...JSON.parse(f.text), _sha: e.sha };
      } catch {
        continue;
      }
      metaCache.set(e.sha, meta);
    }
    metas.push(meta);
  }
  const all = metas.sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
  return { files: all.filter((m) => !isExpired(m)), expired: all.filter((m) => isExpired(m)) };
}

/** Baixa o arquivo original como File (com o nome original). */
export async function fetchFile(gh, meta) {
  const blob = await gh.getRawBlob(meta.path);
  return new File([blob], meta.name, { type: MIME[meta.ext] || 'application/octet-stream' });
}

export async function deleteFile(gh, meta) {
  for (const path of [`files/${meta.id}.json`, meta.path]) {
    try {
      const cur = await gh.req('GET', gh.contentsPath(path));
      await gh.deleteFile(path, cur.sha, `Nuvem: apaga ${meta.name}`);
    } catch (e) {
      if (e.status !== 404 && e.status !== 409) throw e;
    }
  }
}

/** Salva o arquivo no aparelho (Downloads). */
export function saveToDevice(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
