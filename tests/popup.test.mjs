import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mountPopup, fmtTime, formatUploadProgress } from '../extension/popup/popup.js';
import { MSG, STATUS, freshState, pendingErrorState } from '../extension/lib/protocol.js';

function createPopupDom() {
  const html = readFileSync(new URL('../extension/popup/popup.html', import.meta.url), 'utf8');
  class Node {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.dataset = {};
      for (const [k, v] of Object.entries(attrs)) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[camel] = v;
        }
      }
      this.hidden = Boolean(attrs.hidden);
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.href = '';
      this.download = '';
      this.textContent = '';
      this.listeners = {};
      this.clicked = 0;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    async click() {
      this.clicked += 1;
      for (const fn of this.listeners.click || []) await fn();
    }
    select() {}
    remove() {}
  }

  const byId = new Map();
  const segs = [];
  const micBtns = [];
  const created = [];
  for (const [, tag, rawAttrs] of html.matchAll(/<(\w+)([^>]*)>/g)) {
    const attrs = {};
    for (const [, k, v] of rawAttrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      if (k === tag) continue;
      attrs[k] = v ?? true;
    }
    const node = new Node(tag, attrs);
    if (attrs.id) byId.set(attrs.id, node);
    if (typeof attrs.class === 'string' && attrs.class.split(/\s+/).includes('seg')) segs.push(node);
    if ('data-mic-enable' in attrs) micBtns.push(node);
  }

  const doc = {
    getElementById: (id) => {
      if (!byId.has(id)) throw new Error(`Missing #${id} in popup.html`);
      return byId.get(id);
    },
    querySelectorAll: (sel) => (sel === '.seg' ? segs : sel === '[data-mic-enable]' ? micBtns : []),
    createElement: (tag) => { const n = new Node(tag); created.push(n); return n; },
    body: { appendChild: () => {} }
  };
  return { doc, byId, created };
}

test('popup renders uploading progress and error recovery actions (retry, save locally, discard)', async () => {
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

  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:synthetic-recording';
  URL.revokeObjectURL = () => {};

  let popup;
  try {
    popup = mountPopup({
      document: doc,
      window: { devicePixelRatio: 2, close() {} },
      chrome: fakeChrome,
      navigator: {},
      readPending: async () => new Blob(['fake-webm'], { type: 'video/webm' })
    });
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
  } finally {
    popup?.destroy();
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
  }
});

test('popup formatting helpers format durations and byte totals cleanly', () => {
  assert.equal(fmtTime(0), '00:00');
  assert.equal(fmtTime(65_000), '01:05');
  assert.equal(fmtTime(3_661_000), '1:01:01');
  assert.equal(formatUploadProgress({ uploadedBytes: 0, totalBytes: 1024 * 1024 }), '0.0 / 1.0 MB uploaded');
  assert.equal(formatUploadProgress({ uploadedBytes: 512 * 1024, totalBytes: 0 }), '0.5 MB uploaded');
});
