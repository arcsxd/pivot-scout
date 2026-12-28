// Seletor de ponto pelo mapa (celular): mapa de satélite em tela cheia com
// um alfinete fixo no centro. O operador arrasta o mapa (ou toca num lugar)
// até a ponta do pivot ficar embaixo do alfinete.
import { t } from './i18n.js';
import { $ } from './ui.js';
import { formatLatLng } from './export.js';
import { distanceM, formatDistance } from './geo.js';

let leafletPromise;
/** Carrega o Leaflet só quando o mapa é aberto (o app abre mais rápido). */
export function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  leafletPromise ||= new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'vendor/leaflet/leaflet.css';
    document.head.appendChild(css);
    const js = document.createElement('script');
    js.src = 'vendor/leaflet/leaflet.js';
    js.onload = () => resolve(window.L);
    js.onerror = () => reject(new Error('Leaflet'));
    document.head.appendChild(js);
  });
  return leafletPromise;
}

let map;
let youLayer;
let farmLayer;
let pointLayer;
let overlayLayer;
let getGps = () => null;
let onPick = () => {};

function initMap(L) {
  map = L.map('pick-map', { zoomControl: false, attributionControl: true, tap: true }).setView([-15.8, -47.9], 4);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 20,
    maxNativeZoom: 19,
    attribution: 'Esri, Maxar',
  }).addTo(map);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 20,
    maxNativeZoom: 19,
  }).addTo(map);
  L.control.zoom({ position: 'topright' }).addTo(map);
  farmLayer = L.layerGroup().addTo(map);
  pointLayer = L.layerGroup().addTo(map);
  youLayer = L.layerGroup().addTo(map);
  overlayLayer = L.layerGroup().addTo(map);

  // Tocar no mapa leva aquele lugar para baixo do alfinete.
  map.on('click', (e) => map.panTo(e.latlng));
  // O alfinete "levanta" enquanto o mapa se move e "cai" quando para.
  map.on('movestart', () => $('#map-picker').classList.add('moving'));
  map.on('moveend', () => {
    $('#map-picker').classList.remove('moving');
    renderReadout();
  });
  map.on('move', renderReadout);
  window.__pivotPickMap = map; // usado pelos testes automáticos
}

function renderReadout() {
  if (!map) return;
  const c = map.getCenter();
  $('#pick-coord').textContent = formatLatLng(c.lat, c.lng);
  const gps = getGps();
  $('#pick-dist').textContent = gps ? t('map.distance', { d: formatDistance(distanceM(gps, { lat: c.lat, lng: c.lng })) }) : '';
}

function renderYou() {
  const L = window.L;
  youLayer.clearLayers();
  const gps = getGps();
  if (!gps) return;
  L.circle([gps.lat, gps.lng], { radius: gps.accuracy || 0, color: '#2563eb', weight: 1, fillOpacity: 0.12, interactive: false }).addTo(youLayer);
  L.circleMarker([gps.lat, gps.lng], { radius: 7, color: '#ffffff', weight: 3, fillColor: '#2563eb', fillOpacity: 1, className: 'you-dot', interactive: false }).addTo(youLayer);
}

/**
 * Abre o seletor.
 * opts: { gps: () => posição atual|null, farms: [{name, geojson}], points: [{lat,lng,name}], center?: {lat,lng,zoom},
 *         overlay?: {name, geojson} (KML da nuvem, só para ver), onPick(lat, lng) }
 */
export async function openPicker(opts) {
  getGps = opts.gps;
  onPick = opts.onPick;
  const dlg = $('#map-picker');
  $('#pick-offline').hidden = navigator.onLine;
  dlg.showModal();
  let L;
  try {
    L = await loadLeaflet();
  } catch {
    $('#pick-offline').hidden = false;
    return;
  }
  if (!map) initMap(L);
  map.invalidateSize();

  farmLayer.clearLayers();
  for (const farm of opts.farms || []) {
    L.geoJSON(farm.geojson, {
      style: { color: '#facc15', weight: 2, fillColor: '#facc15', fillOpacity: 0.08 },
      pointToLayer: (_, ll) => L.circleMarker(ll, { radius: 4, color: '#facc15', weight: 2 }),
      interactive: false,
    }).addTo(farmLayer);
  }
  pointLayer.clearLayers();
  for (const p of opts.points || []) {
    L.circleMarker([p.lat, p.lng], { radius: 6, color: '#ffffff', weight: 2, fillColor: '#f0a020', fillOpacity: 1, interactive: false }).addTo(pointLayer);
  }
  renderYou();

  overlayLayer.clearLayers();
  if (opts.overlay) {
    L.geoJSON(opts.overlay.geojson, {
      style: { color: '#06b6d4', weight: 3, dashArray: '6 6', fillColor: '#06b6d4', fillOpacity: 0.12 },
      pointToLayer: (_, ll) => L.circleMarker(ll, { radius: 7, color: '#ffffff', weight: 2, fillColor: '#06b6d4', fillOpacity: 1 }),
      onEachFeature: (f, l) => f.properties?.name && l.bindTooltip(f.properties.name),
    }).addTo(overlayLayer);
  }
  $('#pick-overlay').hidden = !opts.overlay;
  if (opts.overlay) $('#pick-overlay-name').textContent = opts.overlay.name;

  // Centraliza: KML aberto > GPS > fazendas > último ponto > Brasil.
  const gps = getGps();
  if (opts.overlay && overlayLayer.getLayers().length) map.fitBounds(L.featureGroup(overlayLayer.getLayers()).getBounds().pad(0.15), { animate: false, maxZoom: 18 });
  else if (opts.center) map.setView([opts.center.lat, opts.center.lng], Math.max(opts.center.zoom || 17, 16), { animate: false });
  else if (gps) map.setView([gps.lat, gps.lng], 17, { animate: false });
  else if (farmLayer.getLayers().length) map.fitBounds(L.featureGroup(farmLayer.getLayers()).getBounds().pad(0.1), { animate: false });
  else if (opts.points?.length) map.setView([opts.points[0].lat, opts.points[0].lng], 16, { animate: false });
  renderReadout();
}

export function closePicker() {
  const dlg = $('#map-picker');
  if (dlg.open) dlg.close();
}

$('#pick-close').addEventListener('click', closePicker);
$('#pick-locate').addEventListener('click', () => {
  const gps = getGps();
  if (gps && map) {
    renderYou();
    map.flyTo([gps.lat, gps.lng], Math.max(map.getZoom(), 17), { duration: 0.6 });
  }
});
$('#pick-use').addEventListener('click', () => {
  if (!map) return;
  const c = map.getCenter();
  closePicker();
  onPick(c.lat, c.lng);
});
