import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecordingWriter, readPendingRecording, deletePendingRecording } from '../extension/lib/recording-store.js';
import { fakeOpfs } from './helpers.mjs';

test('recording-store streams chunks to OPFS, keeps file for retry/local save, and deletes only on discard/success', async () => {
  const opfs = fakeOpfs();
  const writer = await createRecordingWriter({ getDirectory: opfs.getDirectory });
  await writer.append(new Blob(['chunk-1-']));
  await writer.append(new Blob(['chunk-2']));
  const { totalBytes } = await writer.close();
  assert.equal(totalBytes, 15);

  const file = await readPendingRecording({ getDirectory: opfs.getDirectory });
  assert.ok(file);
  assert.equal(file.size, 15);
  assert.equal(await file.slice(0, 8).text(), 'chunk-1-');
  assert.equal(await file.slice(8, 15).text(), 'chunk-2');

  // File stays on disk across reads until explicitly deleted
  assert.ok(await readPendingRecording({ getDirectory: opfs.getDirectory }));
  await deletePendingRecording({ getDirectory: opfs.getDirectory });
  assert.equal(await readPendingRecording({ getDirectory: opfs.getDirectory }), null);
});
