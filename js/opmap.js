// Mapa do operador (celular): satélite em tela cheia com a posição ao vivo
// (bolinha, círculo de precisão e direção), os KML das fazendas importados
// no painel, em qual talhão o operador está e a distância até o ponto mais
// próximo já marcado. Pode baixar o mapa da fazenda para usar sem internet.
import { t } from './i18n.js';
import { $, toast, formatDate } from './ui.js';
import { loadLeaflet } from './mappick.js';
import { distanceM, formatDistance, formatAccuracy, accuracyLevel } from './geo.js';
import { featureContaining, nearestFarmArea } from './kml.js';
import { TILE_URL, planDownload, downloadTiles, clearTiles } from './tiles.js';
import { kvGet, kvSet, kvDel } from './store.js';

const GOLD = '#facc15';
let L;
let map;
let tileLayer;
let farmLayer;
let nearLayer;
let accCircle;
let youMarker;
let opts = { gps: () => null, farms: [], points: [], onMark: () => {} };
let follow = true;
let heading = null; // graus a partir do norte
let compassHeading = null;
let tilesMeta = null;
let featureLayers = []; // [{ layer, farm, feature }]
let currentFeature = null;

const isOpen = () => $('#op-map').open;

function makeTiles() {
  if (tileLayer) map.removeLayer(tileLayer);
  // Sem internet, amplia as imagens do maior zoom salvo em vez de mostrar cinza.
  const native = !navigator.onLine && tilesMeta ? tilesMeta.maxZoom : 19;
  tileLayer = L.tileLayer(TILE_URL, { maxZoom: 20, maxNativeZoom: native, attribution: 'Esri, Maxar' }).addTo(map);
  tileLayer.bringToBack();
}

function initMap() {
  map = L.map('op-canvas', { zoomControl: false, attributionControl: true }).setView([-15.8, -47.9], 4);
  makeTiles();
  L.control.zoom({ position: 'topright' }).addTo(map);
  farmLayer = L.layerGroup().addTo(map);
  nearLayer = L.layerGroup().addTo(map);
  accCircle = L.circle([0, 0], { radius: 0, color: '#3b82f6', weight: 1, fillColor: '#3b82f6', fillOpacity: 0.14, interactive: false });
  youMarker = L.marker([0, 0], {
    interactive: false,
    keyboard: false,
    zIndexOffset: 1000,
    icon: L.divIcon({ className: 'op-you', iconSize: [64, 64], html: '<div class="op-cone"></div><div class="op-dot"></div>' }),
  });
  // Arrastar o mapa para de seguir a posição; o botão volta a seguir.
  map.on('dragstart', () => setFollow(false));
  map.on('zoomend', () => $('#op-map').classList.toggle('show-labels', map.getZoom() >= 14));
  window.addEventListener('online', onNet);
  window.addEventListener('offline', onNet);
  window.__pivotOpMap = map; // usado pelos testes automáticos
}

function onNet() {
  if (!map) return;
  makeTiles();
  $('#op-offline').hidden = navigator.onLine || !!tilesMeta;
}

function setFollow(on) {
  follow = on;
  $('#op-follow').classList.toggle('active', on);
}

function drawFarms() {
  farmLayer.clearLayers();
  featureLayers = [];
  currentFeature = null;
  for (const farm of opts.farms || []) {
    L.geoJSON(farm.geojson, {
      style: { color: GOLD, weight: 2, fillColor: GOLD, fillOpacity: 0.06 },
      pointToLayer: (_, ll) => L.circleMarker(ll, { radius: 5, color: '#fff', weight: 2, fillColor: GOLD, fillOpacity: 1 }),
      interactive: false,
      onEachFeature: (feature, layer) => {
        const name = feature.properties?.name;
        if (name) layer.bindTooltip(name, { permanent: true, direction: 'center', className: 'farm-label', interactive: false });
        if (/Polygon/.test(feature.geometry?.type || '')) featureLayers.push({ layer, farm, feature });
      },
    }).addTo(farmLayer);
  }
}

