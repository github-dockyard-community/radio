import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanHtmlToParagraphs, fetchChangelogArticles, fetchAndSaveChangelog, mergeChangelogArticles } from './fetch-changelog.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionFile = path.join(root, '.github', 'extensions', 'changelog-reader', 'extension.mjs');
const appFile = path.join(path.dirname(extensionFile), 'static', 'app.js');
const month = new Date().toISOString().slice(0, 7);
const original = {
  id: 'test-update', title: 'Test update', titleJa: '', date: `${month}-10`,
  translated: false, category: 'Actions',
  blocks: [{ id: 'b_0', tag: 'p', en: '<p>Test content</p>', enText: 'Test content', ja: '' }]
};
const item = `<item><title>Test update</title><link>https://blog.github.com/changelog/test-update/</link>
<pubDate>${new Date().toUTCString()}</pubDate>
<content:encoded><![CDATA[<p>Test content</p>]]></content:encoded></item>`;
const feed = (items = item) => `<?xml version="1.0"?><rss version="2.0"><channel>${items}</channel></rss>`;
const response = body => new Response(body, { headers: { 'Content-Type': 'application/rss+xml' } });
const tick = () => new Promise(setImmediate);
const silentConsole = { log() {}, info() {}, error() {}, warn() {} };
const put = (directory, name, data) => fs.writeFileSync(path.join(directory, name), JSON.stringify(data));

