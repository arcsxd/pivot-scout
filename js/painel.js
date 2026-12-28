// Painel do PC: mapa + tabela dos pontos, edição, exportação e limpeza de 24 h.
import { applyI18n, bindLangToggle, t } from './i18n.js';
import { $, bindThemeToggle, copyText, download, escapeHtml, formatDate, registerSW, stamp, toast } from './ui.js';
import { chime, disableNotify, enableNotify, notifyEnabled, notifyPermission, setSound, showNotification, soundEnabled } from './notify.js';
import { accuracyLevel, formatAccuracy, pointAccClass, pointAccText } from './geo.js';
import { formatLatLng, toGeoJSON, toKML } from './export.js';
import { loginWithCode, loginAdmin, dataRepo, loadPublicJSON } from './auth.js';
import { farmTeamId, farmVisibleTo } from './farms.js';
import { readFarmFile, farmLabel } from './kml.js';
import { msg, whoOf } from './activity.js';
import { fetchSettings, getSettings, isKicked } from './settings.js';
import { normalizeFile, validateFile, uploadFile, setFileTeam, listFiles, fetchFile, deleteFile as deleteCloudFile, saveToDevice, newCloudId, cleanName, renameFile } from './cloud.js';
import { fileItemHtml } from './cloudui.js';
import { heartbeat, newDeviceId, platform } from './presence.js';
import { isExpired, lifeLeft, formatRemaining } from './expiry.js';

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="icons/sprite.svg#${name}"/></svg>`;

const SESSION_KEY = 'ps-panel-session';
let session = null;
let gh = null;
let points = []; // {...registro, _sha}
let farms = []; // {id, name, geojson, team_id, team_label, _sha} — só as que esta sessão vê
let teamsList = []; // [{id, label}] para o admin escolher a equipe da fazenda
let farmLayer;
let selected = new Set();
let activeId = null;
let map;
let layer;
const markers = new Map();
const photoCache = new Map();
let firstFit = true;

function loadSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY));
  } catch {
    return null;
  }
}
function saveSession(s) {
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* ok */ }
}

// ---------- Login ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-err');
  const btn = $('#login-form button');
  const value = $('#code').value.trim();
  err.textContent = '';
  btn.disabled = true;
  btn.textContent = t('login.checking');
  try {
    const s = (await loginWithCode(value)) || (await loginAdmin(value));
    if (!s) {
      err.textContent = t('login.invalid');
      return;
    }
    s.login_at = new Date().toISOString();
    session = s;
    saveSession(s);
    showApp();
  } finally {
    btn.disabled = false;
    btn.textContent = t('login.submit');
  }
});

$('#logout').addEventListener('click', () => {
  saveSession(null);
  location.reload();
});

function showLogin() {
  $('#app').hidden = true;
  for (const id of ['#refresh', '#logout', '#who', '#admin-link']) $(id).hidden = true;
  $('#login').hidden = false;
  $('#code').focus();
}

function showApp() {
  gh = dataRepo(session.data_token);
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#refresh').hidden = false;
  $('#logout').hidden = false;
  $('#who').hidden = false;
  $('#who').textContent = session.team_label;
  $('#admin-link').hidden = session.role !== 'admin';
  $('#farm-team-row').hidden = session.role !== 'admin';
  $('#cloud-team-row').hidden = session.role !== 'admin';
  if (session.role === 'admin') loadTeamsList();
  initMap();
  applyAdminSettings().then(() => session && load()).then(schedule);
  panelHeartbeat();
  setInterval(panelHeartbeat, 120000);
}

/** Equipes (id e nome) do teams.json público, para o admin escolher a dona da fazenda. */
async function loadTeamsList() {
  try {
    const data = await loadPublicJSON('teams.json');
    teamsList = (data?.teams || []).map(({ id, label }) => ({ id, label }));
  } catch {
    teamsList = [];
  }
  for (const sel of [$('#farm-team'), $('#cloud-team')]) {
    const keep = sel.value;
    sel.innerHTML =
      `<option value="">${escapeHtml(t('farm.pickTeam'))}</option><option value="*">${escapeHtml(t('farm.allTeams'))}</option>` +
      teamsList.map((tm) => `<option value="${escapeHtml(tm.id)}">${escapeHtml(tm.label)}</option>`).join('');
    sel.value = keep;
  }
  renderFarms();
  renderCloud();
}

const teamName = (id) => (id == null ? t('farm.allTeams') : teamsList.find((tm) => tm.id === id)?.label || id);

/** Texto de quem vê a fazenda, para a lista. */
function farmOwnerText(f) {
  const id = farmTeamId(f, teamsList);
  if (id === undefined) return f.team_label || t('farm.allTeams');
  return teamName(id);
}

// Presença: o admin vê os painéis abertos.
function panelHeartbeat() {
  if (!gh || !navigator.onLine) return;
  let id;
  try {
    id = localStorage.getItem('ps-device') || newDeviceId();
    localStorage.setItem('ps-device', id);
  } catch {
    id ||= newDeviceId();
  }
  heartbeat(gh, {
    device_id: id,
    app: 'painel',
    team_id: session.team_id,
    team_label: session.team_label,
    operator: '',
    platform: platform(),
    visible: document.visibilityState === 'visible',
  });
}

function handleError(e) {
  if (e?.status === 401 || e?.status === 403) {
    toast(t('err.auth'), 'error');
    saveSession(null);
    setTimeout(() => location.reload(), 1500);
    return;
  }
  toast(e?.message || String(e), 'error');
}

// ---------- Dados ----------
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

function cacheGet(sha) {
  try {
    return JSON.parse(sessionStorage.getItem('ps-pt-' + sha));
  } catch {
    return null;
  }
}
function cacheSet(sha, data) {
  try {
    sessionStorage.setItem('ps-pt-' + sha, JSON.stringify(data));
  } catch { /* cheio */ }
}

// ---------- Atualização automática ----------
const AUTO_KEY = 'ps-panel-auto';
let lastSig = null;
let lastOk = 0;
let liveState = 'idle'; // ok | error | paused | idle
let loading = false;
let busy = 0; // gravações em andamento
let timer = null;
const newIds = new Map(); // id -> quando chegou
let unseen = 0;
const baseTitle = document.title;

function autoSeconds() {
  return Number($('#auto').value) || 0;
}

function schedule() {
  clearTimeout(timer);
  const secs = autoSeconds();
  if (!secs || !gh) return;
  timer = setTimeout(tick, secs * 1000);
}

async function tick() {
  const dialogOpen = [...document.querySelectorAll('dialog')].some((d) => d.open);
  // Com notificação ou som ligados, continua verificando mesmo com a aba em segundo plano.
  const watching = document.visibilityState === 'visible' || notifyEnabled() || soundEnabled();
  if (watching && !dialogOpen && !busy) {
    await applyAdminSettings();
    if (!session) return;
    await load({ silent: true });
  }
  schedule();
}

/** Regras do admin: intervalo padrão, faixas de precisão e desconexão deste PC. */
async function applyAdminSettings() {
  if (!gh) return;
  const before = JSON.stringify([getSettings().acc_good, getSettings().acc_ok, getSettings().ttl_hours]);
  const st = await fetchSettings(gh);
  let id = null;
  try {
    id = localStorage.getItem('ps-device');
    if (localStorage.getItem(AUTO_KEY) == null) $('#auto').value = String(st.refresh_seconds);
  } catch { /* ok */ }
  if (id && isKicked(id, session.login_at)) {
    saveSession(null);
    toast(t('ann.kickedPanel'), 'error');
    setTimeout(() => location.reload(), 1800);
    session = null;
    return;
  }
  if (before !== JSON.stringify([st.acc_good, st.acc_ok, st.ttl_hours])) render();
}

function renderLive() {
  const el = $('#live');
  if (!el) return;
  const secs = autoSeconds();
  const state = !secs ? 'paused' : liveState;
  el.className = `live ${state}`;
  const ago = lastOk ? Math.max(0, Math.round((Date.now() - lastOk) / 1000)) : null;
  const agoText = ago == null ? '' : ago < 60 ? t('live.secs', { n: ago }) : t('live.mins', { n: Math.floor(ago / 60) });
  $('#live-text').textContent =
    state === 'error' ? t('live.error') : state === 'paused' ? `${t('live.paused')}${agoText ? ' · ' + agoText : ''}` : `${t('live.on')}${agoText ? ' · ' + agoText : ''}`;
}
setInterval(renderLive, 1000);

function setUnseen(n) {
  unseen = n;
  document.title = n ? `(${n}) ${baseTitle}` : baseTitle;
}
addEventListener('focus', () => setUnseen(0));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && gh && autoSeconds()) {
    clearTimeout(timer);
    tick();
  }
});

async function load({ silent = false } = {}) {
  if (loading) return;
  loading = true;
  if (!silent) $('#rows').innerHTML = `<tr><td class="empty" colspan="8">${escapeHtml(t('panel.loading'))}</td></tr>`;
  try {
    const [pointDir, farmDir] = await Promise.all([gh.listDir('points'), gh.listDir('farms')]);
    const entries = pointDir.filter((e) => e.type === 'file' && e.name.endsWith('.json'));
    const farmEntries = farmDir.filter((e) => e.type === 'file' && e.name.endsWith('.json'));
    lastOk = Date.now();
    liveState = 'ok';
    const sig = [...entries, ...farmEntries].map((e) => e.sha).sort().join(',');
    if (sig === lastSig) {
      renderLive();
      refreshCloud(true);
      return;
    }
    const firstLoad = lastSig === null;
    lastSig = sig;
    const before = new Set(points.map((p) => p.id));
    farms = (
      await mapLimit(farmEntries, 4, async (e) => {
        const f = await gh.getFile(e.path);
        return f ? { ...JSON.parse(f.text), _sha: e.sha } : null;
      })
    ).filter((f) => f && farmVisibleTo(f, session)); // cada equipe só vê as suas
    renderFarms();
    const loaded = await mapLimit(entries, 6, async (e) => {
      let data = cacheGet(e.sha);
      if (!data) {
        const f = await gh.getFile(e.path);
        if (!f) return null;
        data = JSON.parse(f.text);
        cacheSet(e.sha, data);
      }
      return { ...data, _sha: e.sha };
    });
    const all = loaded.filter(Boolean);
    expiredQueue = all.filter((p) => isExpired(p));
    points = all.filter((p) => !isExpired(p)).sort((a, b) => (b.captured_at || '').localeCompare(a.captured_at || ''));
    selected = new Set([...selected].filter((id) => points.some((p) => p.id === id)));
    let arrived = [];
    if (!firstLoad) {
      arrived = points.filter((p) => !before.has(p.id));
      for (const p of arrived) newIds.set(p.id, Date.now());
      if (arrived.length) {
        toast(arrived.length === 1 ? t('live.newOne', { name: arrived[0].name }) : t('live.newMany', { n: arrived.length }));
        if (document.visibilityState !== 'visible' || !document.hasFocus()) setUnseen(unseen + arrived.length);
      }
    }
    render();
    if (arrived.length) announce(arrived);
    cleanupExpired();
    refreshCloud(!firstLoad);
  } catch (e) {
    if (e?.status === 401 || e?.status === 403 || !silent) {
      if (!silent) $('#rows').innerHTML = '';
      handleError(e);
    }
    liveState = 'error';
  } finally {
    loading = false;
    renderLive();
  }
}

// ---------- Nuvem de arquivos ----------
let cloudFiles = [];
let cloudKnown = null;
const cloudNew = new Set();
const myUploads = new Set();
let cloudLoading = false;
let overlay = null;

const cloudShown = new Set(); // já animados: não animam de novo ao redesenhar
function renderCloud() {
  $('#cloud-count').textContent = cloudFiles.length;
  $('#cloud-list').innerHTML = cloudFiles.length
    ? cloudFiles
        .map((m, i) =>
          fileItemHtml(m, {
            isNew: cloudNew.has(m.id),
            i,
            still: cloudShown.has(m.id),
            teamHtml:
              session?.role === 'admin'
                ? `<label class="farm-owner file-owner"><span>${escapeHtml(t('farm.team'))}</span><select data-act="team">${farmTeamOptions(m)}</select></label>`
                : '',
          }),
        )
        .join('')
    : `<li class="file-empty">${escapeHtml(t('cloud.empty'))}</li>`;
  if ($('#cloud-dialog').open) cloudFiles.forEach((m) => cloudShown.add(m.id));
}

async function refreshCloud(announceNew) {
  if (!gh || cloudLoading) return;
  cloudLoading = true;
  try {
    const { files } = await listFiles(gh, session); // cada equipe só a sua nuvem
    if (cloudKnown && announceNew) {
      const arrived = files.filter((f) => !cloudKnown.has(f.id) && !myUploads.has(f.id));
      for (const f of arrived) cloudNew.add(f.id);
      if (arrived.length) announceFiles(arrived);
    }
    cloudKnown = new Set(files.map((f) => f.id));
    const key = (list) => list.map((f) => `${f.id}:${f.name}`).join('|');
    const changed = key(files) !== key(cloudFiles);
    cloudFiles = files;
    if (changed || !$('#cloud-list').children.length) renderCloud();
    else $('#cloud-count').textContent = files.length;
  } catch (e) {
    console.warn('nuvem', e);
  } finally {
    cloudLoading = false;
  }
}

function announceFiles(list) {
  const f = list[0];
  const who = [f.operator, f.team_label].filter(Boolean).join(' · ');
  toast(`${t('cloud.new', { name: f.name })}${who ? ` (${who})` : ''}`);
  if (soundEnabled()) chime();
  if (document.visibilityState !== 'visible' || !document.hasFocus()) setUnseen(unseen + list.length);
  if (notifyEnabled() && (document.visibilityState !== 'visible' || !document.hasFocus())) {
    for (const m of list.slice(0, 3)) {
      showNotification(t('cloud.new', { name: m.name }), [m.from === 'painel' ? t('cloud.fromPanel') : t('cloud.fromPhone'), m.operator, m.team_label].filter(Boolean).join(' · '), {
        tag: `ps-file-${m.id}`,
        onClick: () => $('#cloud-dialog').showModal(),
      });
    }
  }
}

function showOverlay(meta, geojson) {
  if (!map) return;
  overlay?.remove();
  overlay = L.geoJSON(geojson, {
    style: { color: '#06b6d4', weight: 3, dashArray: '6 6', fillColor: '#06b6d4', fillOpacity: 0.12 },
    pointToLayer: (_, ll) => L.circleMarker(ll, { radius: 7, color: '#ffffff', weight: 2, fillColor: '#06b6d4', fillOpacity: 1 }),
    onEachFeature: (f, l) => f.properties?.name && l.bindTooltip(f.properties.name, { sticky: true }),
  }).addTo(map);
  const b = overlay.getBounds();
  if (b.isValid()) map.flyToBounds(b.pad(0.15), { duration: 0.8, maxZoom: 18 });
  $('#overlay-name').textContent = t('cloud.showing', { name: meta.name });
  $('#overlay-chip').hidden = false;
}
$('#overlay-close').addEventListener('click', () => {
  overlay?.remove();
  overlay = null;
  $('#overlay-chip').hidden = true;
});

$('#cloud-btn').addEventListener('click', () => {
  $('#cloud-err').textContent = '';
  renderCloud();
  $('#cloud-dialog').showModal();
  refreshCloud(true);
});
$('#cloud-x').addEventListener('click', () => $('#cloud-dialog').close());
$('#cloud-upload').addEventListener('click', () => $('#cloud-file').click());
$('#cloud-file').addEventListener('change', async (e) => {
  const list = [...(e.target.files || [])];
  e.target.value = '';
  const err = $('#cloud-err');
  const btn = $('#cloud-upload');
  err.textContent = '';
  // Equipe que vê o arquivo: a da sessão; o admin escolhe (ou todas).
  let owner = { team_id: session.team_id, team_label: session.team_label };
  if (session.role === 'admin') {
    const v = $('#cloud-team').value;
    if (!v) {
      err.textContent = t('cloud.pickTeamErr');
      $('#cloud-team').focus();
      return;
    }
    owner = v === '*' ? { team_id: null, team_label: '' } : { team_id: v, team_label: teamName(v) };
  }
  busy++;
  btn.disabled = true;
  btn.lastElementChild.textContent = t('cloud.uploading');
  try {
    for (const picked of list) {
      const file = await normalizeFile(picked);
      try {
        await validateFile(file);
      } catch (e2) {
        err.textContent = `${file.name}: ${t(e2.message)}`;
        continue;
      }
      const id = newCloudId();
      myUploads.add(id);
      const meta = await uploadFile(gh, { id, file, who: { operator: '', team_label: session.team_label }, from: 'painel', owner });
      cloudFiles = [meta, ...cloudFiles];
      cloudKnown?.add(meta.id);
      renderCloud();
      toast(t('cloud.sent'));
    }
  } catch (e2) {
    handleError(e2);
  } finally {
    busy--;
    btn.disabled = false;
    btn.lastElementChild.textContent = t('cloud.upload');
  }
});

$('#cloud-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const li = btn.closest('li');
  const meta = cloudFiles.find((f) => f.id === li.dataset.id);
  if (!meta) return;
  cloudNew.delete(meta.id);
  btn.disabled = true;
  busy++;
  try {
    if (btn.dataset.act === 'download') {
      saveToDevice(await fetchFile(gh, meta));
      toast(t('cloud.downloaded', { name: meta.name }));
    } else if (btn.dataset.act === 'view') {
      const { geojson } = await readFarmFile(await fetchFile(gh, meta));
      $('#cloud-dialog').close();
      showOverlay(meta, geojson);
    } else if (btn.dataset.act === 'rename') {
      const typed = prompt(t('cloud.renamePrompt'), meta.name);
      if (typed == null) return;
      const name = cleanName(typed, meta.ext);
      if (!name) return toast(t('cloud.renameEmpty'), 'error');
      if (name === meta.name) return;
      const updated = await renameFile(gh, meta, name, whoOf(session));
      cloudFiles = cloudFiles.map((f) => (f.id === meta.id ? updated : f));
      renderCloud();
      if (overlay && $('#overlay-name').textContent === t('cloud.showing', { name: meta.name })) $('#overlay-name').textContent = t('cloud.showing', { name });
      toast(t('cloud.renamed', { name }));
    } else if (btn.dataset.act === 'delete') {
      if (!confirm(t('cloud.deleteConfirm', { name: meta.name }))) return;
      await deleteCloudFile(gh, meta, whoOf(session));
      li.classList.add('removing');
      cloudFiles = cloudFiles.filter((f) => f.id !== meta.id);
      setTimeout(renderCloud, 300);
    }
  } catch (e2) {
    if (e2.status) handleError(e2);
    else $('#cloud-err').textContent = e2.message || String(e2);
  } finally {
    busy--;
    btn.disabled = false;
  }
});

// ---------- Limpeza de 24 h ----------
// A tarefa agendada do GitHub (repo de dados) apaga os pontos vencidos a cada hora.
// O painel esconde na hora certa e também apaga, caso a tarefa atrase.
let expiredQueue = [];
let cleaning = false;

async function removePoint(p, type = 'delete') {
  const message = msg(type, p.name, whoOf(session), p.id);
  try {
    await gh.deleteFile(`points/${p.id}.json`, p._sha, message);
  } catch (e) {
    if (e.status !== 404 && e.status !== 409) throw e;
  }
  if (p.photo) {
    try {
      const meta = await gh.req('GET', gh.contentsPath(p.photo));
      await gh.deleteFile(p.photo, meta.sha, msg('photo_del', p.name, whoOf(session), p.id));
    } catch (e) {
      if (e.status !== 404 && e.status !== 409) console.warn(e);
    }
  }
}

async function cleanupExpired() {
  if (cleaning || !expiredQueue.length || !gh) return;
  cleaning = true;
  busy++;
  try {
    for (const p of expiredQueue.splice(0)) await removePoint(p, 'expire');
  } catch (e) {
    console.warn('limpeza de 24 h', e);
  } finally {
    busy--;
    cleaning = false;
  }
}

// A cada minuto: atualiza a contagem regressiva e tira da tela o que venceu.
setInterval(() => {
  if (!points.length) return;
  const expired = points.filter((p) => isExpired(p));
  if (expired.length) {
    points = points.filter((p) => !isExpired(p));
    expiredQueue.push(...expired);
    cleanupExpired();
  }
  const dialogOpen = [...document.querySelectorAll('dialog')].some((d) => d.open);
  if (!dialogOpen) render();
}, 60000);

// ---------- Notificação e som ----------
function announce(arrived) {
  if (soundEnabled()) chime();
  if (!notifyEnabled()) return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return; // já está olhando
  for (const p of arrived.slice(0, 3)) {
    const farm = farmOf(p);
    const body = [
      `${formatLatLng(p.lat, p.lng)} · ${pointAccText(p)}`,
      [farm, p.team_label, p.operator].filter(Boolean).join(' · '),
    ]
      .filter(Boolean)
      .join('\n');
    showNotification(t('notify.title', { name: p.name }), body, { tag: `ps-${p.id}`, onClick: () => setActive(p.id) });
  }
  if (arrived.length > 3) showNotification(t('live.newMany', { n: arrived.length }), t('notify.more'), { tag: 'ps-many' });
}

function renderNotifyButtons() {
  const nb = $('#notify-btn');
  const perm = notifyPermission();
  const on = notifyEnabled();
  nb.hidden = perm === 'unsupported';
  nb.innerHTML = on ? `${icon('bell')}<span>${escapeHtml(t('notify.on'))}</span>` : `${icon('bell-off')}<span>${escapeHtml(t('notify.off'))}</span>`;
  nb.className = `${on ? 'btn' : 'btn-primary'} small`;
  nb.title = perm === 'denied' ? t('notify.blocked') : t(on ? 'notify.turnOff' : 'notify.turnOn');
  const sb = $('#sound-btn');
  sb.innerHTML = icon(soundEnabled() ? 'volume' : 'volume-x');
  sb.title = t(soundEnabled() ? 'notify.soundOff' : 'notify.soundOn');
  sb.setAttribute('aria-pressed', soundEnabled());
}

$('#notify-btn').addEventListener('click', async () => {
  if (notifyEnabled()) {
    disableNotify();
  } else {
    const res = await enableNotify();
    if (res === 'denied') toast(t('notify.blocked'), 'error');
    else if (res === 'granted') {
      toast(t('notify.enabled'));
      showNotification(t('notify.testTitle'), t('notify.testBody'), { tag: 'ps-test' });
    }
  }
  renderNotifyButtons();
});

$('#sound-btn').addEventListener('click', () => {
  setSound(!soundEnabled());
  if (soundEnabled()) chime();
  renderNotifyButtons();
});

// Destaque de "novo" some depois de 2 minutos.
setInterval(() => {
  let changed = false;
  for (const [id, at] of newIds) {
    if (Date.now() - at > 120000) {
      newIds.delete(id);
      changed = true;
    }
  }
  if (changed) render();
}, 10000);

async function savePoint(p) {
  const { _sha, ...rec } = p;
  rec.updated_at = new Date().toISOString();
  const sha = await gh.putJSON(`points/${p.id}.json`, rec, msg('edit', rec.name, whoOf(session), p.id), _sha);
  Object.assign(p, rec, { _sha: sha });
  cacheSet(sha, rec);
  render();
}

// ---------- Mapa ----------
function initMap() {
  if (map || !window.L) return;
  map = L.map('map', { zoomControl: true }).setView([-15.8, -47.9], 4);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Imagens © Esri, Maxar, Earthstar Geographics',
  }).addTo(map);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
  }).addTo(map);
  farmLayer = L.layerGroup().addTo(map);
  layer = L.layerGroup().addTo(map);
}

function popupHtml(p) {
  const who = [p.team_label, p.operator].filter(Boolean).join(' · ');
  return `<strong style="font-size:15px">${escapeHtml(p.name)}</strong><br>
    <span class="mono copyable" data-act="copy" data-id="${escapeHtml(p.id)}" title="${escapeHtml(t('act.clickCopy'))}">${formatLatLng(p.lat, p.lng)}</span><br>
    ${farmOf(p) ? `${escapeHtml(farmOf(p))}<br>` : ''}
    <span class="badge ${pointAccClass(p)}">${p.source === 'map' ? icon('map') : ''}${pointAccText(p)}</span> ${escapeHtml(formatDate(p.captured_at))}<br>
    <span class="muted">${escapeHtml(who)} · ${escapeHtml(t('exp.in', { t: formatRemaining(p) }))}</span>
    ${p.photo ? `<div class="row"><button class="btn small" data-act="photo" data-id="${escapeHtml(p.id)}" type="button">${icon('image')}${escapeHtml(t('panel.photo'))}</button></div>` : ''}`;
}

function renderMap(list) {
  if (!map) return;
  layer.clearLayers();
  markers.clear();
  for (const p of list) {
    const isNew = newIds.has(p.id);
    const m = L.circleMarker([p.lat, p.lng], {
      radius: 9,
      weight: 3,
      color: '#ffffff',
      fillColor: isNew ? '#2563eb' : '#f0a020',
      fillOpacity: 1,
      className: isNew ? 'marker-new marker-in' : '',
    })
      .bindTooltip(p.name, { direction: 'top', offset: [0, -8] })
      .bindPopup(() => popupHtml(p))
      .on('click', () => setActive(p.id, false))
      .addTo(layer);
    if (p.accuracy_m) L.circle([p.lat, p.lng], { radius: p.accuracy_m, weight: 1, color: '#ffffff', fillOpacity: 0.08, interactive: false }).addTo(layer);
    markers.set(p.id, m);
  }
  if (firstFit && (list.length || farms.length)) {
    const b = L.latLngBounds(list.map((p) => [p.lat, p.lng]));
    if (farmLayer.getLayers().length) b.extend(L.featureGroup(farmLayer.getLayers()).getBounds());
    if (b.isValid()) map.fitBounds(b.pad(0.15), { maxZoom: 16 });
    firstFit = false;
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('.leaflet-popup [data-act]');
  if (btn) rowAction(btn.dataset.act, btn.dataset.id);
});

// ---------- Tabela ----------
function filtered() {
  const q = $('#search').value.trim().toLowerCase();
  return points.filter((p) => !q || `${p.name} ${p.team_label} ${p.operator} ${farmOf(p)}`.toLowerCase().includes(q));
}

function render() {
  const list = filtered();
  const sel = selected.size ? ` · ${selected.size} ${t('panel.selected')}` : '';
  $('#count').textContent = `${list.length} ${t('panel.count')}${sel}`;
  $('#select-all').checked = list.length > 0 && list.every((p) => selected.has(p.id));
  renderMap(list);
  if (!list.length) {
    $('#rows').innerHTML = `<tr><td class="empty" colspan="8">${escapeHtml(t('panel.empty'))}</td></tr>`;
    return;
  }
  const now = Date.now();
  $('#rows').innerHTML = list
    .map((p) => {
      const life = lifeLeft(p, now);
      const isNew = newIds.has(p.id);
      return `<tr data-id="${escapeHtml(p.id)}" class="${p.id === activeId ? 'active' : ''} ${isNew ? 'is-new' : ''}">
        <td><input type="checkbox" data-act="select" ${selected.has(p.id) ? 'checked' : ''} aria-label="Selecionar"></td>
        <td><div class="name-cell">${escapeHtml(p.name)}${p.photo ? `<span class="muted">${icon('camera')}</span>` : ''}${isNew ? `<span class="badge info">${escapeHtml(t('live.newTag'))}</span>` : ''}</div>
          <div class="sub">${escapeHtml([p.team_label, p.operator].filter(Boolean).join(' · '))}</div></td>
        <td class="mono"><span class="copyable" data-act="copy" title="${escapeHtml(t('act.clickCopy'))}">${formatLatLng(p.lat, p.lng)}</span></td>
        <td>${escapeHtml(farmOf(p))}</td>
        <td><span class="badge ${pointAccClass(p)}" ${p.source === 'map' ? `title="${escapeHtml(t('map.source'))}"` : ''}>${p.source === 'map' ? icon('map') : ''}${pointAccText(p)}</span></td>
        <td>${escapeHtml(formatDate(p.captured_at))}</td>
        <td><span class="expiry ${life < 0.125 ? 'soon' : ''}" title="${escapeHtml(t('exp.title'))}">${escapeHtml(formatRemaining(p, now))}<span class="bar"><span style="width:${(life * 100).toFixed(1)}%"></span></span></span></td>
        <td><div class="actions">
          ${p.photo ? `<button class="icon-btn small" data-act="photo" type="button" title="${escapeHtml(t('panel.photo'))}">${icon('image')}</button>` : ''}
          <button class="icon-btn small" data-act="edit" type="button" title="${escapeHtml(t('panel.edit'))}">${icon('edit')}</button>
          <button class="icon-btn small danger" data-act="delete" type="button" title="${escapeHtml(t('panel.delete'))}">${icon('trash')}</button>
        </div></td>
      </tr>`;
    })
    .join('');
}

function setActive(id, pan = true) {
  activeId = id;
  document.querySelectorAll('#rows tr').forEach((tr) => tr.classList.toggle('active', tr.dataset.id === id));
  const m = markers.get(id);
  if (m && pan) {
    map.setView(m.getLatLng(), Math.max(map.getZoom(), 15));
    m.openPopup();
  }
  if (!pan) document.querySelector(`#rows tr[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
}

