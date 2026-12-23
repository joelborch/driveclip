// DriveClip — pure-fetch Google Drive v3 client (no chrome.* APIs).
import { FOLDER_NAME, APP_PROPERTY, UPLOAD_GRANULARITY, UPLOAD_SLICE_BYTES } from './config.js';

const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoffMs = (attempt) => Math.min(1000 * (2 ** attempt), 32_000);
const isTransientError = (err) => !err?.status || err.status === 429 || err.status >= 500;

async function driveError(context, res) {
  let detail = await res.text().catch(() => '');
  try { detail = JSON.parse(detail).error.message || detail; } catch {}
  const err = new Error(`${context} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
  return Object.assign(err, { status: res.status });
}

/** A 404 or 410 from an upload session URL means Drive has dropped the session. */
async function uploadError(context, res) {
  const sessionExpired = res.status === 404 || res.status === 410;
  return Object.assign(await driveError(context, res), { sessionExpired });
}

const authFetch = (url, token, { headers, ...init } = {}) =>
  fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...headers } });

async function postJson(context, url, token, body, headers = {}) {
  const res = await authFetch(url, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8', ...headers },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw await driveError(context, res);
  return res;
}

export async function ensureRecordingsFolder(token) {
  const q = Object.entries(APP_PROPERTY).map(([k, v]) => `appProperties has { key='${k}' and value='${v}' }`).join(' and ');
  const params = new URLSearchParams({ q: `${q} and trashed=false`, spaces: 'drive', fields: 'files(id)', pageSize: '1' });

  const list = await authFetch(`${DRIVE_FILES}?${params}`, token);
  if (!list.ok) throw await driveError('Drive folder lookup', list);
  const existing = (await list.json()).files?.[0]?.id;
  if (existing) return existing;

  const created = await postJson('Drive folder creation', `${DRIVE_FILES}?fields=id`, token, {
    name: FOLDER_NAME,
    mimeType: 'application/vnd.google-apps.folder',
    appProperties: APP_PROPERTY
  });
  const folderId = (await created.json()).id;
  if (!folderId) throw new Error('Drive folder creation returned no id');

  const permissionsUrl = `${DRIVE_FILES}/${encodeURIComponent(folderId)}/permissions?fields=id`;
  await postJson('Drive folder sharing', permissionsUrl, token, { type: 'anyone', role: 'reader' });
  return folderId;
}

/** Verifies the OAuth token is accepted and the target recordings folder exists and is not trashed. */
export async function verifyRecordingsFolder(token, folderId) {
  const missing = (message) => Object.assign(new Error(message), { folderMissing: true });
  const res = await authFetch(`${DRIVE_FILES}/${encodeURIComponent(folderId)}?fields=id,trashed,mimeType`, token);
  if (res.status === 404) throw missing('DriveClip Recordings folder was deleted. Reconnect Google Drive.');
  if (!res.ok) throw await driveError('Drive folder check', res);
  const file = await res.json();
  if (file.trashed) throw missing('DriveClip Recordings folder is in Trash. Restore it or reconnect Google Drive.');
  return file.id;
}

export async function createResumableSession(token, { name, mimeType, folderId, totalBytes }) {
  const metadata = { name, mimeType, parents: [folderId] };
  const res = await postJson('Drive upload session', `${DRIVE_UPLOAD}?uploadType=resumable&fields=id`, token, metadata, {
    'X-Upload-Content-Type': mimeType,
    'X-Upload-Content-Length': String(totalBytes)
  });
  const sessionUrl = res.headers.get('Location');
  if (!sessionUrl) throw new Error('Drive upload session returned no Location header');
  return sessionUrl;
}

function parseCommittedOffset(res) {
  const match = /bytes=0-(\d+)/.exec(res.headers.get('Range') || '');
  return match ? Number(match[1]) + 1 : 0;
}

/** Queries Drive for how many bytes a resumable session has already committed. */
export async function queryUploadOffset(sessionUrl, totalBytes, token) {
  const res = await authFetch(sessionUrl, token, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes */${totalBytes}` }
  });
  if (res.status === 308) return { committed: parseCommittedOffset(res), file: null };
  if (res.ok) return { committed: totalBytes, file: await res.json() };
  throw await uploadError('Drive upload status query', res);
}

