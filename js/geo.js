import { getSettings } from './settings.js';
import { t } from './i18n.js';

/** Acompanha a posição em alta precisão. Retorna função para parar. */
export function watchPosition(onPos, onErr) {
  if (!('geolocation' in navigator)) {
    onErr({ code: 0, message: 'Geolocation unavailable' });
    return () => {};
  }
  const id = navigator.geolocation.watchPosition(
    (p) =>
      onPos({
        lat: p.coords.latitude,
        lng: p.coords.longitude,
        accuracy: p.coords.accuracy,
        altitude: p.coords.altitude,
        heading: Number.isFinite(p.coords.heading) ? p.coords.heading : null,
        speed: Number.isFinite(p.coords.speed) ? p.coords.speed : null,
        timestamp: p.timestamp || Date.now(),
      }),
    onErr,
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 },
  );
  return () => navigator.geolocation.clearWatch(id);
}

export function accuracyLevel(acc) {
  if (acc == null || Number.isNaN(acc)) return 'none';
  const { acc_good, acc_ok } = getSettings();
  if (acc <= acc_good) return 'good';
  if (acc <= acc_ok) return 'ok';
  return 'bad';
}

export function formatAccuracy(acc) {
  if (acc == null) return '—';
  return `±${acc < 10 ? acc.toFixed(1) : Math.round(acc)} m`;
}

/** Selo de precisão de um ponto salvo: GPS mostra "±x m", ponto do mapa mostra "Mapa". */
export function pointAccClass(p) {
  return p.source === 'map' ? 'info' : accuracyLevel(p.accuracy_m);
}
export function pointAccText(p) {
  return p.source === 'map' ? t('map.badge') : formatAccuracy(p.accuracy_m);
}

/** Distância em metros entre dois pontos (fórmula de haversine). */
export function distanceM(a, b) {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function formatDistance(m) {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
}
