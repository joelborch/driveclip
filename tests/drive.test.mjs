import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureRecordingsFolder, verifyRecordingsFolder, uploadRecording } from '../extension/lib/drive.js';
import { UPLOAD_GRANULARITY } from '../extension/lib/config.js';
import { jsonRes, stubFetch } from './helpers.mjs';

const errorRes = (status, message) => jsonRes(status, { error: { message } });
const sessionRes = (url) => jsonRes(200, {}, { Location: url });
const committedRes = (bytes) => jsonRes(308, {}, { Range: `bytes=0-${bytes - 1}` });

const upload = (total, options) => uploadRecording({
  blob: new Blob([new Uint8Array(total)], { type: 'video/webm' }),
  name: 'clip.webm',
  folderId: 'folder-1',
  getFreshToken: async () => 'tok-1',
  sliceBytes: UPLOAD_GRANULARITY,
  sleep: async () => {},
  ...options
});

test('ensureRecordingsFolder returns existing folder id when found', async (t) => {
  const calls = stubFetch(t, [jsonRes(200, { files: [{ id: 'folder-existing' }] })]);
  const id = await ensureRecordingsFolder('tok');
  assert.equal(id, 'folder-existing');
  assert.equal(calls.length, 1);
});

test('ensureRecordingsFolder creates and shares folder when missing', async (t) => {
  const calls = stubFetch(t, [
    jsonRes(200, { files: [] }),
    jsonRes(200, { id: 'folder-new' }),
    jsonRes(200, { id: 'perm-1' })
  ]);
  const id = await ensureRecordingsFolder('tok');
  assert.equal(id, 'folder-new');
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /folder-new\/permissions/);
});

test('verifyRecordingsFolder rejects 401 bad token, 404 deleted folder, and trashed folder', async (t) => {
  stubFetch(t, [
    jsonRes(200, { id: 'folder-ok', trashed: false }),
    errorRes(401, 'Invalid Credentials'),
    errorRes(404, 'File not found'),
    jsonRes(200, { id: 'folder-trashed', trashed: true })
  ]);
  assert.equal(await verifyRecordingsFolder('good-tok', 'folder-ok'), 'folder-ok');
  await assert.rejects(() => verifyRecordingsFolder('bad-tok', 'folder-ok'), (e) => e.status === 401);
  await assert.rejects(() => verifyRecordingsFolder('good-tok', 'folder-gone'), (e) => e.folderMissing === true);
  await assert.rejects(() => verifyRecordingsFolder('good-tok', 'folder-trashed'), (e) => e.folderMissing === true);
});

test('uploadRecording sends 256 KiB-aligned chunks, handles HTTP 308, and reports progress starting at 0', async (t) => {
  const total = UPLOAD_GRANULARITY * 2 + 1000; // 525,288 bytes -> 3 chunks
  const progress = [];
  const sessions = [];
  const calls = stubFetch(t, [
    sessionRes('https://upload.example/s1'),
    committedRes(UPLOAD_GRANULARITY),
    committedRes(UPLOAD_GRANULARITY * 2),
    jsonRes(200, { id: 'file-chunked-1' })
  ]);
  const result = await upload(total, { onProgress: (b) => progress.push(b), onSession: (u) => sessions.push(u) });
  assert.deepEqual(result, { fileId: 'file-chunked-1' });
  assert.deepEqual(sessions, ['https://upload.example/s1']);
  assert.deepEqual(progress, [0, UPLOAD_GRANULARITY, UPLOAD_GRANULARITY * 2, total]);
  assert.equal(calls[1].headers['Content-Range'], `bytes 0-${UPLOAD_GRANULARITY - 1}/${total}`);
  assert.equal(calls[2].headers['Content-Range'], `bytes ${UPLOAD_GRANULARITY}-${UPLOAD_GRANULARITY * 2 - 1}/${total}`);
  assert.equal(calls[3].headers['Content-Range'], `bytes ${UPLOAD_GRANULARITY * 2}-${total - 1}/${total}`);
});