/**
 * Uploads a recording Blob/File using Drive's resumable upload protocol in
 * 256 KiB-aligned chunks. Handles HTTP 308 Resume Incomplete, queries Drive for
 * committed bytes after 429/5xx/network errors with exponential backoff so
 * already-uploaded bytes are not resent, refreshes expired tokens on 401, and
 * can resume an existing sessionUrl on retry.
 */
export async function uploadRecording({
  blob,
  name,
  mimeType = 'video/webm',
  folderId,
  sessionUrl = null,
  getFreshToken,
  onProgress = () => {},
  onSession = () => {},
  sliceBytes = UPLOAD_SLICE_BYTES,
  sleep = defaultSleep,
  maxRetries = 6
}) {
  if (!blob?.size) throw new Error('Missing recording blob');
  if (sliceBytes < UPLOAD_GRANULARITY || sliceBytes % UPLOAD_GRANULARITY !== 0) {
    throw new Error(`sliceBytes must be a positive multiple of ${UPLOAD_GRANULARITY}`);
  }

  const total = blob.size;
  let token = await getFreshToken(false);
  let offset = 0;
  let fileId = null;

  const advanceTo = (committed) => {
    offset = Math.min(committed, total);
    onProgress(offset);
  };

  // Refreshes the token on the first 401 and backs off on transient errors until the
  // retry budget runs out. Callers can share a budget and resync before each retry.
  const withRetry = async (operation, budget = { used: 0 }, beforeRetry = () => {}) => {
    let refreshed = false;
    while (true) {
      try {
        return await operation();
      } catch (err) {
        if (err?.status === 401 && !refreshed) {
          refreshed = true;
          token = await getFreshToken(true);
        } else if (isTransientError(err) && budget.used < maxRetries) {
          await sleep(backoffMs(budget.used));
          budget.used += 1;
          await beforeRetry();
        } else {
          throw err;
        }
      }
    }
  };

  const syncWithDrive = async (budget) => {
    const { committed, file } = await withRetry(() => queryUploadOffset(sessionUrl, total, token), budget);
    fileId = file?.id;
    advanceTo(committed);
  };

  /** Sends the next chunk; resolves to Drive's response once it reports the upload complete. */
  const putChunk = async () => {
    if (offset === total) return null; // A resync found every byte already committed.
    const end = Math.min(offset + sliceBytes, total);
    const res = await authFetch(sessionUrl, token, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType, 'Content-Range': `bytes ${offset}-${end - 1}/${total}` },
      body: blob.slice(offset, end)
    }).catch((err) => { throw new Error(`Drive upload failed: ${err.message}`); });
    if (res.ok) return res;
    if (res.status !== 308) throw await uploadError('Drive upload', res);
    const committed = parseCommittedOffset(res);
    advanceTo(committed > offset ? committed : end);
    return null;
  };

  advanceTo(0);
  // If retrying an earlier failed upload, ask Drive how many bytes it already has.
  if (sessionUrl) {
    await syncWithDrive().catch((err) => {
      if (!err?.sessionExpired) throw err;
      sessionUrl = null;
    });
  }
  if (!sessionUrl) {
    sessionUrl = await withRetry(() => createResumableSession(token, { name, mimeType, folderId, totalBytes: total }));
    onSession(sessionUrl);
  }

  const budget = { used: 0 };
  while (offset < total) {
    const finished = await withRetry(putChunk, budget, () => syncWithDrive(budget));
    if (finished) {
      fileId = (await finished.json())?.id;
      if (!fileId) throw new Error('Drive upload completed without returning a file id');
      advanceTo(total);
    }
    budget.used = 0;
  }
  if (!fileId) throw new Error('Drive upload ended without returning a file id');
  return { fileId };
}
