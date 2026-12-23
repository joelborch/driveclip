import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mountPopup, fmtTime, formatUploadProgress } from '../extension/popup/popup.js';
import { MSG, STATUS, freshState, pendingErrorState } from '../extension/lib/protocol.js';

/** Minimal DOM built from the real popup.html, so a missing id fails the test. */
function createPopupDom() {
  const html = readFileSync(new URL('../extension/popup/popup.html', import.meta.url), 'utf8');
  class Node {
    listeners = {};
    clicked = 0;
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = attrs;
      this.hidden = Boolean(attrs.hidden);
      this.dataset = { mode: attrs['data-mode'] };
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    async click() {
      this.clicked += 1;
      for (const fn of this.listeners.click || []) await fn();
    }
  }

  const byId = new Map();
  const nodes = [];
  const created = [];
  for (const [, tag, rawAttrs] of html.matchAll(/<(\w+)([^>]*)>/g)) {
    const attrs = Object.fromEntries([...rawAttrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? true]));
    const node = new Node(tag, attrs);
    nodes.push(node);
    if (attrs.id) byId.set(attrs.id, node);
  }
  const matchers = {
    '.seg': ({ attrs }) => String(attrs.class).split(/\s+/).includes('seg'),
    '[data-mic-enable]': ({ attrs }) => 'data-mic-enable' in attrs
  };

  const doc = {
    getElementById: (id) => {
      if (!byId.has(id)) throw new Error(`Missing #${id} in popup.html`);
      return byId.get(id);
    },
    querySelectorAll: (sel) => nodes.filter(matchers[sel]),
    createElement: (tag) => { const n = new Node(tag); created.push(n); return n; }
  };
  return { doc, byId, created };
}

test('popup renders uploading progress and error recovery actions (retry, save locally, discard)', async (t) => {
  const { doc, byId, created } = createPopupDom();
  const sent = [];
  let currentState = freshState({ status: STATUS.UPLOADING, onboarded: true, uploadedBytes: 2 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 });
  const localStore = {};

  const fakeChrome = {
    storage: {
      local: {
        async get(k) { return { [k]: localStore[k] }; },
        async set(obj) { Object.assign(localStore, obj); }
      }
    },
    runtime: {
      getURL: (p) => `chrome-extension://fake/${p}`,
      async sendMessage(msg) {
        sent.push(msg);
        if (msg.type === MSG.GET_STATE) return currentState;
        return { ok: true };
      }
    },
    tabs: { async create() {} }
  };

  t.mock.method(URL, 'createObjectURL', () => 'blob:synthetic-recording');
  t.mock.method(URL, 'revokeObjectURL', () => {});

  const popup = mountPopup({
    document: doc,
    window: { devicePixelRatio: 2, close() {} },
    chrome: fakeChrome,
    navigator: {},
    readPending: async () => new Blob(['fake-webm'], { type: 'video/webm' })
  });
  t.after(() => popup.destroy());
  await popup.ready;

  assert.equal(byId.get('view-uploading').hidden, false);
  assert.equal(byId.get('uploaded-bytes').textContent, '2.0 / 8.0 MB uploaded');

  // Transition to error WITH pending recording
  currentState = pendingErrorState(
    { fileName: 'DriveClip 2026-11-29.webm', totalBytes: 8 * 1024 * 1024, uploadedBytes: 4 * 1024 * 1024 },
    { error: 'Drive upload failed (HTTP 503)', onboarded: true }
  );
  await popup.refresh();
  assert.equal(byId.get('view-error').hidden, false);
  assert.equal(byId.get('pending-note').hidden, false);
  assert.equal(byId.get('pending-actions').hidden, false);
  assert.equal(byId.get('btn-retry').textContent, 'Try again');

  // Try again dispatches retry-upload (NOT reset)
  await byId.get('btn-retry').click();
  assert.ok(sent.some((m) => m.type === MSG.RETRY_UPLOAD));

  // Save locally downloads the OPFS blob with the expected filename
  await byId.get('btn-save-local').click();
  const anchor = created.find((n) => n.tagName === 'A');
  assert.ok(anchor);
  assert.equal(anchor.download, 'DriveClip 2026-11-29.webm');
  assert.equal(anchor.clicked, 1);

  // Discard dispatches discard-recording
  await byId.get('btn-discard').click();
  assert.ok(sent.some((m) => m.type === MSG.DISCARD_RECORDING));

  // Error WITHOUT pending recording hides pending actions and dispatches reset
  currentState = freshState({ status: STATUS.ERROR, error: 'Capture cancelled', onboarded: true, hasPendingRecording: false });
  await popup.refresh();
  assert.equal(byId.get('pending-actions').hidden, true);
  assert.equal(byId.get('btn-retry').textContent, 'Back');
  await byId.get('btn-retry').click();
  assert.ok(sent.some((m) => m.type === MSG.RESET));
});

test('popup formatting helpers format durations and byte totals cleanly', () => {
  assert.equal(fmtTime(0), '00:00');
  assert.equal(fmtTime(65_000), '01:05');
  assert.equal(fmtTime(3_661_000), '1:01:01');
  assert.equal(formatUploadProgress({ uploadedBytes: 0, totalBytes: 1024 * 1024 }), '0.0 / 1.0 MB uploaded');
  assert.equal(formatUploadProgress({ uploadedBytes: 512 * 1024, totalBytes: 0 }), '0.5 MB uploaded');
});
