// Tela do celular: captura da ponta externa do pivot.
import { applyI18n, bindLangToggle, t } from './i18n.js';
import { $, bindThemeToggle, compressImage, copyText, escapeHtml, formatDate, registerSW, toast } from './ui.js';
import { watchPosition, accuracyLevel, formatAccuracy, pointAccClass, pointAccText } from './geo.js';
import { openPicker } from './mappick.js';
import { openOpMap, updateOpMap, setOpFarms, startMiniMap } from './opmap.js';
import { farmVisibleTo } from './farms.js';
import { showWhatsNew, showChangelog } from './changelog.js';
import { normalizeFile, validateFile, uploadFile, listFiles, fetchFile, deleteFile as deleteCloudFile, saveToDevice, newCloudId, cleanName, renameFile } from './cloud.js';
import { fileItemHtml } from './cloudui.js';
import { readFarmFile } from './kml.js';
import { formatLatLng } from './export.js';
import { kvGet, kvSet, kvDel, putPoint, getPoints, deletePoint } from './store.js';
import { loginWithCode, dataRepo } from './auth.js';
import { syncPending } from './sync.js';
import { heartbeat, newDeviceId, platform } from './presence.js';
import { fetchSettings, isKicked, activeAnnouncement, onSettings } from './settings.js';
import { isExpired, lifeLeft, formatRemaining } from './expiry.js';

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="icons/sprite.svg#${name}"/></svg>`;
const vibrate = (p) => {
  try {
    navigator.vibrate?.(p);
  } catch { /* sem vibração */ }
};

let session = null;
let current = null; // última leitura do GPS
let frozen = null; // leitura congelada no botão Capturar
let photoBlob = null;
let stopWatch = null;
let gpsMsg = '';

// ---------- Rede ----------
function renderNet() {
  const el = $('#net');
  const on = navigator.onLine;
  el.textContent = on ? t('app.online') : t('app.offline');
  el.className = `pill ${on ? 'on' : 'off'}`;
}
addEventListener('online', () => {
  renderNet();
  trySync();
});
addEventListener('offline', () => {
  renderNet();
  if (session) renderList();
});

// ---------- Login ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-err');
  const btn = e.submitter || $('#login-form button');
  if (!navigator.onLine) {
    err.textContent = t('login.needNet');
    return;
  }
  err.textContent = '';
  btn.disabled = true;
  btn.textContent = t('login.checking');
  try {
    const s = await loginWithCode($('#code').value);
    if (!s) {
      err.textContent = t('login.invalid');
      return;
    }
    s.operator = $('#operator').value.trim();
    s.login_at = new Date().toISOString();
    session = s;
    await kvSet('session', s);
    showApp();
  } finally {
    btn.disabled = false;
    btn.textContent = t('login.submit');
  }
});

$('#logout').addEventListener('click', async () => {
  const pending = (await getPoints()).filter((p) => !p.synced).length;
  if (pending && !confirm(t('act.logoutPending'))) return;
  await kvDel('session');
  stopWatch?.();
  session = null;
  showLogin();
});

function showLogin() {
  stopHeartbeat();
  $('#dock').hidden = true;
  $('#app').hidden = true;
  $('#login').hidden = false;
  // Link enviado pelo admin (WhatsApp) já vem com o código: index.html?code=ABC-...
  const code = new URLSearchParams(location.search).get('code');
  if (code && !$('#code').value) $('#code').value = code.toUpperCase();
  $('#code').focus();
}

// ---------- Configurações do admin: aviso e desconexão ----------
function renderAnnouncement() {
  const a = activeAnnouncement();
  let dismissed = '';
  try {
    dismissed = localStorage.getItem('ps-ann-dismissed') || '';
  } catch { /* ok */ }
  const show = !!a && session && dismissed !== a.id;
  $('#announce').hidden = !show;
  if (!show) return;
  $('#announce-text').textContent = a.text;
  $('#announce').className = `announce reveal ${a.level === 'warn' ? 'warn-level' : ''}`;
}
$('#announce-close').addEventListener('click', () => {
  const a = activeAnnouncement();
  try {
    if (a) localStorage.setItem('ps-ann-dismissed', a.id);
  } catch { /* ok */ }
  $('#announce').hidden = true;
});
// Regras novas do admin (faixas de precisão, validade) aparecem na hora.
onSettings(() => {
  renderAnnouncement();
  if (session) {
    renderGPS();
    renderList();
  }
});

/** O admin desconectou este celular? Sai do app (os pontos pendentes ficam guardados). */
async function checkKicked() {
  if (!session) return;
  deviceId ||= await kvGet('device_id');
  if (deviceId && isKicked(deviceId, session.login_at)) {
    await kvDel('session');
    session = null;
    stopWatch?.();
    showLogin();
    $('#login-err').textContent = t('ann.kicked');
  }
}

async function syncSettings() {
  if (!session || !navigator.onLine) return;
  await fetchSettings(dataRepo(session.data_token));
  renderAnnouncement();
  await checkKicked();
  refreshFarms(); // KML de fazenda novo no painel aparece na miniatura
}

function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#dock').hidden = false;
  $('#team-label').textContent = session.operator ? `${session.team_label} · ${session.operator}` : session.team_label;
  startGPS();
  renderList();
  trySync();
  startHeartbeat();
  renderAnnouncement();
  renderCloud();
  sendCloudOutbox().then(() => refreshCloud({ announce: false }));
  startMap();
  showWhatsNew(); // uma vez depois de cada atualização
}

// ---------- Presença (admin vê quem está online) ----------
let deviceId = null;
let hbTimer = null;
let lastCaptureAt = null;

async function sendHeartbeat() {
  if (!session || !navigator.onLine) return;
  await syncSettings();
  if (!session) return;
  deviceId ||= (await kvGet('device_id')) || newDeviceId();
  await kvSet('device_id', deviceId);
  const pending = (await getPoints()).filter((p) => !p.synced).length;
  await heartbeat(dataRepo(session.data_token), {
    device_id: deviceId,
    app: 'captura',
    team_id: session.team_id,
    team_label: session.team_label,
    operator: session.operator || '',
    platform: platform(),
    visible: document.visibilityState === 'visible',
    pending,
    gps: current ? { lat: current.lat, lng: current.lng, accuracy: Math.round(current.accuracy * 10) / 10 } : null,
    last_capture_at: lastCaptureAt,
  });
}

function startHeartbeat() {
  stopHeartbeat();
  sendHeartbeat();
  hbTimer = setInterval(() => {
    if (document.visibilityState === 'visible') sendHeartbeat();
  }, 60000);
}

function stopHeartbeat() {
  clearInterval(hbTimer);
  hbTimer = null;
}

document.addEventListener('visibilitychange', () => {
  if (hbTimer) sendHeartbeat(); // avisa quando sai ou volta para o app
});

// ---------- GPS ----------
function startGPS() {
  stopWatch?.();
  gpsMsg = t('gps.waiting');
  renderGPS();
  stopWatch = watchPosition(
    (pos) => {
      current = pos;
      gpsMsg = '';
      renderGPS();
      updateOpMap();
    },
    (err) => {
      if (err.code === 1) gpsMsg = t('gps.denied');
      else if (err.code === 3) gpsMsg = current ? '' : t('gps.waiting');
      else gpsMsg = t('gps.error') + (err.message || err.code);
      renderGPS();
    },
  );
}

function setAccBadge(el, acc) {
  el.textContent = formatAccuracy(acc);
  el.className = `badge ${accuracyLevel(acc)}`;
}

// Medidor redondo: arco cheio = precisão ótima. Escala logarítmica de 1 m a 30 m.
const ARC = 2 * Math.PI * 52;
let lastTs = 0;
function renderGauge() {
  const g = $('#acc');
  const arc = g.querySelector('.gauge-arc');
  const acc = current?.accuracy;
  const level = current ? accuracyLevel(acc) : gpsMsg && gpsMsg !== t('gps.waiting') ? 'error' : 'none';
  g.className = `gauge ${level}`;
  if (!current) {
    $('#acc-num').textContent = '—';
    $('#acc-level').textContent = level === 'error' ? t('gps.noSignal') : t('gps.searching');
    arc.style.strokeDashoffset = ARC;
    g.setAttribute('aria-valuenow', 0);
    return;
  }
  const frac = Math.min(1, Math.max(0.04, Math.log(30 / Math.max(acc, 1)) / Math.log(30)));
  arc.style.strokeDasharray = ARC;
  arc.style.strokeDashoffset = ARC * (1 - frac);
  $('#acc-num').textContent = acc < 10 ? acc.toFixed(1) : Math.round(acc);
  $('#acc-level').textContent = t(`gps.level.${level}`);
  g.setAttribute('aria-valuenow', Math.round(frac * 100));
  g.setAttribute('aria-valuetext', `${formatAccuracy(acc)} · ${t(`gps.level.${level}`)}`);
  // Pulso a cada leitura nova do GPS.
  if (current.timestamp !== lastTs) {
    lastTs = current.timestamp;
    g.classList.remove('pulse');
    void g.offsetWidth;
    g.classList.add('pulse');
  }
}

function renderGPS() {
  if (current) {
    $('#lat').textContent = current.lat.toFixed(6);
    $('#lng').textContent = current.lng.toFixed(6);
  }
  renderGauge();
  const time = current ? new Date(current.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '';
  $('#gps-status').textContent = gpsMsg || time;
  $('#capture').disabled = !current;
  $('#capture').classList.toggle('ready', !!current && accuracyLevel(current.accuracy) === 'good');
}

// Tocar na posição atual copia "lat, long".
$('#coords').addEventListener('click', async () => {
  if (!current) return;
  const coord = formatLatLng(current.lat, current.lng);
  if (await copyText(coord)) {
    flashCopied($('#coords'));
    toast(`${t('act.copied')} ${coord}`);
  }
});

function flashCopied(el) {
  el.classList.remove('copied');
  void el.offsetWidth;
  el.classList.add('copied');
  vibrate(12);
}

$('#capture').addEventListener('click', () => {
  if (!current) return;
  frozen = { ...current, source: 'gps' };
  $('#cap-coord').textContent = formatLatLng(frozen.lat, frozen.lng);
  setAccBadge($('#cap-acc'), frozen.accuracy);
  $('#cap-source').textContent = t('save.outerEnd');
  $('#name-err').textContent = '';
  // "Obturador": flash na tela, onda no botão e vibração curta.
  const btn = $('#capture');
  btn.classList.remove('fired');
  void btn.offsetWidth;
  btn.classList.add('fired');
  const flash = $('#flash');
  flash.classList.remove('go');
  void flash.offsetWidth;
  flash.classList.add('go');
  vibrate(30);
  setTimeout(() => {
    $('#sheet').showModal();
    $('#name').focus();
  }, 160);
});

function closeSheet() {
  const sheet = $('#sheet');
  if (!sheet.open) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) return sheet.close();
  sheet.classList.add('closing');
  setTimeout(() => {
    sheet.classList.remove('closing');
    sheet.close();
  }, 250);
}
$('#sheet').addEventListener('cancel', (e) => {
  e.preventDefault();
  resetForm();
});

// ---------- Marcar pelo mapa ----------
/** Fazendas para mostrar no mapa: busca no repo quando online e guarda no celular. */
async function loadFarms() {
  let farms = (await kvGet('farms')) || [];
  if (navigator.onLine && session) {
    try {
      const gh = dataRepo(session.data_token);
      const entries = (await gh.listDir('farms')).filter((e) => e.type === 'file' && e.name.endsWith('.json'));
      // Só baixa o que mudou (mesmo sha = mesmo arquivo); a lista usa ETag.
      const bySha = new Map(farms.filter((f) => f.sha).map((f) => [f.sha, f]));
      const fresh = [];
      for (const e of entries) {
        if (bySha.has(e.sha)) {
          fresh.push(bySha.get(e.sha));
          continue;
        }
        const f = await gh.getFile(e.path);
        if (f) {
          const rec = JSON.parse(f.text);
          const owner = 'team_id' in rec ? { team_id: rec.team_id ?? null } : {};
          fresh.push({ name: rec.name, geojson: rec.geojson, team_label: rec.team_label, ...owner, sha: e.sha });
        }
      }
      farms = fresh;
      await kvSet('farms', farms);
    } catch { /* usa as guardadas */ }
  }
  // Cada equipe só vê as fazendas dela (e as marcadas para todas).
  return farms.filter((f) => farmVisibleTo(f, session));
}

/** Pontos do celular que ainda valem (para distância e mapa). */
async function livePoints() {
  return (await getPoints()).filter((p) => !isExpired(p)).map((p) => ({ lat: p.lat, lng: p.lng, name: p.name }));
}

// Miniatura do mapa na tela principal; um toque abre o mapa do operador.
let shownFarms = [];
async function refreshFarms() {
  const farms = await loadFarms();
  if (JSON.stringify(farms) !== JSON.stringify(shownFarms)) {
    shownFarms = farms;
    setOpFarms(farms);
  }
}

async function startMap() {
  shownFarms = ((await kvGet('farms')) || []).filter((f) => farmVisibleTo(f, session));
  await startMiniMap({ gps: () => current, farms: shownFarms, points: await livePoints(), onOpen: openFullMap });
  refreshFarms();
}

async function openFullMap() {
  vibrate(10);
  openOpMap({
    gps: () => current,
    farms: shownFarms,
    points: await livePoints(),
    onMark: (center) => openMarkPicker(center),
  });
  refreshFarms(); // fazendas novas do painel entram em segundo plano
}
$('#mini-open').addEventListener('click', openFullMap);
$('#whats-new-btn').addEventListener('click', showChangelog); // reler as novidades

// Tela do app sem zoom (pinça ou toque duplo); os mapas têm zoom próprio.
document.documentElement.classList.add('no-page-zoom');
for (const ev of ['gesturestart', 'gesturechange']) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false }); // iPhone

async function openMarkPicker(center) {
  openPicker({
    gps: () => current,
    farms: ((await kvGet('farms')) || []).filter((f) => farmVisibleTo(f, session)),
    points: await livePoints(),
    center,
    onPick: (lat, lng) => pickFromMap(lat, lng),
  });
}

function pickFromMap(lat, lng) {
  frozen = { lat, lng, accuracy: null, altitude: null, timestamp: Date.now(), source: 'map' };
  $('#cap-coord').textContent = formatLatLng(lat, lng);
  const badge = $('#cap-acc');
  badge.textContent = t('map.badge');
  badge.className = 'badge info';
  $('#cap-source').textContent = t('map.source');
  $('#name-err').textContent = '';
  $('#sheet').showModal();
  $('#name').focus();
}

// ---------- Nuvem de arquivos ----------
// Fila local: arquivos escolhidos sem internet ficam no celular até enviar.
const CLOUD_OUTBOX = 'cloud_outbox';
let cloudFiles = []; // da nuvem
let cloudKnown = null; // ids já vistos (para avisar arquivos novos)
const cloudNew = new Set();
const cloudShown = new Set(); // já animados: não animam de novo ao redesenhar
let cloudBusy = false;

const canShareFiles = () => {
  try {
    return !!navigator.canShare?.({ files: [new File(['x'], 'a.kml', { type: 'application/vnd.google-earth.kml+xml' })] });
  } catch {
    return false;
  }
};

async function renderCloud() {
  const queued = (await kvGet(CLOUD_OUTBOX)) || [];
  const share = canShareFiles();
  const html = [
    ...queued.map((q, i) => fileItemHtml({ id: q.id, name: q.name, size: q.size, ext: q.ext, from: 'celular', team_label: session?.team_label, operator: session?.operator }, { queued: true, i })),
    ...cloudFiles.map((m, i) => fileItemHtml(m, { canShare: share, isNew: cloudNew.has(m.id), i: i + queued.length, still: cloudShown.has(m.id) })),
  ];
  cloudFiles.forEach((m) => cloudShown.add(m.id));
  $('#cloud-list').innerHTML = html.length ? html.join('') : `<li class="file-empty">${escapeHtml(t('cloud.empty'))}</li>`;
}

async function refreshCloud({ announce = true } = {}) {
  if (!session) return;
  if (!navigator.onLine) {
    $('#cloud-err').textContent = t('cloud.offline');
    return renderCloud();
  }
  $('#cloud-err').textContent = '';
  try {
    const { files } = await listFiles(dataRepo(session.data_token), session); // só a nuvem da equipe
    const ids = new Set(files.map((f) => f.id));
    if (cloudKnown && announce) {
      const arrived = files.filter((f) => !cloudKnown.has(f.id) && f.device !== deviceIdSafe());
      for (const f of arrived) cloudNew.add(f.id);
      if (arrived.length) {
        toast(t('cloud.new', { name: arrived[0].name }));
        vibrate([15, 30, 15]);
      }
    }
    cloudKnown = ids;
    cloudFiles = files;
  } catch (e) {
    $('#cloud-err').textContent = t('sync.error') + e.message;
  }
  renderCloud();
}

const deviceIdSafe = () => deviceId || '';

/** Envia o que estiver na fila da nuvem. */
async function sendCloudOutbox() {
  if (!session || !navigator.onLine || cloudBusy) return 0;
  const queued = (await kvGet(CLOUD_OUTBOX)) || [];
  if (!queued.length) return 0;
  cloudBusy = true;
  let sent = 0;
  try {
    const gh = dataRepo(session.data_token);
    for (const q of [...queued]) {
      const file = new File([q.blob], q.name);
      const meta = await uploadFile(gh, { id: q.id, file, who: session, from: 'celular', owner: { team_id: session.team_id, team_label: session.team_label } });
      cloudFiles = [{ ...meta, device: deviceIdSafe() }, ...cloudFiles.filter((f) => f.id !== meta.id)];
      cloudKnown?.add(meta.id);
      const rest = ((await kvGet(CLOUD_OUTBOX)) || []).filter((x) => x.id !== q.id);
      await kvSet(CLOUD_OUTBOX, rest);
      sent++;
    }
  } catch (e) {
    $('#cloud-err').textContent = t('sync.error') + e.message;
  } finally {
    cloudBusy = false;
  }
  if (sent) renderCloud();
  return sent;
}

$('#cloud-upload').addEventListener('click', () => $('#cloud-file').click());
$('#cloud-refresh').addEventListener('click', () => refreshCloud());
$('#cloud-file').addEventListener('change', async (e) => {
  const picked = e.target.files?.[0];
  e.target.value = '';
  if (!picked) return;
  const file = await normalizeFile(picked);
  const err = $('#cloud-err');
  const btn = $('#cloud-upload');
  err.textContent = '';
  try {
    await validateFile(file);
  } catch (e2) {
    err.textContent = t(e2.message);
    return;
  }
  btn.disabled = true;
  btn.lastElementChild.textContent = t('cloud.uploading');
  try {
    const q = { id: newCloudId(), name: file.name, size: file.size, ext: file.name.split('.').pop().toLowerCase(), blob: file, created_at: new Date().toISOString() };
    await kvSet(CLOUD_OUTBOX, [q, ...((await kvGet(CLOUD_OUTBOX)) || [])]);
    await renderCloud();
    const sent = await sendCloudOutbox();
    if (sent) {
      showSuccess(t('cloud.sent'));
      vibrate([20, 40, 20]);
    } else toast(t('cloud.queued'));
  } finally {
    btn.disabled = false;
    btn.lastElementChild.textContent = t('cloud.upload');
  }
});

$('#cloud-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const li = btn.closest('li');
  if (btn.dataset.act === 'cancel') {
    // Tira da fila um envio que não saiu (ex.: arquivo com erro).
    if (!confirm(t('cloud.cancelConfirm'))) return;
    await kvSet(CLOUD_OUTBOX, ((await kvGet(CLOUD_OUTBOX)) || []).filter((q) => q.id !== li.dataset.id));
    li.classList.add('removing');
    setTimeout(renderCloud, 300);
    return;
  }
  const meta = cloudFiles.find((f) => f.id === li.dataset.id);
  if (!meta) return;
  cloudNew.delete(meta.id);
  const gh = dataRepo(session.data_token);
  btn.disabled = true;
  try {
    if (btn.dataset.act === 'download') {
      saveToDevice(await fetchFile(gh, meta));
      toast(t('cloud.downloaded', { name: meta.name }));
    } else if (btn.dataset.act === 'share') {
      const file = await fetchFile(gh, meta);
      await navigator.share({ files: [file], title: meta.name }).catch(() => {});
    } else if (btn.dataset.act === 'view') {
      const { geojson } = await readFarmFile(await fetchFile(gh, meta));
      openPicker({
        gps: () => current,
        farms: ((await kvGet('farms')) || []).filter((f) => farmVisibleTo(f, session)),
        points: (await getPoints()).map((p) => ({ lat: p.lat, lng: p.lng, name: p.name })),
        overlay: { name: meta.name, geojson },
        onPick: (lat, lng) => pickFromMap(lat, lng),
      });
    } else if (btn.dataset.act === 'rename') {
      const typed = prompt(t('cloud.renamePrompt'), meta.name);
      if (typed == null) return;
      const name = cleanName(typed, meta.ext);
      if (!name) return toast(t('cloud.renameEmpty'), 'error');
      if (name === meta.name) return;
      const updated = await renameFile(gh, meta, name, session);
      cloudFiles = cloudFiles.map((f) => (f.id === meta.id ? updated : f));
      renderCloud();
      toast(t('cloud.renamed', { name }));
    } else if (btn.dataset.act === 'delete') {
      if (!confirm(t('cloud.deleteConfirm', { name: meta.name }))) return;
      await deleteCloudFile(gh, meta, session);
      li.classList.add('removing');
      cloudFiles = cloudFiles.filter((f) => f.id !== meta.id);
      setTimeout(renderCloud, 300);
    }
  } catch (e2) {
    $('#cloud-err').textContent = t('sync.error') + (e2.message || e2);
  } finally {
    btn.disabled = false;
  }
});

setInterval(() => {
  if (session && document.visibilityState === 'visible') refreshCloud();
}, 60000);

// ---------- Foto ----------
$('#photo-btn').addEventListener('click', () => $('#photo').click());
$('#photo').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    photoBlob = await compressImage(file);
  } catch {
    photoBlob = file;
  }
  const img = $('#photo-preview');
  if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(photoBlob);
  img.hidden = false;
  $('#photo-remove').hidden = false;
});
$('#photo-remove').addEventListener('click', clearPhoto);

function clearPhoto() {
  photoBlob = null;
  $('#photo').value = '';
  const img = $('#photo-preview');
  if (img.src) URL.revokeObjectURL(img.src);
  img.removeAttribute('src');
  img.hidden = true;
  $('#photo-remove').hidden = true;
}

function resetForm() {
  frozen = null;
  $('#name').value = '';
  clearPhoto();
  closeSheet();
}

$('#discard').addEventListener('click', resetForm);
$('#name').addEventListener('input', () => ($('#name-err').textContent = ''));

// ---------- Salvar ----------
function newId(date) {
  const p = (n) => String(n).padStart(2, '0');
  const d = date;
  const rnd = crypto.getRandomValues(new Uint32Array(1))[0].toString(36).padStart(6, '0').slice(0, 6);
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${rnd}`;
}

