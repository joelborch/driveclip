import { ensureRecordingsFolder, verifyRecordingsFolder } from '../lib/drive.js';
import { deletePendingRecording } from '../lib/recording-store.js';
import {
  MSG,
  STATUS,
  STORAGE_LOCAL,
  STORAGE_SESSION,
  TARGET,
  freshState,
  pendingErrorState
} from '../lib/protocol.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const SCOPES = ['https://www.googleapis.com/auth/drive.file'];

let state = freshState();
let creatingOffscreen = null;
// Serializes state + pendingRecording mutations so concurrent upload-progress and
// recording-complete/recording-error messages can never interleave out of order.
let stateChain = Promise.resolve();

function enqueueState(task) {
  const run = stateChain.then(task, task);
  stateChain = run.catch(() => {});
  return run;
}

async function setState(patch) {
  state = { ...state, ...patch };
  await chrome.storage.session.set({ [STORAGE_SESSION.STATE]: state });
  const active = state.status === STATUS.RECORDING || state.status === STATUS.UPLOADING;
  if (active) await chrome.action.setBadgeBackgroundColor({ color: '#e5322d' });
  await chrome.action.setBadgeText({ text: active ? 'REC' : '' });
  return state;
}

async function readPending() {
  return (await chrome.storage.local.get(STORAGE_LOCAL.PENDING))[STORAGE_LOCAL.PENDING] || null;
}

async function writePending(pending) {
  if (pending) await chrome.storage.local.set({ [STORAGE_LOCAL.PENDING]: pending });
  else await chrome.storage.local.remove(STORAGE_LOCAL.PENDING);
}

// Reset stale recording/uploading state only when no offscreen document is alive.
// Never discard an un-uploaded pendingRecording saved on disk.
const ready = enqueueState(async () => {
  const storedLocal = await chrome.storage.local.get([STORAGE_LOCAL.FOLDER_ID, STORAGE_LOCAL.PENDING]);
  const folderId = storedLocal[STORAGE_LOCAL.FOLDER_ID];
  const pending = storedLocal[STORAGE_LOCAL.PENDING];
  const stored = (await chrome.storage.session.get(STORAGE_SESSION.STATE))[STORAGE_SESSION.STATE];
  state = freshState(stored || {});

  const inFlight = state.status !== STATUS.IDLE && state.status !== STATUS.DONE && state.status !== STATUS.ERROR;
  if (inFlight && !(await hasOffscreen())) {
    state = freshState();
    await closeOffscreen();
  }
  if (pending && state.status !== STATUS.RECORDING && state.status !== STATUS.UPLOADING) {
    state = pendingErrorState(pending, { error: state.error, onboarded: Boolean(folderId) });
  } else {
    state.onboarded = Boolean(folderId);
  }
  await setState({});
});

chrome.runtime.onStartup.addListener(() => {
  ready.then(() => enqueueState(async () => {
    await closeOffscreen();
    const pending = await readPending();
    await setState(pending
      ? pendingErrorState(pending, { onboarded: state.onboarded })
      : freshState({ onboarded: state.onboarded }));
  }));
});

// --- auth & folder verification ---