$('#rows').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  const id = tr.dataset.id;
  const el = e.target.closest('[data-act]');
  if (el?.dataset.act === 'select') {
    if (el.checked) selected.add(id);
    else selected.delete(id);
    render();
    return;
  }
  if (newIds.delete(id)) tr.classList.remove('is-new');
  if (el) rowAction(el.dataset.act, id);
  else setActive(id);
});

$('#select-all').addEventListener('change', (e) => {
  for (const p of filtered()) e.target.checked ? selected.add(p.id) : selected.delete(p.id);
  render();
});
$('#search').addEventListener('input', render);
$('#refresh').addEventListener('click', () => load({ silent: true }));
try {
  $('#auto').value = localStorage.getItem(AUTO_KEY) ?? String(getSettings().refresh_seconds);
} catch { /* ok */ }
$('#auto').addEventListener('change', () => {
  try {
    localStorage.setItem(AUTO_KEY, $('#auto').value);
  } catch { /* ok */ }
  renderLive();
  if (autoSeconds()) tick();
  else clearTimeout(timer);
});

async function rowAction(act, id) {
  const p = points.find((x) => x.id === id);
  if (!p) return;
  busy++;
  try {
    if (act === 'copy') {
      const coord = formatLatLng(p.lat, p.lng);
      if (await copyText(coord)) {
        const el = document.querySelector(`#rows tr[data-id="${CSS.escape(id)}"] .copyable, .leaflet-popup .copyable`);
        el?.classList.remove('copied');
        void el?.offsetWidth;
        el?.classList.add('copied');
        toast(`${t('act.copied')} ${coord}`);
      }
    } else if (act === 'edit') {
      openEdit(p);
    } else if (act === 'photo') {
      await showPhoto(p);
    } else if (act === 'delete') {
      if (!confirm(t('panel.deleteConfirm', { name: p.name }))) return;
      await removePoint(p, 'delete');
      points = points.filter((x) => x.id !== id);
      selected.delete(id);
      render();
      toast(t('panel.deleted'));
    }
  } catch (e) {
    handleError(e);
  } finally {
    busy--;
  }
}

