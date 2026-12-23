import { SHARE_BASE, TIMESLICE_MS } from '../lib/config.js';
import { uploadRecording } from '../lib/drive.js';
import { MSG, TARGET } from '../lib/protocol.js';
import { createRecordingWriter, readPendingRecording, deletePendingRecording } from '../lib/recording-store.js';

const MIME_CANDIDATES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
let session = null;
let uploading = false;

export const OFFSCREEN_HANDLERS = Object.freeze({
  [MSG.OFFSCREEN_START]: start,
  [MSG.OFFSCREEN_STOP]: stop,
  [MSG.OFFSCREEN_RETRY_UPLOAD]: retryPendingUpload,
  [MSG.OFFSCREEN_DISCARD_RECORDING]: () => deletePendingRecording()
});

globalThis.chrome?.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
  if (message?.target !== TARGET.OFFSCREEN || !Object.hasOwn(OFFSCREEN_HANDLERS, message.type)) return;
  (async () => OFFSCREEN_HANDLERS[message.type](message.payload || {}))().then(
    () => sendResponse({ ok: true }),
    (err) => sendResponse({ ok: false, error: readableError(err) })
  );
  return true;
});

function computeVideoBitrate(videoTrack) {
  const s = videoTrack?.getSettings();
  const pixels = (s?.width || 1920) * (s?.height || 1080);
  return Math.max(8_000_000, Math.min(25_000_000, Math.round((pixels / (1920 * 1080)) * 10_000_000)));
}

async function start({ mode, mic, streamId, captureSize, token, folderId, fileName }) {
  if (session || uploading) throw new Error('A recording or upload is already in progress');
  if (mode !== 'tab' && mode !== 'desktop') throw new Error(`Unknown capture mode: ${mode}`);
  if (!streamId || !token || !folderId) throw new Error('Missing recording start parameters');

  const s = { mode, folderId, fileName, token, writer: null, stopping: false, finished: false };
  session = s;
  const assertActive = () => { if (s !== session) throw new Error('Recording was cancelled'); };

  try {
    s.captureStream = await capture(mode, streamId, captureSize);
    assertActive();

    if (mic) {
      try {
        s.micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, sampleRate: 48000 }
        });
      } catch (err) {
        console.warn('[DriveClip] microphone unavailable, recording without it', err);
      }
    }

    s.recordedStream = await buildRecordedStream(s);
    assertActive();

    // Stream chunks straight to disk-backed OPFS instead of buffering in RAM.
    s.writer = await createRecordingWriter();
    assertActive();

    s.recorder = new MediaRecorder(s.recordedStream, {
      mimeType: MIME_CANDIDATES.find((t) => MediaRecorder.isTypeSupported(t)),
      videoBitsPerSecond: computeVideoBitrate(s.recordedStream.getVideoTracks()[0]),
      audioBitsPerSecond: 192_000
    });
    s.recorder.ondataavailable = (e) => s.writer.append(e.data).catch((err) => fail(s, err));
    s.recorder.onerror = (e) => fail(s, e.error || new Error('MediaRecorder error'));

    // Chrome's built-in "Stop sharing" button ends the video track directly.
    for (const track of s.captureStream.getVideoTracks()) track.addEventListener('ended', stop);

    s.recorder.start(TIMESLICE_MS);
    notify(MSG.RECORDING_STARTED, {});
  } catch (err) {
    console.error('[DriveClip] start failed', err);
    teardown(s);
    await s.writer?.abort().catch(() => {});
    throw err;
  }
}

function capture(mode, streamId, captureSize) {
  const source = { chromeMediaSource: mode, chromeMediaSourceId: streamId };
  const open = (minSize, withAudio = true) => navigator.mediaDevices.getUserMedia({
    audio: withAudio && { mandatory: source },
    video: { mandatory: { ...source, maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60, ...minSize } }
  });
  if (mode === 'desktop') return open(null).catch(() => open(null, false));
  return captureSize ? open(captureSize).catch(() => open(null)) : open(null);
}

