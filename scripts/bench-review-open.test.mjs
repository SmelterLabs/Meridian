// The review-open benchmark's page set-up: what the browser is handed, and what the stand-in Bridge sends
// when the page is opened by hand (`--serve`). Run with `node --test scripts/bench-review-open.test.mjs`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { indexWithInit, INIT_PATH, INIT_TAG, initScript } from './bench-review-init.mjs';
import { FIXTURE_STORAGE } from './review-ui-fixtures.mjs';

// A built index page as the UI build writes one: the app is a module script in the head.
const INDEX_FIXTURE = fileURLToPath(new URL('./bench-review-index.fixture.html', import.meta.url));
const BUILT_INDEX = readFileSync(INDEX_FIXTURE, 'utf8');

/** A page's globals, enough to run the set-up in. */
function fakePage() {
  const store = () => {
    const map = new Map();
    return { map, getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => void map.set(key, String(value)), clear: () => map.clear() };
  };
  const listeners = [];
  const window = { addEventListener: (type) => listeners.push(type), WebSocket: function Real() { throw new Error('a real socket was opened'); } };
  return { window, listeners, localStorage: store(), sessionStorage: store(), EventTarget, Object, String };
}

test('the set-up script makes sockets inert and starts the page from the given settings, once per tab', () => {
  const page = fakePage();
  page.localStorage.setItem('left.over', 'x');
  const storage = { 'meridian.theme': 'celestial', 'meridian.selectedTask': JSON.stringify({ projectKey: 'orchard', sessionId: 't' }) };
  vm.runInNewContext(initScript(storage), page);

  assert.deepEqual(Object.fromEntries(page.localStorage.map), storage);
  assert.equal(page.sessionStorage.getItem('bench'), '1');
  const socket = page.window.WebSocket('wss://meridian.test/terminal');
  assert.equal(socket.readyState, 0);
  socket.send('ignored');
  socket.close();
  assert.equal(socket.readyState, 3);
  assert.equal(page.window.WebSocket.OPEN, 1);
  assert.equal(page.window.__errors.length, 0);
  assert.deepEqual(page.listeners, ['error', 'unhandledrejection']);

  // A reload in the same tab keeps what the page has saved since.
  page.localStorage.setItem('meridian.theme', 'dusk');
  vm.runInNewContext(initScript(storage), page);
  assert.equal(page.localStorage.getItem('meridian.theme'), 'dusk');
});

test('settings are data in the script, whatever they contain', () => {
  const page = fakePage();
  const storage = { 'a"b': '</script><script>window.__owned = 1</script>', back: '`${window.__owned = 1}` \u2028 \\' };
  vm.runInNewContext(initScript(storage), page);
  assert.deepEqual(Object.fromEntries(page.localStorage.map), storage);
  assert.equal(page.window.__owned, undefined);
});

test('the index page loads the set-up with one fixed tag, ahead of the app', () => {
  const html = indexWithInit(BUILT_INDEX);
  const at = html.indexOf(INIT_TAG);
  // Once, straight after the opening of the head, with the rest of the page as it was. The page's own text
  // (the fixture holds a second "<head>" and "$&" in an attribute) cannot move or change it.
  assert.equal(at, BUILT_INDEX.indexOf('<head>') + '<head>'.length);
  assert.equal(html.slice(0, at) + html.slice(at + INIT_TAG.length), BUILT_INDEX);
  assert.equal(html.search(/<script\b/), at);
  assert.ok(at < html.indexOf('./assets/index-abc.js'));
  // A plain script from this server: one marked module, defer or async would run after, or beside, the app's own.
  assert.match(INIT_TAG, /^<script src="\.\/__bench-init\.js"><\/script>$/);
  assert.ok(INIT_TAG.includes(INIT_PATH));
});

test('an index page the set-up cannot be put first in is refused', () => {
  assert.throws(() => indexWithInit('<html><body></body></html>'), /no plain <head>/);
  assert.throws(() => indexWithInit(BUILT_INDEX.replace('<head>', '<head lang="en">')), /no plain <head>/);
});

function freePort() {
  return new Promise((ok, fail) => {
    const probe = net.createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => ok(port)); });
  });
}

test('--serve sends the build\'s index with the tag, the set-up as a script, and every other file untouched', async (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'meridian-bench-serve-'));
  const other = '<html><head><title>Not the app</title></head></html>';
  mkdirSync(join(dist, 'docs'));
  copyFileSync(INDEX_FIXTURE, join(dist, 'index.html'));
  writeFileSync(join(dist, 'other.html'), other);
  writeFileSync(join(dist, 'docs', 'index.html'), other);
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./bench-review-open.mjs', import.meta.url)), '--serve', String(port), '--dist', dist], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.kill(); rmSync(dist, { recursive: true, force: true }); });
  let log = '';
  await new Promise((ok, fail) => {
    const onData = (chunk) => { log += chunk; if (log.includes('The stand-in Bridge is on port')) ok(); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => fail(new Error(`the benchmark exited ${code}: ${log}`)));
  });
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: response.status, type: response.headers.get('content-type'), text: await response.text() };
  };

  const expected = indexWithInit(BUILT_INDEX);
  for (const path of ['/', '/index.html', '/chat/', '/chat/index.html']) {
    const index = await get(path);
    assert.equal(index.status, 200, path);
    assert.match(index.type, /^text\/html/, path);
    assert.equal(index.text, expected, path);
  }
  for (const path of [INIT_PATH, `/chat${INIT_PATH}`]) {
    const script = await get(path);
    assert.equal(script.status, 200, path);
    assert.equal(script.type, 'text/javascript', path);
    assert.equal(script.text, initScript(FIXTURE_STORAGE), path);
  }
  // Only the build's own index page is changed: no other file, and nothing a request adds.
  assert.equal((await get('/other.html')).text, other);
  assert.equal((await get('/docs/index.html')).text, other);
  assert.equal((await get('/?page=other.html')).text, expected);
});