$('#save-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#name').value.trim();
  if (!name) {
    $('#name-err').textContent = t('save.nameRequired');
    $('#name').focus();
    return;
  }
  if (!frozen) return;
  const when = new Date(frozen.timestamp);
  const point = {
    id: newId(when),
    name,
    lat: Number(frozen.lat.toFixed(7)),
    lng: Number(frozen.lng.toFixed(7)),
    accuracy_m: frozen.accuracy != null ? Math.round(frozen.accuracy * 10) / 10 : null,
    source: frozen.source || 'gps',
    altitude_m: frozen.altitude != null ? Math.round(frozen.altitude * 10) / 10 : null,
    captured_at: when.toISOString(),
    team_id: session.team_id,
    team_label: session.team_label,
    operator: session.operator || '',
    photoBlob: photoBlob || null,
    photo_uploaded: false,
    synced: false,
  };
  await putPoint(point);
  lastCaptureAt = point.captured_at;
  resetForm();
  showSuccess(t('save.saved'));
  vibrate([20, 40, 20]);
  freshId = point.id;
  await renderList();
  trySync();
});

function showSuccess(text) {
  const el = document.createElement('div');
  el.className = 'success';
  el.innerHTML = `<div><svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10" opacity="0.25"/><path d="m7.5 12.5 3 3 6-7"/></svg><span>${escapeHtml(text)}</span></div>`;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add('out'), 1100);
  setTimeout(() => el.remove(), 1400);
}

