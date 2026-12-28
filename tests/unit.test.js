import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptJSON, decryptJSON, formatCode, parseCode, randomString, generateTeamId } from '../js/crypto.js';
import { toKML, toGeoJSON, formatLatLng } from '../js/export.js';
import { utf8ToB64, b64ToUtf8 } from '../js/github.js';
import { buildTeam, reencryptTeams } from '../js/adminlib.js';

test('criptografa e descriptografa com a senha certa', async () => {
  const blob = await encryptJSON({ data_token: 'github_pat_x', n: 1 }, 'senha-forte-123');
  assert.deepEqual(await decryptJSON(blob, 'senha-forte-123'), { data_token: 'github_pat_x', n: 1 });
  assert.equal(await decryptJSON(blob, 'errada'), null);
  assert.ok(!JSON.stringify(blob).includes('github_pat_x'));
});

test('código de equipe: formatar e interpretar', () => {
  const secret = randomString(10);
  assert.match(secret, /^[A-HJKMNP-Z2-9]{10}$/);
  const code = formatCode('K7Q', secret);
  assert.equal(code, `K7Q-${secret.slice(0, 5)}-${secret.slice(5)}`);
  assert.deepEqual(parseCode(code.toLowerCase()), { id: 'K7Q', secret });
  assert.deepEqual(parseCode(` k7q - ${secret.slice(0, 5)} ${secret.slice(5)} `.replace(/ - /, '-')), { id: 'K7Q', secret });
  assert.equal(parseCode('semtraco'), null);
  assert.equal(parseCode(''), null);
});

test('generateTeamId evita ids existentes', () => {
  const ids = new Set();
  for (let i = 0; i < 200; i++) ids.add(generateTeamId([...ids]));
  assert.equal(ids.size, 200);
});

test('buildTeam gera time que abre com o código', async () => {
  const { team, code } = await buildTeam('Equipe Norte', 'tok-1', []);
  const { secret } = parseCode(code);
  assert.equal(team.label, 'Equipe Norte');
  assert.deepEqual(await decryptJSON(team.enc, secret), { data_token: 'tok-1', team_id: team.id, label: 'Equipe Norte' });

  const { teams, missing } = await reencryptTeams([team], { [team.id]: code }, 'tok-2');
  assert.deepEqual(missing, []);
  assert.equal((await decryptJSON(teams[0].enc, secret)).data_token, 'tok-2');
});

test('base64 UTF-8 ida e volta', () => {
  const s = 'Pivô 12 – Fazenda São João ✓';
  assert.equal(b64ToUtf8(utf8ToB64(s)), s);
});

const pts = [
  { id: 'a', name: 'Pivot <1> & "Sul"', lat: -15.1234567, lng: -47.7654321, accuracy_m: 4.2, captured_at: '2026-11-24T12:00:00.000Z', team_label: 'Norte' },
  { id: 'b', name: 'Pivot 2', lat: -15.2, lng: -47.8, accuracy_m: 12 },
];

test('GeoJSON usa [lng, lat]', () => {
  const g = toGeoJSON(pts);
  assert.equal(g.type, 'FeatureCollection');
  assert.deepEqual(g.features[0].geometry.coordinates, [-47.7654321, -15.1234567]);
  assert.equal(g.features[1].properties.name, 'Pivot 2');
});

