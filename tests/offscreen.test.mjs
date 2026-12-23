import test from 'node:test';
import assert from 'node:assert/strict';
import { MSG } from '../extension/lib/protocol.js';
import { UPLOAD_GRANULARITY } from '../extension/lib/config.js';
import { performUpload } from '../extension/offscreen/offscreen.js';
import { fakeOpfs, jsonRes, stubFetch, stubGlobal } from './helpers.mjs';

/** Uploads a pending OPFS recording against queued Drive responses and records every message sent. */
async function uploadPending(t, responses) {
  const file = new Blob([new Uint8Array(UPLOAD_GRANULARITY + 100)], { type: 'video/webm' });
  const opfs = fakeOpfs();
  opfs.files.set('pending-recording.webm', file);
  const messages = [];
  stubFetch(t, responses);
  stubGlobal(t, 'chrome', { runtime: { async sendMessage(msg) { messages.push(msg); return { ok: true }; } } });
  stubGlobal(t, 'navigator', { storage: { getDirectory: opfs.getDirectory } });
  await performUpload({
    file,
    fileName: 'clip.webm',
    folderId: 'folder-1',
    sessionUrl: null,
    token: 'tok-1',
    uploadOptions: { sliceBytes: UPLOAD_GRANULARITY, sleep: async () => {} }
  });
  return { file, messages, opfs };
}

test('offscreen performUpload starts progress at 0, emits session, and deletes OPFS only after success', async (t) => {
  const { file, messages, opfs } = await uploadPending(t, [
    jsonRes(200, {}, { Location: 'https://upload.example/offscreen-s1' }),
    jsonRes(308, {}, { Range: `bytes=0-${UPLOAD_GRANULARITY - 1}` }),
    jsonRes(200, { id: 'file-offscreen-ok' })
  ]);
  const progress = messages.filter((m) => m.type === MSG.UPLOAD_PROGRESS).map((m) => m.payload.uploadedBytes);
  assert.equal(progress[0], 0, 'first progress report must be 0, not full file size');
  assert.equal(progress.at(-1), file.size);
  assert.ok(messages.some((m) => m.type === MSG.UPLOAD_SESSION && m.payload.sessionUrl === 'https://upload.example/offscreen-s1'));
  assert.ok(messages.some((m) => m.type === MSG.RECORDING_COMPLETE && m.payload.fileId === 'file-offscreen-ok'));
  assert.equal(opfs.files.has('pending-recording.webm'), false, 'OPFS file deleted after upload succeeds');
});

test('offscreen performUpload keeps OPFS file on disk and reports sessionUrl when upload fails', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { messages, opfs } = await uploadPending(t, [
    jsonRes(200, {}, { Location: 'https://upload.example/offscreen-fail' }),
    jsonRes(403, { error: { message: 'quota exceeded' } })
  ]);
  const errMsg = messages.find((m) => m.type === MSG.RECORDING_ERROR);
  assert.ok(errMsg);
  assert.equal(errMsg.payload.hasPendingRecording, true);
  assert.equal(errMsg.payload.sessionUrl, 'https://upload.example/offscreen-fail');
  assert.equal(opfs.files.has('pending-recording.webm'), true, 'OPFS file must stay on disk after failed upload');
});