// ---------- Editar ----------
let editing = null;
function openEdit(p) {
  editing = p;
  $('#edit-name').value = p.name;
  $('#edit-lat').value = p.lat;
  $('#edit-lng').value = p.lng;
  $('#edit-err').textContent = '';
  $('#edit-dialog').showModal();
}
$('#edit-cancel').addEventListener('click', () => $('#edit-dialog').close());
$('#edit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#edit-name').value.trim();
  const lat = Number($('#edit-lat').value.replace(',', '.'));
  const lng = Number($('#edit-lng').value.replace(',', '.'));
  if (!name) {
    $('#edit-err').textContent = t('save.nameRequired');
    return;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    $('#edit-err').textContent = t('panel.invalidCoord');
    return;
  }
  try {
    Object.assign(editing, { name, lat, lng });
    await savePoint(editing);
    $('#edit-dialog').close();
    toast(t('panel.saved'));
  } catch (err) {
    handleError(err);
  }
});

// ---------- Foto ----------
async function showPhoto(p) {
  let url = photoCache.get(p.photo);
  if (!url) {
    url = URL.createObjectURL(await gh.getRawBlob(p.photo));
    photoCache.set(p.photo, url);
  }
  $('#photo-img').src = url;
  $('#photo-img').alt = p.name;
  $('#photo-dialog').showModal();
}
$('#photo-close').addEventListener('click', () => $('#photo-dialog').close());

