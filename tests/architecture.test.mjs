import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARE_BASE } from '../extension/lib/config.js';
import { MSG } from '../extension/lib/protocol.js';
import { OFFSCREEN_HANDLERS } from '../extension/offscreen/offscreen.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const JS_FILES = readdirSync(EXT, { recursive: true }).filter((rel) => rel.endsWith('.js'));

test('architecture: zero circular dependencies across extension ES modules', () => {
  const graph = new Map();
  for (const rel of JS_FILES) {
    const src = stripComments(read(`extension/${rel}`));
    const deps = [];
    for (const [, spec] of src.matchAll(/\bimport\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
      const resolved = path.relative(EXT, path.resolve(path.dirname(path.join(EXT, rel)), spec));
      deps.push(resolved);
    }
    graph.set(rel, deps);
  }

  const state = new Map();
  const stack = [];
  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      assert.ok(existsSync(path.join(EXT, dep)), `${node} imports missing file ${dep}`);
      if (state.get(dep) === 1) {
        assert.fail(`Circular dependency detected: ${[...stack.slice(stack.indexOf(dep)), dep].join(' -> ')}`);
      }
      if (!state.get(dep)) dfs(dep);
    }
    stack.pop();
    state.set(node, 2);
  }
  for (const f of JS_FILES) if (!state.get(f)) dfs(f);
});

test('architecture: pure modules never reference chrome.*', () => {
  for (const rel of ['extension/lib/config.js', 'extension/lib/protocol.js', 'extension/lib/drive.js']) {
    assert.doesNotMatch(stripComments(read(rel)), /\bchrome\./, `${rel} must stay pure (no chrome.* calls)`);
  }
});

test('architecture: media APIs are restricted to offscreen.js and permissions/mic.js', () => {
  const allowed = new Set(['offscreen/offscreen.js', 'permissions/mic.js']);
  for (const rel of JS_FILES) {
    if (allowed.has(rel)) continue;
    const code = stripComments(read(`extension/${rel}`));
    assert.doesNotMatch(code, /\b(getUserMedia|MediaRecorder|AudioContext)\b/,
      `${rel} must not invoke media APIs directly`);
  }
});

test('architecture: every MSG constant has a handler in background or offscreen', () => {
  const workerSrc = stripComments(read('extension/background/service-worker.js'));
  const offscreenKeys = new Set(Object.keys(OFFSCREEN_HANDLERS));
  for (const [name, value] of Object.entries(MSG)) {
    if (name.startsWith('OFFSCREEN_')) {
      assert.ok(offscreenKeys.has(value), `OFFSCREEN_HANDLERS missing handler for MSG.${name} ("${value}")`);
    } else {
      assert.match(workerSrc, new RegExp(`\\[MSG\\.${name}\\]\\s*:`),
        `service-worker.js MESSAGE_HANDLERS missing handler for MSG.${name} ("${value}")`);
    }
  }
});

test('architecture: every popup.js and mic.js DOM ID exists in its HTML file', () => {
  for (const page of ['popup/popup', 'permissions/mic']) {
    const html = read(`extension/${page}.html`);
    const js = stripComments(read(`extension/${page}.js`));
    for (const [, id] of js.matchAll(/\$\(['"]([^'"]+)['"]\)/g)) {
      assert.ok(html.includes(`id="${id}"`), `${page}.html missing #${id}`);
    }
  }
});

test('architecture: manifest invariants, SHARE_BASE format, and dashboard v.html === 404.html hold', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.key, 'manifest key must remain pinned');
  assert.ok(manifest.oauth2?.client_id, 'manifest oauth2.client_id must remain set');
  assert.deepEqual(manifest.oauth2.scopes, ['https://www.googleapis.com/auth/drive.file']);
  assert.ok(SHARE_BASE.endsWith('/v/'), 'SHARE_BASE must end with /v/');

  const paths = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon)
  ];
  for (const rel of paths) {
    assert.ok(existsSync(path.join(EXT, rel)), `manifest.json references missing file: ${rel}`);
  }
  assert.equal(read('dashboard/v.html'), read('dashboard/404.html'), 'dashboard/404.html must stay byte-identical to v.html');
});
