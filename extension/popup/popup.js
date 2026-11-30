import { MSG, STATUS, STORAGE_LOCAL, TARGET, normalizeSettings } from '../lib/protocol.js';
import { readPendingRecording } from '../lib/recording-store.js';

const VIEWS = [STATUS.IDLE, STATUS.RECORDING, STATUS.UPLOADING, STATUS.DONE, STATUS.ERROR];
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
  const viewNames = ['onboarding', 'ready', 'recording', 'uploading', 'done', 'error'];
  const modeButtons = [...doc.querySelectorAll('.seg')];

  let settings = normalizeSettings(null);
  let state = null;
  let micPermission = 'unknown';
  let micStatus = null;
  let starting = false;
  let startingSince = 0;
  let stopping = false;
  let signingIn = false;
  let copyTimer = null;
  let pollTimer = null;
  let tickTimer = null;
  let destroyed = false;
  const pendingTimeouts = new Set();
  const onMicChange = () => {
    if (destroyed || !micStatus) return;
    micPermission = micStatus.state;
    render();
  };

  function scheduleTimeout(fn, ms) {
    if (destroyed) return null;
    const id = setTimeout(() => { pendingTimeouts.delete(id); if (!destroyed) fn(); }, ms);
    pendingTimeouts.add(id);
    return id;
  }

  function destroy() {
    destroyed = true;
    clearInterval(pollTimer);
    clearInterval(tickTimer);
    clearTimeout(copyTimer);
    for (const id of pendingTimeouts) clearTimeout(id);
    pendingTimeouts.clear();
    win?.removeEventListener?.('unload', destroy);
    micStatus?.removeEventListener?.('change', onMicChange);
  }

  async function send(type, payload = {}) {
    const res = await api.runtime.sendMessage({ type, target: TARGET.BACKGROUND, payload });
    if (res === undefined) throw new Error('No response from DriveClip background.');
    return res;
  }

  const showView = (name) => viewNames.forEach((v) => { $(`view-${v}`).hidden = v !== name; });
  const showError = (id, msg) => { $(id).textContent = msg || ''; $(id).hidden = !msg; };

  function renderSettings() {
    modeButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === settings.mode)));
    $('mic-toggle').checked = settings.mic;
  }

  function renderMicNotice(view) {
    const show = settings.mic && micPermission !== 'granted' && micPermission !== 'unknown';
    $('mic-notice-onboarding').hidden = !(show && view === 'onboarding');
    $('mic-notice-ready').hidden = !(show && view === 'ready');
  }

  function updateTimer() {
    if (state?.status === STATUS.RECORDING) $('timer').textContent = fmtTime(Date.now() - (state.startedAt || Date.now()));
  }

  function render() {
    if (!state) return;
    if (starting && Date.now() - startingSince > 20000) { starting = false; showError('ready-error', 'Recording did not start. Try again.'); }
    if (state.status !== STATUS.IDLE) starting = false;
    if (state.status !== STATUS.RECORDING) stopping = false;

    if (!state.onboarded && !state.hasPendingRecording) {
      showView('onboarding');
      renderMicNotice('onboarding');
      $('btn-signin').disabled = signingIn;
      $('signin-status').hidden = !signingIn;
      if (signingIn) $('signin-status').textContent = 'Waiting for Google…';
      if (state.error) showError('signin-error', state.error);
      return;
    }
    const effective = state.status === STATUS.RECORDING && stopping ? STATUS.UPLOADING : state.status;
    if (effective === STATUS.RECORDING) {
      showView('recording');
      $('btn-stop').disabled = false;
      updateTimer();
    } else if (effective === STATUS.UPLOADING) {
      showView('uploading');
      $('uploaded-bytes').textContent = formatUploadProgress(state);
    } else if (effective === STATUS.DONE) {
      showView('done');
      $('share-link').value = state.shareLink || '';
      $('drive-link').href = state.driveLink || '#';
      $('drive-link').hidden = !state.driveLink;
    } else if (effective === STATUS.ERROR) {
      showView('error');
      $('error-message').textContent = state.error || 'Something went wrong.';
      const hasPending = Boolean(state.hasPendingRecording);
      $('pending-note').hidden = !hasPending;
      $('pending-actions').hidden = !hasPending;
      $('btn-retry').textContent = hasPending ? 'Try again' : 'Back';
    } else {
      showView('ready');
      renderSettings();
      renderMicNotice('ready');
      $('btn-record').disabled = starting;
      $('record-label').textContent = starting ? 'Starting…' : 'Start recording';
    }
  }

  async function refreshMic() {
    try {
      const status = await nav?.permissions?.query?.({ name: 'microphone' });
      if (!status) return;
      micPermission = status.state;
      if (status !== micStatus) {
        micStatus?.removeEventListener?.('change', onMicChange);
        micStatus = status;
        if (!destroyed) status.addEventListener('change', onMicChange);
      }
    } catch { micPermission = 'unknown'; }
  }

  async function refresh() {
    try {
      const next = await send(MSG.GET_STATE);
      if (next?.status && VIEWS.includes(next.status)) { state = next; render(); }
    } catch (err) {
      state ||= { status: STATUS.ERROR, error: err.message, onboarded: true };
      render();
    }
  }

  $('btn-signin').addEventListener('click', async () => {
    signingIn = true; showError('signin-error', ''); render();
    try {
      const res = await send(MSG.SIGN_IN);
      if (!res.ok) showError('signin-error', res.error || 'Could not connect to Google Drive.');
    } catch (err) { showError('signin-error', err.message); }
    finally { signingIn = false; await refresh(); }
  });

  modeButtons.forEach((b) => b.addEventListener('click', async () => {
    settings.mode = b.dataset.mode === 'desktop' ? 'desktop' : 'tab';
    renderSettings();
    await api.storage.local.set({ [STORAGE_LOCAL.SETTINGS]: settings });
  }));

  $('mic-toggle').addEventListener('change', async () => {
    settings.mic = $('mic-toggle').checked;
    await api.storage.local.set({ [STORAGE_LOCAL.SETTINGS]: settings });
    await refreshMic();
    render();
  });

  doc.querySelectorAll('[data-mic-enable]').forEach((b) => b.addEventListener('click', async () => {
    await api.tabs.create({ url: api.runtime.getURL('permissions/mic.html') }).catch(() => {});
    win?.close?.();
  }));

  $('btn-record').addEventListener('click', async () => {
    starting = true; startingSince = Date.now(); showError('ready-error', ''); render();
    try {
      const res = await send(MSG.START_RECORDING, { mode: settings.mode, mic: settings.mic, devicePixelRatio: win?.devicePixelRatio || 1 });
      if (!res.ok) { starting = false; showError('ready-error', res.error || 'Could not start recording.'); }
    } catch (err) { starting = false; showError('ready-error', err.message); }
    await refresh();
  });

  $('btn-stop').addEventListener('click', async () => {
    stopping = true; $('btn-stop').disabled = true; render();
    await send(MSG.STOP_RECORDING).catch(() => {});
    await refresh();
  });

  $('btn-copy').addEventListener('click', async () => {
    const link = $('share-link').value;
    if (!link) return;
    try { await nav.clipboard.writeText(link); }
    catch { $('share-link').select(); return; }
    $('btn-copy').textContent = 'Copied';
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { $('btn-copy').textContent = 'Copy link'; }, 1500);
  });

  $('share-link').addEventListener('focus', () => $('share-link').select());

  $('btn-new').addEventListener('click', async () => {
    $('btn-new').disabled = true;
    await send(MSG.RESET).catch(() => {});
    $('btn-new').disabled = false;
    await refresh();
  });

  $('btn-retry').addEventListener('click', async () => {
    $('btn-retry').disabled = true;
    try {
      if (state?.hasPendingRecording) {
        const res = await send(MSG.RETRY_UPLOAD);
        if (!res?.ok) $('error-message').textContent = res?.error || 'Could not restart upload.';
      } else {
        await send(MSG.RESET);
      }
    } catch (err) {
      $('error-message').textContent = err.message;
    } finally {
      $('btn-retry').disabled = false;
      await refresh();
    }
  });

  $('btn-save-local').addEventListener('click', async () => {
    $('btn-save-local').disabled = true;
    try {
      const file = await readPending();
      if (!file) throw new Error('Saved recording was not found on disk.');
      const url = URL.createObjectURL(file);
      const a = doc.createElement('a');
      a.href = url;
      a.download = state?.pendingFileName || 'DriveClip recording.webm';
      doc.body.appendChild(a);
      a.click();
      a.remove();
      scheduleTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      $('error-message').textContent = err.message;
    } finally {
      $('btn-save-local').disabled = false;
    }
  });

  $('btn-discard').addEventListener('click', async () => {
    $('btn-discard').disabled = true;
    await send(MSG.DISCARD_RECORDING).catch(() => {});
    $('btn-discard').disabled = false;
    await refresh();
  });

  const ready = (async () => {
    const saved = (await api.storage.local.get(STORAGE_LOCAL.SETTINGS))[STORAGE_LOCAL.SETTINGS];
    if (destroyed) return;
    settings = normalizeSettings(saved);
    renderSettings();
    await refreshMic();
    await refresh();
    if (destroyed) return;
    pollTimer = setInterval(refresh, 1000);
    tickTimer = setInterval(updateTimer, 250);
    win?.addEventListener?.('unload', destroy);
  })();

  return { ready, refresh, render, destroy };
}

if (typeof document !== 'undefined' && document.getElementById('view-onboarding')) {
  mountPopup();
}