test('uploadRecording queries Drive offset after 5xx/429/network errors with backoff and resumes without resending committed bytes', async (t) => {
  const total = UPLOAD_GRANULARITY * 3 + 512;
  const waits = [];
  const partialCommit = UPLOAD_GRANULARITY + 65536;
  const calls = stubFetch(t, [
    sessionRes('https://upload.example/s2'),
    // Chunk 1 succeeds
    committedRes(UPLOAD_GRANULARITY),
    // Chunk 2 fails 4 times (> 3 tries) with 503, 429, network error, 502; Drive partially commits 64 KiB on the first retry
    errorRes(503, 'unavailable'),
    committedRes(partialCommit),
    errorRes(429, 'rate limit'),
    committedRes(partialCommit),
    () => { throw new Error('network reset'); },
    committedRes(partialCommit),
    errorRes(502, 'bad gateway'),
    committedRes(partialCommit),
    // Resumed chunk from committed offset succeeds (still non-final -> 308)
    committedRes(partialCommit + UPLOAD_GRANULARITY),
    // Final remaining tail completes -> 200
    jsonRes(200, { id: 'file-resumed-1' })
  ]);
  const result = await upload(total, { sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual(result, { fileId: 'file-resumed-1' });
  assert.deepEqual(waits, [1000, 2000, 4000, 8000]);
  // Status query asked Drive for committed bytes
  assert.equal(calls[3].headers['Content-Range'], `bytes */${total}`);
  // Next PUT started at the committed offset (UPLOAD_GRANULARITY + 65536), NOT byte 0
  assert.equal(calls[4].headers['Content-Range'], `bytes ${partialCommit}-${partialCommit + UPLOAD_GRANULARITY - 1}/${total}`);
  // Final PUT sent only the remaining tail
  assert.equal(calls[11].headers['Content-Range'], `bytes ${partialCommit + UPLOAD_GRANULARITY}-${total - 1}/${total}`);
});

test('uploadRecording resumes an existing sessionUrl on retry and refreshes expired 401 tokens', async (t) => {
  const total = UPLOAD_GRANULARITY + 128;
  let tokens = 0;
  const calls = stubFetch(t, [
    // Initial status query hits 401 -> token refreshes -> Drive reports first chunk already committed
    errorRes(401, 'expired'),
    committedRes(UPLOAD_GRANULARITY),
    // Only the final 128-byte tail is sent
    jsonRes(200, { id: 'file-retry-ok' })
  ]);
  const result = await upload(total, {
    sessionUrl: 'https://upload.example/existing',
    getFreshToken: async (force) => (force ? `tok-${++tokens}` : `tok-${tokens || ++tokens}`)
  });
  assert.deepEqual(result, { fileId: 'file-retry-ok' });
  assert.equal(calls.length, 3);
  assert.equal(calls[1].headers.Authorization, 'Bearer tok-2');
  assert.equal(calls[2].headers['Content-Range'], `bytes ${UPLOAD_GRANULARITY}-${total - 1}/${total}`);
});

test('uploadRecording retries transient 503 during initial offset query when resuming a session', async (t) => {
  const waits = [];
  const calls = stubFetch(t, [
    errorRes(503, 'backend error'),
    committedRes(UPLOAD_GRANULARITY),
    jsonRes(200, { id: 'file-query-retry-ok' })
  ]);
  const result = await upload(UPLOAD_GRANULARITY + 64, {
    sessionUrl: 'https://upload.example/existing-2',
    sleep: async (ms) => { waits.push(ms); }
  });
  assert.deepEqual(result, { fileId: 'file-query-retry-ok' });
  assert.deepEqual(waits, [1000]);
  assert.equal(calls.length, 3);
});

test('uploadRecording: 401 refresh does not consume transient retries and chunk recovery shares retry budget', async (t) => {
  const waits = [];
  let tokenCalls = 0;
  // Session creation: 401 -> refresh -> 503 -> retry -> 200 (works with maxRetries=1 because 401 did not burn the retry).
  // Chunk 1: 503 -> sleep(1s), recovery query gets 503 -> sleep(2s, shared budget), recovery query returns 308 -> retry chunk -> 200.
  stubFetch(t, [
    errorRes(401, 'expired'),
    errorRes(503, 'busy'),
    sessionRes('https://upload.example/budget-1'),
    errorRes(503, 'chunk transient'),
    errorRes(503, 'query transient'),
    committedRes(UPLOAD_GRANULARITY),
    jsonRes(200, { id: 'file-budget-ok' })
  ]);
  const result = await upload(UPLOAD_GRANULARITY + 64, {
    getFreshToken: async (force) => { tokenCalls += 1; return force ? 'tok-fresh' : 'tok-stale'; },
    maxRetries: 2,
    sleep: async (ms) => { waits.push(ms); }
  });
  assert.deepEqual(result, { fileId: 'file-budget-ok' });
  assert.equal(tokenCalls, 2);
  // Session creation backoff = [1000]; chunk + recovery query share [1000, 2000] (no reset back to 1000).
  assert.deepEqual(waits, [1000, 1000, 2000]);
});