// ---------- Lista ----------
let freshId = null;
let syncing = false;

/** Apaga do celular os pontos já enviados há mais de 24 h. */
async function purgeExpired() {
  const now = Date.now();
  for (const p of await getPoints()) {
    if (p.synced && isExpired(p, now)) await deletePoint(p.id);
  }
}

function renderSyncChip(pending, state) {
  const chip = $('#sync-now');
  $('#pending-count').textContent = pending;
  const st = state || (!navigator.onLine && pending ? 'offline' : pending ? 'pending' : 'done');
  chip.className = `sync-chip ${st}`;
  chip.querySelector('use').setAttribute('href', `icons/sprite.svg#${pending || st === 'sending' ? 'cloud-up' : 'check-circle'}`);
}

async function renderList() {
  await purgeExpired();
  const points = (await getPoints()).sort((a, b) => b.captured_at.localeCompare(a.captured_at));
  const pending = points.filter((p) => !p.synced).length;
  renderSyncChip(pending, syncing ? 'sending' : null);
  const ul = $('#points');
  if (!points.length) {
    ul.innerHTML = `<li class="empty-state">${icon('pin')}<div>${escapeHtml(t('list.empty'))}</div></li>`;
    return;
  }
  const now = Date.now();
  ul.innerHTML = points
    .map((p, i) => {
      const coord = formatLatLng(p.lat, p.lng);
      const st = p.synced
        ? `<span class="state sent">${icon('check')}${escapeHtml(t('list.synced'))}</span>`
        : `<span class="state waiting">${icon('clock')}${escapeHtml(t('list.pendingOne'))}</span>`;
      const life = p.synced
        ? `<span class="muted" title="${escapeHtml(t('exp.title'))}">${icon('hourglass')} ${escapeHtml(t('exp.in', { t: formatRemaining(p, now) }))}</span>`
        : '';
      return `<li class="point-card ${p.id === freshId ? 'fresh' : ''}" style="--i:${Math.min(i, 8)}" data-id="${escapeHtml(p.id)}">
        <div class="top"><span class="name">${escapeHtml(p.name)}</span>${st}</div>
        <span class="coord copyable" data-act="copy" role="button" tabindex="0" title="${escapeHtml(t('act.clickCopy'))}">${coord}</span>
        <div class="foot-row">
          <div class="meta"><span class="badge ${pointAccClass(p)}">${p.source === 'map' ? icon('map') : ''}${pointAccText(p)}</span>
            <span>${escapeHtml(formatDate(p.captured_at))}</span>${p.photoBlob ? icon('camera') : ''}${life}</div>
          <div class="actions">
            ${navigator.share ? `<button class="icon-btn small" data-act="share" type="button" title="${escapeHtml(t('act.share'))}">${icon('share')}</button>` : ''}
            <button class="icon-btn small danger" data-act="remove" type="button" title="${escapeHtml(t('act.remove'))}">${icon('trash')}</button>
          </div>
        </div>
        ${p.synced ? `<span class="life" style="width:${(lifeLeft(p, now) * 100).toFixed(1)}%"></span>` : ''}
      </li>`;
    })
    .join('');
  freshId = null;
}
setInterval(() => session && renderList(), 60000);

