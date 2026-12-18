// Painel de admin com abas: Visão geral, Equipes, Atividade, Relatórios e Configurações.
import { $, bindThemeToggle, copyText, download, escapeHtml, formatDate, stamp, toast } from './ui.js';
import { siteRepo, dataRepo } from './auth.js';
import { readPresence, compactPresence, presenceStatus, KEEP_MS } from './presence.js';
import { formatAccuracy, accuracyLevel } from './geo.js';
import { decryptJSON } from './crypto.js';
import { buildTeam, checkDataToken, reencryptTeams, writeConfig, MIN_ADMIN_PASSWORD } from './adminlib.js';
import { rateInfo } from './github.js';
import { fetchSettings, getSettings, saveSettings } from './settings.js';
import { fetchEvents, visible, pointsAt, startOfDay } from './history.js';
import { summarize, toCSV, toPrintableHTML } from './report.js';
import { toKML, formatLatLng } from './export.js';
import { farmLabel } from './kml.js';

let password = null; // só em memória
let payload = null; // { admin_token, data_token, codes }
let teams = [];
let site = null;
let gh = null; // repo de dados
let presence = [];
let farms = [];
let currentPoints = [];
let weekEvents = null;
let weekLoadedAt = 0;
let compacted = false;

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="icons/sprite.svg#${name}"/></svg>`;
const DAY = 86400000;

async function busy(btn, fn) {
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = 'Gravando…';
  try {
    await fn();
  } catch (e) {
    toast(e.message || String(e), 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `há ${s} s`;
  if (s < 3600) return `há ${Math.floor(s / 60)} min`;
  if (s < 86400) return `há ${Math.floor(s / 3600)} h`;
  return `há ${Math.floor(s / 86400)} dia(s)`;
}

const appUrl = (code) => {
  const u = new URL('index.html', location.href);
  if (code) u.searchParams.set('code', code);
  return u.href;
};

function whatsappLink(code, label) {
  const text = [
    `Olá! Use o *Pivot Scout* para marcar as pontas dos pivots${label ? ` (${label})` : ''}.`,
    '',
    `1. Abra: ${appUrl(code)}`,
    `2. Código da equipe: *${code}*`,
    '3. Digite seu nome e toque em Entrar.',
    '',
    'Dica: adicione o app à tela inicial do celular.',
  ].join('\n');
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

// =====================================================================
// Abas
// =====================================================================
const TABS = ['geral', 'equipes', 'atividade', 'relatorios', 'config'];
let activeTab = null;

function showTab(name) {
  if (!TABS.includes(name)) name = 'geral';
  activeTab = name;
  document.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => (p.hidden = p.dataset.panel !== name));
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (name === 'geral') refreshOverview();
  if (name === 'atividade') loadActivity();
  if (name === 'relatorios') fillTeamFilter();
  if (name === 'config') fillConfigForms();
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
addEventListener('hashchange', () => showTab(location.hash.slice(1)));

// =====================================================================
// Login
// =====================================================================
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#login-form button');
  const err = $('#login-err');
  err.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Verificando…';
  try {
    const pw = $('#pw').value;
    const res = await fetch(`admin.json?t=${Date.now()}`, { cache: 'no-store' });
    const admin = res.ok ? await res.json() : null;
    if (!admin?.enc) {
      err.innerHTML = 'admin.json não encontrado. Faça a <a href="tools/setup.html">configuração inicial</a>.';
      return;
    }
    const p = await decryptJSON(admin.enc, pw);
    if (!p?.admin_token) {
      err.textContent = 'Senha incorreta.';
      return;
    }
    password = pw;
    payload = p;
    site = siteRepo(p.admin_token);
    gh = dataRepo(p.data_token);
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#logout').hidden = false;
    await reload();
    await fetchSettings(gh);
    startLoops();
    showTab(location.hash.slice(1) || 'geral');
  } catch (e2) {
    err.textContent = e2.message || String(e2);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Entrar';
  }
});

$('#logout').addEventListener('click', () => location.reload());

/** Lê a versão mais recente de teams.json / admin.json direto da API (o Pages pode estar atrasado). */
async function reload() {
  const [tf, af] = await Promise.all([site.getJSON('teams.json'), site.getJSON('admin.json')]);
  teams = tf?.data?.teams || [];
  if (af?.data?.enc) {
    const fresh = await decryptJSON(af.data.enc, password);
    if (fresh) payload = fresh;
  }
  payload.codes ||= {};
  renderTeams();
}

async function save(message) {
  await writeConfig(site, teams, payload, password, message);
}

function startLoops() {
  loadPresence();
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    loadPresence();
    if (activeTab === 'geral') refreshOverview();
  }, 20000);
  setInterval(() => {
    renderPresence();
  }, 5000);
}

// =====================================================================
// Visão geral: números, mapa ao vivo, ranking e saúde
// =====================================================================
const pointCache = new Map(); // sha -> registro

async function loadCurrentData() {
  const [pts, files, farmDir] = await Promise.all([gh.listDir('points'), gh.listDir('files'), gh.listDir('farms')]);
  const ptEntries = pts.filter((e) => e.type === 'file' && e.name.endsWith('.json'));
  currentPoints = (
    await Promise.all(
      ptEntries.map(async (e) => {
        if (!pointCache.has(e.sha)) {
          const f = await gh.getFile(e.path).catch(() => null);
          if (f) pointCache.set(e.sha, JSON.parse(f.text));
        }
        return pointCache.get(e.sha);
      }),
    )
  ).filter(Boolean);
  const farmEntries = farmDir.filter((e) => e.type === 'file' && e.name.endsWith('.json'));
  if (farmEntries.map((e) => e.sha).join() !== farms.map((f) => f._sha).join()) {
    farms = (
      await Promise.all(
        farmEntries.map(async (e) => {
          const f = await gh.getFile(e.path).catch(() => null);
          return f ? { ...JSON.parse(f.text), _sha: e.sha } : null;
        }),
      )
    ).filter(Boolean);
  }
  $('#kpi-files').textContent = files.filter((e) => e.name.endsWith('.json')).length;
  $('#kpi-farms').textContent = farms.length;
}

async function loadWeek(force) {
  if (!force && weekEvents && Date.now() - weekLoadedAt < 120000) return weekEvents;
  weekEvents = await fetchEvents(gh, { since: startOfDay(new Date(Date.now() - 6 * DAY)) });
  weekLoadedAt = Date.now();
  return weekEvents;
}

let overviewBusy = false;
async function refreshOverview() {
  if (!gh || overviewBusy) return;
  overviewBusy = true;
  try {
    await fetchSettings(gh);
    await Promise.all([loadCurrentData(), loadWeek()]);
    renderKpis();
    renderRank();
    renderMap();
    renderHealth();
  } catch (e) {
    console.warn('visão geral', e);
    $('#health').innerHTML = `<li class="health-item bad">${icon('x')}<div><b>Não foi possível ler os dados</b><span>${escapeHtml(e.message)}</span></div></li>`;
  } finally {
    overviewBusy = false;
  }
}

function renderKpis() {
  const caps = (weekEvents || []).filter((e) => e.type === 'point');
  const today = startOfDay().getTime();
  const yesterday = today - DAY;
  const nToday = caps.filter((e) => Date.parse(e.date) >= today).length;
  const nYesterday = caps.filter((e) => Date.parse(e.date) >= yesterday && Date.parse(e.date) < today).length;
  $('#kpi-today').textContent = nToday;
  $('#kpi-today-sub').textContent = `ontem: ${nYesterday}`;
  $('#kpi-week').textContent = caps.length;
  const people = new Set(caps.map((e) => e.who).filter(Boolean));
  $('#kpi-week-sub').textContent = `${people.size} pessoa(s)/equipe(s)`;
  const now = Date.now();
  const live = presence.filter((r) => presenceStatus(r, now) !== 'offline');
  $('#kpi-online').textContent = live.length;
  $('#kpi-online-sub').textContent = `${live.filter((r) => r.app !== 'painel').length} celular(es) · ${live.filter((r) => r.app === 'painel').length} PC(s)`;
  const pending = presence.filter((r) => r.app !== 'painel' && now - Date.parse(r.last_seen) < KEEP_MS).reduce((s, r) => s + (r.pending || 0), 0);
  $('#kpi-pending').textContent = pending;
}

function renderRank() {
  const caps = (weekEvents || []).filter((e) => e.type === 'point');
  const by = new Map();
  for (const e of caps) {
    const k = e.who || 'Versão antiga (sem nome)';
    by.set(k, (by.get(k) || 0) + 1);
  }
  const list = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const max = list[0]?.[1] || 1;
  $('#rank').innerHTML = list.length
    ? list
        .map(
          ([k, n], i) => `<div class="rank-row" style="--i:${i}">
            <span class="rank-name">${escapeHtml(k)}</span><span class="rank-n">${n}</span>
            <span class="rank-bar"><span style="width:${((n / max) * 100).toFixed(1)}%"></span></span>
          </div>`,
        )
        .join('')
    : '<p class="muted small-text">Nenhum ponto capturado nos últimos 7 dias.</p>';
}

// ---------- Mapa ao vivo ----------
let map;
let devLayer;
let ptLayer;
let farmLayer;
let fitted = false;

function initMap() {
  if (map || !window.L) return;
  map = L.map('live-map', { zoomControl: true }).setView([-15.8, -47.9], 4);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Imagens © Esri, Maxar' }).addTo(map);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
  farmLayer = L.layerGroup().addTo(map);
  ptLayer = L.layerGroup().addTo(map);
  devLayer = L.layerGroup().addTo(map);
}

function renderMap() {
  initMap();
  if (!map) return;
  map.invalidateSize();
  farmLayer.clearLayers();
  for (const f of farms) {
    L.geoJSON(f.geojson, { style: { color: '#facc15', weight: 2, fillOpacity: 0.06 }, interactive: false }).addTo(farmLayer);
  }
  ptLayer.clearLayers();
  for (const p of currentPoints) {
    L.circleMarker([p.lat, p.lng], { radius: 5, weight: 2, color: '#fff', fillColor: '#f0a020', fillOpacity: 1 })
      .bindTooltip(`${p.name}<br>${[p.operator, p.team_label].filter(Boolean).join(' · ')}`)
      .addTo(ptLayer);
  }
  devLayer.clearLayers();
  const now = Date.now();
  const devices = presence.filter((r) => r.app !== 'painel' && r.gps && now - Date.parse(r.last_seen) < DAY);
  for (const r of devices) {
    const st = presenceStatus(r, now);
    const color = st === 'online' ? '#3ddc84' : st === 'background' ? '#ffb800' : '#9aa09a';
    const name = r.operator || r.team_label;
    L.circle([r.gps.lat, r.gps.lng], { radius: r.gps.accuracy || 0, color, weight: 1, fillOpacity: 0.1, interactive: false }).addTo(devLayer);
    L.marker([r.gps.lat, r.gps.lng], {
      icon: L.divIcon({
        className: `dev-pin ${st}`,
        html: `<span class="dev-dot" style="--c:${color}"></span><span class="dev-label">${escapeHtml(name)}</span>`,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      }),
    })
      .bindPopup(
        `<b>${escapeHtml(name)}</b><br>${escapeHtml(r.team_label || '')}<br><span class="mono">${formatLatLng(r.gps.lat, r.gps.lng)}</span><br>GPS ${formatAccuracy(r.gps.accuracy)} · visto ${escapeHtml(ago(r.last_seen))}${r.pending ? `<br>${r.pending} ponto(s) pendente(s)` : ''}`,
      )
      .addTo(devLayer);
  }
  $('#map-legend').textContent = `${devices.length} celular(es) · ${currentPoints.length} ponto(s) · ${farms.length} fazenda(s)`;
  if (!fitted) {
    const all = [...devLayer.getLayers(), ...ptLayer.getLayers(), ...farmLayer.getLayers()];
    if (all.length) {
      const b = L.featureGroup(all).getBounds();
      if (b.isValid()) {
        map.fitBounds(b.pad(0.2), { maxZoom: 16 });
        fitted = true;
      }
    }
  }
}

// ---------- Saúde do sistema ----------
function daysUntil(dateStr) {
  if (!dateStr) return null;
  const t = Date.parse(dateStr.length <= 10 ? `${dateStr}T23:59:59` : dateStr);
  return Number.isFinite(t) ? Math.floor((t - Date.now()) / DAY) : null;
}

function healthItem(level, title, detail) {
  const ic = { ok: 'check-circle', warn: 'clock', bad: 'x', info: 'info' }[level];
  return `<li class="health-item ${level}">${icon(ic)}<div><b>${escapeHtml(title)}</b><span>${detail}</span></div></li>`;
}

function renderHealth() {
  const st = getSettings();
  const items = [];
  // Tokens
  for (const [key, name] of [
    ['data', 'Token de dados'],
    ['admin', 'Token de admin'],
  ]) {
    const date = st.token_expiry?.[key] || (key === 'data' ? rateInfo.tokenExpires : null);
    const d = daysUntil(date);
    if (d == null) items.push(healthItem('info', `${name}: validade não informada`, 'Informe a data em <a href="#config">Configurações</a> para ser avisado antes de vencer.'));
    else if (d < 0) items.push(healthItem('bad', `${name} vencido`, `Venceu em ${escapeHtml(formatDate(date))}. Gere um novo e troque em Configurações.`));
    else if (d <= 14) items.push(healthItem('warn', `${name} vence em ${d} dia(s)`, `Data: ${escapeHtml(new Date(Date.parse(date)).toLocaleDateString('pt-BR'))}. Gere um novo antes de vencer.`));
    else items.push(healthItem('ok', `${name} válido`, `Vence em ${d} dias.`));
  }
  // Limite da API
  if (rateInfo.limit) {
    const pct = rateInfo.remaining / rateInfo.limit;
    const reset = rateInfo.reset ? new Date(rateInfo.reset).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
    items.push(
      healthItem(
        pct < 0.1 ? 'bad' : pct < 0.25 ? 'warn' : 'ok',
        `Limite da API do GitHub: ${rateInfo.remaining} de ${rateInfo.limit}`,
        `Consultas restantes nesta hora${reset ? ` (renova às ${reset})` : ''}.<span class="meter"><span style="width:${(pct * 100).toFixed(0)}%"></span></span>`,
      ),
    );
  }
  // Limpeza automática
  const late = currentPoints.filter((p) => Date.now() - Date.parse(p.uploaded_at || p.captured_at) > (st.ttl_hours + 2) * 3600000);
  if (late.length) items.push(healthItem('warn', 'Limpeza automática atrasada', `${late.length} ponto(s) com mais de ${st.ttl_hours} h ainda no repositório. Veja a aba Actions do repo de dados.`));
  else items.push(healthItem('ok', 'Limpeza automática em dia', `Pontos são apagados ${st.ttl_hours} h depois do envio.`));
  // Celulares com pontos parados
  const now = Date.now();
  const stuck = presence.filter((r) => r.app !== 'painel' && r.pending > 0 && now - Date.parse(r.last_seen) > 30 * 60000 && now - Date.parse(r.last_seen) < KEEP_MS);
  if (stuck.length)
    items.push(
      healthItem(
        'warn',
        `${stuck.length} celular(es) com pontos parados`,
        stuck.map((r) => `${escapeHtml(r.operator || r.team_label)}: ${r.pending} pendente(s), visto ${escapeHtml(ago(r.last_seen))}`).join('<br>'),
      ),
    );
  else items.push(healthItem('ok', 'Nenhum celular com pontos parados', 'Todos os pontos capturados foram enviados ou os celulares estão ativos.'));
  $('#health').innerHTML = items.join('');
}

// =====================================================================
// Equipes: quem está online, desconectar, códigos e WhatsApp
// =====================================================================
const STATUS = {
  online: ['good', 'Online'],
  background: ['ok', 'Em segundo plano'],
  offline: ['', 'Offline'],
};

async function loadPresence() {
  try {
    presence = await readPresence(gh);
    renderPresence();
    if (!compacted && presence.length) {
      compacted = true;
      compactPresence(gh, presence).catch(() => {});
    }
  } catch (e) {
    $('#presence').innerHTML = `<li class="error">Não foi possível ler a presença: ${escapeHtml(e.message)}</li>`;
  }
}

function renderPresence() {
  const ul = $('#presence');
  if (!ul) return;
  const now = Date.now();
  const kicked = getSettings().kicked || {};
  const list = presence
    .filter((r) => now - Date.parse(r.last_seen) < KEEP_MS)
    .map((r) => ({ ...r, _st: presenceStatus(r, now) }))
    .sort((a, b) => {
      const order = { online: 0, background: 1, offline: 2 };
      return order[a._st] - order[b._st] || b.last_seen.localeCompare(a.last_seen);
    });
  const online = list.filter((r) => r._st !== 'offline').length;
  $('#presence-summary').textContent = `${online} online`;
  $('#presence-summary').className = `badge ${online ? 'good' : ''}`;
  if (!list.length) {
    ul.innerHTML = '<li class="muted">Nenhum aparelho conectou ainda.</li>';
    return;
  }
  ul.innerHTML = list
    .map((r, i) => {
      const [cls, label] = STATUS[r._st];
      const who = r.operator ? `${escapeHtml(r.operator)} <span class="muted">· ${escapeHtml(r.team_label)}</span>` : escapeHtml(r.team_label);
      const kind = r.app === 'painel' ? 'Painel do PC' : 'App de captura';
      const extra = [];
      if (r.app !== 'painel') {
        if (r.pending) extra.push(`<span class="badge ok">${r.pending} pendente(s)</span>`);
        if (r.gps?.accuracy != null) extra.push(`<span class="badge ${accuracyLevel(r.gps.accuracy)}">GPS ${formatAccuracy(r.gps.accuracy)}</span>`);
        if (r.last_capture_at) extra.push(`<span>última captura ${escapeHtml(ago(r.last_capture_at))}</span>`);
      }
      const kickedAt = kicked[r.device_id];
      const wasKicked = kickedAt && Date.parse(kickedAt) > Date.parse(r.last_seen) - 120000;
      return `<li class="presence-${r._st}" style="--i:${Math.min(i, 8)}" data-device="${escapeHtml(r.device_id)}">
        <div class="title"><span><span class="presence-dot ${cls}" aria-hidden="true"></span>${icon(r.app === 'painel' ? 'monitor' : 'phone')} ${who}</span><span class="badge ${cls}">${label}</span></div>
        <div class="meta"><span>${kind}${r.platform ? ' · ' + escapeHtml(r.platform) : ''}</span><span>visto ${escapeHtml(ago(r.last_seen))}</span>${extra.join('')}</div>
        <div class="row">${
          wasKicked
            ? `<span class="badge bad">${icon('unplug')} Desconectado ${escapeHtml(ago(kickedAt))}</span>`
            : `<button class="btn-danger small" data-act="kick" type="button">${icon('unplug')}Desconectar</button>`
        }</div>
      </li>`;
    })
    .join('');
}

$('#presence').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act=kick]');
  if (!btn) return;
  const li = btn.closest('li');
  const id = li.dataset.device;
  const r = presence.find((x) => x.device_id === id);
  if (!confirm(`Desconectar ${r?.operator || r?.team_label || 'este aparelho'}?\n\nO app sai em até 1 minuto. Os pontos não enviados ficam guardados no celular. A pessoa pode entrar de novo com o código.`)) return;
  busy(btn, async () => {
    await saveSettings(gh, (cur) => ({ ...cur, kicked: { ...cur.kicked, [id]: new Date().toISOString() } }), 'kick');
    renderPresence();
    toast('Aparelho desconectado. Ele sai do app na próxima verificação (até 1 min).');
  });
});

function renderTeams() {
  const ul = $('#teams');
  if (!teams.length) {
    ul.innerHTML = '<li class="muted">Nenhum código ainda.</li>';
    return;
  }
  ul.innerHTML = teams
    .map((tm, i) => {
      const code = payload.codes[tm.id];
      return `<li data-id="${escapeHtml(tm.id)}" style="--i:${Math.min(i, 8)}">
        <div class="title"><span>${escapeHtml(tm.label)}</span><span class="badge info">${escapeHtml(tm.id)}</span></div>
        <div class="meta">Criado ${escapeHtml(formatDate(tm.created_at))}</div>
        <div class="meta">Código: <span class="mono" data-code>${code ? '•••-•••••-•••••' : '(desconhecido)'}</span></div>
        <div class="row">
          ${
            code
              ? `<button class="btn small" data-act="show" type="button">Mostrar</button>
                 <button class="btn small" data-act="copy" type="button">${icon('copy')}Copiar</button>
                 <a class="btn small wa-btn" href="${escapeHtml(whatsappLink(code, tm.label))}" target="_blank" rel="noopener" data-act="wa">${icon('whatsapp')}WhatsApp</a>`
              : ''
          }
          <button class="btn-danger small" data-act="revoke" type="button">Revogar</button>
        </div>
      </li>`;
    })
    .join('');
}

$('#new-team').addEventListener('submit', (e) => {
  e.preventDefault();
  const label = $('#team-label').value.trim();
  if (!label) return;
  busy($('#new-team button'), async () => {
    await reload();
    const { team, code } = await buildTeam(label, payload.data_token, teams.map((x) => x.id));
    teams.push(team);
    payload.codes[team.id] = code;
    await save(`Novo código de equipe: ${label}`);
    $('#team-label').value = '';
    $('#new-code-value').textContent = code;
    $('#wa-new').href = whatsappLink(code, label);
    $('#new-code').hidden = false;
    renderTeams();
    toast('Código criado.');
  });
});

$('#copy-new').addEventListener('click', async () => {
  if (await copyText($('#new-code-value').textContent)) toast('Código copiado.');
});

$('#teams').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn || btn.dataset.act === 'wa') return;
  const li = btn.closest('li');
  const tm = teams.find((x) => x.id === li.dataset.id);
  if (!tm) return;
  const code = payload.codes[tm.id];
  if (btn.dataset.act === 'show') {
    li.querySelector('[data-code]').textContent = code;
  } else if (btn.dataset.act === 'copy') {
    if (await copyText(code)) toast('Código copiado.');
  } else if (btn.dataset.act === 'revoke') {
    if (!confirm(`Revogar o código de "${tm.label}"? Ninguém mais consegue entrar com ele.`)) return;
    busy(btn, async () => {
      await reload();
      teams = teams.filter((x) => x.id !== tm.id);
      delete payload.codes[tm.id];
      await save(`Revoga código de equipe: ${tm.label}`);
      renderTeams();
      toast('Código revogado.');
    });
  }
});

// =====================================================================
// Atividade
// =====================================================================
const ACT = {
  point: ['pin', 'capturou o ponto', 'capture'],
  edit: ['edit', 'editou o ponto', 'capture'],
  delete: ['trash', 'apagou o ponto', 'delete'],
  expire: ['hourglass', 'ponto expirou', 'delete'],
  expire_batch: ['hourglass', 'Limpeza automática apagou pontos vencidos', 'delete'],
  farm_add: ['layers', 'importou a fazenda', 'admin'],
  farm_del: ['layers', 'removeu a fazenda', 'admin'],
  file_add: ['upload', 'enviou para a nuvem', 'files'],
  file_rename: ['edit', 'renomeou na nuvem', 'files'],
  file_del: ['trash', 'apagou da nuvem', 'files'],
  settings: ['settings', 'alterou as configurações', 'admin'],
  kick: ['unplug', 'desconectou um aparelho', 'admin'],
};
let actEvents = [];
let actDays = null;

async function loadActivity(force) {
  const days = Number($('#act-period').value);
  if (!force && actDays === days && actEvents.length) return renderActivity();
  $('#activity').innerHTML = '<p class="muted small-text">Carregando…</p>';
  try {
    actEvents = visible(await fetchEvents(gh, { since: startOfDay(new Date(Date.now() - (days - 1) * DAY)) }));
    actDays = days;
    renderActivity();
  } catch (e) {
    $('#activity').innerHTML = `<p class="error">Não foi possível ler o histórico: ${escapeHtml(e.message)}</p>`;
  }
}

function renderActivity() {
  const type = $('#act-type').value;
  const q = $('#act-search').value.trim().toLowerCase();
  const list = actEvents.filter((e) => {
    const def = ACT[e.type];
    if (!def) return false;
    if (type !== 'all' && def[2] !== type) return false;
    return !q || `${e.who} ${e.target}`.toLowerCase().includes(q);
  });
  if (!list.length) {
    $('#activity').innerHTML = '<p class="muted small-text">Nenhuma atividade neste período.</p>';
    return;
  }
  const groups = new Map();
  for (const e of list) {
    const day = new Date(e.date).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(e);
  }
  let i = 0;
  $('#activity').innerHTML = [...groups.entries()]
    .map(
      ([day, evs]) => `<div class="tl-day"><h3>${escapeHtml(day)}</h3><ul>${evs
        .map((e) => {
          const [ic, verb, group] = ACT[e.type];
          const who = e.who || (e.type === 'expire_batch' ? '' : 'Alguém (versão antiga)');
          const target = e.type === 'expire_batch' || e.type === 'kick' ? '' : ` <b>${escapeHtml(e.target)}</b>`;
          const time = new Date(e.date).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
          return `<li class="tl-item ${group}" style="--i:${Math.min(i++, 10)}"><span class="tl-ico">${icon(ic)}</span><div><span>${who ? `<b>${escapeHtml(who)}</b> ` : ''}${escapeHtml(verb)}${target}</span><time>${time}</time></div></li>`;
        })
        .join('')}</ul></div>`,
    )
    .join('');
}
$('#act-period').addEventListener('change', () => loadActivity(true));
$('#act-type').addEventListener('change', renderActivity);
$('#act-search').addEventListener('input', renderActivity);
$('#act-refresh').addEventListener('click', () => loadActivity(true));

// =====================================================================
// Relatórios
// =====================================================================
let repRows = [];
let repPeriodLabel = '';

function fillTeamFilter() {
  const sel = $('#rep-team');
  const cur = sel.value;
  const names = [...new Set([...teams.map((t) => t.label), ...currentPoints.map((p) => p.team_label)].filter(Boolean))].sort();
  sel.innerHTML = '<option value="">Todas as equipes</option>' + names.map((n) => `<option>${escapeHtml(n)}</option>`).join('');
  sel.value = cur;
}

$('#rep-period').addEventListener('change', () => ($('#rep-custom').hidden = $('#rep-period').value !== 'custom'));

function reportRange() {
  const v = $('#rep-period').value;
  const today = startOfDay();
  if (v === 'today') return [today, new Date(), 'Hoje'];
  if (v === 'yesterday') return [new Date(today - DAY), today, 'Ontem'];
  if (v === 'custom') {
    const from = $('#rep-from').value;
    const to = $('#rep-to').value;
    if (!from || !to) throw new Error('Escolha as datas De e Até.');
    const a = new Date(`${from}T00:00:00`);
    const b = new Date(`${to}T23:59:59`);
    return [a, b, `${a.toLocaleDateString('pt-BR')} a ${b.toLocaleDateString('pt-BR')}`];
  }
  const n = Number(v);
  return [startOfDay(new Date(Date.now() - (n - 1) * DAY)), new Date(), `Últimos ${n} dias`];
}

$('#rep-go').addEventListener('click', async () => {
  const btn = $('#rep-go');
  let range;
  try {
    range = reportRange();
  } catch (e) {
    return toast(e.message, 'error');
  }
  const [since, until, label] = range;
  const bar = $('#rep-progress');
  btn.disabled = true;
  bar.hidden = false;
  bar.firstElementChild.style.width = '4%';
  try {
    if (!farms.length) await loadCurrentData().catch(() => {});
    const events = (await fetchEvents(gh, { since, until })).filter((e) => e.type === 'point');
    const pts = await pointsAt(gh, events, { onProgress: (d, t) => (bar.firstElementChild.style.width = `${Math.max(4, (d / t) * 100)}%`) });
    const team = $('#rep-team').value;
    const seen = new Set();
    repRows = pts
      .filter(Boolean)
      .filter((p) => !seen.has(p.id) && seen.add(p.id))
      .filter((p) => !team || p.team_label === team)
      .map((p) => ({ ...p, farm: farmLabel(p.lat, p.lng, farms) }))
      .sort((a, b) => (a.captured_at || '').localeCompare(b.captured_at || ''));
    repPeriodLabel = `${label}${team ? ` · ${team}` : ''}`;
    renderReport();
  } catch (e) {
    toast(e.message || String(e), 'error');
  } finally {
    btn.disabled = false;
    setTimeout(() => (bar.hidden = true), 400);
  }
});

function renderReport() {
  const s = summarize(repRows);
  $('#rep-out').hidden = false;
  $('#rep-kpis').innerHTML = [
    ['Pontos', s.total],
    ['Equipes', s.byTeam.length],
    ['Marcados no mapa', s.byMap],
    ['Precisão média (GPS)', s.avgAccuracy == null ? '—' : `±${s.avgAccuracy.toFixed(1)} m`],
  ]
    .map(([k, v]) => `<div class="kpi"><span class="kpi-label">${k}</span><b>${v}</b></div>`)
    .join('');
  const col = (title, pairs) =>
    `<div><h3>${title}</h3>${pairs.length ? pairs.map(([k, n]) => `<div class="sum-row"><span>${escapeHtml(k)}</span><b>${n}</b></div>`).join('') : '<p class="muted small-text">—</p>'}</div>`;
  $('#rep-sum').innerHTML = col('Por equipe', s.byTeam) + col('Por operador', s.byOperator) + col('Por fazenda', s.byFarm);
  const rows = repRows.slice(0, 300);
  $('#rep-rows').innerHTML = rows.length
    ? rows
        .map(
          (r) => `<tr><td>${escapeHtml(r.name)}</td><td class="mono">${formatLatLng(r.lat, r.lng)}</td><td>${r.source === 'map' ? 'Mapa' : formatAccuracy(r.accuracy_m)}</td><td>${escapeHtml(r.farm || '')}</td><td>${escapeHtml([r.team_label, r.operator].filter(Boolean).join(' · '))}</td><td>${escapeHtml(formatDate(r.captured_at))}</td></tr>`,
        )
        .join('') + (repRows.length > rows.length ? `<tr><td colspan="6" class="muted">… e mais ${repRows.length - rows.length} (todos estão na planilha e no PDF)</td></tr>` : '')
    : '<tr><td colspan="6" class="muted">Nenhum ponto no período.</td></tr>';
}

$('#rep-csv').addEventListener('click', () => download(`pivot-scout-relatorio-${stamp()}.csv`, toCSV(repRows), 'text/csv;charset=utf-8'));
$('#rep-kml').addEventListener('click', () => download(`pivot-scout-relatorio-${stamp()}.kml`, toKML(repRows, `Pivot Scout · ${repPeriodLabel}`), 'application/vnd.google-earth.kml+xml'));
$('#rep-pdf').addEventListener('click', () => {
  const w = window.open('', '_blank');
  if (!w) return toast('O navegador bloqueou a janela. Libere pop-ups para este site.', 'error');
  w.document.write(toPrintableHTML(repRows, { title: 'Relatório Pivot Scout', period: repPeriodLabel }));
  w.document.close();
});

// =====================================================================
// Configurações
// =====================================================================
function fillConfigForms() {
  const st = getSettings();
  const ttlSel = $('#rule-ttl');
  if (![...ttlSel.options].some((o) => Number(o.value) === st.ttl_hours)) ttlSel.add(new Option(`${st.ttl_hours} horas`, String(st.ttl_hours)));
  ttlSel.value = String(st.ttl_hours);
  $('#rule-good').value = st.acc_good;
  $('#rule-ok').value = st.acc_ok;
  $('#rule-refresh').value = String(st.refresh_seconds);
  $('#exp-data').value = st.token_expiry?.data || '';
  $('#exp-admin').value = st.token_expiry?.admin || '';
  const a = st.announcement;
  $('#ann-text').value = a?.text || '';
  $('#ann-level').value = a?.level || 'info';
  $('#ann-status').textContent = a?.text
    ? `Aviso no ar desde ${formatDate(a.updated_at)}${a.until ? `, até ${formatDate(a.until)}` : ''}.`
    : 'Nenhum aviso no ar.';
}

$('#rules-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const good = Number($('#rule-good').value);
  const ok = Number($('#rule-ok').value);
  if (!(good > 0) || !(ok >= good)) return toast('A faixa "razoável" precisa ser maior ou igual à "ótima".', 'error');
  busy($('#rules-form button[type=submit]'), async () => {
    await saveSettings(gh, { ttl_hours: Number($('#rule-ttl').value), acc_good: good, acc_ok: ok, refresh_seconds: Number($('#rule-refresh').value) }, 'regras');
    fillConfigForms();
    toast('Regras salvas. Valem para todos na próxima atualização.');
  });
});

function untilFrom(v) {
  if (!v) return null;
  const d = startOfDay();
  if (v === 'today') d.setDate(d.getDate() + 1);
  else if (v === 'tomorrow') d.setDate(d.getDate() + 2);
  else d.setDate(d.getDate() + Number(v));
  return new Date(d.getTime() - 1000).toISOString();
}

$('#ann-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#ann-text').value.trim();
  if (!text) return toast('Escreva a mensagem do aviso.', 'error');
  busy($('#ann-form button[type=submit]'), async () => {
    const announcement = { id: Math.random().toString(36).slice(2, 10), text, level: $('#ann-level').value, until: untilFrom($('#ann-until').value), updated_at: new Date().toISOString() };
    await saveSettings(gh, { announcement }, 'aviso');
    fillConfigForms();
    toast('Aviso publicado. Aparece nos celulares em até 1 minuto.');
  });
});

$('#ann-clear').addEventListener('click', () =>
  busy($('#ann-clear'), async () => {
    await saveSettings(gh, { announcement: null }, 'aviso removido');
    fillConfigForms();
    toast('Aviso removido.');
  }),
);

$('#exp-form').addEventListener('submit', (e) => {
  e.preventDefault();
  busy($('#exp-form button'), async () => {
    await saveSettings(gh, { token_expiry: { data: $('#exp-data').value || null, admin: $('#exp-admin').value || null } }, 'validade dos tokens');
    toast('Datas salvas.');
  });
});

$('#rotate').addEventListener('submit', (e) => {
  e.preventDefault();
  const token = $('#new-token').value.trim();
  busy($('#rotate button'), async () => {
    await checkDataToken(token);
    await reload();
    const { teams: updated, missing } = await reencryptTeams(teams, payload.codes, token);
    teams = updated;
    payload.data_token = token;
    await save('Troca token de dados');
    gh = dataRepo(token);
    $('#new-token').value = '';
    renderTeams();
    toast(missing.length ? `Token trocado. Recrie os códigos de: ${missing.join(', ')}` : 'Token trocado. Revogue o token antigo no GitHub e atualize a validade.');
  });
});

$('#change-pw').addEventListener('submit', (e) => {
  e.preventDefault();
  const a = $('#pw1').value;
  const b = $('#pw2').value;
  if (a.length < MIN_ADMIN_PASSWORD) return toast(`Use pelo menos ${MIN_ADMIN_PASSWORD} caracteres.`, 'error');
  if (a !== b) return toast('As senhas não conferem.', 'error');
  busy($('#change-pw button'), async () => {
    await reload();
    password = a;
    await save('Troca senha de admin');
    $('#pw1').value = '';
    $('#pw2').value = '';
    toast('Senha trocada.');
  });
});

// Links internos (ex.: "Configurações" na saúde do sistema)
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#"]');
  if (a && TABS.includes(a.getAttribute('href').slice(1))) {
    e.preventDefault();
    showTab(a.getAttribute('href').slice(1));
  }
});

$('#login').hidden = false;
$('#pw').focus();
bindThemeToggle($('#theme-btn'));