async function buildRecordedStream(s) {
  const tracks = s.captureStream.getVideoTracks();
  if (tracks[0]) tracks[0].contentHint = 'detail';
  const captureAudio = s.captureStream.getAudioTracks();
  const micAudio = s.micStream?.getAudioTracks() ?? [];

  if (captureAudio.length || micAudio.length) {
    const audioContext = new AudioContext();
    s.audioContext = audioContext;
    if (audioContext.state === 'suspended') await audioContext.resume().catch(() => {});
    if (audioContext.state !== 'running') throw new Error('Audio could not be started (audio context is suspended)');
    const mixed = audioContext.createMediaStreamDestination();
    if (captureAudio.length) {
      const src = audioContext.createMediaStreamSource(new MediaStream(captureAudio));
      src.connect(mixed);
      // Tab capture mutes the tab; route back to speakers in tab mode only (desktop would echo).
      if (s.mode === 'tab') src.connect(audioContext.destination);
    }
    if (micAudio.length) audioContext.createMediaStreamSource(new MediaStream(micAudio)).connect(mixed);
    tracks.push(mixed.stream.getAudioTracks()[0]);
  }
  if (!tracks.length) throw new Error('Capture produced no audio or video tracks');
  return new MediaStream(tracks);
}

function stop() {
  const s = session;
  if (!s || s.stopping) return;
  s.stopping = true;
  finish(s).catch((err) => fail(s, err));
}

async function finish(s) {
  if (s.recorder && s.recorder.state !== 'inactive') {
    await new Promise((resolve) => {
      s.recorder.onstop = resolve;
      s.recorder.stop();
    });
  }
  await releaseMedia(s);
  await s.writer.close();
  if (s.finished) return;

  const file = await readPendingRecording();
  if (!file) throw new Error('No video data was captured.');

  const { fileName, folderId, token } = s;
  s.finished = true;
  if (session === s) session = null;

  await notify(MSG.RECORDING_SAVED, { fileName, folderId, totalBytes: file.size });
  await performUpload({ file, fileName, folderId, sessionUrl: null, token });
}

async function retryPendingUpload({ token, folderId, fileName, sessionUrl = null }) {
  if (session || uploading) throw new Error('A recording or upload is already in progress');
  const file = await readPendingRecording();
  if (!file) throw new Error('Saved recording could not be found on disk.');
  performUpload({ file, fileName, folderId, sessionUrl, token });
}

export async function performUpload({ file, fileName, folderId, sessionUrl, token, uploadOptions = {} }) {
  uploading = true;
  let currentToken = token;
  let lastSessionUrl = sessionUrl;
  let lastUploaded = 0;

  try {
    const { fileId } = await uploadRecording({
      blob: file,
      name: fileName,
      folderId,
      sessionUrl,
      ...uploadOptions,
      getFreshToken: async (forceRefresh) => {
        if (!forceRefresh && currentToken) return currentToken;
        const res = await chrome.runtime.sendMessage({ type: MSG.NEED_TOKEN, target: TARGET.BACKGROUND });
        if (!res?.token) throw new Error('Could not refresh the Google access token');
        currentToken = res.token;
        return currentToken;
      },
      onSession: (url) => {
        lastSessionUrl = url;
        notify(MSG.UPLOAD_SESSION, { sessionUrl: url });
      },
      onProgress: (uploadedBytes) => {
        lastUploaded = uploadedBytes;
        notify(MSG.UPLOAD_PROGRESS, { uploadedBytes, totalBytes: file.size });
      }
    });

    await deletePendingRecording();
    notify(MSG.RECORDING_COMPLETE, {
      fileId,
      shareLink: SHARE_BASE + fileId,
      driveLink: `https://drive.google.com/file/d/${fileId}/view`
    });
  } catch (err) {
    console.error('[DriveClip] upload failed (recording kept on disk)', err);
    notify(MSG.RECORDING_ERROR, {
      message: readableError(err),
      hasPendingRecording: true,
      fileName,
      sessionUrl: err?.sessionExpired ? null : lastSessionUrl,
      uploadedBytes: lastUploaded,
      totalBytes: file.size
    });
  } finally {
    uploading = false;
  }
}

function fail(s, err) {
  if (s.finished) return;
  s.finished = true;
  console.error('[DriveClip] recording failed', err);
  teardown(s);
  notify(MSG.RECORDING_ERROR, { message: readableError(err), hasPendingRecording: false });
}

function teardown(s) {
  try { if (s.recorder && s.recorder.state !== 'inactive') s.recorder.stop(); } catch {}
  releaseMedia(s);
  if (session === s) session = null;
}

async function releaseMedia(s) {
  for (const stream of [s.captureStream, s.micStream, s.recordedStream]) {
    stream?.getTracks().forEach((track) => track.stop());
  }
  await s.audioContext?.close().catch(() => {});
}

const notify = (type, payload) =>
  chrome.runtime.sendMessage({ type, target: TARGET.BACKGROUND, payload }).catch(() => {});

function readableError(err) {
  if (!err) return 'Unknown error';
  if (err.name === 'NotAllowedError') return 'Screen capture permission was denied';
  if (err.name === 'NotFoundError') return 'No capture source was available';
  return err.message || String(err);
}