$('#points').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = btn.closest('li').dataset.id;
  const p = (await getPoints()).find((x) => x.id === id);
  if (!p) return;
  const coord = formatLatLng(p.lat, p.lng);
  if (btn.dataset.act === 'copy') {
    if (await copyText(coord)) {
      flashCopied(btn);
      toast(`${t('act.copied')} ${coord}`);
    }
  } else if (btn.dataset.act === 'share') {
    const text = `${p.name}\n${coord}\n${pointAccText(p)}\nhttps://maps.google.com/?q=${p.lat},${p.lng}`;
    navigator.share({ title: p.name, text }).catch(() => {});
  } else if (btn.dataset.act === 'remove') {
    if (!confirm(p.synced ? t('list.removeConfirm') : t('list.removePendingConfirm'))) return;
    await deletePoint(id);
    const li = btn.closest('li');
    li.classList.add('removing');
    setTimeout(renderList, 300);
  }
});

// ---------- Sincronização ----------
async function trySync(manual = false) {
  if (!session) return;
  sendCloudOutbox().then((n) => (n || manual) && refreshCloud());
  const msg = $('#sync-msg');
  const pending = (await getPoints()).filter((p) => !p.synced).length;
  if (!pending) {
    if (manual) msg.textContent = t('sync.done');
    return;
  }
  if (!navigator.onLine) {
    msg.textContent = t('sync.waitNet');
    return;
  }
  msg.textContent = t('sync.sending');
  syncing = true;
  renderSyncChip(pending, 'sending');
  let res;
  try {
    res = await syncPending(dataRepo(session.data_token), renderList);
  } finally {
    syncing = false;
  }
  if (res.skipped) return;
  await renderList();
  if (res.lastError) {
    const s = res.lastError.status;
    if (s === 401 || s === 403 || s === 404) {
      // Código revogado ou token trocado: os pontos continuam no celular
      // e são enviados assim que o operador entrar com um código novo.
      await kvDel('session');
      session = null;
      stopWatch?.();
      showLogin();
      $('#login-err').textContent = t('sync.auth');
      return;
    }
    msg.textContent = t('sync.error') + res.lastError.message;
  } else {
    msg.textContent = t('sync.sent') + res.sent;
    if (res.sent) sendHeartbeat();
  }
}

$('#sync-now').addEventListener('click', () => trySync(true));
setInterval(() => trySync(), 60000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') trySync();
});

// ---------- Início ----------
applyI18n();
bindLangToggle($('#lang'), () => {
  renderNet();
  renderGPS();
  renderList();
});
renderNet();
bindThemeToggle($('#theme-btn'));
registerSW();
session = (await kvGet('session')) || null;
if (session) showApp();
else showLogin();