// Run the actual extension, substituting only its SDK, network, and repository data paths.
async function harness(t, { fetchFeed = () => response(feed()), articles = [original], overrides = {}, send } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-api-'));
  put(directory, 'changelog-storage.json', { version: 1, format: 'monthly' });
  const grouped = Map.groupBy(articles, value => value.date.slice(0, 7));
  for (const [ym, rows] of grouped) put(directory, `${ym}.json`, rows);
  const sourceData = path.join(root, 'data');
  const sourceTasks = path.join(path.dirname(extensionFile), '.tasks');
  const mapPath = value => {
    if (typeof value !== 'string') return value;
    for (const [from, to] of [[sourceData, directory], [sourceTasks, path.join(directory, 'tasks')]]) {
      if (value === from || value.startsWith(`${from}${path.sep}`)) return path.join(to, path.relative(from, value));
    }
    return value;
  };
  const mappedFs = { ...fs, promises: { ...fs.promises, readFile: (file, ...args) => fs.promises.readFile(mapPath(file), ...args) } };
  for (const name of ['existsSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'unlinkSync', 'rmdirSync',
    'openSync', 'realpathSync', 'statSync', 'accessSync', 'readdirSync']) {
    mappedFs[name] = (file, ...args) => fs[name](mapPath(file), ...args);
  }
  mappedFs.renameSync = (from, to) => fs.renameSync(mapPath(from), mapPath(to));
  Object.assign(mappedFs, overrides);
  let registration, server;
  const sent = [], timers = new Map(), modules = new Map();
  const context = vm.createContext({
    URL, Buffer, structuredClone, setImmediate, console: silentConsole,
    setTimeout(callback, delay, ...args) {
      const timer = setTimeout(callback, delay, ...args);
      if (delay === 300000) timers.set(timer, callback);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); clearTimeout(timer); },
    process: { ...process, env: { ...process.env, COPILOT_HOME: path.join(directory, '.copilot') } },
    fetch: url => fetchFeed(url)
  });
  const sdk = {
    createCanvas: value => value,
    joinSession: async value => {
      registration = value;
      return { setModel: async () => {}, send: async value => { sent.push(value); await send?.(value); } };
    }
  };
  async function load(specifier, referencing) {
    const id = specifier.startsWith('.') ? new URL(specifier, referencing.identifier).href : specifier;
    if (modules.has(id)) return modules.get(id);
    let module;
    if (id.startsWith('file:')) {
      module = new vm.SourceTextModule(fs.readFileSync(fileURLToPath(id), 'utf8'), {
        context, identifier: id, initializeImportMeta(meta) { meta.url = id; }
      });
      modules.set(id, module);
      await module.link(load);
    } else {
      const exports = id === '@github/copilot-sdk/extension' ? sdk : id === 'node:fs'
        ? { ...mappedFs, default: mappedFs } : await import(id);
      module = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      }, { context, identifier: id });
      modules.set(id, module);
    }
    return module;
  }
  const extension = await load(pathToFileURL(extensionFile).href);
  await extension.evaluate();
  const { url } = await registration.canvases[0].open({ instanceId: 'test' });
  const html = await (await fetch(url)).text();
  server = { url, token: html.match(/name="csrf-token" content="([^"]+)"/)[1] };
  const h = {
    directory, sent, html, url,
    async get(endpoint) { return fetch(`${url}${endpoint}`); },
    async state() { return (await this.get('api/storage')).json(); },
    async post(endpoint, body = {}, bind = true) {
      const state = bind ? await this.state() : {};
      return fetch(`${url}${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': server.token },
        body: JSON.stringify({ storageGeneration: state.storageGeneration, dataRevision: state.dataRevision, ...body })
      });
    },
    async job(initial) {
      let value = await initial.json();
      for (let count = 0; count < 2000 && value.status === 'running'; count++) {
        await tick();
        value = await (await this.get(`api/storage/jobs/${value.id}`)).json();
      }
      assert.equal(value.status, 'completed', value.error);
      return value.result;
    },
    async detail(id = original.id) { return (await (await this.get(`api/articles/${id}`)).json()).article; },
    requestId(index = sent.length - 1) { return sent[index].prompt.match(/requestId="([^"]+)"/)[1]; },
    save(requestId = this.requestId(), args = {}) {
      return registration.tools[0].handler({
        requestId, articleId: original.id, titleJa: 'Translated title',
        blocks: [{ id: 'b_0', ja: 'Translated content' }], ...args
      });
    },
    async expire() {
      for (const [timer, callback] of timers) { clearTimeout(timer); timers.delete(timer); callback(); }
      await tick();
    }
  };
  t.after(async () => {
    await h.post('api/queue/clear');
    for (const timer of timers.keys()) clearTimeout(timer);
    await registration.canvases[0].onClose({ instanceId: 'test' });
    fs.rmSync(directory, { recursive: true, force: true });
  });
  for (let count = 0; count < 2000; count++) {
    if (!(await h.state()).progress) break;
    await tick();
  }
  return h;
}

for (const [name, respond, expected] of [
  ['HTTP 404', () => new Response('Not found', { status: 404 }), /HTTP 404/],
  ['HTTP 503', () => new Response('<html>Unavailable</html>', { status: 503 }), /HTTP 503/],
  ['HTML', () => new Response('<html>Login</html>', { headers: { 'Content-Type': 'text/html' } }), /RSS XML/],
  ['text', () => new Response('Not RSS'), /RSS XML/],
  ['JSON', () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }), /RSS XML/],
  ['non-RSS XML', () => response('<error>blocked</error>'), /RSS XML/],
  ['empty RSS', () => response(feed('')), /記事がありません/],
  ['truncated XML', () => response(feed(item.replace('</item>', ''))), /記事XMLが不正/],
  ['invalid date', () => response(feed(item.replace(/<pubDate>.*?<\/pubDate>/, '<pubDate>invalid</pubDate>'))), /有効な日付/],
  ['missing body', () => response(feed(item.replace(/<content:encoded>[\s\S]*?<\/content:encoded>/, ''))), /記事本文/],
  ['network error', () => { throw new Error('offline'); }, /offline/],
  ['body read error', () => ({ ok: true, status: 200, text: async () => { throw new Error('disconnected'); } }), /disconnected/]
]) {
  test(`RSS ${name} surfaces its cause`, async t => {
    t.mock.method(globalThis, 'fetch', respond);
    await assert.rejects(fetchChangelogArticles(), expected);
  });
}

test('RSS parser deduplicates overlapping pages and accepts later 404 only as terminator', async t => {
  let calls = 0;
  const urls = [];
  t.mock.method(globalThis, 'fetch', url => {
    urls.push(String(url));
    return ++calls <= 2 ? response(feed()) : new Response('', { status: 404 });
  });
  const articles = await fetchChangelogArticles();
  assert.equal(articles.length, 1);
  assert.equal(calls, 3);
  assert.deepEqual(urls, [
    'https://blog.github.com/changelog/feed/?paged=1',
    'https://blog.github.com/changelog/feed/?paged=2',
    'https://blog.github.com/changelog/feed/?paged=3'
  ]);
  assert.equal(articles[0].link, 'https://blog.github.com/changelog/test-update/');
});

test('changed original invalidates only the matching block translation and preserves history', () => {
  const translated = { ...original, translated: true, titleJa: 'Translated', blocks: [{ ...original.blocks[0], ja: 'Existing' }] };
  const archived = { ...translated, id: 'archived', date: '2000-01-01' };
  const changed = { ...original, blocks: [{ ...original.blocks[0], enText: 'Changed' }] };
  const merged = mergeChangelogArticles([translated, archived], [changed]);
  assert.equal(merged.find(value => value.id === original.id).translated, false);
  assert.equal(merged.find(value => value.id === original.id).blocks[0].ja, '');
  assert.equal(merged.find(value => value.id === 'archived').blocks[0].ja, 'Existing');
});

test('RSS text decodes HTML entities and keeps translations when entity encoding changes', () => {
  const [parsed] = cleanHtmlToParagraphs('<p>We&rsquo;re ready &mdash; today &#x2019; &rarr; fa&ccedil;ade</p>');
  assert.equal(parsed.enText, 'We’re ready — today ’ → façade');

  const existing = {
    ...original,
    title: 'OpenAI&#8217;s API &amp; tools',
    translated: true,
    titleJa: '翻訳済み',
    blocks: [{ ...original.blocks[0], enText: 'We&rsquo;re ready &mdash; today &rarr; fa&ccedil;ade', ja: '翻訳文' }]
  };
  const refreshed = {
    ...original,
    title: 'OpenAI’s API & tools',
    blocks: [{ ...original.blocks[0], enText: 'We’re ready — today → façade' }]
  };
  const [merged] = mergeChangelogArticles([existing], [refreshed]);
  assert.equal(merged.titleJa, '翻訳済み');
  assert.equal(merged.blocks[0].ja, '翻訳文');
  assert.equal(merged.translated, true);
});

test('inserted block keeps translations of unchanged blocks that shifted position', () => {
  const block = (i, text, ja = '') => ({ ...original.blocks[0], id: `b_${i}`, en: text, enText: text, ja });
  const existing = { ...original, translated: true, titleJa: 'T', blocks: [block(0, 'A', 'a'), block(1, 'B', 'b')] };
  const refreshed = { ...original, titleJa: '', blocks: [block(0, 'A'), block(1, 'NEW'), block(2, 'B')] };
  const [merged] = mergeChangelogArticles([existing], [refreshed]);
  assert.deepEqual(merged.blocks.map(value => value.ja), ['a', '', 'b']);
  assert.equal(merged.translated, false);
});

test('duplicate block text retains translations by occurrence order', () => {
  const block = (i, ja = '') => ({ ...original.blocks[0], id: `b_${i}`, enText: 'Repeated text', ja });
  const existing = { ...original, blocks: [block(0), block(1, 'Second translation')] };
  const refreshed = { ...original, blocks: [block(0), block(1)] };
  const [merged] = mergeChangelogArticles([existing], [refreshed]);
  assert.deepEqual(merged.blocks.map(value => value.ja), ['', 'Second translation']);
});

test('CLI writes monthly data in the explicit directory and leaves global settings alone', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-cli-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', () => response(feed()));
  const state = await fetchAndSaveChangelog({ dataDirectory: directory, maxPages: 1 });
  assert.equal(state.summary.articleCount, 1);
  assert.equal(fs.existsSync(path.join(directory, `${month}.json`)), true);
  assert.equal(fs.existsSync(path.join(directory, '.changelog-cache', 'cli-settings-unused.json')), false);
});

test('API state and summary pages never contain bodies, detail is separate, GET never fetches RSS', async t => {
  let fetched = 0;
  const h = await harness(t, { fetchFeed: () => { fetched++; throw new Error('No implicit RSS'); } });
  const state = await h.state();
  assert.equal(state.apiVersion, 3);
  assert.equal(Object.hasOwn(state, 'articles'), false);
  const page = await (await h.get('api/articles?period=all-time')).json();
  assert.equal(page.articles.length, 1);
  assert.equal(Object.hasOwn(page.articles[0], 'blocks'), false);
  assert.equal((await h.detail()).blocks.length, 1);
  assert.equal(fetched, 0);
});

test('refresh enforces CSRF, validates version, and unknown routes are explicit errors', async t => {
  const h = await harness(t);
  assert.equal((await fetch(`${h.url}api/articles/refresh`, { method: 'POST' })).status, 403);
  const refreshed = await h.post('api/articles/refresh');
  assert.equal(refreshed.status, 200);
  const result = await refreshed.json();
  assert.equal(result.apiVersion, 3);
  assert.equal(Array.isArray(result.months), true);
  assert.equal(Object.hasOwn(result, 'articles'), false);
  assert.equal((await h.get('api/unknown')).status, 404);
});

test('second-page RSS errors and external edits preserve stored files', async t => {
  let calls = 0;
  const h = await harness(t, { fetchFeed: () => ++calls === 1 ? response(feed()) : new Response('', { status: 500 }) });
  const file = path.join(h.directory, `${month}.json`);
  const before = fs.readFileSync(file, 'utf8');
  const result = await h.post('api/articles/refresh');
  assert.equal(result.status, 502);
  assert.match((await result.json()).error, /2.*HTTP 500/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('external changes made during RSS fetching are rejected without overwriting them', async t => {
  let directory, calls = 0;
  const h = await harness(t, { fetchFeed: () => {
    if (++calls > 1) return new Response('', { status: 404 });
    fs.appendFileSync(path.join(directory, `${month}.json`), '\n');
    return response(feed());
  } });
  directory = h.directory;
  const result = await h.post('api/articles/refresh');
  assert.equal(result.status, 409);
  assert.match((await result.json()).error, /外部で更新/);
  assert.equal(fs.readFileSync(path.join(directory, `${month}.json`), 'utf8').endsWith('\n'), true);
});

test('batch preview counts the entire period, fixes ordering, and blocks switching while paused', async t => {
  const articles = Array.from({ length: 60 }, (_, index) => ({ ...original, id: `id-${String(index).padStart(2, '0')}` }));
  const h = await harness(t, { articles });
  const page = await (await h.get('api/articles?period=all-time')).json();
  assert.equal(page.articles.length, 50);
  await h.post('api/queue/pause');
  const preview = await (await h.post('api/queue/preview-batch', { period: 'all-time', order: 'oldest' })).json();
  assert.equal(preview.count, 60);
  const queued = await (await h.post('api/queue/enqueue-batch', { token: preview.token })).json();
  assert.equal(queued.status.queueLength, 60);
  assert.equal(queued.status.queue[0].articleId, 'id-59');
  const target = path.join(h.directory, 'target');
  fs.mkdirSync(target);
  assert.equal((await h.post('api/storage/preview', { dataDirectory: target })).status, 409);
  assert.equal((await h.post('api/storage/reload')).status, 409);
});

test('canceled and timed-out results are rejected, even after re-requesting the same article', async t => {
  const h = await harness(t);
  await h.post(`api/articles/${original.id}/request-translate`);
  const old = h.requestId();
  await h.post('api/queue/clear');
  await h.post(`api/articles/${original.id}/request-translate`);
  const next = h.requestId();
  assert.notEqual(old, next);
  assert.equal((await h.save(old)).resultType, 'failure');
  await h.expire();
  assert.equal((await h.save(next)).resultType, 'failure');
  await h.post(`api/articles/${original.id}/request-translate`);
  assert.match(await h.save(), /Successfully/);
  await tick();
  assert.equal((await h.detail()).translated, true);
  assert.equal((await (await h.get('api/queue/status')).json()).completedCount, 1);
});

test('manual requests queue other articles without interrupting or duplicating existing tasks', async t => {
  const articles = [original, ...['normal', 'B', 'C'].map(id => ({ ...original, id }))];
  const h = await harness(t, { articles });
  await h.post(`api/articles/${original.id}/request-translate`);
  const requestId = h.requestId();
  await h.post('api/queue/pause');
  const preview = await (await h.post('api/queue/preview-batch', { period: 'all-time', order: 'oldest' })).json();
  await h.post('api/queue/enqueue-batch', { token: preview.token });
  const before = await (await h.get('api/queue/status')).json();
  for (const id of [original.id, 'normal', 'B']) await h.post(`api/articles/${id}/request-translate`);
  const after = await (await h.get('api/queue/status')).json();
  assert.deepEqual(after.queue, before.queue);
  assert.equal(after.totalSubmitted, before.totalSubmitted);
  assert.equal(after.currentTask.requestId, requestId);
  assert.equal(h.sent.length, 1);
});

test('new high priority articles run after the current task and ahead of normal tasks', async t => {
  const normalMonth = month === '2020-01' ? '2019-01' : '2020-01';
  const h = await harness(t, { articles: [
    original, { ...original, id: 'normal', date: `${normalMonth}-10` },
    { ...original, id: 'B' }, { ...original, id: 'C' }
  ] });
  await h.post(`api/articles/${original.id}/request-translate`);
  const firstRequest = h.requestId();
  const preview = await (await h.post('api/queue/preview-batch', { period: `month:${normalMonth}`, order: 'oldest' })).json();
  await h.post('api/queue/enqueue-batch', { token: preview.token });
  await h.post('api/articles/B/request-translate');
  await h.post('api/articles/C/request-translate');
  await h.post('api/articles/B/request-translate');
  const queued = await (await h.get('api/queue/status')).json();
  assert.equal(queued.currentTask.requestId, firstRequest);
  assert.deepEqual(queued.queuedArticleIds, ['C', 'B', 'normal']);
  assert.equal(queued.totalSubmitted, 4);
  assert.equal(h.sent.length, 1);
  await h.save(firstRequest);
  await tick();
  const next = await (await h.get('api/queue/status')).json();
  assert.equal(next.currentTask.articleId, 'C');
  assert.deepEqual(next.queuedArticleIds, ['B', 'normal']);
  await h.save(h.requestId(), { articleId: 'C' });
  await tick();
  assert.equal((await (await h.get('api/queue/status')).json()).currentTask.articleId, 'B');
  await h.save(h.requestId(), { articleId: 'B' });
  await tick();
  assert.equal((await (await h.get('api/queue/status')).json()).currentTask.articleId, 'normal');
});

test('queue status includes IDs beyond the twenty task preview and duplicates preserve their order', async t => {
  const articles = Array.from({ length: 25 }, (_, index) => ({ ...original, id: `id-${index}` }));
  const h = await harness(t, { articles });
  await h.post('api/queue/pause');
  const preview = await (await h.post('api/queue/preview-batch', { period: 'all-time', order: 'oldest' })).json();
  await h.post('api/queue/enqueue-batch', { token: preview.token });
  const before = await (await h.get('api/queue/status')).json();
  assert.equal(before.queue.length, 20);
  assert.equal(before.queuedArticleIds.length, 25);
  await h.post(`api/articles/${before.queuedArticleIds[24]}/request-translate`);
  const after = await (await h.get('api/queue/status')).json();
  assert.deepEqual(after.queuedArticleIds, before.queuedArticleIds);
  assert.equal(after.totalSubmitted, 25);
});

test('translation completion requires full valid blocks and durable write', async t => {
  let fail = false;
  const h = await harness(t, { overrides: {
    renameSync(from, to) {
      if (fail && to.endsWith(`${month}.json`)) throw new Error('write denied');
      fs.renameSync(from, to);
    }
  } });
  await h.post(`api/articles/${original.id}/request-translate`);
  assert.equal((await h.save(undefined, { blocks: [] })).resultType, 'failure');
  fail = true;
  assert.equal((await h.save()).resultType, 'failure');
  assert.equal((await h.detail()).translated, false);
  assert.equal((await (await h.get('api/queue/status')).json()).completedCount, 0);
  fail = false;
  assert.match(await h.save(), /Successfully/);
});

test('send failure surfaces in queue status without saving a translation', async t => {
  const h = await harness(t, { send: () => { throw new Error('disconnected'); } });
  await h.post(`api/articles/${original.id}/request-translate`);
  await tick();
  const status = await (await h.get('api/queue/status')).json();
  assert.equal(status.failedCount, 1);
  assert.match(status.lastError, /disconnected/);
  assert.equal((await h.detail()).translated, false);
});

test('RSS pins the connection while preserving a legitimate translation completed during fetch', async t => {
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const began = new Promise(resolve => { started = resolve; });
  let calls = 0;
  const h = await harness(t, { fetchFeed: async () => {
    if (++calls > 1) return new Response('', { status: 404 });
    started();
    await pending;
    return response(feed());
  } });
  const target = path.join(h.directory, 'target');
  fs.mkdirSync(target);
  const preview = await h.job(await h.post('api/storage/preview', { dataDirectory: target }));
  await h.post(`api/articles/${original.id}/request-translate`);
  const refreshing = h.post('api/articles/refresh');
  await began;
  assert.equal((await h.post('api/storage/switch', { token: preview.token, choice: 'overwrite' })).status, 409);
  assert.match(await h.save(), /Successfully/);
  release();
  assert.equal((await refreshing).status, 200);
  assert.equal((await h.detail()).blocks[0].ja, 'Translated content');
});

test('switch replaces UI context immediately and rejects old-generation mutations', async t => {
  const h = await harness(t);
  const before = await h.state();
  const target = path.join(h.directory, 'target');
  fs.mkdirSync(target);
  const preview = await h.job(await h.post('api/storage/preview', { dataDirectory: target }));
  const switched = await h.post('api/storage/switch', { token: preview.token, choice: 'use-destination' });
  const state = await switched.json();
  assert.equal(state.summary.articleCount, 0);
  assert.notEqual(state.storageGeneration, before.storageGeneration);
  for (const endpoint of ['api/articles/refresh', 'api/queue/enqueue-batch', `api/articles/${original.id}/request-translate`, 'api/settings', 'api/search/cancel']) {
    assert.equal((await h.post(endpoint, before, false)).status, 409);
  }
  assert.equal(fs.existsSync(path.join(target, 'changelog-storage.json')), false);
});

function uiHarness(fetchImpl = async () => { throw new Error('Unexpected request'); }) {
  const elements = new Map(), drawn = [], alerts = [], windowListeners = new Map();
  const node = () => ({
    value: '', hidden: false, disabled: false, textContent: '', innerHTML: '', style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, appendChild() {}, querySelectorAll: () => [], querySelector: () => node(),
    scrollIntoView() {}, focus() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}
  });
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); },
    querySelector: selector => selector === 'meta[name="csrf-token"]' ? { getAttribute: () => 'token' } : node(),
    querySelectorAll: () => [], createElement: node, addEventListener() {}, documentElement: node(), body: node()
  };
  const context = vm.createContext({
    document, URLSearchParams, console: silentConsole, setTimeout, clearTimeout, fetch: fetchImpl,
    localStorage: { getItem() { return null; }, setItem() {} },
    window: { matchMedia: () => ({ matches: false }), addEventListener(name, handler) { windowListeners.set(name, handler); } },
    drawn, alert(message) { alerts.push(message); }, confirm: () => true
  });
  vm.runInContext(fs.readFileSync(appFile, 'utf8').split('// Init')[0], context);
  vm.runInContext('globalThis.actualRenderArticle = renderArticle; renderArticle = article => drawn.push(article);', context);
  elements.get('period-selector').value = 'all-time';
  elements.get('category-filter').value = 'all';
  elements.get('status-filter').value = 'all';
  return { context, elements, drawn, alerts, windowListeners };
}
const uiState = (extra = {}) => ({
  apiVersion: 3, storageGeneration: 'gen', sequence: 0, dataRevision: 'rev', dataDirectory: 'C:\\data',
  useAutoEfficiency: true, months: [], format: 'monthly', progress: null,
  summary: { file: 'C:\\data', exists: true, articleCount: 0, translatedCount: 0, oldestDate: null, newestDate: null },
  ...extra
});

const uiQueueState = (extra = {}) => ({
  ...uiState(), isProcessing: false, isPaused: false, currentTask: null,
  queueLength: 0, queue: [], queuedArticleIds: [], completedCount: 0, failedCount: 0, totalSubmitted: 0,
  ...extra
});

function translationUiHarness(fetchImpl) {
  const h = uiHarness(fetchImpl);
  h.context.input = uiState();
  vm.runInContext(`
    storageState = input;
    filteredArticles = ['A', 'B'].map(id => ({ id, title: id, titleJa: '', blocks: [], translated: false }));
    listTotal = 2;
    startQueuePolling = () => {};
    refreshArticlesData = async () => {};
    setupEvents();
  `, h.context);
  return h;
}

test('UI T and both buttons accept other articles while preventing duplicate manual requests', async () => {
  const posts = [];
  const h = translationUiHarness(async (url, options) => {
    if (options?.method === 'POST') {
      posts.push(url);
      return Response.json(uiState());
    }
    if (url === '/api/queue/status') return Response.json(uiQueueState({
      isProcessing: true, currentTask: { articleId: 'A', title: 'A' },
      queueLength: posts.length - 1, queuedArticleIds: posts.length > 1 ? ['B'] : []
    }));
    return Response.json({ ...uiState(), article: { id: 'B', blocks: [] } });
  });
  const keydown = h.windowListeners.get('keydown');
  keydown({ key: 'T', target: { tagName: 'BODY' }, preventDefault() {} });
  await tick();
  assert.deepEqual(posts, ['/api/articles/A/request-translate']);
  assert.match(h.elements.get('btn-translate-header').innerHTML, /翻訳中/);
  await vm.runInContext('selectArticle(1);', h.context);
  vm.runInContext('actualRenderArticle(filteredArticles[1]);', h.context);
  assert.equal(h.elements.get('btn-translate-header').disabled, false);
  await h.elements.get('btn-translate-banner').onclick();
  await tick();
  await h.elements.get('btn-translate-header').onclick();
  keydown({ key: 't', target: { tagName: 'BODY' }, preventDefault() {} });
  await tick();
  assert.deepEqual(posts, ['/api/articles/A/request-translate', '/api/articles/B/request-translate']);
  assert.equal(h.elements.get('btn-translate-header').disabled, true);
  assert.equal(h.elements.get('btn-translate-banner').disabled, true);
  assert.match(h.elements.get('btn-translate-header').innerHTML, /翻訳待機中/);
  vm.runInContext('currentArticleIndex = 0; actualRenderArticle(filteredArticles[0]);', h.context);
  assert.match(h.elements.get('btn-translate-header').innerHTML, /翻訳中/);
  await h.elements.get('btn-translate-header').onclick();
  assert.equal(posts.length, 2);
  assert.deepEqual(h.alerts, []);
});

test('UI overlapping submissions are article scoped and failures only release the failed article', async () => {
  const posts = [];
  const h = translationUiHarness((url, options) => {
    assert.equal(options?.method, 'POST');
    return new Promise(resolve => posts.push({ url, resolve }));
  });
  vm.runInContext('checkQueueStatus = async () => {};', h.context);
  const first = vm.runInContext('requestTranslateArticle()', h.context);
  await vm.runInContext('requestTranslateArticle()', h.context);
  vm.runInContext('currentArticleIndex = 1; updateTranslateButtons();', h.context);
  assert.equal(h.elements.get('btn-translate-header').disabled, false);
  const second = vm.runInContext('requestTranslateArticle()', h.context);
  await vm.runInContext('requestTranslateArticle()', h.context);
  assert.equal(posts.length, 2);
  posts[0].resolve(Response.json({ error: 'A failed' }, { status: 500 }));
  await first;
  assert.equal(h.elements.get('btn-translate-header').disabled, true);
  assert.match(h.elements.get('btn-translate-header').innerHTML, /追加中/);
  posts[1].resolve(Response.json(uiState()));
  await second;
  assert.equal(vm.runInContext("translationState('A')", h.context), null);
  assert.equal(vm.runInContext("translationState('B')", h.context), 'queued');
  assert.equal(h.alerts.length, 1);
});

test('UI ignores pre-registration polls and releases accepted requests only on fresh status', async () => {
  const pending = [];
  const h = translationUiHarness((url, options) => new Promise(resolve => pending.push({ url, options, resolve })));
  const stalePoll = vm.runInContext('checkQueueStatus()', h.context);
  const post = vm.runInContext('requestTranslateArticle()', h.context);
  pending[1].resolve(Response.json(uiState()));
  await post;
  pending[0].resolve(Response.json(uiQueueState()));
  await stalePoll;
  assert.equal(vm.runInContext("translationState('A')", h.context), 'queued');
  assert.equal(h.elements.get('btn-translate-header').disabled, true);
  // requestTranslateArticle started a new poll after the POST completed.
  pending[2].resolve(Response.json(uiQueueState({ completedCount: 1 })));
  await tick();
  assert.equal(vm.runInContext("translationState('A')", h.context), null);
  assert.equal(h.elements.get('btn-translate-header').disabled, false);
});

test('UI polls during submission cannot release the sending lock', async () => {
  let finishPost;
  const h = translationUiHarness((url, options) => options?.method === 'POST'
    ? new Promise(resolve => { finishPost = resolve; })
    : Promise.resolve(Response.json(uiQueueState())));
  const post = vm.runInContext('requestTranslateArticle()', h.context);
  await vm.runInContext('checkQueueStatus()', h.context);
  assert.equal(vm.runInContext("translationState('A')", h.context), 'sending');
  assert.equal(h.elements.get('btn-translate-header').disabled, true);
  finishPost(Response.json(uiState()));
  await post;
  await tick();
  assert.equal(vm.runInContext("translationState('A')", h.context), null);
});

test('UI recognizes long queues and releases completed, failed or timed-out article states', async () => {
  let state = uiQueueState({
    isPaused: true, queueLength: 25, queue: Array.from({ length: 20 }, (_, i) => ({ articleId: String(i) })),
    queuedArticleIds: [...Array.from({ length: 24 }, (_, i) => String(i)), 'A']
  });
  let posts = 0;
  const h = translationUiHarness(async (url, options) => {
    if (options?.method === 'POST') { posts++; return Response.json(uiState()); }
    return Response.json(state);
  });
  await vm.runInContext('checkQueueStatus()', h.context);
  assert.equal(h.elements.get('btn-translate-header').disabled, true);
  await vm.runInContext('requestTranslateArticle()', h.context);
  assert.equal(posts, 0);
  for (const result of [{ completedCount: 1 }, { failedCount: 1, lastError: 'send failed' }, { failedCount: 1, lastError: 'timeout' }]) {
    state = uiQueueState(result);
    await vm.runInContext('checkQueueStatus()', h.context);
    assert.equal(h.elements.get('btn-translate-header').disabled, false);
    vm.runInContext("manualTranslationRequests.set('A', { sending: false });", h.context);
  }
});

test('UI cancellation and generation changes ignore delayed POST and poll responses', async () => {
  for (const reset of ['cancel', 'generation']) {
    const pending = [];
    const h = translationUiHarness((url, options) => {
      if (url === '/api/queue/clear') return Promise.resolve(Response.json(uiState()));
      return new Promise(resolve => pending.push({ url, options, resolve }));
    });
    const post = vm.runInContext('requestTranslateArticle()', h.context);
    const poll = vm.runInContext('checkQueueStatus()', h.context);
    if (reset === 'cancel') {
      await vm.runInContext('cancelQueue()', h.context);
      pending[2].resolve(Response.json(uiQueueState()));
      await tick();
    } else {
      h.context.nextState = uiState({ storageGeneration: 'next', dataRevision: 'next', sequence: 1 });
      vm.runInContext('loadArticlePage = async () => {};', h.context);
      await vm.runInContext('applyStorageState(nextState, dataEpoch, ++dataRequestSequence)', h.context);
    }
    pending[0].resolve(Response.json(uiState()));
    pending[1].resolve(Response.json(uiQueueState({ isProcessing: true, currentTask: { articleId: 'A' } })));
    await Promise.all([post, poll]);
    assert.equal(vm.runInContext("translationState('A')", h.context), null);
    assert.equal(h.elements.get('btn-translate-header').disabled, false);
    assert.deepEqual(h.alerts, []);
  }
});

test('UI delayed cancellation cannot clear requests from a new storage generation', async () => {
  const pending = [];
  const h = translationUiHarness((url, options) => new Promise(resolve => pending.push({ url, options, resolve })));
  const cancel = vm.runInContext('cancelQueue()', h.context);
  h.context.nextState = uiState({ storageGeneration: 'next', dataRevision: 'next', sequence: 1 });
  vm.runInContext('loadArticlePage = async () => {};', h.context);
  await vm.runInContext('applyStorageState(nextState, dataEpoch, ++dataRequestSequence)', h.context);
  const post = vm.runInContext('requestTranslateArticle()', h.context);
  pending[0].resolve(Response.json(uiState()));
  await cancel;
  assert.equal(vm.runInContext("translationState('A')", h.context), 'sending');
  pending[1].resolve(Response.json(h.context.nextState));
  await post;
  pending[2].resolve(Response.json(uiQueueState({
    ...h.context.nextState, isProcessing: true, currentTask: { articleId: 'A' }
  })));
  await tick();
  assert.equal(vm.runInContext("translationState('A')", h.context), 'processing');
  assert.deepEqual(h.alerts, []);
});

test('UI rejects queue responses missing complete article IDs and preserves storage protections', async () => {
  const h = translationUiHarness(async () => Response.json({ ...uiQueueState(), queuedArticleIds: undefined }));
  await vm.runInContext('checkQueueStatus()', h.context);
  assert.match(h.elements.get('storage-status').textContent, /キューAPIの応答が不正/);
  for (const field of ['externallyChanged', 'recovery', 'switchRecovery', 'progress', 'restartRequired', 'initializationError']) {
    h.context.field = field;
    vm.runInContext('storageState[field] = true; updateTranslateButtons();', h.context);
    assert.equal(h.elements.get('btn-translate-header').disabled, true);
    await vm.runInContext('requestTranslateArticle()', h.context);
    vm.runInContext('delete storageState[field];', h.context);
    assert.equal(vm.runInContext('manualTranslationRequests.size', h.context), 0);
  }
});

test('UI rejects old API and invalid shapes without assigning undefined storage paths', async () => {
  const h = uiHarness();
  h.context.input = { apiVersion: 2, articles: [] };
  await assert.rejects(vm.runInContext('applyStorageState(input, dataEpoch, ++dataRequestSequence)', h.context), /restart-session/);
  h.context.input = { apiVersion: 3 };
  await assert.rejects(vm.runInContext('applyStorageState(input, dataEpoch, ++dataRequestSequence)', h.context), /不正/);
  assert.notEqual(h.elements.get('storage-directory').value, undefined);
});

test('UI detail races discard older selections and the body cache stays at three articles', async () => {
  const resolvers = new Map();
  const h = uiHarness(url => new Promise(resolve => { resolvers.set(url, resolve); }));
  h.context.input = uiState();
  vm.runInContext(`storageState = input; filteredArticles = Array.from({length: 5}, (_, i) => ({id: String(i), title: String(i), titleJa: ''})); listTotal = 5;`, h.context);
  const first = vm.runInContext('selectArticle(0)', h.context);
  const second = vm.runInContext('selectArticle(1)', h.context);
  const finish = id => resolvers.get(`/api/articles/${id}`)(new Response(JSON.stringify({ ...uiState(), article: { id } })));
  finish('1'); await second;
  finish('0'); await first;
  assert.deepEqual(h.drawn.map(value => value.id), ['1']);
  for (const id of ['2', '3', '4']) {
    const request = vm.runInContext(`selectArticle(${id})`, h.context);
    finish(id); await request;
  }
  assert.equal(vm.runInContext('detailCache.size', h.context), 3);
});

test('translation completion preserves a selected second-page article and its reading position', async t => {
  const articles = Array.from({ length: 120 }, (_, index) => ({
    ...original, id: `id-${String(index).padStart(3, '0')}`
  }));
  const api = await harness(t, { articles });
  const ui = uiHarness(url => api.get(url.slice(1)));
  ui.context.input = await api.state();
  await vm.runInContext('applyStorageState(input, dataEpoch, ++dataRequestSequence)', ui.context);
  await vm.runInContext('loadArticlePage(true)', ui.context);
  await vm.runInContext('selectArticle(75)', ui.context);
  assert.equal(ui.drawn.at(-1).id, 'id-075');
  ui.elements.get('blocks-container').querySelectorAll = () => [{
    classList: { toggle() {} }, scrollIntoView() { assert.fail('refresh must not scroll the active block into view'); }
  }];
  vm.runInContext(`
    articleBodyWrapper.scrollTop = 640;
    activeBlockIndex = 0;
    renderArticle = article => { drawn.push(article); articleBodyWrapper.scrollTop = 0; };
  `, ui.context);
  await api.post('api/articles/id-075/request-translate');
  await api.save(api.requestId(), { articleId: 'id-075' });
  await tick();
  ui.context.input = await api.state();
  await vm.runInContext('applyStorageState(input, dataEpoch, ++dataRequestSequence)', ui.context);
  assert.equal(ui.drawn.at(-1).id, 'id-075');
  assert.equal(ui.drawn.at(-1).translated, true);
  assert.equal(vm.runInContext('filteredArticles.length', ui.context), 100);
  assert.equal(vm.runInContext('currentArticleIndex', ui.context), 75);
  assert.equal(vm.runInContext('activeBlockIndex', ui.context), 0);
  assert.equal(ui.elements.get('article-body-wrapper').scrollTop, 640);
  assert.equal(ui.elements.get('nav-counter').textContent, '76 / 120');
  assert.ok(vm.runInContext('nextArticleCursor', ui.context));
});

test('background refresh preserves navigation performed while the list request is pending', async () => {
  let finishList;
  const articles = ['A', 'B', 'C'].map(id => ({ id, title: id, titleJa: '' }));
  const state = uiState({ dataRevision: 'next', sequence: 1 });
  const ui = uiHarness(url => {
    if (url.startsWith('/api/articles?')) return new Promise(resolve => { finishList = resolve; });
    return Promise.resolve(Response.json({ ...state, article: { id: url.split('/').at(-1) } }));
  });
  ui.context.initial = uiState();
  ui.context.next = state;
  ui.context.articles = articles;
  vm.runInContext('storageState = initial; filteredArticles = articles; currentArticleIndex = 1; listTotal = 3;', ui.context);
  const refresh = vm.runInContext('applyStorageState(next, dataEpoch, ++dataRequestSequence)', ui.context);
  await vm.runInContext('selectArticle(2)', ui.context);
  ui.elements.get('article-body-wrapper').scrollTop = 320;
  finishList(Response.json({
    ...state, articles, total: 3, totalInPeriod: 3, translatedInPeriod: 1, nextCursor: null
  }));
  await refresh;
  assert.equal(ui.drawn.at(-1).id, 'C');
  assert.equal(vm.runInContext('currentArticleIndex', ui.context), 2);
  assert.equal(ui.elements.get('article-body-wrapper').scrollTop, 320);
});

test('background refresh follows shifted articles across fresh cursors instead of selecting the first row', async () => {
  const before = Array.from({ length: 50 }, (_, index) => ({ id: String(index), title: String(index) }));
  const after = [{ id: 'new', title: 'New' }, ...before];
  const state = uiState({ dataRevision: 'next', sequence: 1 });
  const requests = [];
  const ui = uiHarness(async url => {
    requests.push(url);
    if (!url.startsWith('/api/articles?')) return Response.json({ ...state, article: { id: '49' } });
    const cursor = new URLSearchParams(url.split('?')[1]).get('cursor');
    return Response.json({
      ...state, articles: cursor ? after.slice(50) : after.slice(0, 50),
      total: 51, totalInPeriod: 51, translatedInPeriod: 1, nextCursor: cursor ? null : 'new-cursor'
    });
  });
  ui.context.initial = uiState();
  ui.context.next = state;
  ui.context.before = before;
  vm.runInContext('storageState = initial; filteredArticles = before; currentArticleIndex = 49;', ui.context);
  await vm.runInContext('applyStorageState(next, dataEpoch, ++dataRequestSequence)', ui.context);
  assert.equal(ui.drawn.at(-1).id, '49');
  assert.equal(vm.runInContext('currentArticleIndex', ui.context), 50);
  assert.match(requests.filter(url => url.startsWith('/api/articles?'))[1], /cursor=new-cursor/);
});

test('a translated article removed by the status filter stays open and reloads in place', async () => {
  for (const index of [2, 3]) {
    const before = ['A', 'B', 'C', 'D'].map(id => ({ id, title: id }));
    const after = before.filter((_, position) => position !== index);
    const state = uiState({ dataRevision: 'next', sequence: 1 });
    const ui = uiHarness(async url => url.startsWith('/api/articles?')
      ? Response.json({ ...state, articles: after, total: 3, totalInPeriod: 4, translatedInPeriod: 1, nextCursor: null })
      : Response.json({ ...state, article: { id: url.split('/').at(-1), translated: true } }));
    ui.context.initial = uiState();
    ui.context.next = state;
    ui.context.before = before;
    ui.context.index = index;
    vm.runInContext('storageState = initial; filteredArticles = before; currentArticleIndex = index; currentArticleId = before[index].id; currentArticleSummary = before[index];', ui.context);
    ui.elements.get('status-filter').value = 'untranslated';
    ui.elements.get('article-body-wrapper').scrollTop = 640;
    await vm.runInContext('applyStorageState(next, dataEpoch, ++dataRequestSequence)', ui.context);
    assert.equal(ui.drawn.at(-1).id, before[index].id);
    assert.equal(ui.drawn.at(-1).translated, true);
    assert.equal(vm.runInContext('currentArticleIndex', ui.context), -1);
    assert.equal(vm.runInContext('currentArticleId', ui.context), before[index].id);
    assert.equal(ui.elements.get('article-body-wrapper').scrollTop, 640);
  }
});

test('refresh does not load every filtered page when the selected article no longer matches status', async () => {
  const rows = Array.from({ length: 50 }, (_, index) => ({ id: `row-${index}`, title: `Row ${index}` }));
  const listRequests = [];
  const state = uiState({ dataRevision: 'next', sequence: 1 });
  const ui = uiHarness(async url => {
    if (url.startsWith('/api/articles?')) {
      listRequests.push(url);
      return Response.json({
        ...state, articles: rows, total: 101, totalInPeriod: 101, translatedInPeriod: 1, nextCursor: 'next-page'
      });
    }
    return Response.json({ ...state, article: { id: 'selected', translated: true } });
  });
  ui.context.initial = uiState();
  ui.context.next = state;
  ui.context.rows = rows;
  vm.runInContext(`
    storageState = initial;
    allArticles = filteredArticles = [...rows.slice(0, 3), { id: 'selected', title: 'Selected' }];
    currentArticleIndex = 3;
    currentArticleId = 'selected';
    currentArticleSummary = filteredArticles[3];
  `, ui.context);
  ui.elements.get('status-filter').value = 'untranslated';

  await vm.runInContext('applyStorageState(next, dataEpoch, ++dataRequestSequence)', ui.context);

  assert.equal(listRequests.length, 1);
  assert.equal(vm.runInContext('currentArticleId', ui.context), 'selected');
  assert.equal(vm.runInContext('currentArticleIndex', ui.context), -1);
  assert.equal(ui.drawn.at(-1).translated, true);
});

test('a superseded detail response cannot reset the newer article reading position', async () => {
  const pending = new Map();
  const ui = uiHarness(url => new Promise(resolve => { pending.set(url, resolve); }));
  ui.context.input = uiState();
  vm.runInContext("storageState = input; filteredArticles = ['A', 'B'].map(id => ({id, title: id}));", ui.context);
  const first = vm.runInContext('selectArticle(0)', ui.context);
  const second = vm.runInContext('selectArticle(1)', ui.context);
  pending.get('/api/articles/B')(Response.json({ ...uiState(), article: { id: 'B' } }));
  await second;
  ui.elements.get('article-body-wrapper').scrollTop = 400;
  pending.get('/api/articles/A')(Response.json({ ...uiState(), article: { id: 'A' } }));
  await first;
  assert.equal(ui.drawn.at(-1).id, 'B');
  assert.equal(ui.elements.get('article-body-wrapper').scrollTop, 400);
});

test('UI data refresh keeps and reloads the selected article when it leaves the active filter', async () => {
  const h = uiHarness(async url => new Response(JSON.stringify(url.startsWith('/api/articles/')
    ? { ...uiState({ dataRevision: 'next-rev', sequence: 1 }), article: { id: 'selected', translated: true } }
    : {
      ...uiState({ dataRevision: 'next-rev', sequence: 1 }),
      articles: [],
      total: 0, totalInPeriod: 0, translatedInPeriod: 0, nextCursor: null
    })));
  h.context.oldState = uiState({ dataRevision: 'old-rev' });
  vm.runInContext(`
    storageState = oldState;
    filteredArticles = [{ id: 'selected', title: 'Selected', titleJa: '' }];
    currentArticleIndex = 0;
    currentArticleId = 'selected';
    currentArticleSummary = filteredArticles[0];
    articleBodyWrapper.scrollTop = 90;
  `, h.context);
  h.context.input = uiState({ dataRevision: 'next-rev', sequence: 1 });

  await vm.runInContext('applyStorageState(input, dataEpoch, ++dataRequestSequence)', h.context);

  assert.equal(vm.runInContext('currentArticleId', h.context), 'selected');
  assert.equal(vm.runInContext('currentArticleIndex', h.context), -1);
  assert.equal(h.drawn.at(-1).translated, true);
  assert.equal(h.elements.get('article-body-wrapper').scrollTop, 90);
  assert.equal(h.elements.get('nav-counter').textContent, '— / 0');
});

test('UI data refresh keeps loaded pages and re-renders the open article in place', async () => {
  const requests = [];
  const pages = { first: ['a0', 'a1'], second: ['a2', 'a3'] };
  const summary = id => ({ id, title: id, titleJa: '' });
  const h = uiHarness(async url => {
    requests.push(url);
    if (url.startsWith('/api/articles/')) {
      return new Response(JSON.stringify({ ...uiState({ dataRevision: 'next-rev' }), article: { id: 'a3', translated: true } }));
    }
    const second = url.includes('cursor=c2');
    return new Response(JSON.stringify({
      ...uiState({ dataRevision: 'next-rev' }),
      articles: (second ? pages.second : pages.first).map(summary),
      total: 4, totalInPeriod: 4, translatedInPeriod: 1, nextCursor: second ? null : 'c2'
    }));
  });
  h.context.oldState = uiState({ dataRevision: 'old-rev' });
  h.context.articles = ['a0', 'a1', 'a2', 'a3'].map(summary);
  vm.runInContext(`
    storageState = oldState; filteredArticles = allArticles = articles;
    currentArticleIndex = 3; currentArticleId = 'a3'; articleBodyWrapper.scrollTop = 120;
  `, h.context);
  h.context.input = uiState({ dataRevision: 'next-rev', sequence: 1 });

  await vm.runInContext('applyStorageState(input, dataEpoch, ++dataRequestSequence)', h.context);

  assert.equal(vm.runInContext('filteredArticles.length', h.context), 4);
  assert.equal(vm.runInContext('currentArticleIndex', h.context), 3);
  assert.equal(vm.runInContext('articleBodyWrapper.scrollTop', h.context), 120);
  assert.deepEqual(h.drawn, [{ id: 'a3', translated: true }]);
});

test('UI search is explicit and refuses mutations before loading versioned state', async () => {
  const h = uiHarness();
  const source = fs.readFileSync(appFile, 'utf8');
  assert.doesNotMatch(source, /searchInput\.oninput/);
  assert.match(source, /searchInput\.onkeydown/);
  await assert.rejects(vm.runInContext("postApi('/api/settings')", h.context), /restart-session/);
});

test('UI delayed pages cannot restore the previous generation or overwrite a newer revision', async () => {
  const pending = [];
  const h = uiHarness(() => new Promise(resolve => pending.push(resolve)));
  h.context.first = uiState();
  const first = vm.runInContext('applyStorageState(first, dataEpoch, ++dataRequestSequence)', h.context);
  h.context.second = uiState({ storageGeneration: 'next', dataRevision: 'next-rev', sequence: 1, dataDirectory: 'C:\\next' });
  const second = vm.runInContext('applyStorageState(second, dataEpoch, ++dataRequestSequence)', h.context);
  const page = state => ({ ...state, articles: [], total: 0, totalInPeriod: 0, translatedInPeriod: 0, nextCursor: null });
  pending[1](new Response(JSON.stringify(page(h.context.second))));
  assert.equal(await second, true);
  pending[0](new Response(JSON.stringify(page(h.context.first))));
  assert.equal(await first, false);
  assert.equal(h.elements.get('storage-directory').value, 'C:\\next');
  h.context.third = uiState({ sequence: 0 });
  assert.equal(await vm.runInContext('applyStorageState(third, dataEpoch, ++dataRequestSequence)', h.context), false);
});
