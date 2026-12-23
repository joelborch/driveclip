import { ensureRecordingsFolder, verifyRecordingsFolder } from '../lib/drive.js';
import { deletePendingRecording } from '../lib/recording-store.js';
import { MSG, STATUS, STORAGE_LOCAL, STORAGE_SESSION, TARGET, freshState, pendingErrorState } from '../lib/protocol.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';

let state = freshState();
let creatingOffscreen = null;
// Serializes state + pendingRecording mutations so concurrent upload-progress and
// recording-complete/recording-error messages can never interleave out of order.
let stateChain = Promise.resolve();

function enqueueState(task) {
  const run = stateChain.then(task);
  stateChain = run.catch(() => {});
  return run;
}

/** Wraps a message handler so its whole body runs in the state queue. */
const queued = (handler) => (payload) => enqueueState(() => handler(payload));

const isActive = () => state.status === STATUS.RECORDING || state.status === STATUS.UPLOADING;

async function setState(patch) {
  state = { ...state, ...patch };
  await chrome.storage.session.set({ [STORAGE_SESSION.STATE]: state });
  if (isActive()) await chrome.action.setBadgeBackgroundColor({ color: '#e5322d' });
  await chrome.action.setBadgeText({ text: isActive() ? 'REC' : '' });
}

const readKey = async (area, key) => (await area.get(key))[key];
const readFolderId = () => readKey(chrome.storage.local, STORAGE_LOCAL.FOLDER_ID);
const readPending = () => readKey(chrome.storage.local, STORAGE_LOCAL.PENDING);
const writePending = (pending) => chrome.storage.local.set({ [STORAGE_LOCAL.PENDING]: pending });
const clearPending = () => chrome.storage.local.remove(STORAGE_LOCAL.PENDING);

async function patchPending(patch) {
  const pending = await readPending();
  if (pending) await writePending({ ...pending, ...patch });
}

/** Shows the recovery error while an un-uploaded recording is still on disk, otherwise `fallback` over a fresh state. */
async function settleState(error, fallback = {}) {
  const pending = await readPending();
  const { onboarded } = state;
  await setState(pending ? pendingErrorState(pending, { error, onboarded }) : freshState({ onboarded, ...fallback }));
}

// Reset stale recording/uploading state only when no offscreen document is alive.
// Never discard an un-uploaded pendingRecording saved on disk.
const ready = enqueueState(async () => {
  state = freshState(await readKey(chrome.storage.session, STORAGE_SESSION.STATE));
  if (isActive() && !(await hasOffscreen())) state = freshState();
  state.onboarded = Boolean(await readFolderId());
  await (isActive() ? setState({}) : settleState(state.error, state));
});

chrome.runtime.onStartup.addListener(() => {
  ready.then(() => enqueueState(async () => {
    await closeOffscreen();
    await settleState();
  }));
});

// --- auth & folder verification ---

const getAuthToken = (interactive) => new Promise((resolve, reject) => {
  const scopes = ['https://www.googleapis.com/auth/drive.file'];
  chrome.identity.getAuthToken({ interactive, scopes }, (token) => {
    if (chrome.runtime.lastError || !token) reject(new Error(chrome.runtime.lastError?.message || 'Could not get a Google access token.'));
    else resolve(token);
  });
});

async function freshToken(interactive = false) {
  const token = await getAuthToken(interactive);
  await chrome.storage.session.set({ [STORAGE_SESSION.TOKEN]: token });
  return token;
}

async function evictAndRefreshToken() {
  const bad = await readKey(chrome.storage.session, STORAGE_SESSION.TOKEN);
  if (bad) await new Promise((r) => chrome.identity.removeCachedAuthToken({ token: bad }, r));
  else await new Promise((r) => chrome.identity.clearAllCachedAuthTokens(r));
  return freshToken();
}

/** Verifies sign-in token and recordings folder before starting capture or retrying upload. */
async function verifyTokenAndFolder(folderId) {
  let token = await freshToken();
  try {
    await verifyRecordingsFolder(token, folderId);
  } catch (err) {
    if (err?.status !== 401) throw err;
    token = await evictAndRefreshToken();
    await verifyRecordingsFolder(token, folderId);
  }
  return token;
}