function highlight(feature) {
  if (feature === currentFeature) return;
  currentFeature = feature;
  for (const { layer, feature: f } of featureLayers) {
    const on = f === feature;
    layer.setStyle({ weight: on ? 4 : 2, fillOpacity: on ? 0.2 : 0.06, color: on ? '#fde047' : GOLD });
  }
}

/** Em qual fazenda/talhão a posição está (ou a área mais próxima). */
function computeWhere(gps) {
  if (!opts.farms?.length) return { main: t('op.noFarms'), sub: '', feature: null };
  if (!gps) return { main: t('gps.waiting'), sub: '', feature: null };
  for (const farm of opts.farms) {
    for (const feature of farm.geojson?.features || []) {
      if (!/Polygon/.test(feature.geometry?.type || '')) continue;
      if (featureContaining(gps.lng, gps.lat, { features: [feature] })) {
        const part = feature.properties?.name;
        const named = part && part !== farm.name;
        return { main: named ? part : farm.name, sub: named ? farm.name : '', feature };
      }
    }
  }
  const near = nearestFarmArea(gps.lat, gps.lng, opts.farms);
  return { main: t('op.outside'), sub: near ? t('op.nearArea', { d: formatDistance(near.m), name: near.label }) : '', feature: null, near };
}

function whereText(gps) {
  const w = computeWhere(gps);
  // As features do mapa grande são outros objetos: acha pelo mesmo conteúdo.
  highlight(w.feature ? featureLayers.find((x) => x.feature === w.feature || JSON.stringify(x.feature.geometry) === JSON.stringify(w.feature.geometry))?.feature : null);
  return w;
}

function renderHeading() {
  const el = youMarker?.getElement();
  if (!el) return;
  const cone = el.querySelector('.op-cone');
  cone.hidden = heading == null;
  if (heading != null) cone.style.transform = `rotate(${heading}deg)`;
}

/** Atualiza tudo com a última leitura do GPS. Chamado a cada leitura. */
export function updateOpMap() {
  refreshMini();
  if (!map || !isOpen()) return;
  const gps = opts.gps();
  const acc = $('#op-acc');
  if (!gps) {
    acc.textContent = t('gps.waiting');
    acc.className = 'badge';
    $('#op-where').textContent = '—';
    $('#op-where-sub').textContent = '';
    $('#op-near').textContent = '';
    return;
  }
  const ll = [gps.lat, gps.lng];
  accCircle.setLatLng(ll).setRadius(gps.accuracy || 0);
  youMarker.setLatLng(ll);
  if (!map.hasLayer(youMarker)) {
    accCircle.addTo(map);
    youMarker.addTo(map);
  }
  // Direção: bússola do celular; andando, o rumo do GPS (mais confiável no carro).
  heading = gps.speed > 1.5 && gps.heading != null ? gps.heading : compassHeading;
  renderHeading();
  acc.textContent = formatAccuracy(gps.accuracy);
  acc.className = `badge ${accuracyLevel(gps.accuracy)}`;

  const w = whereText(gps);
  $('#op-where').textContent = w.main;
  $('#op-where-sub').textContent = w.sub;

  // Ponto mais próximo já marcado (linha tracejada até ele).
  nearLayer.clearLayers();
  let best = null;
  for (const p of opts.points || []) {
    const m = distanceM(gps, p);
    if (!best || m < best.m) best = { p, m };
  }
  if (best) {
    $('#op-near').textContent = t('op.nearest', { name: best.p.name, d: formatDistance(best.m) });
    L.polyline([ll, [best.p.lat, best.p.lng]], { color: '#fff', weight: 2, dashArray: '4 6', opacity: 0.85, interactive: false }).addTo(nearLayer);
    L.circleMarker([best.p.lat, best.p.lng], { radius: 6, color: '#fff', weight: 2, fillColor: '#f0a020', fillOpacity: 1, interactive: false })
      .bindTooltip(best.p.name, { permanent: true, direction: 'top', offset: [0, -6], className: 'near-label' })
      .addTo(nearLayer);
  } else $('#op-near').textContent = '';

  if (follow) map.panTo(ll, { animate: true, duration: 0.5 });
}