test('KML é XML válido e escapa nomes', () => {
  const kml = toKML(pts);
  assert.match(kml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.ok(kml.includes('<name>Pivot &lt;1&gt; &amp; &quot;Sul&quot;</name>'));
  assert.ok(kml.includes('<coordinates>-47.7654321,-15.1234567,0</coordinates>'));
  assert.equal((kml.match(/<Placemark>/g) || []).length, 2);
});

test('formatLatLng com 6 casas', () => {
  assert.equal(formatLatLng(-15.1234567, -47.7654321), '-15.123457, -47.765432');
});

// ---------- KML / KMZ ----------
import { readFileSync } from 'node:fs';
import { kmzToKml, featureContaining, farmLabel } from '../js/kml.js';

test('extrai doc.kml de dentro do KMZ', async () => {
  const buf = readFileSync(new URL('./fixtures/fazenda.kmz', import.meta.url));
  const kml = await kmzToKml(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  assert.equal(kml, readFileSync(new URL('./fixtures/fazenda.kml', import.meta.url), 'utf8'));
});

test('ponto dentro da área, fora dela e dentro de um buraco', () => {
  const ring = [[-47.935, -15.785], [-47.925, -15.785], [-47.925, -15.775], [-47.935, -15.775], [-47.935, -15.785]];
  const hole = [[-47.9345, -15.7845], [-47.9335, -15.7845], [-47.9335, -15.7835], [-47.9345, -15.7835], [-47.9345, -15.7845]];
  const geojson = { features: [{ properties: { name: 'Talhão 1' }, geometry: { type: 'Polygon', coordinates: [ring, hole] } }] };
  assert.ok(featureContaining(-47.93, -15.78, geojson));
  assert.equal(featureContaining(-47.94, -15.78, geojson), null);
  assert.equal(featureContaining(-47.934, -15.784, geojson), null);
  assert.equal(farmLabel(-15.78, -47.93, [{ name: 'Santa Rita', geojson }]), 'Santa Rita · Talhão 1');
  assert.equal(farmLabel(-15.70, -47.93, [{ name: 'Santa Rita', geojson }]), '');
});

// ---------- Validade de 24 h ----------
import { expiresAt, isExpired, lifeLeft } from '../js/expiry.js';

test('ponto expira 24 h depois de chegar na nuvem', () => {
  const up = Date.parse('2026-11-27T10:00:00Z');
  const p = { captured_at: '2026-11-26T08:00:00Z', uploaded_at: '2026-11-27T10:00:00Z' };
  assert.equal(expiresAt(p), up + 24 * 3600 * 1000);
  assert.equal(isExpired(p, up + 23 * 3600 * 1000), false);
  assert.equal(isExpired(p, up + 24 * 3600 * 1000), true);
  assert.equal(lifeLeft(p, up + 12 * 3600 * 1000), 0.5);
  // Pontos antigos sem uploaded_at usam a hora da captura.
  assert.equal(expiresAt({ captured_at: '2026-11-26T08:00:00Z' }), Date.parse('2026-11-27T08:00:00Z'));
});

// ---------- Nuvem: renomear ----------
import { cleanName } from '../js/cloud.js';

test('cleanName mantém a extensão e limpa caracteres inválidos', () => {
  assert.equal(cleanName('Pivôs Santa Rita', 'kml'), 'Pivôs Santa Rita.kml');
  assert.equal(cleanName('  talhão  norte.kmz ', 'kmz'), 'talhão norte.kmz');
  assert.equal(cleanName('area.kml', 'kmz'), 'area.kmz');
  assert.equal(cleanName('a/b\\c:d*?.KML', 'kml'), 'a b c d .KML');
  assert.equal(cleanName('   ', 'kml'), null);
  assert.equal(cleanName('x'.repeat(200), 'kml').length, 120);
  assert.ok(cleanName('x'.repeat(200), 'kml').endsWith('.kml'));
});

// ---------- Registro de atividade ----------
import { msg as actMsg, parse as actParse, whoOf } from '../js/activity.js';

test('mensagens de atividade: grava e lê de volta', () => {
  const m = actMsg('point', 'Pivot 12 — Santa Rita', 'João · P25', '20261218-1015-abc');
  assert.equal(m, 'Ponto: Pivot 12 - Santa Rita — João · P25 [20261218-1015-abc]');
  assert.deepEqual(actParse(m), { type: 'point', target: 'Pivot 12 - Santa Rita', who: 'João · P25', ref: '20261218-1015-abc' });
  assert.deepEqual(actParse(actMsg('settings', 'regras', 'Admin')), { type: 'settings', target: 'regras', who: 'Admin', ref: '' });
  assert.equal(whoOf({ role: 'team', operator: 'Ana', team_label: 'Norte' }), 'Ana · Norte');
  assert.equal(whoOf({ role: 'admin' }), 'Admin');
});

test('mensagens antigas continuam sendo entendidas', () => {
  assert.equal(actParse('Ponto Pivot 3').type, 'point');
  assert.equal(actParse('Apaga Pivo 5 - Ligado').type, 'delete');
  assert.equal(actParse('Apaga Pivot 1 (24 h)').type, 'expire');
  assert.equal(actParse('Apaga Pivot 1 (foto)').type, 'photo_del');
  assert.equal(actParse('Apaga pontos com mais de 24 h').type, 'expire_batch');
  assert.equal(actParse('Nuvem: dados de a.kml').type, 'file_add');
  assert.equal(actParse('Nuvem: a.kml').type, 'file_blob');
  assert.equal(actParse('Área enviada pelo celular: X').type, 'farm_add');
  assert.equal(actParse('Merge branch x').type, 'skip');
});

import { tileRange, countTiles, chooseMaxZoom, farmsBounds, planDownload, tileUrl, MAX_TILES } from '../js/tiles.js';
import { nearestFarmArea } from '../js/kml.js';

const farmFixture = [{
  name: 'Fazenda Santa Rita',
  geojson: { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { name: 'Talhão 1' }, geometry: { type: 'Polygon', coordinates: [[[-47.935, -15.785], [-47.925, -15.785], [-47.925, -15.775], [-47.935, -15.775], [-47.935, -15.785]]] } },
    { type: 'Feature', properties: { name: 'Sede' }, geometry: { type: 'Point', coordinates: [-47.94, -15.79] } },
  ] },
}];