// ---------- Exportar ----------
function exportList() {
  const list = selected.size ? points.filter((p) => selected.has(p.id)) : filtered();
  return list.map((p) => ({ ...p, farm: farmOf(p) || null }));
}
$('#export-kml').addEventListener('click', () => {
  if (!exportList().length) return toast(t('panel.exportEmpty'), 'error');
  download(`pivot-scout-${stamp()}.kml`, toKML(exportList()), 'application/vnd.google-earth.kml+xml');
});
$('#export-geo').addEventListener('click', () => {
  if (!exportList().length) return toast(t('panel.exportEmpty'), 'error');
  download(`pivot-scout-${stamp()}.geojson`, JSON.stringify(toGeoJSON(exportList()), null, 2), 'application/geo+json');
});

// ---------- Fazendas (KML) ----------
const farmCache = new Map();
function farmOf(p) {
  const key = `${p.lat},${p.lng}`;
  if (!farmCache.has(key)) farmCache.set(key, farmLabel(p.lat, p.lng, farms));
  return farmCache.get(key);
}

function farmTeamOptions(f) {
  const cur = farmTeamId(f, teamsList);
  const opts = [{ v: '*', label: t('farm.allTeams') }, ...teamsList.map((tm) => ({ v: tm.id, label: tm.label }))];
  if (cur === undefined) opts.push({ v: '?', label: f.team_label || '?' }); // equipe que não existe mais
  const sel = cur === undefined ? '?' : cur ?? '*';
  return opts.map((o) => `<option value="${escapeHtml(o.v)}"${o.v === sel ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
}

function renderFarms() {
  farmCache.clear();
  $('#farms-count').textContent = farms.length;
  if (map) {
    farmLayer.clearLayers();
    for (const farm of farms) {
      L.geoJSON(farm.geojson, {
        style: { color: '#facc15', weight: 2, fillColor: '#facc15', fillOpacity: 0.08 },
        pointToLayer: (_, latlng) => L.circleMarker(latlng, { radius: 4, color: '#facc15', weight: 2 }),
        onEachFeature: (f, l) => {
          const part = f.properties?.name;
          l.bindTooltip(part && part !== farm.name ? `${farm.name} · ${part}` : farm.name, { sticky: true });
        },
      }).addTo(farmLayer);
    }
  }
  const ul = $('#farm-list');
  ul.innerHTML = farms.length
    ? farms
        .map(
          (f) => `<li data-id="${escapeHtml(f.id)}">
        <div class="title"><span>${escapeHtml(f.name)}</span><span class="badge info">${f.geojson.features.length} ${escapeHtml(t('farm.areas'))}</span></div>
        <div class="meta">${escapeHtml(f.file || '')} · ${escapeHtml(formatDate(f.imported_at))}</div>
        ${
          session?.role === 'admin'
            ? `<label class="farm-owner"><span>${escapeHtml(t('farm.team'))}</span><select data-act="team">${farmTeamOptions(f)}</select></label>`
            : `<div class="meta farm-owner-text">${escapeHtml(t('farm.team'))}: ${escapeHtml(farmOwnerText(f))}</div>`
        }
        <div class="row">
          <button class="btn small" data-act="zoom" type="button">${escapeHtml(t('farm.zoom'))}</button>
          <button class="btn-danger small" data-act="remove" type="button">${escapeHtml(t('farm.remove'))}</button>
        </div></li>`,
        )
        .join('')
    : `<li class="muted">${escapeHtml(t('farm.empty'))}</li>`;
}

$('#farms-btn').addEventListener('click', () => {
  $('#farm-err').textContent = '';
  $('#farm-dialog').showModal();
});
$('#farm-close').addEventListener('click', () => $('#farm-dialog').close());
$('#farm-x').addEventListener('click', () => $('#farm-dialog').close());
$('#farm-import').addEventListener('click', () => $('#farm-file').click());

$('#farm-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const err = $('#farm-err');
  const btn = $('#farm-import');
  err.textContent = '';
  // Equipe dona: a da sessão; o admin escolhe (ou "todas as equipes").
  let owner = { team_id: session.team_id, team_label: session.team_label };
  if (session.role === 'admin') {
    const v = $('#farm-team').value;
    if (!v) {
      err.textContent = t('farm.pickTeamErr');
      $('#farm-team').focus();
      return;
    }
    owner = v === '*' ? { team_id: null, team_label: '' } : { team_id: v, team_label: teamName(v) };
  }
  try {
    const { name: docName, geojson } = await readFarmFile(file);
    const suggested = docName || file.name.replace(/\.(kml|kmz)$/i, '');
    const name = prompt(t('farm.namePrompt'), suggested)?.trim();
    if (!name) return;
    btn.disabled = true;
    btn.lastElementChild.textContent = t('farm.saving');
    const id = `${stamp()}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
    const rec = { id, name, file: file.name, imported_at: new Date().toISOString(), ...owner, imported_by: whoOf(session), geojson };
    const sha = await gh.putJSON(`farms/${id}.json`, rec, msg('farm_add', name, whoOf(session), id));
    farms.push({ ...rec, _sha: sha });
    renderFarms();
    render();
    if (map) map.fitBounds(L.geoJSON(geojson).getBounds().pad(0.1));
    toast(t('farm.imported'));
  } catch (e2) {
    if (e2.status) handleError(e2);
    else err.textContent = e2.message || String(e2);
  } finally {
    btn.disabled = false;
    btn.lastElementChild.textContent = t('farm.import');
  }
});