// ---------- Bússola ----------
function onOrient(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading; // iPhone
  else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha; // Android
  if (h == null) return;
  const screenAngle = screen.orientation?.angle || 0;
  compassHeading = (h + screenAngle + 360) % 360;
  $('#op-compass').hidden = true; // a bússola já funciona
  const gps = opts.gps();
  if (!(gps?.speed > 1.5 && gps.heading != null)) {
    heading = compassHeading;
    renderHeading();
  }
}

let orientOn = false;
function listenOrientation() {
  if (orientOn) return;
  orientOn = true;
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrient);
  else window.addEventListener('deviceorientation', onOrient);
}

function setupCompass() {
  const canAsk = typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function';
  // Tenta ligar sozinha (Android). No iPhone só funciona depois de um toque no
  // botão da bússola, que some quando chega a primeira leitura.
  listenOrientation();
  if (compassHeading == null) $('#op-compass').hidden = !canAsk;
}

$('#op-compass').addEventListener('click', async () => {
  try {
    if ((await DeviceOrientationEvent.requestPermission()) === 'granted') {
      orientOn = false; // registra de novo depois da permissão
      window.removeEventListener('deviceorientation', onOrient);
      window.removeEventListener('deviceorientationabsolute', onOrient);
      listenOrientation();
      $('#op-compass').hidden = true;
    } else toast(t('op.compassDenied'), 'error');
  } catch {
    toast(t('op.compassDenied'), 'error');
  }
});

// ---------- Enquadrar ----------
const FAR_M = 3000; // mais longe que isso da fazenda: abre mostrando a fazenda

function fitFarms() {
  if (!farmLayer?.getLayers().length) return false;
  map.fitBounds(L.featureGroup(farmLayer.getLayers()).getBounds().pad(0.1), { animate: false, maxZoom: 17 });
  return true;
}

/** Longe de todas as fazendas (fora delas e a mais de FAR_M da borda). */
function farFromFarms(gps) {
  if (!gps || !opts.farms?.length) return false;
  const w = computeWhere(gps);
  if (w.feature) return false;
  return !w.near || w.near.m > FAR_M;
}

/** Posição inicial: perto da fazenda segue o GPS; longe, mostra a fazenda. */
function initialView() {
  const gps = opts.gps();
  if (gps && !farFromFarms(gps)) {
    setFollow(true);
    map.setView([gps.lat, gps.lng], 16, { animate: false });
  } else if (fitFarms()) setFollow(false);
  else if (gps) map.setView([gps.lat, gps.lng], 16, { animate: false });
  $('#op-farms').hidden = !opts.farms?.length;
}

// ---------- Abrir / fechar ----------
/**
 * opts: { gps: () => posição|null, farms: [{name, geojson}], points: [{lat,lng,name}],
 *         onMark(center) — abre o "marcar pelo mapa" no centro atual }
 */
export async function openOpMap(o) {
  opts = { ...opts, ...o };
  const dlg = $('#op-map');
  dlg.showModal();
  tilesMeta = (await kvGet('tiles_meta')) || null;
  renderTilesStatus();
  try {
    L = await loadLeaflet();
  } catch {
    $('#op-offline').hidden = false;
    return;
  }
  if (!map) initMap();
  else makeTiles();
  $('#op-offline').hidden = navigator.onLine || !!tilesMeta;
  map.invalidateSize();
  drawFarms();
  setupCompass();
  initialView();
  $('#op-map').classList.toggle('show-labels', map.getZoom() >= 14);
  updateOpMap();
}

/** Troca as fazendas (quando chegam do repositório depois de abrir). */
export function setOpFarms(farms) {
  const hadFarms = opts.farms?.length > 0;
  opts.farms = farms;
  if (mini) {
    drawMiniFarms();
    refreshMini(true);
  }
  if (map && isOpen()) {
    drawFarms();
    if (!hadFarms) initialView(); // chegaram as primeiras: enquadra de novo
    $('#op-farms').hidden = !farms.length;
    updateOpMap();
  }
}