// --- offscreen lifecycle ---

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  creatingOffscreen ||= chrome.offscreen.createDocument({
    url: OFFSCREEN_URL, reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'], justification: 'Screen recording and upload'
  });
  try { await creatingOffscreen; } finally { creatingOffscreen = null; }
}

async function closeOffscreen() {
  try { if (await hasOffscreen()) await chrome.offscreen.closeDocument(); } catch {}
}

const sendToOffscreen = (type, payload = {}) => chrome.runtime.sendMessage({ type, target: TARGET.OFFSCREEN, payload });

/** Retries while a just-created offscreen document is still loading its listener. */
const sendWhenLoaded = (type, payload, attempt = 1) => sendToOffscreen(type, payload).catch(async (err) => {
  if (attempt >= 5 || !/Receiving end does not exist|Could not establish connection/i.test(err?.message || '')) throw err;
  await new Promise((r) => setTimeout(r, 100 * attempt));
  return sendWhenLoaded(type, payload, attempt + 1);
});

async function requestOffscreen(type, payload, fallbackError) {
  const response = await sendWhenLoaded(type, payload);
  if (!response?.ok) throw new Error(response?.error || fallbackError);
}

// --- recording ---

const pad = (n) => String(n).padStart(2, '0');
const buildFileName = (d = new Date()) =>
  `DriveClip ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.webm`;

const chooseDesktopStreamId = () => new Promise((resolve, reject) => {
  chrome.desktopCapture.chooseDesktopMedia(['screen', 'window', 'tab', 'audio'], (id) => {
    if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
    else if (!id) reject(new Error('Screen capture was cancelled.'));
    else resolve(id);
  });
});

async function handleStartRecording({ mode, mic, devicePixelRatio }) {
  if (await readPending()) {
    throw new Error('A previous recording is still waiting to upload. Retry, save locally, or discard it first.');
  }
  const folderId = await readFolderId();
  if (!folderId) throw new Error('Connect Google Drive before recording.');

  // Verify OAuth token and target folder BEFORE capturing so bad sign-in or a trashed folder fails immediately.
  const token = await verifyTokenAndFolder(folderId).catch(async (err) => {
    if (err?.folderMissing) {
      await enqueueState(async () => {
        await chrome.storage.local.remove(STORAGE_LOCAL.FOLDER_ID);
        await setState({ onboarded: false, error: err.message });
      });
    }
    throw err;
  });

  let streamId;
  let captureSize = null;
  if (mode === 'tab') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active tab to record.');
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const scale = Math.min(Math.max(devicePixelRatio || 1, 1), 3);
    if (tab.width && tab.height) {
      captureSize = { minWidth: Math.min(3840, Math.round(tab.width * scale)), minHeight: Math.min(2160, Math.round(tab.height * scale)) };
    }
  } else {
    streamId = await chooseDesktopStreamId();
  }

  await ensureOffscreen();
  const job = { mode, mic: Boolean(mic), streamId, captureSize, token, folderId, fileName: buildFileName() };
  await requestOffscreen(MSG.OFFSCREEN_START, job, 'The recorder could not start.').catch(async (err) => {
    await closeOffscreen();
    throw err;
  });
  await enqueueState(() => setState(freshState({ status: STATUS.RECORDING, startedAt: Date.now(), onboarded: true })));
}

async function handleRetryUpload() {
  const pending = await readPending();
  if (!pending) throw new Error('No saved recording found to retry.');
  const { fileName, sessionUrl = null, uploadedBytes, totalBytes } = pending;
  const folderId = pending.folderId || await readFolderId();
  if (!folderId) throw new Error('Connect Google Drive before retrying upload.');

  const token = await verifyTokenAndFolder(folderId);
  await ensureOffscreen();
  await enqueueState(() => setState({
    status: STATUS.UPLOADING,
    error: null,
    uploadedBytes,
    totalBytes,
    hasPendingRecording: true,
    pendingFileName: fileName
  }));
  const job = { token, folderId, fileName, sessionUrl };
  await requestOffscreen(MSG.OFFSCREEN_RETRY_UPLOAD, job, 'Could not restart upload.').catch(async (err) => {
    await failRecording(err.message);
    throw err;
  });
}

