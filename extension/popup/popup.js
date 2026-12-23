import { MSG, STATUS, STORAGE_LOCAL, TARGET, normalizeSettings } from '../lib/protocol.js';
import { readPendingRecording } from '../lib/recording-store.js';

const VIEWS = ['onboarding', 'ready', 'recording', 'uploading', 'done', 'error'];
const pad = (n) => String(n).padStart(2, '0');
const fmtMb = (bytes) => ((bytes || 0) / (1024 * 1024)).toFixed(1);

export function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  return h ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

export function formatUploadProgress(s) {
  if (s?.totalBytes > 0) return `${fmtMb(s.uploadedBytes)} / ${fmtMb(s.totalBytes)} MB uploaded`;
  return `${fmtMb(s?.uploadedBytes)} MB uploaded`;
}

export function mountPopup({
  document: doc = globalThis.document,
  window: win = globalThis.window,
  chrome: api = globalThis.chrome,
  navigator: nav = globalThis.navigator,
  readPending = readPendingRecording
} = {}) {
  const $ = (id) => doc.getElementById(id);
  const modeButtons = [...doc.querySelectorAll('.seg')];
  const timers = {};

  let settings = normalizeSettings(null);
  let state = null;
  let micStatus = null; // Live PermissionStatus: its state tracks later grants.
  let startingSince = 0;
  let stopping = false;
  let signingIn = false;
  let destroyed = false;

  function destroy() {
    destroyed = true;
    Object.values(timers).forEach(clearTimeout);
    micStatus?.removeEventListener('change', render);
  }

  async function send(type, payload = {}) {
    const res = await api.runtime.sendMessage({ type, target: TARGET.BACKGROUND, payload });
    if (res === undefined) throw new Error('No response from DriveClip background.');
    if (res.ok === false) throw new Error(res.error);
    return res;
  }

  const showError = (id, msg) => { $(id).textContent = msg; $(id).hidden = !msg; };

  function updateTimer() {
    if (state?.status === STATUS.RECORDING) $('timer').textContent = fmtTime(Date.now() - (state.startedAt || Date.now()));
  }

  /** Fills in every view from state, then reveals the current one. */
  function render() {
    if (!state) return;
    if (startingSince && Date.now() - startingSince > 20000) {
      startingSince = 0;
      showError('ready-error', 'Recording did not start. Try again.');
    }
    if (state.status !== STATUS.IDLE) startingSince = 0;
    if (state.status !== STATUS.RECORDING) stopping = false;

    const hasPending = Boolean(state.hasPendingRecording);
    let view = stopping ? STATUS.UPLOADING : state.status;
    if (view === STATUS.IDLE) view = 'ready';
    if (!state.onboarded && !hasPending) view = 'onboarding';
    for (const name of VIEWS) $(`view-${name}`).hidden = name !== view;

    $('btn-signin').disabled = signingIn;
    $('signin-status').hidden = !signingIn;
    if (view === 'onboarding' && state.error) showError('signin-error', state.error);

    const micBlocked = settings.mic && micStatus && micStatus.state !== 'granted';
    $('mic-notice-onboarding').hidden = !micBlocked;
    $('mic-notice-ready').hidden = !micBlocked;
    $('mic-toggle').checked = settings.mic;
    modeButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === settings.mode)));
    $('btn-record').disabled = startingSince > 0;
    $('record-label').textContent = startingSince ? 'Starting…' : 'Start recording';

    updateTimer();
    $('uploaded-bytes').textContent = formatUploadProgress(state);

    $('share-link').value = state.shareLink || '';
    $('drive-link').href = state.driveLink || '#';
    $('drive-link').hidden = !state.driveLink;

    $('error-message').textContent = state.error || 'Something went wrong.';
    $('pending-note').hidden = !hasPending;
    $('pending-actions').hidden = !hasPending;
    $('btn-retry').textContent = hasPending ? 'Try again' : 'Back';
  }

  async function refresh() {
    try {
      state = await send(MSG.GET_STATE);
    } catch (err) {
      state ||= { status: STATUS.ERROR, error: err.message, onboarded: true };
    }
    render();
  }

  function updateSettings(patch) {
    Object.assign(settings, patch);
    render();
    return api.storage.local.set({ [STORAGE_LOCAL.SETTINGS]: settings });
  }

  /** Disables a button while its action runs, reporting failures in the error view. */
  const onClick = (button, action, afterwards = refresh) => button.addEventListener('click', async () => {
    button.disabled = true;
    await action().catch((err) => { $('error-message').textContent = err.message; });
    button.disabled = false;
    await afterwards();
  });

  $('btn-signin').addEventListener('click', async () => {
    signingIn = true;
    showError('signin-error', '');
    render();
    await send(MSG.SIGN_IN).catch((err) => showError('signin-error', err.message));
    signingIn = false;
    await refresh();
  });

  modeButtons.forEach((b) => b.addEventListener('click', () => updateSettings({ mode: b.dataset.mode })));
  $('mic-toggle').addEventListener('change', () => updateSettings({ mic: $('mic-toggle').checked }));

  doc.querySelectorAll('[data-mic-enable]').forEach((b) => b.addEventListener('click', async () => {
    await api.tabs.create({ url: api.runtime.getURL('permissions/mic.html') }).catch(() => {});
    win.close();
  }));

  $('btn-record').addEventListener('click', async () => {
    startingSince = Date.now();
    showError('ready-error', '');
    render();
    await send(MSG.START_RECORDING, { ...settings, devicePixelRatio: win.devicePixelRatio || 1 }).catch((err) => {
      startingSince = 0;
      showError('ready-error', err.message);
    });
    await refresh();
  });

  $('btn-stop').addEventListener('click', async () => {
    stopping = true;
    render();
    await send(MSG.STOP_RECORDING).catch(() => {});
    await refresh();
  });

  $('btn-copy').addEventListener('click', async () => {
    const link = $('share-link').value;
    if (!link) return;
    try { await nav.clipboard.writeText(link); }
    catch { $('share-link').select(); return; }
    $('btn-copy').textContent = 'Copied';
    clearTimeout(timers.copy);
    timers.copy = setTimeout(() => { $('btn-copy').textContent = 'Copy link'; }, 1500);
  });

  $('share-link').addEventListener('focus', () => $('share-link').select());

  onClick($('btn-new'), () => send(MSG.RESET));
  onClick($('btn-retry'), () => send(state.hasPendingRecording ? MSG.RETRY_UPLOAD : MSG.RESET));
  onClick($('btn-discard'), () => send(MSG.DISCARD_RECORDING));
  onClick($('btn-save-local'), async () => {
    const file = await readPending();
    if (!file) throw new Error('Saved recording was not found on disk.');
    const url = URL.createObjectURL(file);
    Object.assign(doc.createElement('a'), { href: url, download: state.pendingFileName }).click();
    timers.revoke = setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }, () => {});

  const ready = (async () => {
    settings = normalizeSettings((await api.storage.local.get(STORAGE_LOCAL.SETTINGS))[STORAGE_LOCAL.SETTINGS]);
    micStatus = await nav.permissions?.query({ name: 'microphone' }).catch(() => null);
    micStatus?.addEventListener('change', render);
    await refresh();
    if (destroyed) return;
    timers.poll = setInterval(refresh, 1000);
    timers.tick = setInterval(updateTimer, 250);
  })();

  return { ready, refresh, render, destroy };
}

if (globalThis.document) mountPopup();