$('#op-close').addEventListener('click', () => $('#op-map').close());
$('#op-follow').addEventListener('click', () => {
  setFollow(true);
  const gps = opts.gps();
  if (gps && map) map.flyTo([gps.lat, gps.lng], Math.max(map.getZoom(), 16), { duration: 0.6 });
  else toast(t('gps.waiting'));
});
$('#op-farms').addEventListener('click', () => {
  setFollow(false);
  if (!fitFarms()) toast(t('op.noFarms'));
});
$('#op-mark').addEventListener('click', () => {
  const c = map?.getCenter();
  $('#op-map').close();
  opts.onMark(c ? { lat: c.lat, lng: c.lng, zoom: map.getZoom() } : null);
});

// ---------- Miniatura na tela principal ----------
// Mapa pequeno, sempre aberto, abaixo do cartão do GPS. Um toque abre o mapa grande.
let mini;
let miniFarmLayer;
let miniYou;
let miniAcc;
let miniCenter = null; // última posição usada para centralizar

/** Liga a miniatura. o: { gps, farms, points } */
export async function startMiniMap(o) {
  opts = { ...opts, ...o };
  try {
    L = await loadLeaflet();
  } catch {
    return;
  }
  if (!mini) {
    mini = L.map('mini-map', {
      zoomControl: false,
      attributionControl: false,
      // Um dedo rola a tela; dois dedos dão zoom (em volta do centro, para
      // continuar seguindo a posição). Um toque abre o mapa grande.
      dragging: false,
      touchZoom: 'center',
      scrollWheelZoom: 'center',
      doubleClickZoom: false,
      boxZoom: false,
      keyboard: false,
      zoomSnap: 0.5,
    }).setView([-15.8, -47.9], 4);
    L.control.zoom({ position: 'bottomright' }).addTo(mini);
    mini.on('click', () => opts.onOpen?.());
    L.tileLayer(TILE_URL, { maxZoom: 20, maxNativeZoom: 19 }).addTo(mini);
    miniFarmLayer = L.layerGroup().addTo(mini);
    miniAcc = L.circle([0, 0], { radius: 0, color: '#3b82f6', weight: 1, fillColor: '#3b82f6', fillOpacity: 0.16, interactive: false });
    miniYou = L.circleMarker([0, 0], { radius: 6, color: '#fff', weight: 2.5, fillColor: '#3b82f6', fillOpacity: 1, interactive: false });
    window.__pivotMiniMap = mini; // usado pelos testes automáticos
    // O cartão só tem tamanho depois que a tela aparece.
    new ResizeObserver(() => mini.invalidateSize()).observe($('#mini-map'));
  }
  drawMiniFarms();
  refreshMini(true);
}

function drawMiniFarms() {
  miniFarmLayer.clearLayers();
  for (const farm of opts.farms || []) {
    L.geoJSON(farm.geojson, {
      style: { color: GOLD, weight: 2, fillColor: GOLD, fillOpacity: 0.12 },
      pointToLayer: (_, ll) => L.circleMarker(ll, { radius: 3, color: GOLD, weight: 2 }),
      interactive: false,
    }).addTo(miniFarmLayer);
  }
}

function refreshMini(reframe = false) {
  if (!mini) return;
  const gps = opts.gps();
  const w = computeWhere(gps);
  $('#mini-where').textContent = w.main;
  $('#mini-sub').textContent = w.sub;
  if (gps) {
    miniYou.setLatLng([gps.lat, gps.lng]);
    miniAcc.setLatLng([gps.lat, gps.lng]).setRadius(gps.accuracy || 0);
    if (!mini.hasLayer(miniYou)) {
      miniAcc.addTo(mini);
      miniYou.addTo(mini);
    }
  }
  // Perto da fazenda: segue a posição. Longe ou sem GPS: mostra as fazendas.
  if (gps && !farFromFarms(gps)) {
    if (reframe || !miniCenter || distanceM(miniCenter, gps) > 25) {
      // Mantém o zoom que a pessoa escolheu enquanto segue a posição.
      mini.setView([gps.lat, gps.lng], miniCenter ? mini.getZoom() : 15, { animate: false });
      miniCenter = { lat: gps.lat, lng: gps.lng };
    }
  } else if (reframe || miniCenter) {
    miniCenter = null;
    if (miniFarmLayer.getLayers().length) mini.fitBounds(L.featureGroup(miniFarmLayer.getLayers()).getBounds().pad(0.1), { animate: false, maxZoom: 16 });
    else if (gps) mini.setView([gps.lat, gps.lng], 15, { animate: false });
  }
}