test('tiles: faixa e contagem batem com o esquema XYZ', () => {
  // zoom 10: x = floor((-47.93+180)/360*1024) = 375; y = 557 (cálculo de Mercator à mão)
  const r = tileRange({ south: -15.79, west: -47.93, north: -15.78, east: -47.92 }, 10);
  assert.deepEqual([r.x0, r.x1, r.y0, r.y1], [375, 375, 557, 557]);
  assert.equal(countTiles({ south: -15.79, west: -47.93, north: -15.78, east: -47.92 }, 10, 10), 1);
  assert.equal(tileUrl(10, 375, 557), 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/10/557/375');
});

test('tiles: plano da fazenda respeita o limite de imagens', () => {
  const b = farmsBounds(farmFixture);
  assert.ok(b.south < -15.79 && b.north > -15.775 && b.west < -47.94 && b.east > -47.925, 'margem em volta');
  const plan = planDownload(farmFixture);
  assert.ok(plan.count <= MAX_TILES && plan.maxZoom >= 14 && plan.maxZoom <= 18);
  assert.equal(planDownload([]), null);
  // Área enorme (~100 km): o zoom cai para caber no limite
  const big = { south: -16.3, west: -48.4, north: -15.3, east: -47.4 };
  const z = chooseMaxZoom(big);
  assert.ok(z < 18 && (countTiles(big, 10, z) <= MAX_TILES || z === 14));
});

test('talhão e distância até a área mais próxima', () => {
  assert.equal(farmLabel(-15.78, -47.93, farmFixture), 'Fazenda Santa Rita · Talhão 1');
  assert.equal(farmLabel(-15.80, -47.93, farmFixture), '');
  const near = nearestFarmArea(-15.795, -47.93, farmFixture); // ~1,1 km ao sul do talhão
  assert.equal(near.label, 'Fazenda Santa Rita · Talhão 1');
  assert.ok(Math.abs(near.m - 1105) < 30, `distância ${near.m}`);
});

import { farmTeamId, farmVisibleTo } from '../js/farms.js';
import { unseenNotes, historyNotes, CHANGELOG } from '../js/changelog.js';
import { APP_VERSION } from '../js/config.js';

test('fazenda por equipe: cada equipe vê só as suas e as de todas', () => {
  const a = { role: 'team', team_id: 'AAA', team_label: 'Equipe A' };
  const b = { role: 'team', team_id: 'BBB', team_label: 'Equipe B' };
  const admin = { role: 'admin', team_id: 'ADMIN', team_label: 'Admin' };
  const deA = { name: 'F1', team_id: 'AAA', team_label: 'Equipe A' };
  const todas = { name: 'F2', team_id: null, team_label: '' };
  const antigaA = { name: 'F3', team_label: 'Equipe A' }; // antes do campo team_id
  const antigaAdmin = { name: 'F4', team_label: 'Admin' };
  assert.deepEqual([deA, todas, antigaA, antigaAdmin].map((f) => farmVisibleTo(f, a)), [true, true, true, true]);
  assert.deepEqual([deA, todas, antigaA, antigaAdmin].map((f) => farmVisibleTo(f, b)), [false, true, false, true]);
  assert.ok([deA, todas, antigaA, antigaAdmin].every((f) => farmVisibleTo(f, admin)));
  const teams = [{ id: 'AAA', label: 'Equipe A' }];
  assert.equal(farmTeamId(deA, teams), 'AAA');
  assert.equal(farmTeamId(todas, teams), null);
  assert.equal(farmTeamId(antigaA, teams), 'AAA');
  assert.equal(farmTeamId(antigaAdmin, teams), null);
  assert.equal(farmTeamId({ team_label: 'Sumiu' }, teams), undefined);
});

test('novidades: aparecem uma vez, só as que a pessoa não viu', () => {
  assert.equal(CHANGELOG[0].v, APP_VERSION, 'versão atual tem novidades no changelog');
  assert.deepEqual(unseenNotes('v21', 'v22').map((e) => e.v), ['v22']);
  assert.deepEqual(unseenNotes('v19', 'v22').map((e) => e.v), ['v22', 'v21', 'v20']);
  assert.deepEqual(unseenNotes('v10', 'v22').length, 3, 'no máximo 3');
  assert.deepEqual(unseenNotes('v22', 'v22'), []);
  assert.deepEqual(unseenNotes(null, 'v22').map((e) => e.v), ['v22'], 'primeiro uso: só a atual');
  const log = [{ v: 'v3', pt: [] }, { v: 'v2', pt: ['x'] }];
  assert.deepEqual(unseenNotes('v1', 'v3', log).map((e) => e.v), ['v2'], 'versão sem nada para o operador não aparece');
  assert.deepEqual(unseenNotes('v2', 'v3', log), []);
  assert.deepEqual(historyNotes('v3', [{ v: 'v1', pt: ['a'] }, ...log]).map((e) => e.v), ['v2', 'v1'], 'histórico: todas com novidade, mais nova primeiro');
});