// Admin troca a equipe que vê o arquivo da nuvem.
$('#cloud-list').addEventListener('change', async (e) => {
  const sel = e.target.closest('select[data-act=team]');
  if (!sel || sel.value === '?') return;
  const meta = cloudFiles.find((f) => f.id === sel.closest('li').dataset.id);
  if (!meta) return;
  const owner = sel.value === '*' ? { team_id: null, team_label: '' } : { team_id: sel.value, team_label: teamName(sel.value) };
  sel.disabled = true;
  try {
    const updated = await setFileTeam(gh, meta, owner, teamName(owner.team_id), whoOf(session));
    cloudFiles = cloudFiles.map((f) => (f.id === meta.id ? updated : f));
    toast(t('cloud.teamSaved', { team: teamName(owner.team_id) }));
  } catch (e2) {
    handleError(e2);
  } finally {
    renderCloud();
  }
});

// Admin troca a equipe dona da fazenda.
$('#farm-list').addEventListener('change', async (e) => {
  const sel = e.target.closest('select[data-act=team]');
  if (!sel || sel.value === '?') return;
  const farm = farms.find((f) => f.id === sel.closest('li').dataset.id);
  if (!farm) return;
  const owner = sel.value === '*' ? { team_id: null, team_label: '' } : { team_id: sel.value, team_label: teamName(sel.value) };
  sel.disabled = true;
  try {
    const { _sha, ...rec } = farm;
    const next = { ...rec, ...owner };
    const sha = await gh.putJSON(`farms/${farm.id}.json`, next, msg('farm_team', `${farm.name} → ${teamName(owner.team_id)}`, whoOf(session), farm.id), _sha);
    Object.assign(farm, next, { _sha: sha });
    toast(t('farm.teamSaved', { team: teamName(owner.team_id) }));
  } catch (e2) {
    handleError(e2);
  } finally {
    renderFarms();
  }
});

$('#farm-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const farm = farms.find((f) => f.id === btn.closest('li').dataset.id);
  if (!farm) return;
  if (btn.dataset.act === 'zoom') {
    $('#farm-dialog').close();
    map?.fitBounds(L.geoJSON(farm.geojson).getBounds().pad(0.1));
  } else if (btn.dataset.act === 'remove') {
    if (!confirm(t('farm.removeConfirm', { name: farm.name }))) return;
    try {
      await gh.deleteFile(`farms/${farm.id}.json`, farm._sha, msg('farm_del', farm.name, whoOf(session), farm.id));
      farms = farms.filter((f) => f !== farm);
      renderFarms();
      render();
    } catch (e2) {
      handleError(e2);
    }
  }
});

// ---------- Início ----------
applyI18n();
bindLangToggle($('#lang'), () => {
  renderNotifyButtons();
  if (session) {
    $('#who').textContent = session.team_label;
    render();
  }
});
registerSW();
bindThemeToggle($('#theme-btn'));
renderNotifyButtons();
session = loadSession();
if (session?.data_token) showApp();
else showLogin();