const getAuthToken = (interactive) => new Promise((resolve, reject) => {
  chrome.identity.getAuthToken({ interactive, scopes: SCOPES }, (token) => {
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
  const bad = (await chrome.storage.session.get(STORAGE_SESSION.TOKEN))[STORAGE_SESSION.TOKEN];
  if (bad) await new Promise((r) => chrome.identity.removeCachedAuthToken({ token: bad }, r));
  else await new Promise((r) => chrome.identity.clearAllCachedAuthTokens(r));
  return freshToken(false);
}

/** Verifies sign-in token and recordings folder before starting capture or retrying upload. */
async function verifyTokenAndFolder(folderId) {
  let token = await freshToken(false);
  try {
    await verifyRecordingsFolder(token, folderId);
    return token;
  } catch (err) {
    if (err?.status !== 401) throw err;
  }
  token = await evictAndRefreshToken();
  await verifyRecordingsFolder(token, folderId);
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

async function sendToOffscreen(type, payload = {}, attempts = 1) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try { return await chrome.runtime.sendMessage({ type, target: TARGET.OFFSCREEN, payload }); }
    catch (err) {
      lastError = err;
      if (i + 1 >= attempts || !/Receiving end does not exist|Could not establish connection/i.test(err?.message || '')) throw err;
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
  }
  throw lastError;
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
  const folderId = (await chrome.storage.local.get(STORAGE_LOCAL.FOLDER_ID))[STORAGE_LOCAL.FOLDER_ID];
  if (!folderId) throw new Error('Connect Google Drive before recording.');

  // Verify OAuth token and target folder BEFORE capturing so bad sign-in or a trashed folder fails immediately.
  let token;
  try {
    token = await verifyTokenAndFolder(folderId);
  } catch (err) {
    if (err?.folderMissing) {
      await enqueueState(async () => {
        await chrome.storage.local.remove(STORAGE_LOCAL.FOLDER_ID);
        await setState({ onboarded: false, error: err.message });
      });
    }
    throw err;
  }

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
  let response;
  try {
    response = await sendToOffscreen(MSG.OFFSCREEN_START, {
      mode, mic: Boolean(mic), streamId, captureSize, token, folderId, fileName: buildFileName()
    }, 5);
  } catch (err) {
    await closeOffscreen();
    throw new Error(err?.message || 'The recorder did not respond.');
  }
  if (!response?.ok) {
    await closeOffscreen();
    throw new Error(response?.error || 'The recorder could not start.');
  }
  await enqueueState(() => setState(freshState({
    status: STATUS.RECORDING,
    startedAt: Date.now(),
    onboarded: true
  })));
}

async function handleRetryUpload() {
  const pending = await readPending();
  if (!pending) throw new Error('No saved recording found to retry.');
  const folderId = pending.folderId || (await chrome.storage.local.get(STORAGE_LOCAL.FOLDER_ID))[STORAGE_LOCAL.FOLDER_ID];
  if (!folderId) throw new Error('Connect Google Drive before retrying upload.');

  const token = await verifyTokenAndFolder(folderId);
  await ensureOffscreen();
  await enqueueState(() => setState({
    status: STATUS.UPLOADING,
    error: null,
    uploadedBytes: pending.uploadedBytes || 0,
    totalBytes: pending.totalBytes || 0,
    hasPendingRecording: true,
    pendingFileName: pending.fileName
  }));

  let response;
  try {
    response = await sendToOffscreen(MSG.OFFSCREEN_RETRY_UPLOAD, {
      token,
      folderId,
      fileName: pending.fileName,
      sessionUrl: pending.sessionUrl || null
    }, 5);
  } catch (err) {
    const msg = err?.message || 'Could not restart upload.';
    await failRecording(msg, true);
    throw new Error(msg);
  }
  if (!response?.ok) {
    await failRecording(response?.error || 'Could not restart upload.', true);
    throw new Error(response?.error || 'Could not restart upload.');
  }
}

async function handleDiscardRecording() {
  return enqueueState(async () => {
    try {
      if (await hasOffscreen()) await sendToOffscreen(MSG.OFFSCREEN_DISCARD_RECORDING).catch(() => {});
    } finally {
      await deletePendingRecording().catch(() => {});
      await writePending(null);
      await closeOffscreen();
    }
    await setState(freshState({ onboarded: state.onboarded }));
  });
}

async function failRecording(message, keepPending = false, details = null) {
  return enqueueState(async () => {
    await closeOffscreen();
    let pending = await readPending();
    if (keepPending && pending) {
      pending = {
        ...pending,
        sessionUrl: details && 'sessionUrl' in details ? details.sessionUrl : pending.sessionUrl,
        uploadedBytes: Number.isFinite(details?.uploadedBytes) ? details.uploadedBytes : (pending.uploadedBytes || 0),
        totalBytes: Number.isFinite(details?.totalBytes) ? details.totalBytes : (pending.totalBytes || 0)
      };
      await writePending(pending);
    }
    await setState(pending
      ? pendingErrorState(pending, { error: message, onboarded: state.onboarded })
      : freshState({ status: STATUS.ERROR, error: message, onboarded: state.onboarded }));
  });
}

// --- message router ---

export const MESSAGE_HANDLERS = Object.freeze({
  [MSG.SIGN_IN]: async () => {
    const token = await freshToken(true);
    const folderId = await ensureRecordingsFolder(token);
    await enqueueState(async () => {
      await chrome.storage.local.set({ [STORAGE_LOCAL.FOLDER_ID]: folderId });
      const pending = await readPending();
      if (pending && !pending.folderId) await writePending({ ...pending, folderId });
      await setState({ onboarded: true, error: null });
    });
    return { ok: true, folderId };
  },
  [MSG.GET_STATE]: async () => state,
  [MSG.START_RECORDING]: async (p) => { await handleStartRecording(p || {}); return { ok: true }; },
  [MSG.STOP_RECORDING]: async () => {
    await enqueueState(() => setState({ status: STATUS.UPLOADING, uploadedBytes: 0 }));
    try { await sendToOffscreen(MSG.OFFSCREEN_STOP); }
    catch (err) { await failRecording(err?.message || 'Lost contact with the recorder.', Boolean(await readPending())); }
    return { ok: true };
  },
  [MSG.RETRY_UPLOAD]: async () => {
    await handleRetryUpload();
    return { ok: true };
  },
  [MSG.DISCARD_RECORDING]: async () => {
    await handleDiscardRecording();
    return { ok: true };
  },
  [MSG.RESET]: async () => {
    await enqueueState(async () => {
      const pending = await readPending();
      await setState(pending
        ? pendingErrorState(pending, { error: state.error, onboarded: state.onboarded })
        : freshState({ onboarded: state.onboarded }));
    });
    return { ok: true };
  },
  [MSG.RECORDING_STARTED]: async () => {
    await enqueueState(async () => {
      if (state.status !== STATUS.RECORDING) {
        await setState({ status: STATUS.RECORDING, startedAt: state.startedAt || Date.now(), error: null });
      }
    });
    return { ok: true };
  },
  [MSG.RECORDING_SAVED]: async (p) => {
    await enqueueState(async () => {
      const folderId = p?.folderId || (await chrome.storage.local.get(STORAGE_LOCAL.FOLDER_ID))[STORAGE_LOCAL.FOLDER_ID];
      const pending = {
        fileName: p?.fileName || buildFileName(),
        folderId,
        totalBytes: p?.totalBytes || 0,
        sessionUrl: null,
        uploadedBytes: 0
      };
      await writePending(pending);
      await setState({
        status: STATUS.UPLOADING,
        uploadedBytes: 0,
        totalBytes: pending.totalBytes,
        hasPendingRecording: true,
        pendingFileName: pending.fileName
      });
    });
    return { ok: true };
  },
  [MSG.UPLOAD_SESSION]: async (p) => {
    await enqueueState(async () => {
      if (state.status !== STATUS.UPLOADING) return;
      const pending = await readPending();
      if (pending && p?.sessionUrl) await writePending({ ...pending, sessionUrl: p.sessionUrl });
    });
    return { ok: true };
  },
  [MSG.UPLOAD_PROGRESS]: async (p) => {
    await enqueueState(async () => {
      // Ignore late progress events after upload has already completed or reset.
      if (state.status !== STATUS.UPLOADING) return;
      const uploadedBytes = p?.uploadedBytes ?? state.uploadedBytes;
      const totalBytes = p?.totalBytes ?? state.totalBytes;
      const pending = await readPending();
      if (pending) await writePending({ ...pending, uploadedBytes, totalBytes });
      await setState({ uploadedBytes, totalBytes });
    });
    return { ok: true };
  },
  [MSG.RECORDING_COMPLETE]: async (p) => {
    await enqueueState(async () => {
      await writePending(null);
      await closeOffscreen();
      await setState(freshState({
        status: STATUS.DONE,
        onboarded: state.onboarded,
        fileId: p?.fileId ?? null,
        shareLink: p?.shareLink ?? null,
        driveLink: p?.driveLink ?? null
      }));
    });
    return { ok: true };
  },
  [MSG.RECORDING_ERROR]: async (p) => {
    await failRecording(p?.message || 'Recording failed.', Boolean(p?.hasPendingRecording), p);
    return { ok: true };
  },
  [MSG.NEED_TOKEN]: async () => ({ token: await evictAndRefreshToken() })
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== TARGET.BACKGROUND) return;
  const handler = Object.hasOwn(MESSAGE_HANDLERS, message.type) ? MESSAGE_HANDLERS[message.type] : null;
  if (!handler) return;
  (async () => {
    await ready;
    try { sendResponse(await handler(message.payload)); }
    catch (err) {
      console.error(`DriveClip: ${message.type} failed`, err);
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
