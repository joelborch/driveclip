import test from 'node:test';
import assert from 'node:assert/strict';
import { MSG } from '../extension/lib/protocol.js';
import { UPLOAD_GRANULARITY } from '../extension/lib/config.js';
import { performUpload } from '../extension/offscreen/offscreen.js';

function fakeOpfsEnv() {
  const files = new Map([['pending-recording.webm', new Blob([new Uint8Array(UPLOAD_GRANULARITY + 100)], { type: 'video/webm' })]]);
  const dir = {
    async getFileHandle(name) {
      if (!files.has(name)) { const e = new Error('NotFound'); e.name = 'NotFoundError'; throw e; }
      return { async getFile() { return files.get(name); } };
    },
    async removeEntry(name) { files.delete(name); }
  };
  return { files, getDirectory: async () => dir };
}

const jsonRes = (status, data, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  json: async () => data,
  text: async () => JSON.stringify(data)
});

test('offscreen performUpload starts progress at 0, emits session, and deletes OPFS only after success', async () => {
  const opfs = fakeOpfsEnv();
  const messages = [];
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origNav = globalThis.navigator;
  const origConsoleErr = console.error;

  const responses = [
    jsonRes(200, {}, { Location: 'https://upload.example/offscreen-s1' }),
    jsonRes(308, {}, { Range: `bytes=0-${UPLOAD_GRANULARITY - 1}` }),
    jsonRes(200, { id: 'file-offscreen-ok' })
  ];
  globalThis.fetch = async () => responses.shift();
  globalThis.chrome = { runtime: { async sendMessage(msg) { messages.push(msg); return { ok: true }; } } };
  Object.defineProperty(globalThis, 'navigator', { value: { storage: { getDirectory: opfs.getDirectory } }, configurable: true });

  try {
    const file = opfs.files.get('pending-recording.webm');
    await performUpload({
      file,
      fileName: 'clip.webm',
      folderId: 'folder-1',
      sessionUrl: null,
      token: 'tok-1',
      uploadOptions: { sliceBytes: UPLOAD_GRANULARITY, sleep: async () => {} }
    });
    const progress = messages.filter((m) => m.type === MSG.UPLOAD_PROGRESS).map((m) => m.payload.uploadedBytes);
    assert.equal(progress[0], 0, 'first progress report must be 0, not full file size');
    assert.equal(progress.at(-1), file.size);
    assert.ok(messages.some((m) => m.type === MSG.UPLOAD_SESSION && m.payload.sessionUrl === 'https://upload.example/offscreen-s1'));
    assert.ok(messages.some((m) => m.type === MSG.RECORDING_COMPLETE && m.payload.fileId === 'file-offscreen-ok'));
    assert.equal(opfs.files.has('pending-recording.webm'), false, 'OPFS file deleted after upload succeeds');
  } finally {
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
    console.error = origConsoleErr;
  }
});

test('offscreen performUpload keeps OPFS file on disk and reports sessionUrl when upload fails', async () => {
  const opfs = fakeOpfsEnv();
  const messages = [];
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origNav = globalThis.navigator;
  const origConsoleErr = console.error;
  console.error = () => {};

  const responses = [
    jsonRes(200, {}, { Location: 'https://upload.example/offscreen-fail' }),
    jsonRes(403, { error: { message: 'quota exceeded' } })
  ];
  globalThis.fetch = async () => responses.shift();
  globalThis.chrome = { runtime: { async sendMessage(msg) { messages.push(msg); return { ok: true }; } } };
  Object.defineProperty(globalThis, 'navigator', { value: { storage: { getDirectory: opfs.getDirectory } }, configurable: true });

  try {
    const file = opfs.files.get('pending-recording.webm');
    await performUpload({
      file,
      fileName: 'clip.webm',
      folderId: 'folder-1',
      sessionUrl: null,
      token: 'tok-1',
      uploadOptions: { sliceBytes: UPLOAD_GRANULARITY, sleep: async () => {} }
    });
    const errMsg = messages.find((m) => m.type === MSG.RECORDING_ERROR);
    assert.ok(errMsg);
    assert.equal(errMsg.payload.hasPendingRecording, true);
    assert.equal(errMsg.payload.sessionUrl, 'https://upload.example/offscreen-fail');
    assert.equal(opfs.files.has('pending-recording.webm'), true, 'OPFS file must stay on disk after failed upload');
  } finally {
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
    console.error = origConsoleErr;
  }
});
