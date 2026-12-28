// Teste ponta a ponta com Playwright e uma API do GitHub simulada em memória.
// Uso: node tests/e2e.mjs [pasta-de-screenshots]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.argv[2] || join(ROOT, 'screenshots');
mkdirSync(SHOTS, { recursive: true });

// ---------- Servidor estático (imita o GitHub Pages em /pivot-scout/) ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  if (!p.startsWith('/pivot-scout/')) return res.writeHead(404).end();
  p = p.slice('/pivot-scout/'.length) || 'index.html';
  const file = normalize(join(ROOT, p));
  if (!file.startsWith(ROOT)) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/pivot-scout/`;

// ---------- GitHub simulado ----------
const DATA_TOKEN = 'github_pat_DATA_test';
const SITE_TOKEN = 'github_pat_SITE_test';
function makeRepo(token, isPrivate) {
  const main = new Map();
  return { token, private: isPrivate, files: main, branches: { main }, heads: { main: 0 }, trees: new Map(), commits: new Map(), log: [] };
}
const repos = {
  'arcsxd/pivot-scout-data': makeRepo(DATA_TOKEN, true),
  'arcsxd/pivot-scout': makeRepo(SITE_TOKEN, false),
};
let shaN = 0;
const newSha = () => `sha${++shaN}`;
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': 'ETag' };
let notModified = 0;
const textOf = (repo, path, branch = 'main') => repos[repo].branches[branch]?.get(path)?.bytes.toString('utf8');

function blobBySha(repo, sha) {
  for (const map of Object.values(repo.branches)) for (const f of map.values()) if (f.sha === sha) return f.bytes;
  return null;
}

async function github(route) {
  const req = route.request();
  const json = (status, obj) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(obj) });
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const url = new URL(req.url());
  const m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/?(.*)$/);
  const repo = m && repos[m[1]];
  if (!repo) return json(404, { message: 'Not Found' });
  if (req.headers().authorization !== `Bearer ${repo.token}`) return json(401, { message: 'Bad credentials' });
  const rest = decodeURIComponent(m[2]);
  const method = req.method();
  const body = req.postData() ? JSON.parse(req.postData()) : null;

  if (rest === '' && method === 'GET') return json(200, { default_branch: 'main', private: repo.private });

  // Histórico de commits (registro de atividade)
  if (rest === 'commits' && method === 'GET') {
    const since = url.searchParams.get('since');
    const until = url.searchParams.get('until');
    const per = Number(url.searchParams.get('per_page') || 30);
    const page = Number(url.searchParams.get('page') || 1);
    const list = repo.log
      .filter((c) => (!since || c.date >= since) && (!until || c.date <= until))
      .slice()
      .reverse()
      .slice((page - 1) * per, page * per)
      .map((c) => ({ sha: c.sha, commit: { message: c.message, author: { date: c.date } } }));
    return json(200, list);
  }
  if (rest.startsWith('commits/') && method === 'GET') {
    const c = repo.log.find((x) => x.sha === rest.slice(8));
    return c ? json(200, { sha: c.sha, files: [{ filename: c.path, status: c.bytes ? 'added' : 'removed' }] }) : json(404, { message: 'Not Found' });
  }
  if (rest.startsWith('contents/') && method === 'GET' && repo.log.some((c) => c.sha === url.searchParams.get('ref'))) {
    const path = rest.slice('contents/'.length);
    const idx = repo.log.findIndex((c) => c.sha === url.searchParams.get('ref'));
    const snap = repo.log.slice(0, idx + 1).reverse().find((c) => c.path === path);
    if (!snap?.bytes) return json(404, { message: 'Not Found' });
    return json(200, { type: 'file', path, sha: snap.blob, content: snap.bytes.toString('base64') });
  }

  if (rest.startsWith('contents/')) {
    const path = rest.slice('contents/'.length);
    const branch = (method === 'GET' ? url.searchParams.get('ref') : body?.branch) || 'main';
    const files = repo.branches[branch];
    if (!files) return json(404, { message: method === 'GET' ? `No commit found for the ref ${branch}` : `Branch ${branch} not found` });
    const f = files.get(path);
    if (method === 'GET') {
      if (f) {
        if ((req.headers().accept || '').includes('raw')) return route.fulfill({ status: 200, headers: CORS, body: f.bytes });
        return json(200, { type: 'file', name: path.split('/').pop(), path, sha: f.sha, size: f.bytes.length, content: f.bytes.toString('base64') });
      }
      const kids = [...files.entries()].filter(([k]) => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/'));
      if (kids.length) {
        const list = kids.map(([k, v]) => ({ type: 'file', name: k.split('/').pop(), path: k, sha: v.sha }));
        const etag = '"' + list.map((x) => x.sha).join('.') + '"';
        if (req.headers()['if-none-match'] === etag) {
          notModified++;
          return route.fulfill({ status: 304, headers: { ...CORS, etag } });
        }
        return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json', etag }, body: JSON.stringify(list) });
      }
      return json(404, { message: 'Not Found' });
    }
    if (method === 'PUT') {
      if (f && !body.sha) return json(422, { message: '"sha" wasn\'t supplied.' });
      if (f && body.sha !== f.sha) return json(409, { message: 'sha mismatch' });
      const sha = newSha();
      files.set(path, { bytes: Buffer.from(body.content, 'base64'), sha });
      repo.heads[branch]++;
      if (branch === 'main') repo.log.push({ sha: `c${newSha()}`, message: body.message, date: new Date().toISOString(), path, bytes: Buffer.from(body.content, 'base64'), blob: sha });
      return json(f ? 200 : 201, { content: { sha, path } });
    }
    if (method === 'DELETE') {
      if (!f) return json(404, { message: 'Not Found' });
      if (body.sha !== f.sha) return json(409, { message: 'sha mismatch' });
      files.delete(path);
      repo.heads[branch]++;
      if (branch === 'main') repo.log.push({ sha: `c${newSha()}`, message: body.message, date: new Date().toISOString(), path, bytes: null });
      return json(200, { commit: {} });
    }
  }
  let mm;
  if ((mm = rest.match(/^git\/ref\/heads\/(.+)$/))) {
    if (!repo.branches[mm[1]]) return json(404, { message: 'Not Found' });
    return json(200, { object: { sha: `c-${mm[1]}-${repo.heads[mm[1]]}` } });
  }
  if (rest === 'git/refs' && method === 'POST') {
    const name = body.ref.replace('refs/heads/', '');
    if (repo.branches[name]) return json(422, { message: 'Reference already exists' });
    const from = body.sha.split('-')[1];
    repo.branches[name] = new Map(repo.branches[from]);
    repo.heads[name] = 0;
    return json(201, {});
  }
  if (rest.startsWith('git/commits/') && method === 'GET') return json(200, { tree: { sha: 'base' } });
  if (rest === 'git/trees' && method === 'POST') {
    const sha = newSha();
    repo.trees.set(sha, { base: !!body.base_tree, items: body.tree });
    return json(201, { sha });
  }
  if (rest === 'git/commits' && method === 'POST') {
    const sha = newSha();
    repo.commits.set(sha, body.tree);
    return json(201, { sha });
  }
  if ((mm = rest.match(/^git\/refs\/heads\/(.+)$/)) && method === 'PATCH') {
    const tree = repo.trees.get(repo.commits.get(body.sha));
    const target = tree.base ? repo.branches[mm[1]] : new Map();
    for (const item of tree.items) {
      const bytes = item.content != null ? Buffer.from(item.content, 'utf8') : blobBySha(repo, item.sha);
      target.set(item.path, { bytes, sha: item.content != null ? newSha() : item.sha });
    }
    repo.branches[mm[1]] = target;
    if (mm[1] === 'main') repo.files = target;
    repo.heads[mm[1]]++;
    if (body.force) repo.compactions = (repo.compactions || 0) + 1;
    return json(200, {});
  }
  return json(404, { message: `mock: ${method} ${rest}` });
}

/** teams.json/admin.json "publicados" no Pages = o que está no repo do site. */
async function pages(route) {
  const name = new URL(route.request().url()).pathname.split('/').pop();
  const text = textOf('arcsxd/pivot-scout', name);
  if (text == null) return route.fallback();
  return route.fulfill({ status: 200, contentType: 'application/json', body: text });
}

async function wire(ctx, { whatsNew = false } = {}) {
  // Novidades da versão: marcadas como vistas (a janela abriria em toda página nova);
  // o teste delas usa um contexto com whatsNew: true.
  if (!whatsNew) await ctx.addInitScript((v) => localStorage.setItem('ps-seen-version', v), (await import('../js/config.js')).APP_VERSION);
  await ctx.route('https://api.github.com/**', github);
  await ctx.route(/\/pivot-scout\/(teams|admin)\.json/, pages);
  await ctx.route(/arcgisonline\.com/, (r) =>
    tileMode === 'png' && /World_Imagery\/MapServer\/tile\//.test(r.request().url())
      ? (tileHits++, r.fulfill({ status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: TILE_PNG }))
      : r.abort(),
  );
}
let tileMode = 'abort'; // 'png' = servidor de satélite responde (teste do mapa offline)
let tileHits = 0;
const TILE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const browser = await chromium.launch();
const ADMIN_PW = 'senha-admin-123';
const log = (...a) => console.log('✓', ...a);

try {
  // ---------- 1. Configuração inicial ----------
  const desk = await browser.newContext({ viewport: { width: 1360, height: 860 }, serviceWorkers: 'block', acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'] });
  await wire(desk);
  const setup = await desk.newPage();
  setup.on('pageerror', (e) => console.error('pageerror(setup):', e));
  await setup.goto(BASE + 'tools/setup.html');
  await setup.fill('#data-token', DATA_TOKEN);
  await setup.fill('#site-token', SITE_TOKEN);
  await setup.fill('#pw1', ADMIN_PW);
  await setup.fill('#pw2', ADMIN_PW);
  await setup.fill('#first-team', 'Equipe Pelican');
  await setup.click('#setup button[type=submit]');
  await setup.waitForSelector('#done:not([hidden])', { timeout: 20000 });
  const code = (await setup.textContent('#first-code-value')).trim();
  assert.match(code, /^[A-Z0-9]{3}-[A-Z0-9]{5}-[A-Z0-9]{5}$/);
  assert.ok(!textOf('arcsxd/pivot-scout', 'admin.json').includes(DATA_TOKEN), 'token não pode estar em texto puro');
  assert.ok(!textOf('arcsxd/pivot-scout', 'teams.json').includes(DATA_TOKEN));
  assert.ok(repos['arcsxd/pivot-scout-data'].files.has('points/.keep'));
  await setup.screenshot({ path: join(SHOTS, '1-setup.png') });
  log('setup gravou admin.json e teams.json criptografados; código', code);

  // ---------- 2. Admin: criar e revogar código ----------
  const admin = await desk.newPage();
  admin.on('pageerror', (e) => console.error('pageerror(admin):', e));
  await admin.goto(BASE + 'admin.html');
  await admin.fill('#pw', 'senha-errada-xx');
  await admin.click('#login-form button');
  await admin.waitForFunction(() => document.querySelector('#login-err').textContent.includes('incorreta'));
  await admin.fill('#pw', ADMIN_PW);
  await admin.click('#login-form button');
  await admin.waitForSelector('#app:not([hidden])');
  await admin.click('.tab[data-tab=equipes]');
  await admin.fill('#team-label', 'Equipe Sul');
  await admin.click('#new-team button');
  await admin.waitForSelector('#new-code:not([hidden])', { timeout: 20000 });
  const code2 = (await admin.textContent('#new-code-value')).trim();
  assert.equal(JSON.parse(textOf('arcsxd/pivot-scout', 'teams.json')).teams.length, 2);
  await admin.waitForFunction(() => document.querySelectorAll('#teams li').length === 2);
  await admin.screenshot({ path: join(SHOTS, '2-admin.png'), fullPage: true });
  admin.once('dialog', (d) => d.accept());
  await admin.click(`#teams li:has-text("Equipe Sul") button[data-act=revoke]`);
  await admin.waitForFunction(() => document.querySelectorAll('#teams li').length === 1, null, { timeout: 20000 });
  assert.equal(JSON.parse(textOf('arcsxd/pivot-scout', 'teams.json')).teams.length, 1);
  log('admin criou e revogou código', code2);

  // ---------- 3. Celular: login, captura offline, sync ----------
  const phone = await browser.newContext({
    ...devices['Pixel 7'],
    permissions: ['geolocation'],
    geolocation: { latitude: -15.7801234, longitude: -47.9292345, accuracy: 4 },
    serviceWorkers: 'block',
  });
  await wire(phone);
  const cap = await phone.newPage();
  cap.on('pageerror', (e) => console.error('pageerror(capture):', e));
  await cap.goto(BASE + 'index.html');
  await cap.fill('#code', code2);
  await cap.click('#login-form button');
  await cap.waitForFunction(() => document.querySelector('#login-err').textContent.length > 0);
  log('código revogado é recusado');
  await cap.fill('#code', code.toLowerCase());
  await cap.fill('#operator', 'João');
  await cap.click('#login-form button');
  await cap.waitForSelector('#app:not([hidden])');
  await cap.waitForFunction(() => !document.querySelector('#capture').disabled);
  assert.equal(await cap.textContent('#lat'), '-15.780123');
  const { APP_VERSION } = await import('../js/config.js');
  assert.equal(await cap.textContent('.foot [data-app-version]'), APP_VERSION);
  assert.match(await readFile(join(ROOT, 'sw.js'), 'utf8'), new RegExp(`const VERSION = 'ps-${APP_VERSION}'`), 'versão do sw.js igual à do app');
  assert.match(await cap.getAttribute('#acc', 'class'), /good/);
  await cap.screenshot({ path: join(SHOTS, '3-celular-gps.png') });

  await phone.setOffline(true);
  await cap.click('#capture');
  await cap.waitForSelector('#sheet[open]');
  await cap.click('#save-form button[type=submit]');
  assert.ok((await cap.textContent('#name-err')).length > 0, 'nome é obrigatório');
  await cap.fill('#name', 'Pivot 12 – Fazenda Santa Rita');
  await cap.setInputFiles('#photo', join(ROOT, 'icons/icon-512.png'));
  await cap.waitForSelector('#photo-preview:not([hidden])');
  await cap.screenshot({ path: join(SHOTS, '4-celular-salvar.png') });
  await cap.click('#save-form button[type=submit]');
  await cap.waitForFunction(() => !document.querySelector('#sheet').open);
  await cap.waitForFunction(() => document.querySelector('#pending-count').textContent === '1');
  await cap.waitForFunction(() => document.querySelector('#sync-msg').textContent.length > 0);
  assert.equal([...repos['arcsxd/pivot-scout-data'].files.keys()].filter((k) => k.endsWith('.json')).length, 0);
  await cap.screenshot({ path: join(SHOTS, '5-celular-offline.png'), fullPage: true });
  log('sem internet: ponto fica pendente no celular');

  // Segundo ponto, com precisão ruim, ainda offline.
  await phone.setGeolocation({ latitude: -15.7855, longitude: -47.9341, accuracy: 14 });
  await cap.waitForFunction(() => document.querySelector('#acc').className.includes('bad'));
  await cap.click('#capture');
  await cap.waitForSelector('#sheet[open]');
  await cap.fill('#name', 'Pivot 13');
  await cap.click('#save-form button[type=submit]');
  await cap.waitForFunction(() => !document.querySelector('#sheet').open);
  await cap.waitForFunction(() => document.querySelector('#pending-count').textContent === '2');

  await phone.setOffline(false);
  await cap.waitForFunction(() => document.querySelector('#pending-count').textContent === '0', null, { timeout: 20000 });
  const dataFiles = [...repos['arcsxd/pivot-scout-data'].files.keys()];
  const pointFiles = dataFiles.filter((k) => k.startsWith('points/') && k.endsWith('.json'));
  assert.equal(pointFiles.length, 2);
  assert.equal(dataFiles.filter((k) => k.startsWith('photos/')).length, 1);
  const rec = pointFiles.map((k) => JSON.parse(textOf('arcsxd/pivot-scout-data', k))).find((r) => r.name.startsWith('Pivot 12'));
  assert.equal(rec.lat, -15.7801234);
  assert.equal(rec.lng, -47.9292345);
  assert.equal(rec.accuracy_m, 4);
  assert.equal(rec.status, undefined, 'sem status lançado/pendente');
  assert.ok(Date.now() - Date.parse(rec.uploaded_at) < 60000, 'uploaded_at marca a chegada na nuvem');
  assert.equal(rec.team_label, 'Equipe Pelican');
  assert.equal(rec.operator, 'João');
  assert.ok(rec.photo.startsWith('photos/'));
  await cap.locator('#points li', { hasText: 'Pivot 13' }).locator('.copyable').click();
  await cap.waitForFunction(() => document.querySelector('#toast').textContent.includes('-15.785500, -47.934100'));
  log('celular: tocar na coordenada copia');
  await cap.screenshot({ path: join(SHOTS, '6-celular-enviado.png'), fullPage: true });
  log('online de novo: pontos e foto enviados ao repo de dados');

  // ---------- 4. Painel do PC ----------
  const panel = await desk.newPage();
  // Notificação do sistema simulada (registra o que seria mostrado).
  await panel.addInitScript(() => {
    window.__notes = [];
    window.__focus = true;
    document.hasFocus = () => window.__focus;
    window.Notification = class {
      static permission = 'default';
      static async requestPermission() {
        window.Notification.permission = 'granted';
        return 'granted';
      }
      constructor(title, opts) {
        window.__notes.push({ title, body: opts?.body || '' });
      }
      close() {}
    };
  });
  panel.on('pageerror', (e) => console.error('pageerror(panel):', e));
  await panel.goto(BASE + 'painel.html');
  await panel.fill('#code', code);
  await panel.click('#login-form button');
  await panel.waitForFunction(() => document.querySelectorAll('#rows tr[data-id]').length === 2, null, { timeout: 20000 });
  assert.equal(await panel.locator('.leaflet-interactive').count() >= 2, true);

  // Importar KMZ da fazenda
  await panel.click('#farms-btn');
  panel.once('dialog', (d) => d.accept(d.defaultValue()));
  await panel.setInputFiles('#farm-file', join(ROOT, 'tests/fixtures/fazenda.kmz'));
  await panel.waitForFunction(() => document.querySelector('#farms-count').textContent === '1' || document.querySelector('#farm-err').textContent, null, { timeout: 20000 });
  assert.equal(await panel.textContent('#farm-err'), '', 'erro ao importar');
  const farmFiles = [...repos['arcsxd/pivot-scout-data'].files.keys()].filter((k) => k.startsWith('farms/'));
  assert.equal(farmFiles.length, 1);
  const farmRec = JSON.parse(textOf('arcsxd/pivot-scout-data', farmFiles[0]));
  assert.equal(farmRec.name, 'Fazenda Santa Rita');
  assert.equal(farmRec.geojson.features.length, 2);
  assert.equal(farmRec.geojson.features[0].geometry.coordinates.length, 2, 'polígono com buraco');
  await panel.screenshot({ path: join(SHOTS, '7b-fazendas.png') });
  await panel.click('#farm-close');
  const farmCell = async (name) => panel.locator('#rows tr', { hasText: name }).locator('td').nth(3).textContent();
  assert.equal(await farmCell('Pivot 12'), 'Fazenda Santa Rita · Talhão 1');
  assert.equal(await farmCell('Pivot 13'), '');
  log('KMZ importado; ponto dentro da fazenda identificado');

  // Clicar na coordenada copia
  await panel.locator('#rows tr', { hasText: 'Pivot 12' }).locator('.copyable').click();
  assert.equal(await panel.evaluate(() => navigator.clipboard.readText()), '-15.780123, -47.929234');
  log('painel: clicar na coordenada copia');

  // Ativar notificações
  assert.match(await panel.textContent('#notify-btn'), /Ativar notificações/);
  await panel.click('#notify-btn');
  await panel.waitForFunction(() => window.__notes.length === 1);
  assert.equal((await panel.textContent('#notify-btn')).trim(), 'Notificações');
  log('notificações ativadas (com aviso de teste)');

  // Atualização automática: ponto novo capturado no celular aparece sozinho
  await panel.evaluate(() => (window.__focus = false));
  await panel.selectOption('#auto', '10');
  await panel.waitForFunction(() => document.querySelector('#live').classList.contains('ok'));
  await phone.setGeolocation({ latitude: -15.7790, longitude: -47.9300, accuracy: 3 });
  await cap.waitForFunction(() => document.querySelector('#acc').className.includes('good'));
  await cap.click('#capture');
  await cap.waitForSelector('#sheet[open]');
  await cap.fill('#name', 'Pivot 14');
  await cap.click('#save-form button[type=submit]');
  await cap.waitForFunction(() => !document.querySelector('#sheet').open);
  await cap.waitForFunction(() => document.querySelector('#pending-count').textContent === '0', null, { timeout: 20000 });
  await panel.waitForFunction(() => document.querySelectorAll('#rows tr[data-id]').length === 3, null, { timeout: 25000 });
  assert.match(await panel.locator('#rows tr', { hasText: 'Pivot 14' }).getAttribute('class'), /is-new/);
  await panel.waitForFunction(() => document.querySelector('#toast').textContent.includes('Pivot 14'));
  await panel.waitForFunction(() => window.__notes.length === 2);
  const note = (await panel.evaluate(() => window.__notes))[1];
  assert.equal(note.title, 'Novo ponto: Pivot 14');
  assert.ok(note.body.includes('-15.779000, -47.930000'), note.body);
  assert.ok(note.body.includes('Fazenda Santa Rita · Talhão 1'), note.body);
  assert.match(await panel.title(), /^\(1\) /);
  await panel.evaluate(() => (window.__focus = true));
  log('notificação do sistema enviada: ' + note.title + ' | ' + note.body.replace('\n', ' | '));
  assert.equal(await panel.locator('#rows tr', { hasText: 'Pivot 14' }).locator('td').nth(3).textContent(), 'Fazenda Santa Rita · Talhão 1');
  await panel.screenshot({ path: join(SHOTS, '7c-painel-ao-vivo.png') });
  await panel.waitForTimeout(11000);
  assert.ok(notModified > 0, 'consultas sem mudança devem voltar 304');
  log(`painel atualiza sozinho e destaca ponto novo (${notModified} consulta(s) 304)`);
  await panel.screenshot({ path: join(SHOTS, '7-painel.png') });

  const row12 = panel.locator('#rows tr', { hasText: 'Pivot 12' });
  const path12 = `points/${rec.id}.json`;
  assert.equal(await row12.locator('button[data-act=toggle]').count(), 0, 'sem botão lançado');
  assert.match(await row12.locator('.expiry').textContent(), /^2[34] h/);
  log('sem status lançado/pendente; coluna "Apaga em" mostra ' + (await row12.locator('.expiry').textContent()).trim());

  await row12.locator('button[data-act=edit]').click();
  await panel.fill('#edit-name', 'Pivot 12 (Santa Rita)');
  await panel.fill('#edit-lat', '-15,7801');
  await panel.click('#edit-form button[type=submit]');
  await panel.waitForFunction(() => document.querySelector('#rows').textContent.includes('Pivot 12 (Santa Rita)'));
  const edited = JSON.parse(textOf('arcsxd/pivot-scout-data', path12));
  assert.equal(edited.name, 'Pivot 12 (Santa Rita)');
  assert.equal(edited.lat, -15.7801);
  log('edição gravada');

  await panel.locator('#rows tr', { hasText: 'Pivot 12 (Santa Rita)' }).locator('button[data-act=photo]').click();
  await panel.waitForFunction(() => document.querySelector('#photo-img').naturalWidth > 0);
  await panel.click('#photo-close');
  log('foto abre no painel');

  await panel.fill('#search', 'pivot 13');
  await panel.waitForFunction(() => document.querySelectorAll('#rows tr[data-id]').length === 1);
  await panel.fill('#search', '');
  await panel.waitForFunction(() => document.querySelectorAll('#rows tr[data-id]').length === 3);

  const [dl] = await Promise.all([panel.waitForEvent('download'), panel.click('#export-kml')]);
  const kml = await readFile(await dl.path(), 'utf8');
  assert.ok(kml.includes('<name>Pivot 12 (Santa Rita)</name>'));
  assert.ok(kml.includes('<coordinates>-47.9292345,-15.7801000,0</coordinates>'));
  assert.ok(kml.includes('Fazenda: Fazenda Santa Rita · Talhão 1'));
  const [dl2] = await Promise.all([panel.waitForEvent('download'), panel.click('#export-geo')]);
  assert.equal(JSON.parse(await readFile(await dl2.path(), 'utf8')).features.length, 3);
  log('exportação KML e GeoJSON');

  await panel.locator('#rows tr', { hasText: 'Pivot 12' }).locator('td').nth(1).click();
  await panel.waitForSelector('.leaflet-popup');
  await panel.locator('.leaflet-popup .copyable').click();
  assert.equal(await panel.evaluate(() => navigator.clipboard.readText()), '-15.780100, -47.929234');
  log('popup do mapa: clicar na coordenada copia');
  await panel.screenshot({ path: join(SHOTS, '8-painel-popup.png') });

  panel.once('dialog', (d) => d.accept());
  await panel.locator('#rows tr', { hasText: 'Pivot 12 (Santa Rita)' }).locator('button[data-act=delete]').click();
  await panel.waitForFunction(() => document.querySelectorAll('#rows tr[data-id]').length === 2);
  assert.ok(!repos['arcsxd/pivot-scout-data'].files.has(path12));
  assert.equal([...repos['arcsxd/pivot-scout-data'].files.keys()].filter((k) => k.startsWith('photos/')).length, 0);
  log('apagar remove ponto e foto');

  // 24 h: um ponto que chegou há 25 h some do painel e é apagado do repo.
  const data = repos['arcsxd/pivot-scout-data'];
  const path13 = [...data.files.keys()].find((k) => k.startsWith('points/') && k.endsWith('.json') && JSON.parse(textOf('arcsxd/pivot-scout-data', k)).name === 'Pivot 13');
  const rec13 = JSON.parse(textOf('arcsxd/pivot-scout-data', path13));
  rec13.uploaded_at = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  data.files.set(path13, { bytes: Buffer.from(JSON.stringify(rec13)), sha: newSha() });
  await panel.click('#refresh');
  await panel.waitForFunction(() => !document.querySelector('#rows').textContent.includes('Pivot 13'), null, { timeout: 15000 });
  await panel.waitForFunction(() => true);
  for (let i = 0; i < 50 && data.files.has(path13); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(!data.files.has(path13), 'ponto vencido apagado do repo');
  log('ponto com mais de 24 h some do painel e é apagado');

  await panel.click('#farms-btn');
  panel.once('dialog', (d) => d.accept());
  await panel.click('#farm-list button[data-act=remove]');
  await panel.waitForFunction(() => document.querySelector('#farms-count').textContent === '0');
  assert.equal([...repos['arcsxd/pivot-scout-data'].files.keys()].filter((k) => k.startsWith('farms/')).length, 0);
  await panel.click('#farm-close');
  log('remover fazenda');

  // Senha de admin também entra no painel.
  const panel2 = await desk.newPage();
  await panel2.goto(BASE + 'painel.html');
  await panel2.evaluate(() => localStorage.clear());
  await panel2.reload();
  await panel2.fill('#code', ADMIN_PW);
  await panel2.click('#login-form button');
  await panel2.waitForSelector('#admin-link:not([hidden])');
  log('senha de admin entra no painel');

  // ---------- Celular: mapa do operador ----------
  // KML da fazenda importado de novo no painel (o teste anterior removeu)
  await panel.click('#farms-btn');
  panel.once('dialog', (d) => d.accept(d.defaultValue()));
  await panel.setInputFiles('#farm-file', join(ROOT, 'tests/fixtures/fazenda.kml'));
  await panel.waitForFunction(() => document.querySelector('#farms-count').textContent === '1', null, { timeout: 20000 });
  await panel.click('#farm-close');
  // Miniatura na tela principal: mostra o talhão e abre o mapa grande com um toque
  await cap.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // volta ao app: busca as fazendas
  await cap.waitForFunction(() => window.__pivotMiniMap && document.querySelector('#mini-where').textContent === 'Talhão 1', null, { timeout: 15000 });
  assert.equal(await cap.textContent('#mini-sub'), 'Fazenda Santa Rita');
  assert.equal(await cap.locator('#map-btn').count(), 0, 'sem o botão antigo na barra');
  await cap.locator('#mini-card').scrollIntoViewIfNeeded();
  await cap.screenshot({ path: join(SHOTS, '09b-celular-miniatura.png') });
  // Tela do app sem zoom; a miniatura dá zoom (botões/pinça) e um toque nela abre o mapa
  assert.match(await cap.getAttribute('meta[name=viewport]', 'content'), /maximum-scale=1, user-scalable=no/);
  assert.equal(await cap.evaluate(() => getComputedStyle(document.body).touchAction), 'pan-x pan-y');
  assert.equal(await cap.evaluate(() => getComputedStyle(document.querySelector('#mini-map')).touchAction), 'pan-x pan-y', 'um dedo rola a tela, dois dão zoom');
  const z0 = await cap.evaluate(() => window.__pivotMiniMap.getZoom());
  await cap.click('#mini-card .leaflet-control-zoom-in');
  await cap.waitForFunction((z) => window.__pivotMiniMap.getZoom() > z, z0);
  const z1 = await cap.evaluate(() => window.__pivotMiniMap.getZoom());
  await phone.setGeolocation({ latitude: -15.7792, longitude: -47.9301, accuracy: 3 }); // andou ~25 m
  await cap.waitForTimeout(800);
  assert.equal(await cap.evaluate(() => window.__pivotMiniMap.getZoom()), z1, 'seguir a posição mantém o zoom escolhido');
  await cap.locator('#mini-map').click({ position: { x: 60, y: 60 } });
  await cap.waitForSelector('#op-map[open]');
  assert.ok(await cap.locator('#op-map .leaflet-control-zoom-in').count(), 'mapa grande com zoom');
  await cap.click('#op-close');
  await phone.setGeolocation({ latitude: -15.7790, longitude: -47.9300, accuracy: 3 });
  log('tela do app sem zoom; miniatura com zoom e toque para abrir o mapa grande');

  // Modo sol forte: 4ª opção do botão de tema (automático → claro → escuro → sol forte)
  for (let k = 0; k < 3; k++) await cap.click('#theme-btn');
  assert.equal(await cap.evaluate(() => document.documentElement.dataset.theme), 'sun');
  assert.match(await cap.textContent('#toast'), /sol forte/);
  assert.equal(await cap.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(255, 255, 255)');
  assert.equal(await cap.evaluate(() => getComputedStyle(document.body).color), 'rgb(0, 0, 0)');
  assert.equal(await cap.evaluate(() => localStorage.getItem('ps-theme')), 'sun');
  await cap.waitForTimeout(2800); // toast some
  await cap.evaluate(() => window.scrollTo(0, 0));
  await cap.screenshot({ path: join(SHOTS, '25a-sol-forte-gps.png') });
  await cap.evaluate(() => window.scrollTo(0, document.querySelector('#mini-card').getBoundingClientRect().top + window.scrollY - 70));
  await cap.waitForTimeout(400);
  await cap.screenshot({ path: join(SHOTS, '25b-sol-forte-lista.png') });
  await cap.click('#mini-open');
  await cap.waitForSelector('#op-map[open]');
  await cap.waitForTimeout(500);
  await cap.screenshot({ path: join(SHOTS, '25c-sol-forte-mapa.png') });
  await cap.click('#op-close');
  await cap.reload(); // continua no sol forte depois de abrir de novo
  await cap.waitForSelector('#app:not([hidden])');
  assert.equal(await cap.evaluate(() => document.documentElement.dataset.theme), 'sun');
  await cap.click('#theme-btn'); // volta para automático
  assert.equal(await cap.evaluate(() => document.documentElement.dataset.theme), undefined);
  log('modo sol forte: alto contraste, fica salvo e volta pelo botão de tema');
  await cap.click('#mini-open');
  await cap.waitForSelector('#op-map[open]');
  await cap.waitForFunction(() => window.__pivotOpMap);
  // GPS em -15.7790, -47.9300: dentro do Talhão 1 (KML importado no painel)
  await cap.waitForFunction(() => document.querySelector('#op-where').textContent === 'Talhão 1', null, { timeout: 15000 });
  assert.equal(await cap.textContent('#op-where-sub'), 'Fazenda Santa Rita');
  assert.equal(await cap.textContent('#op-acc'), '±3.0 m');
  assert.ok(await cap.locator('#op-map .op-you .op-dot').count(), 'bolinha da posição');
  assert.ok(await cap.locator('#op-map .farm-label', { hasText: 'Talhão 1' }).count(), 'nome do talhão no mapa');
  assert.match(await cap.textContent('#op-near'), /Ponto mais próximo: .+ · \d/);
  assert.equal(await cap.textContent('#op-tiles-status'), 'Mapa offline não baixado');
  // Bússola: a leitura do celular gira o cone de direção e esconde o botão
  await cap.evaluate(() =>
    'ondeviceorientationabsolute' in window
      ? window.dispatchEvent(Object.assign(new Event('deviceorientationabsolute'), { absolute: true, alpha: 270 })) // Android: 360 − 270 = 90°
      : window.dispatchEvent(Object.assign(new Event('deviceorientation'), { webkitCompassHeading: 90 })), // iPhone
  );
  assert.equal(await cap.evaluate(() => document.querySelector('.op-cone').style.transform), 'rotate(90deg)');
  assert.equal(await cap.isHidden('#op-compass'), true);
  await cap.screenshot({ path: join(SHOTS, '10a-celular-mapa-operador.png') });
  // Fora da fazenda: mostra a distância até a área mais próxima
  await phone.setGeolocation({ latitude: -15.7950, longitude: -47.9300, accuracy: 3 });
  await cap.waitForFunction(() => document.querySelector('#op-where').textContent === 'Fora das áreas da fazenda', null, { timeout: 10000 });
  assert.match(await cap.textContent('#op-where-sub'), /^1.1 km de Fazenda Santa Rita · Talhão 1$/);
  await phone.setGeolocation({ latitude: -15.7790, longitude: -47.9300, accuracy: 3 });
  await cap.waitForFunction(() => document.querySelector('#op-where').textContent === 'Talhão 1');
  log('mapa do operador: posição ao vivo, talhão atual, distância até a área e ponto mais próximo');

  // Longe da fazenda (~200 km): o mapa abre mostrando a fazenda, não a posição
  await cap.click('#op-close');
  await phone.setGeolocation({ latitude: -17.5, longitude: -48.5, accuracy: 5 });
  await cap.waitForTimeout(800);
  await cap.click('#mini-open');
  await cap.waitForSelector('#op-map[open]');
  await cap.waitForFunction(() => document.querySelector('#op-where').textContent === 'Fora das áreas da fazenda');
  const farmInView = () => cap.evaluate(() => window.__pivotOpMap.getBounds().contains([-15.78, -47.93]));
  assert.ok(await farmInView(), 'fazenda na tela');
  assert.equal(await cap.isVisible('#op-farms'), true);
  assert.equal(await cap.evaluate(() => document.querySelector('#op-follow').classList.contains('active')), false, 'não segue a posição');
  // Ir até a posição e voltar para a fazenda pelo botão
  await cap.click('#op-follow');
  await cap.waitForFunction(() => !window.__pivotOpMap.getBounds().contains([-15.78, -47.93]), null, { timeout: 5000 });
  await cap.click('#op-farms');
  assert.ok(await farmInView(), 'botão Ver fazendas enquadra a fazenda');
  await cap.click('#op-close');
  await phone.setGeolocation({ latitude: -15.7790, longitude: -47.9300, accuracy: 3 });
  await cap.waitForTimeout(800);
  await cap.click('#mini-open');
  await cap.waitForFunction(() => document.querySelector('#op-where').textContent === 'Talhão 1');
  assert.equal(await cap.evaluate(() => document.querySelector('#op-follow').classList.contains('active')), true, 'perto da fazenda segue a posição');
  log('mapa do operador longe da fazenda abre mostrando a fazenda; botão Ver fazendas');

  // Baixar mapa offline da fazenda e abrir sem internet
  tileMode = 'png';
  await cap.click('#op-offline-btn');
  await cap.waitForSelector('#tiles-dlg[open]');
  const planText = await cap.textContent('#tiles-info');
  const nTiles = Number(planText.match(/^([\d.]+) imagens/)[1].replace(/\./g, ''));
  assert.ok(nTiles > 50 && nTiles <= 4000, planText);
  await cap.click('#tiles-download');
  await cap.waitForFunction(() => document.querySelector('#toast').textContent.includes('Mapa offline salvo'), null, { timeout: 60000 });
  assert.equal(await cap.evaluate(async () => (await (await caches.open('ps-tiles')).keys()).length), nTiles);
  assert.match(await cap.textContent('#tiles-saved'), /Mapa offline salvo em .+ \(zoom até \d+\)/);
  await cap.screenshot({ path: join(SHOTS, '10b-celular-mapa-offline.png') });
  await cap.click('#tiles-close');
  tileMode = 'abort';
  await phone.setOffline(true);
  assert.equal(await cap.isHidden('#op-offline'), true, 'com mapa salvo não mostra aviso de sem satélite');
  await phone.setOffline(false);
  log('mapa offline: baixa as imagens da área da fazenda para o celular');

  // ---------- Celular: marcar ponto pelo mapa (a partir do mapa do operador) ----------
  await cap.click('#op-mark');
  await cap.waitForSelector('#map-picker[open]');
  await cap.waitForFunction(() => window.__pivotPickMap);
  await cap.waitForFunction(() => document.querySelector('#pick-dist').textContent.includes('0 m de você'));
  await cap.evaluate(() => window.__pivotPickMap.setView([-15.7812345, -47.9301234], 18, { animate: false }));
  await cap.waitForFunction(() => document.querySelector('#pick-coord').textContent === '-15.781235, -47.930123');
  assert.match(await cap.textContent('#pick-dist'), /m de você/);
  await cap.screenshot({ path: join(SHOTS, '10-celular-mapa.png') });
  await cap.click('#pick-use');
  await cap.waitForSelector('#sheet[open]');
  assert.equal(await cap.textContent('#cap-coord'), '-15.781235, -47.930123');
  assert.equal((await cap.textContent('#cap-acc')).trim(), 'Mapa');
  await cap.fill('#name', 'Pivot 20 (mapa)');
  await cap.click('#save-form button[type=submit]');
  await cap.waitForFunction(() => !document.querySelector('#sheet').open);
  await cap.waitForFunction(() => document.querySelector('#pending-count').textContent === '0', null, { timeout: 20000 });
  const mapRec = [...repos['arcsxd/pivot-scout-data'].files.keys()]
    .filter((k) => k.startsWith('points/') && k.endsWith('.json'))
    .map((k) => JSON.parse(textOf('arcsxd/pivot-scout-data', k)))
    .find((r) => r.name === 'Pivot 20 (mapa)');
  assert.equal(mapRec.source, 'map');
  assert.equal(mapRec.accuracy_m, null);
  assert.equal(mapRec.lat, -15.7812345);
  await panel.waitForFunction(() => document.querySelector('#rows').textContent.includes('Pivot 20 (mapa)'), null, { timeout: 25000 });
  assert.equal((await panel.locator('#rows tr', { hasText: 'Pivot 20' }).locator('td').nth(4).textContent()).trim(), 'Mapa');
  log('celular: ponto marcado pelo mapa salvo com origem "mapa" e aparece no painel');

  // ---------- Nuvem de arquivos ----------
  const dataRepoFiles = () => [...repos['arcsxd/pivot-scout-data'].files.keys()].filter((k) => k.startsWith('files/'));
  const kmzBytes = await readFile(join(ROOT, 'tests/fixtures/fazenda.kmz'));
  const kmlBytes = await readFile(join(ROOT, 'tests/fixtures/fazenda.kml'));

  // Arquivo vazio é recusado (qualquer outro tipo é aceito)
  await cap.setInputFiles('#cloud-file', { name: 'vazio.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0) });
  await cap.waitForFunction(() => document.querySelector('#cloud-err').textContent.includes('vazio'));
  assert.equal(dataRepoFiles().length, 0);

  // Celular envia KMZ
  await cap.setInputFiles('#cloud-file', join(ROOT, 'tests/fixtures/fazenda.kmz'));
  await cap.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('fazenda.kmz') && !document.querySelector('#cloud-list').textContent.includes('Na fila'), null, { timeout: 20000 });
  assert.equal(dataRepoFiles().length, 2);
  const kmzPath = dataRepoFiles().find((k) => k.endsWith('.kmz'));
  assert.ok(repos['arcsxd/pivot-scout-data'].files.get(kmzPath).bytes.equals(kmzBytes), 'arquivo original guardado sem alteração');
  const kmzMeta = JSON.parse(textOf('arcsxd/pivot-scout-data', kmzPath.replace('.kmz', '.json')));
  assert.equal(kmzMeta.from, 'celular');
  assert.equal(kmzMeta.operator, 'João');
  log('celular envia KMZ para a nuvem (arquivo original guardado)');

  // Painel recebe, avisa, baixa e mostra no mapa
  await panel.waitForFunction(() => document.querySelector('#cloud-count').textContent === '1', null, { timeout: 25000 });
  await panel.waitForFunction(() => document.querySelector('#toast').textContent.includes('Novo arquivo na nuvem: fazenda.kmz'));
  assert.match(await panel.textContent('#toast'), /João/);
  await panel.click('#cloud-btn');
  await panel.waitForSelector('#cloud-dialog[open] .file-item');
  const [dlKmz] = await Promise.all([panel.waitForEvent('download'), panel.click('#cloud-list .file-item button[data-act=download]')]);
  assert.equal(dlKmz.suggestedFilename(), 'fazenda.kmz');
  assert.ok((await readFile(await dlKmz.path())).equals(kmzBytes), 'download no PC igual ao enviado');
  await panel.screenshot({ path: join(SHOTS, '13-painel-nuvem.png') });
  await panel.click('#cloud-list .file-item button[data-act=view]');
  await panel.waitForSelector('#overlay-chip:not([hidden])');
  assert.match(await panel.textContent('#overlay-name'), /fazenda\.kmz/);
  await panel.screenshot({ path: join(SHOTS, '14-painel-kml-no-mapa.png') });
  await panel.click('#overlay-close');
  log('painel recebe o arquivo com aviso, baixa o original e mostra no mapa');

  // Painel envia KML; celular recebe e baixa
  await panel.click('#cloud-btn');
  await panel.setInputFiles('#cloud-file', join(ROOT, 'tests/fixtures/fazenda.kml'));
  await panel.waitForFunction(() => document.querySelector('#cloud-count').textContent === '2', null, { timeout: 20000 });
  await panel.click('#cloud-x');
  const kmlMeta = dataRepoFiles().filter((k) => k.endsWith('.json')).map((k) => JSON.parse(textOf('arcsxd/pivot-scout-data', k))).find((m) => m.ext === 'kml');
  assert.equal(kmlMeta.from, 'painel');
  await cap.click('#cloud-refresh');
  await cap.waitForFunction(() => document.querySelector('#toast').textContent.includes('Novo arquivo na nuvem: fazenda.kml'), null, { timeout: 15000 });
  const kmlItem = cap.locator('#cloud-list .file-item', { hasText: 'fazenda.kml' });
  assert.match(await kmlItem.textContent(), /PC/);
  const [dlKml] = await Promise.all([cap.waitForEvent('download'), kmlItem.locator('button[data-act=download]').click()]);
  assert.equal(dlKml.suggestedFilename(), 'fazenda.kml');
  assert.ok((await readFile(await dlKml.path())).equals(kmlBytes), 'download no celular igual ao enviado');
  await kmlItem.locator('button[data-act=view]').click();
  await cap.waitForSelector('#map-picker[open] #pick-overlay:not([hidden])');
  assert.equal(await cap.textContent('#pick-overlay-name'), 'fazenda.kml');
  await cap.screenshot({ path: join(SHOTS, '15-celular-kml-no-mapa.png') });
  await cap.click('#pick-close');
  await cap.locator('.cloud-card').scrollIntoViewIfNeeded();
  await cap.screenshot({ path: join(SHOTS, '16-celular-nuvem.png') });
  log('painel envia KML; celular recebe aviso, baixa o original e vê no mapa');

  // Renomear no celular → painel vê o nome novo e baixa com ele
  cap.once('dialog', (d) => d.accept('Pivôs Santa Rita'));
  await cap.locator('#cloud-list .file-item', { hasText: 'fazenda.kml' }).locator('button[data-act=rename]').click();
  await cap.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('Pivôs Santa Rita.kml'));
  const renamedMeta = JSON.parse(textOf('arcsxd/pivot-scout-data', `files/${kmlMeta.id}.json`));
  assert.equal(renamedMeta.name, 'Pivôs Santa Rita.kml');
  assert.equal(renamedMeta.path, kmlMeta.path, 'arquivo em si não muda');
  assert.ok(repos['arcsxd/pivot-scout-data'].files.get(kmlMeta.path).bytes.equals(kmlBytes));
  await panel.click('#refresh');
  await panel.click('#cloud-btn');
  await panel.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('Pivôs Santa Rita.kml'), null, { timeout: 15000 });
  const [dlRenamed] = await Promise.all([
    panel.waitForEvent('download'),
    panel.locator('#cloud-list .file-item', { hasText: 'Pivôs Santa Rita.kml' }).locator('button[data-act=download]').click(),
  ]);
  assert.equal(dlRenamed.suggestedFilename(), 'Pivôs Santa Rita.kml');
  assert.ok((await readFile(await dlRenamed.path())).equals(kmlBytes));
  // Renomear no painel sem extensão: mantém .kmz
  panel.once('dialog', (d) => d.accept('Projeto Santa Paula'));
  await panel.locator('#cloud-list .file-item', { hasText: 'fazenda.kmz' }).locator('button[data-act=rename]').click();
  await panel.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('Projeto Santa Paula.kmz'));
  await panel.screenshot({ path: join(SHOTS, '17-painel-renomeado.png') });
  await panel.click('#cloud-x');
  await cap.click('#cloud-refresh');
  await cap.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('Projeto Santa Paula.kmz'), null, { timeout: 15000 });
  log('renomear no celular e no painel: nome novo aparece nos dois e no download; extensão mantida');

  // Sem internet: fila no celular
  await phone.setOffline(true);
  await cap.setInputFiles('#cloud-file', { name: 'talhao-norte.kml', mimeType: 'application/vnd.google-earth.kml+xml', buffer: kmlBytes });
  await cap.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('Na fila'));
  assert.equal(dataRepoFiles().length, 4);
  await phone.setOffline(false);
  await cap.waitForFunction(() => !document.querySelector('#cloud-list').textContent.includes('Na fila'), null, { timeout: 20000 });
  assert.equal(dataRepoFiles().length, 6);
  log('sem internet o arquivo fica na fila e sobe quando a conexão volta');

  // Arquivo sem extensão .kml (ex.: salvo pelo WhatsApp como .txt) é reconhecido pelo conteúdo; fila pode ser cancelada
  await phone.setOffline(true);
  await cap.setInputFiles('#cloud-file', { name: 'pivos-whatsapp.txt', mimeType: 'text/plain', buffer: kmlBytes });
  await cap.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('pivos-whatsapp.kml'));
  assert.equal(await cap.getAttribute('#cloud-file', 'accept'), null, 'celular não filtra tipos (iPhone deixava KML acinzentado)');
  cap.once('dialog', (d) => d.accept());
  await cap.locator('#cloud-list .file-item', { hasText: 'pivos-whatsapp.kml' }).locator('button[data-act=cancel]').click();
  await cap.waitForFunction(() => !document.querySelector('#cloud-list').textContent.includes('pivos-whatsapp'));
  await phone.setOffline(false);
  assert.equal(dataRepoFiles().length, 6);
  log('celular: KML salvo como .txt é reconhecido pelo conteúdo; envio na fila pode ser cancelado');

  // Apagar e validade de 24 h
  await panel.waitForFunction(() => document.querySelector('#cloud-count').textContent === '3', null, { timeout: 25000 });
  await panel.click('#cloud-btn');
  panel.once('dialog', (d) => d.accept());
  await panel.locator('#cloud-list .file-item', { hasText: 'talhao-norte.kml' }).locator('button[data-act=delete]').click();
  await panel.waitForFunction(() => document.querySelector('#cloud-count').textContent === '2');
  assert.equal(dataRepoFiles().length, 4);
  await panel.click('#cloud-x');
  const dataR = repos['arcsxd/pivot-scout-data'];
  const oldMetaPath = kmzPath.replace('.kmz', '.json');
  const oldMeta = JSON.parse(textOf('arcsxd/pivot-scout-data', oldMetaPath));
  oldMeta.uploaded_at = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  dataR.files.set(oldMetaPath, { bytes: Buffer.from(JSON.stringify(oldMeta)), sha: newSha() });
  await panel.click('#refresh');
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await panel.textContent('#cloud-count'), '2', 'arquivo antigo continua na nuvem');
  assert.ok(dataR.files.has(kmzPath) && dataR.files.has(oldMetaPath), 'arquivos da nuvem são permanentes');
  assert.ok(!(await panel.locator('#cloud-list').textContent()).includes('apaga em'));
  log('apagar remove da nuvem; arquivos com mais de 24 h continuam (permanentes)');

  // Qualquer tipo de arquivo: foto do celular chega ao painel e baixa igual
  const png = await readFile(join(ROOT, 'icons/icon-192.png'));
  await cap.setInputFiles('#cloud-file', { name: 'foto do pivô.png', mimeType: 'image/png', buffer: png });
  await cap.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('foto do pivô.png') && !document.querySelector('#cloud-list').textContent.includes('Na fila'), null, { timeout: 20000 });
  const pngPath = dataRepoFiles().find((k) => k.endsWith('.png'));
  assert.ok(pngPath && repos['arcsxd/pivot-scout-data'].files.get(pngPath).bytes.equals(png));
  assert.equal(await cap.locator('#cloud-list .file-item', { hasText: 'foto do pivô.png' }).locator('button[data-act=view]').count(), 0, 'sem "ver no mapa" para foto');
  await panel.click('#refresh');
  await panel.click('#cloud-btn');
  await panel.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('foto do pivô.png'), null, { timeout: 15000 });
  const [pngDl] = await Promise.all([panel.waitForEvent('download'), panel.locator('#cloud-list .file-item', { hasText: 'foto do pivô.png' }).locator('button[data-act=download]').click()]);
  assert.equal(pngDl.suggestedFilename(), 'foto do pivô.png');
  assert.ok((await readFile(await pngDl.path())).equals(png));
  await panel.waitForTimeout(500);
  await panel.screenshot({ path: join(SHOTS, '24-painel-nuvem-qualquer.png') });
  await panel.click('#cloud-x');
  log('nuvem aceita qualquer arquivo: foto enviada pelo celular baixa igual no PC (sem botão de mapa)');

  // ---------- Admin: quem está online ----------
  const presenceFiles = () => [...(repos['arcsxd/pivot-scout-data'].branches.presence?.keys() || [])].filter((k) => k.startsWith('presence/'));
  assert.ok(presenceFiles().length >= 2, 'celular e painel mandam sinal de vida: ' + presenceFiles());
  const admin2 = await desk.newPage();
  admin2.on('pageerror', (e) => console.error('pageerror(admin2):', e));
  await admin2.goto(BASE + 'admin.html');
  await admin2.fill('#pw', ADMIN_PW);
  await admin2.click('#login-form button');
  await admin2.waitForFunction(() => document.querySelectorAll('#presence li[class^="presence-"]').length >= 2, null, { timeout: 20000 });
  const phoneRow = admin2.locator('#presence li', { hasText: 'João' });
  assert.match(await phoneRow.textContent(), /Online/);
  assert.match(await phoneRow.textContent(), /App de captura/);
  assert.match(await phoneRow.textContent(), /Equipe Pelican/);
  assert.match(await phoneRow.textContent(), /GPS ±3\.0 m/);
  assert.match(await admin2.locator('#presence li', { hasText: 'Painel do PC' }).first().textContent(), /Online/);
  assert.match(await admin2.textContent('#presence-summary'), /[1-9]\d* online/);
  await admin2.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(repos['arcsxd/pivot-scout-data'].compactions >= 1, 'branch de presença compactada');
  assert.ok([...repos['arcsxd/pivot-scout-data'].branches.presence.keys()].every((k) => k.startsWith('presence/')));
  await admin2.click('.tab[data-tab=equipes]');
  await admin2.waitForTimeout(900);
  await admin2.screenshot({ path: join(SHOTS, '9-admin-online.png') });

  // Celular sai do app: aparece "Em segundo plano"
  await cap.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await new Promise((r) => setTimeout(r, 800));
  await admin2.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await admin2.reload();
  await admin2.fill('#pw', ADMIN_PW);
  await admin2.click('#login-form button');
  await admin2.waitForFunction(() => /Em segundo plano/.test(document.querySelector('#presence').textContent), null, { timeout: 20000 });
  log('admin vê quem está online (João no celular, painel no PC) e quem saiu do app');

  // ---------- Admin novo: abas ----------
  const dataLog = repos['arcsxd/pivot-scout-data'].log;
  const captures = dataLog.filter((c) => c.message.startsWith('Ponto: ')).length;
  assert.ok(captures >= 4, 'capturas registradas no histórico: ' + captures);
  assert.ok(dataLog.some((c) => /^Ponto: Pivot 14 — João · Equipe Pelican \[/.test(c.message)), 'mensagem com quem capturou');
  // Visão geral
  await admin2.goto(BASE + 'admin.html?v=2#geral');
  await admin2.fill('#pw', ADMIN_PW);
  await admin2.click('#login-form button');
  await admin2.waitForFunction((n) => document.querySelector('#kpi-today').textContent === String(n), captures, { timeout: 20000 });
  assert.equal(await admin2.textContent('#kpi-week'), String(captures));
  await admin2.waitForSelector('#live-map .dev-pin');
  assert.match(await admin2.textContent('#rank'), /João · Equipe Pelican/);
  assert.match(await admin2.textContent('#health'), /Token de dados/);
  assert.match(await admin2.textContent('#health'), /Limite da API|Limpeza automática/);
  await admin2.screenshot({ path: join(SHOTS, '18-admin-visao-geral.png') });
  log(`admin: visão geral com ${captures} pontos hoje, mapa ao vivo, ranking e saúde`);

  // Equipes: WhatsApp
  await admin2.click('.tab[data-tab=equipes]');
  const wa = await admin2.locator('#teams .wa-btn').first().getAttribute('href');
  const waText = decodeURIComponent(wa.split('text=')[1]);
  assert.ok(wa.startsWith('https://wa.me/?text='));
  assert.ok(waText.includes(`?code=${code}`) && waText.includes(`*${code}*`), waText);
  await admin2.waitForTimeout(900);
  await admin2.screenshot({ path: join(SHOTS, '19-admin-equipes.png') });
  log('admin: link do WhatsApp com o link do app e o código');

  // Celular abre o link com o código já preenchido
  const fresh = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block' });
  await wire(fresh);
  const linkPage = await fresh.newPage();
  await linkPage.goto(BASE + `index.html?code=${encodeURIComponent(code)}`);
  await linkPage.waitForSelector('#login:not([hidden])');
  assert.equal(await linkPage.inputValue('#code'), code);
  await fresh.close();
  log('celular: link do WhatsApp abre o app com o código já preenchido');

  // ---------- Fazenda por equipe ----------
  await admin2.click('.tab[data-tab=equipes]');
  await admin2.fill('#team-label', 'Equipe Norte');
  await admin2.click('#new-team button');
  await admin2.waitForSelector('#new-code:not([hidden])', { timeout: 20000 });
  const codeNorte = (await admin2.textContent('#new-code-value')).trim();
  const norteId = JSON.parse(textOf('arcsxd/pivot-scout', 'teams.json')).teams.find((tm) => tm.label === 'Equipe Norte').id;
  // Admin no painel: precisa escolher a equipe antes de importar
  await panel2.reload();
  await panel2.waitForSelector('#app:not([hidden])');
  await panel2.click('#farms-btn');
  await panel2.waitForFunction(() => [...document.querySelectorAll('#farm-team option')].some((o) => o.textContent === 'Equipe Norte'), null, { timeout: 15000 });
  await panel2.setInputFiles('#farm-file', join(ROOT, 'tests/fixtures/fazenda.kmz'));
  await panel2.waitForFunction(() => document.querySelector('#farm-err').textContent.includes('Escolha a equipe'));
  await panel2.selectOption('#farm-team', norteId);
  panel2.once('dialog', (d) => d.accept('Fazenda Norte'));
  await panel2.setInputFiles('#farm-file', join(ROOT, 'tests/fixtures/fazenda.kmz'));
  await panel2.waitForFunction(() => document.querySelector('#farms-count').textContent === '2', null, { timeout: 20000 });
  const norteRec = [...repos['arcsxd/pivot-scout-data'].files.keys()].filter((k) => k.startsWith('farms/')).map((k) => JSON.parse(textOf('arcsxd/pivot-scout-data', k))).find((f) => f.name === 'Fazenda Norte');
  assert.equal(norteRec.team_id, norteId);
  assert.equal(norteRec.team_label, 'Equipe Norte');
  assert.match(await panel2.locator('#farm-list li', { hasText: 'Fazenda Santa Rita' }).locator('select[data-act=team] option:checked').textContent(), /Equipe Pelican/);
  await panel2.screenshot({ path: join(SHOTS, '21-painel-fazenda-equipe.png') });
  // Painel da Equipe Pelican não vê a fazenda da Norte
  await panel.click('#refresh');
  await panel.waitForTimeout(1500);
  assert.equal(await panel.textContent('#farms-count'), '1');
  // Celular da Pelican: só um "Talhão 1" no mapa (as duas fazendas têm o mesmo desenho)
  const talhoesNoMapa = async () => {
    await cap.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await cap.waitForTimeout(1500);
    await cap.click('#mini-open');
    await cap.waitForSelector('#op-map[open]');
    await cap.waitForTimeout(300);
    const n = await cap.locator('#op-map .farm-label', { hasText: 'Talhão 1' }).count();
    await cap.click('#op-close');
    return n;
  };
  assert.equal(await talhoesNoMapa(), 1, 'celular da Pelican não vê a fazenda da Norte');
  // Admin marca a fazenda da Norte para todas as equipes: aparece para a Pelican também
  await panel2.locator('#farm-list li', { hasText: 'Fazenda Norte' }).locator('select[data-act=team]').selectOption('*');
  await panel2.waitForFunction(() => document.querySelector('#toast').textContent.includes('Todas as equipes'), null, { timeout: 15000 });
  assert.equal(JSON.parse(textOf('arcsxd/pivot-scout-data', [...repos['arcsxd/pivot-scout-data'].files.keys()].find((k) => k.startsWith('farms/') && textOf('arcsxd/pivot-scout-data', k).includes('Fazenda Norte')))).team_id, null);
  assert.equal(await talhoesNoMapa(), 2, 'fazenda para todas as equipes aparece para a Pelican');
  await panel.click('#refresh');
  await panel.waitForFunction(() => document.querySelector('#farms-count').textContent === '2', null, { timeout: 15000 });
  await panel2.click('#farm-close');
  log('fazenda por equipe: admin escolhe a equipe; cada equipe vê só as suas (e as de todas)', codeNorte);

  // ---------- Nuvem por equipe ----------
  const fileMetas = () => [...repos['arcsxd/pivot-scout-data'].files.keys()].filter((k) => k.startsWith('files/') && k.endsWith('.json')).map((k) => JSON.parse(textOf('arcsxd/pivot-scout-data', k)));
  assert.ok(fileMetas().every((m) => m.team_id === JSON.parse(textOf('arcsxd/pivot-scout', 'teams.json')).teams.find((tm) => tm.label === 'Equipe Pelican').id), 'envios da Pelican gravam a equipe');
  await panel2.click('#cloud-btn');
  await panel2.waitForFunction(() => [...document.querySelectorAll('#cloud-team option')].some((o) => o.textContent === 'Equipe Norte'));
  const pngN = await readFile(join(ROOT, 'icons/icon-192.png'));
  await panel2.setInputFiles('#cloud-file', { name: 'mapa-norte.png', mimeType: 'image/png', buffer: pngN });
  await panel2.waitForFunction(() => document.querySelector('#cloud-err').textContent.includes('Escolha a equipe'));
  await panel2.selectOption('#cloud-team', norteId);
  await panel2.setInputFiles('#cloud-file', { name: 'mapa-norte.png', mimeType: 'image/png', buffer: pngN });
  await panel2.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('mapa-norte.png'), null, { timeout: 20000 });
  const norteFile = fileMetas().find((m) => m.name === 'mapa-norte.png');
  assert.equal(norteFile.team_id, norteId);
  assert.ok(await panel2.locator('#cloud-list .file-item').count() >= 2, 'admin vê a nuvem de todas as equipes');
  await panel2.screenshot({ path: join(SHOTS, '24b-painel-nuvem-equipe.png') });
  // Painel e celular da Pelican não veem o arquivo da Norte
  await panel.click('#cloud-btn');
  await panel.waitForTimeout(1500);
  assert.equal(await panel.locator('#cloud-list .file-item', { hasText: 'mapa-norte.png' }).count(), 0, 'painel da Pelican não vê arquivo da Norte');
  assert.ok(await panel.locator('#cloud-list .file-item').count() >= 1);
  await panel.click('#cloud-x');
  await cap.click('#cloud-refresh');
  await cap.waitForTimeout(1500);
  assert.equal(await cap.locator('#cloud-list .file-item', { hasText: 'mapa-norte.png' }).count(), 0, 'celular da Pelican não vê arquivo da Norte');
  // Admin marca para todas as equipes: a Pelican passa a ver
  await panel2.locator('#cloud-list .file-item', { hasText: 'mapa-norte.png' }).locator('select[data-act=team]').selectOption('*');
  await panel2.waitForFunction(() => document.querySelector('#toast').textContent.includes('Todas as equipes'), null, { timeout: 15000 });
  assert.equal(fileMetas().find((m) => m.name === 'mapa-norte.png').team_id, null);
  await cap.click('#cloud-refresh');
  await cap.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('mapa-norte.png'), null, { timeout: 15000 });
  await panel2.locator('#cloud-list .file-item', { hasText: 'mapa-norte.png' }).locator('select[data-act=team]').selectOption(norteId);
  await panel2.waitForFunction(() => document.querySelector('#toast').textContent.includes('Equipe Norte'), null, { timeout: 15000 });
  await panel2.click('#cloud-x');
  log('nuvem por equipe: admin escolhe a equipe do arquivo; cada equipe só vê a sua nuvem');

  // ---------- Novidades da versão (uma vez por atualização) ----------
  const wnCtx = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { latitude: -15.78, longitude: -47.93, accuracy: 5 } });
  await wire(wnCtx, { whatsNew: true });
  const wn = await wnCtx.newPage();
  await wn.goto(BASE + 'index.html');
  const { CHANGELOG } = await import('../js/changelog.js');
  const vnum = (v) => Number(v.slice(1));
  const seenV = `v${vnum(APP_VERSION) - 3}`; // estava 3 versões atrás
  const expected = CHANGELOG.filter((e) => e.pt.length && vnum(e.v) > vnum(seenV)).slice(0, 3);
  await wn.evaluate((v) => localStorage.setItem('ps-seen-version', v), seenV);
  await wn.reload();
  await wn.fill('#code', codeNorte);
  await wn.fill('#operator', 'Ana');
  await wn.click('#login-form button');
  await wn.waitForSelector('#whats-new[open]');
  const wnText = await wn.textContent('#whats-new');
  let pos = 0;
  for (const e of expected) {
    const at = wnText.indexOf(e.pt[0], pos);
    assert.ok(at >= pos, `novidade da ${e.v} na ordem`);
    pos = at;
  }
  assert.doesNotMatch(await wn.textContent('#whats-new'), /admin|painel/i, 'só o que é do operador');
  assert.ok(!wnText.includes(CHANGELOG.find((e) => e.v === seenV).pt[0]), 'não repete o que já viu');
  await wn.screenshot({ path: join(SHOTS, '22-celular-novidades.png') });
  await wn.click('#wn-ok');
  assert.equal(await wn.evaluate(() => localStorage.getItem('ps-seen-version')), APP_VERSION);
  await wn.reload();
  await wn.waitForSelector('#app:not([hidden])');
  await wn.waitForTimeout(800);
  assert.equal(await wn.locator('#whats-new[open]').count(), 0, 'não aparece de novo');
  // Reler: link "Novidades" no rodapé abre o histórico completo
  await wn.click('#whats-new-btn');
  await wn.waitForSelector('#whats-new[open]');
  const hist = await wn.textContent('#whats-new');
  assert.match(hist, /Novidades do app/);
  for (const v of ['v19', 'v20', 'v21', 'v22', APP_VERSION]) assert.ok(hist.includes(v), `histórico com ${v}`);
  await wn.locator('#whats-new .wn-body').evaluate((el) => (el.scrollTop = 0));
  await wn.screenshot({ path: join(SHOTS, '23-celular-historico-novidades.png') });
  await wn.click('#wn-ok');
  await wn.waitForFunction(() => !document.querySelector('#whats-new').open);
  log('rodapé: "Novidades" reabre o histórico de alterações');
  // Equipe Norte: vê a fazenda que agora é de todas, mas não a da Pelican
  await wn.click('#mini-open');
  await wn.waitForSelector('#op-map[open]');
  await wn.waitForFunction(() => document.querySelectorAll('#op-map .farm-label').length > 0, null, { timeout: 15000 });
  assert.equal(await wn.locator('#op-map .farm-label', { hasText: 'Talhão 1' }).count(), 1, 'Norte não vê a fazenda da Pelican');
  // Celular da Norte: vê o arquivo da Norte e não os da Pelican
  await wn.waitForFunction(() => document.querySelector('#cloud-list').textContent.includes('mapa-norte.png'), null, { timeout: 15000 });
  assert.equal(await wn.locator('#cloud-list .file-item').count(), 1, 'nuvem da Norte só com o arquivo dela');
  // Painel do PC não mostra as novidades (são só do app do celular)
  const wnPanel = await wnCtx.newPage();
  await wnPanel.goto(BASE + 'painel.html');
  await wnPanel.evaluate(() => localStorage.setItem('ps-seen-version', 'v20'));
  await wnPanel.reload();
  await wnPanel.fill('#code', codeNorte);
  await wnPanel.click('#login-form button');
  await wnPanel.waitForSelector('#app:not([hidden])');
  await wnPanel.waitForTimeout(800);
  assert.equal(await wnPanel.locator('#whats-new').count(), 0, 'painel sem janela de novidades');
  await wnCtx.close();
  log('novidades da versão aparecem uma vez depois de atualizar, só com o que a pessoa não viu');

  // Atividade
  await admin2.click('.tab[data-tab=atividade]');
  await admin2.waitForFunction(() => document.querySelector('#activity').textContent.includes('capturou o ponto'), null, { timeout: 15000 });
  assert.match(await admin2.textContent('#activity'), /João · Equipe Pelican/);
  assert.match(await admin2.textContent('#activity'), /enviou para a nuvem/);
  await admin2.screenshot({ path: join(SHOTS, '20-admin-atividade.png') });
  log('admin: histórico de atividade com quem fez cada ação');

  // Relatórios (inclui pontos já apagados)
  await admin2.click('.tab[data-tab=relatorios]');
  await admin2.click('#rep-go');
  await admin2.waitForSelector('#rep-out:not([hidden])', { timeout: 20000 });
  const repText = await admin2.textContent('#rep-rows');
  assert.ok(repText.includes('Pivot 13') && repText.includes('Pivot 12'), 'relatório traz também pontos já apagados');
  const [csvDl] = await Promise.all([admin2.waitForEvent('download'), admin2.click('#rep-csv')]);
  const csv = await readFile(await csvDl.path(), 'utf8');
  assert.ok(csv.startsWith('\ufeffPivot;Latitude;Longitude'));
  assert.ok(csv.includes('Pivot 14;') && csv.includes('Equipe Pelican;João'));
  await admin2.screenshot({ path: join(SHOTS, '21-admin-relatorio.png') });
  log(`admin: relatório com ${csv.trim().split('\n').length - 1} pontos (planilha), incluindo apagados`);

  // Configurações: regras e aviso → celular
  await admin2.click('.tab[data-tab=config]');
  await admin2.fill('#rule-good', '2');
  await admin2.fill('#rule-ok', '4');
  await admin2.click('#rules-form button[type=submit]');
  await admin2.waitForFunction(() => document.querySelector('#toast').textContent.includes('Regras salvas'));
  const stFile = () => JSON.parse(textOf('arcsxd/pivot-scout-data', 'control/settings.json'));
  assert.equal(stFile().acc_good, 2);
  await admin2.fill('#ann-text', 'Hoje priorizar a Fazenda Santa Rita.');
  await admin2.selectOption('#ann-level', 'warn');
  await admin2.click('#ann-form button[type=submit]');
  await admin2.waitForFunction(() => document.querySelector('#toast').textContent.includes('Aviso publicado'));
  assert.equal(stFile().announcement.text, 'Hoje priorizar a Fazenda Santa Rita.');
  await admin2.screenshot({ path: join(SHOTS, '22-admin-config.png') });
  await cap.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await cap.waitForFunction(() => !document.querySelector('#announce').hidden, null, { timeout: 15000 });
  assert.equal(await cap.textContent('#announce-text'), 'Hoje priorizar a Fazenda Santa Rita.');
  await cap.waitForFunction(() => document.querySelector('#acc').className === 'gauge ok', null, { timeout: 15000 }); // ±3 m vira "razoável" com as regras 2/4 m
  await cap.evaluate(() => window.scrollTo(0, 0));
  await cap.screenshot({ path: join(SHOTS, '23-celular-aviso.png') });
  log('admin: regras e aviso chegam ao celular (aviso no topo, faixas de precisão novas)');

  // Desconectar o celular
  await admin2.click('.tab[data-tab=equipes]');
  admin2.once('dialog', (d) => d.accept());
  await admin2.locator('#presence li', { hasText: 'João' }).locator('button[data-act=kick]').click();
  await admin2.waitForFunction(() => document.querySelector('#toast').textContent.includes('Aparelho desconectado'));
  assert.equal(Object.keys(stFile().kicked).length, 1);
  await cap.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await cap.waitForFunction(() => !document.querySelector('#login').hidden, null, { timeout: 15000 });
  assert.match(await cap.textContent('#login-err'), /desconectado pelo administrador/);
  log('admin: desconectar tira o celular do app');

  // ---------- 5. Offline com service worker ----------
  const sw = await browser.newContext({ ...devices['Pixel 7'] });
  await wire(sw);
  const swPage = await sw.newPage();
  await swPage.goto(BASE + 'index.html');
  await swPage.evaluate(() => navigator.serviceWorker.ready);
  await swPage.waitForTimeout(500);
  await sw.setOffline(true);
  await swPage.reload();
  await swPage.waitForSelector('#login:not([hidden])');
  log('app abre sem internet (service worker)');

  // Satélite sem internet: o service worker entrega as imagens baixadas
  const tileUrlOf = (z, lat, lng) => {
    const x = Math.floor(((lng + 180) / 360) * 2 ** z);
    const r = (lat * Math.PI) / 180;
    const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
    return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
  };
  const saved = tileUrlOf(16, -15.779, -47.93);
  const missing = tileUrlOf(16, -10, -40);
  await swPage.evaluate(async ([u, b64]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await (await caches.open('ps-tiles')).put(u, new Response(bytes, { headers: { 'content-type': 'image/png' } }));
  }, [saved, TILE_PNG.toString('base64')]);
  const offlineTiles = await swPage.evaluate(async ([a, b]) => {
    const load = (u) => new Promise((res) => { const img = new Image(); img.onload = () => res(true); img.onerror = () => res(false); img.src = u; });
    return [await load(a), await load(b)];
  }, [saved, missing]);
  assert.deepEqual(offlineTiles, [true, false], 'imagem salva abre sem internet; a não salva não');
  log('sem internet o satélite abre com as imagens do mapa offline (service worker)');

  console.log('\nTODOS OS TESTES PASSARAM. Screenshots em', SHOTS);
} finally {
  await browser.close();
  server.close();
}
