// Single source of truth for DriveClip message protocol, state machine shapes,
// storage keys, and pure state projections. Pure module (zero chrome.* calls).

export const TARGET = Object.freeze({
  BACKGROUND: 'background',
  OFFSCREEN: 'offscreen'
});

export const STATUS = Object.freeze({
  IDLE: 'idle',
  RECORDING: 'recording',
  UPLOADING: 'uploading',
  DONE: 'done',
  ERROR: 'error'
});

export const STORAGE_LOCAL = Object.freeze({
  FOLDER_ID: 'folderId',
  PENDING: 'pendingRecording',
  SETTINGS: 'settings'
});

export const STORAGE_SESSION = Object.freeze({
  STATE: 'state',
  TOKEN: 'currentToken'
});

export const MSG = Object.freeze({
  // popup -> background
  SIGN_IN: 'sign-in',
  GET_STATE: 'get-state',
  START_RECORDING: 'start-recording',
  STOP_RECORDING: 'stop-recording',
  RETRY_UPLOAD: 'retry-upload',
  DISCARD_RECORDING: 'discard-recording',
  RESET: 'reset',
  // offscreen -> background
  RECORDING_STARTED: 'recording-started',
  RECORDING_SAVED: 'recording-saved',
  UPLOAD_SESSION: 'upload-session',
  UPLOAD_PROGRESS: 'upload-progress',
  RECORDING_COMPLETE: 'recording-complete',
  RECORDING_ERROR: 'recording-error',
  NEED_TOKEN: 'need-token',
  // background -> offscreen
  OFFSCREEN_START: 'offscreen-start',
  OFFSCREEN_STOP: 'offscreen-stop',
  OFFSCREEN_RETRY_UPLOAD: 'offscreen-retry-upload',
  OFFSCREEN_DISCARD_RECORDING: 'offscreen-discard-recording'
});

export const DEFAULT_PENDING_ERROR = 'Previous upload did not finish. Try again or save locally.';
export const DEFAULT_PENDING_NAME = 'DriveClip recording.webm';

export function freshState(overrides = {}) {
  return {
    status: STATUS.IDLE,
    startedAt: null,
    uploadedBytes: 0,
    totalBytes: 0,
    fileId: null,
    shareLink: null,
    driveLink: null,
    error: null,
    onboarded: false,
    hasPendingRecording: false,
    pendingFileName: null,
    ...overrides
  };
}

/** Projects a disk-backed pendingRecording into canonical ERROR state for the popup. */
export function pendingErrorState(pending, { error = null, onboarded = false } = {}) {
  return freshState({
    status: STATUS.ERROR,
    error: error || DEFAULT_PENDING_ERROR,
    onboarded: Boolean(onboarded),
    hasPendingRecording: true,
    pendingFileName: pending?.fileName || DEFAULT_PENDING_NAME,
    totalBytes: pending?.totalBytes || 0,
    uploadedBytes: pending?.uploadedBytes || 0
  });
}

export function normalizeSettings(saved) {
  return {
    mode: saved?.mode === 'desktop' ? 'desktop' : 'tab',
    mic: typeof saved?.mic === 'boolean' ? saved.mic : true
  };
}
