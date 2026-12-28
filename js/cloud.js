// Nuvem de arquivos (qualquer tipo), compartilhada entre celular e painel.
// Cada arquivo fica no repo de dados como:
//   files/<id>.<ext>    → o arquivo original (é o que se baixa)
//   files/<id>.json     → dados: nome, tamanho, quem enviou, quando
// Os arquivos são permanentes: só saem quando alguém apaga.
import { blobToB64, utf8ToB64 } from './github.js';
import { readFarmFile } from './kml.js';
import { msg } from './activity.js';
import { visibleTo } from './farms.js';

const whoStr = (who) => (typeof who === 'string' ? who : [who?.operator, who?.team_label].filter(Boolean).join(' · '));

export const MAX_BYTES = 25 * 1024 * 1024;
const MIME = { kml: 'application/vnd.google-earth.kml+xml', kmz: 'application/vnd.google-earth.kmz' };

/** Extensão do arquivo em minúsculas (só letras e números, até 10), ou null. */
export function extOf(name) {
  const m = /\.([a-z0-9]{1,10})$/i.exec(name || '');
  return m ? m[1].toLowerCase() : null;
}

/** KML/KMZ podem ser vistos no mapa. */
export const isMapFile = (metaOrName) => ['kml', 'kmz'].includes(typeof metaOrName === 'string' ? extOf(metaOrName) : metaOrName?.ext);

/**
 * Reconhece KML/KMZ pelo conteúdo quando o nome não ajuda (ex.: "area.kml.txt",
 * "arquivo.xml", "download"). Devolve um File com a extensão certa, ou o próprio
 * arquivo quando não for KML/KMZ (a validação recusa depois).
 */
export async function normalizeFile(file) {
  // Só tenta adivinhar quando o nome não diz que é KML/KMZ e parece texto/zip genérico.
  if (isMapFile(file.name)) return file;
  if (extOf(file.name) && !/\.(txt|xml|zip|bin)$/i.test(file.name)) return file;
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  const text = isZip ? '' : new TextDecoder().decode(head);
  const ext = isZip ? 'kmz' : /<kml[\s>]/i.test(text) ? 'kml' : null;
  if (!ext) return file;
  const base = file.name.replace(/\.(txt|xml|zip|bin|octet-stream)$/i, '').replace(/\.(kml|kmz)$/i, '') || 'arquivo';
  return new File([file], `${base}.${ext}`, { type: ext === 'kml' ? MIME.kml : MIME.kmz });
}

/** Aceita qualquer tipo de arquivo; só confere o tamanho e se não está vazio. Lança erro (chave i18n). */
export async function validateFile(file) {
  if (!file.size) throw new Error('cloud.errEmpty');
  if (file.size > MAX_BYTES) throw new Error('cloud.errSize');
}

/** Lê o KML/KMZ para mostrar no mapa (só para esses tipos). */
export async function readMapFile(file) {
  try {
    return await readFarmFile(file);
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
/**
 * Envia o arquivo e os dados. owner = { team_id, team_label }: a equipe que
 * vê o arquivo (team_id null = todas as equipes). who = quem enviou.
 */
export async function uploadFile(gh, { id, file, who, from, owner }) {
  const ext = extOf(file.name) || 'bin';
  const path = `files/${id}.${ext}`;
  await gh.upsert(path, await blobToB64(file), msg('file_blob', file.name, whoStr(who), id));
  const meta = {
    id,
    name: file.name,
    path,
    ext,
    type: file.type || MIME[ext] || '',
    size: file.size,
    uploaded_at: new Date().toISOString(),
    from,
    team_id: owner?.team_id ?? null,
    team_label: owner?.team_label || '',
    operator: (typeof who === 'object' && who?.operator) || '',
    uploaded_by: whoStr(who),
  };
  await gh.upsert(`files/${id}.json`, utf8ToB64(JSON.stringify(meta, null, 2) + '\n'), msg('file_add', file.name, whoStr(who), id));
  return meta;
}

const metaCache = new Map(); // sha -> meta

/** Lista os arquivos da nuvem, mais novos primeiro. */
/** Arquivos da nuvem que a sessão pode ver (cada equipe só os seus e os de todas). */
export async function listFiles(gh, session = null) {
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
    if (visibleTo(meta, session)) metas.push(meta);
  }
  return { files: metas.sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at)) };
}

/**
 * Limpa o nome digitado e garante a extensão certa.
 * Retorna null se ficar vazio.
 */
export function cleanName(input, ext) {
  let name = String(input || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) return null;
  if (!ext || ext === 'bin') return name.slice(0, 120);
  // Mantém a extensão original (troca uma extensão diferente digitada por engano).
  if (!new RegExp(`\\.${ext}$`, 'i').test(name)) name = `${name.replace(/\.[a-z][a-z0-9]{1,9}$/i, '')}.${ext}`;
  return name.length > 120 ? `${name.slice(0, 120 - ext.length - 1)}.${ext}` : name;
}

/** Renomeia (só o nome mostrado e usado no download; o arquivo não muda). */
/** Admin troca a equipe que vê o arquivo. */
export async function setFileTeam(gh, meta, owner, ownerName, who) {
  const path = `files/${meta.id}.json`;
  const cur = await gh.getJSON(path);
  if (!cur) throw Object.assign(new Error('Not Found'), { status: 404 });
  const updated = { ...cur.data, team_id: owner.team_id, team_label: owner.team_label };
  const sha = await gh.putJSON(path, updated, msg('file_team', `${cur.data.name} → ${ownerName}`, whoStr(who), meta.id), cur.sha);
  const out = { ...updated, _sha: sha };
  metaCache.set(sha, out);
  return out;
}

export async function renameFile(gh, meta, newName, who) {
  const path = `files/${meta.id}.json`;
  const cur = await gh.getJSON(path);
  if (!cur) throw Object.assign(new Error('Not Found'), { status: 404 });
  const updated = {
    ...cur.data,
    name: newName,
    renamed_at: new Date().toISOString(),
    renamed_by: whoStr(who),
  };
  const sha = await gh.putJSON(path, updated, msg('file_rename', `${cur.data.name} → ${newName}`, whoStr(who), meta.id), cur.sha);
  const out = { ...updated, _sha: sha };
  metaCache.set(sha, out);
  return out;
}

/** Baixa o arquivo original como File (com o nome original). */
export async function fetchFile(gh, meta) {
  const blob = await gh.getRawBlob(meta.path);
  return new File([blob], meta.name, { type: meta.type || MIME[meta.ext] || 'application/octet-stream' });
}

export async function deleteFile(gh, meta, who = '') {
  for (const path of [`files/${meta.id}.json`, meta.path]) {
    try {
      const cur = await gh.req('GET', gh.contentsPath(path));
      await gh.deleteFile(path, cur.sha, path.endsWith('.json') ? msg('file_del', meta.name, whoStr(who), meta.id) : msg('file_blob', meta.name, whoStr(who), meta.id));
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