// ---------- Mapa offline ----------
let abort = null;

function renderTilesStatus() {
  $('#op-tiles-status').textContent = tilesMeta
    ? t('tiles.saved', { date: formatDate(tilesMeta.saved_at), z: tilesMeta.maxZoom })
    : t('tiles.none');
  $('#op-offline-btn').classList.toggle('active', !!tilesMeta);
}

function renderTilesDialog() {
  const plan = planDownload(opts.farms);
  const busy = !!abort;
  $('#tiles-info').textContent = !plan
    ? t('tiles.noFarms')
    : t('tiles.plan', { n: plan.count.toLocaleString('pt-BR'), mb: plan.mb, z: plan.maxZoom });
  $('#tiles-saved').textContent = tilesMeta ? t('tiles.saved', { date: formatDate(tilesMeta.saved_at), z: tilesMeta.maxZoom }) : t('tiles.none');
  $('#tiles-download').hidden = busy || !plan;
  $('#tiles-download').disabled = !navigator.onLine;
  $('#tiles-download').lastElementChild.textContent = tilesMeta ? t('tiles.update') : t('tiles.download');
  $('#tiles-cancel').hidden = !busy;
  $('#tiles-clear').hidden = busy || !tilesMeta;
  $('#tiles-need-net').hidden = navigator.onLine || busy;
  $('#tiles-progress-wrap').hidden = !busy;
}

$('#op-offline-btn').addEventListener('click', () => {
  renderTilesDialog();
  $('#tiles-dlg').showModal();
});
$('#tiles-close').addEventListener('click', () => $('#tiles-dlg').close());
$('#tiles-cancel').addEventListener('click', () => abort?.abort());
$('#tiles-clear').addEventListener('click', async () => {
  if (!confirm(t('tiles.clearConfirm'))) return;
  await clearTiles();
  await kvDel('tiles_meta');
  tilesMeta = null;
  renderTilesStatus();
  renderTilesDialog();
  toast(t('tiles.cleared'));
});
$('#tiles-download').addEventListener('click', async () => {
  const plan = planDownload(opts.farms);
  if (!plan) return;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est && est.quota - est.usage < plan.mb * 1024 * 1024 * 1.2) {
      toast(t('tiles.noSpace'), 'error');
      return;
    }
  } catch { /* segue */ }
  abort = new AbortController();
  renderTilesDialog();
  const bar = $('#tiles-bar');
  const txt = $('#tiles-progress');
  bar.style.width = '0%';
  txt.textContent = '';
  const res = await downloadTiles(plan, {
    signal: abort.signal,
    onProgress: (done, total, failed) => {
      bar.style.width = `${Math.round((done / total) * 100)}%`;
      txt.textContent = t('tiles.progress', { done: done.toLocaleString('pt-BR'), total: total.toLocaleString('pt-BR') }) + (failed ? ` · ${t('tiles.failed', { n: failed })}` : '');
    },
  });
  abort = null;
  if (!res.aborted && res.done - res.failed > 0) {
    tilesMeta = { saved_at: new Date().toISOString(), maxZoom: plan.maxZoom, minZoom: plan.minZoom, count: res.done - res.failed, bounds: plan.bounds };
    await kvSet('tiles_meta', tilesMeta);
    toast(res.failed ? t('tiles.doneSome', { n: res.failed }) : t('tiles.done'), res.failed ? 'error' : '');
  } else if (res.aborted) toast(t('tiles.stopped'));
  else toast(t('tiles.error'), 'error');
  renderTilesStatus();
  renderTilesDialog();
});