const failRecording = (message, uploadDetails = {}) => enqueueState(async () => {
  await closeOffscreen();
  await patchPending(uploadDetails);
  await settleState(message, { status: STATUS.ERROR, error: message });
});

// --- message router ---

// Handlers that return nothing are answered with { ok: true }.
export const MESSAGE_HANDLERS = Object.freeze({
  [MSG.SIGN_IN]: async () => {
    const folderId = await ensureRecordingsFolder(await freshToken(true));
    await enqueueState(async () => {
      await chrome.storage.local.set({ [STORAGE_LOCAL.FOLDER_ID]: folderId });
      const pending = await readPending();
      if (pending && !pending.folderId) await patchPending({ folderId });
      await setState({ onboarded: true, error: null });
    });
    return { ok: true, folderId };
  },
  [MSG.GET_STATE]: () => state,
  [MSG.START_RECORDING]: handleStartRecording,
  [MSG.STOP_RECORDING]: async () => {
    await enqueueState(() => setState({ status: STATUS.UPLOADING, uploadedBytes: 0 }));
    await sendToOffscreen(MSG.OFFSCREEN_STOP).catch((err) => failRecording(err?.message || 'Lost contact with the recorder.'));
  },
  [MSG.RETRY_UPLOAD]: handleRetryUpload,
  [MSG.DISCARD_RECORDING]: queued(async () => {
    // Rejects when no offscreen document is open, which leaves nothing to discard there.
    await sendToOffscreen(MSG.OFFSCREEN_DISCARD_RECORDING).catch(() => {});
    await deletePendingRecording().catch(() => {});
    await clearPending();
    await closeOffscreen();
    await setState(freshState({ onboarded: state.onboarded }));
  }),
  [MSG.RESET]: queued(() => settleState(state.error)),
  [MSG.RECORDING_STARTED]: queued(async () => {
    if (state.status === STATUS.RECORDING) return;
    await setState({ status: STATUS.RECORDING, startedAt: state.startedAt || Date.now(), error: null });
  }),
  [MSG.RECORDING_SAVED]: queued(async ({ fileName = buildFileName(), folderId, totalBytes = 0 }) => {
    await writePending({
      fileName,
      folderId: folderId || await readFolderId(),
      totalBytes,
      sessionUrl: null,
      uploadedBytes: 0
    });
    await setState({
      status: STATUS.UPLOADING,
      uploadedBytes: 0,
      totalBytes,
      hasPendingRecording: true,
      pendingFileName: fileName
    });
  }),
  [MSG.UPLOAD_SESSION]: queued(async ({ sessionUrl }) => {
    if (state.status === STATUS.UPLOADING && sessionUrl) await patchPending({ sessionUrl });
  }),
  [MSG.UPLOAD_PROGRESS]: queued(async ({ uploadedBytes = state.uploadedBytes, totalBytes = state.totalBytes }) => {
    // Ignore late progress events after upload has already completed or reset.
    if (state.status !== STATUS.UPLOADING) return;
    await patchPending({ uploadedBytes, totalBytes });
    await setState({ uploadedBytes, totalBytes });
  }),
  [MSG.RECORDING_COMPLETE]: queued(async ({ fileId = null, shareLink = null, driveLink = null }) => {
    await clearPending();
    await closeOffscreen();
    await setState(freshState({ status: STATUS.DONE, onboarded: state.onboarded, fileId, shareLink, driveLink }));
  }),
  [MSG.RECORDING_ERROR]: ({ message, hasPendingRecording, ...uploadDetails }) =>
    failRecording(message || 'Recording failed.', hasPendingRecording ? uploadDetails : {}),
  [MSG.NEED_TOKEN]: async () => ({ token: await evictAndRefreshToken() })
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== TARGET.BACKGROUND || !Object.hasOwn(MESSAGE_HANDLERS, message.type)) return;
  ready.then(() => MESSAGE_HANDLERS[message.type](message.payload || {})).then(
    (response) => sendResponse(response ?? { ok: true }),
    (err) => {
      console.error(`DriveClip: ${message.type} failed`, err);
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  );
  return true;
});
