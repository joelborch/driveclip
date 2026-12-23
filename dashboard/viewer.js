// Shared by v.html and its verbatim copy 404.html. Cloudflare Pages serves 404.html for
// unknown paths, so /v/<FILE_ID> lands here with the id only available from the URL itself.
const ID_RE = /^[A-Za-z0-9_-]{10,}$/;

// A Google API key restricted to the Drive API and this site's referrer. With it the page
// streams the ORIGINAL file bytes (full capture quality, no processing wait); without a
// working key the stream fails and Drive's transcoded preview player takes over.
const DRIVE_API_KEY = 'AIzaSyBfTn_-1FyHwAYB4aSkfyEv2dhb6xo2gWM';

function readFileId() {
  const match = location.pathname.match(/^\/v\/([^/?#]+)\/?$/);
  const raw = match ? decodeURIComponent(match[1]) : new URLSearchParams(location.search).get('id');
  return ID_RE.test(raw ?? '') ? raw : null;
}

/** Creates an element from DOM properties and appends children (nodes, or strings as text). */
function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function renderNotFound() {
  return el('div', { className: 'card' },
    el('span', { className: 'eyebrow' }, 'No recording id'),
    el('h1', {}, 'This link has no recording to play'),
    el('p', {}, 'A DriveClip link carries the Drive file id in the path:'),
    el('div', { className: 'card-shape' }, `${location.origin}/v/<file-id>`),
    el('p', {}, 'The id is missing here, or it is not a valid Drive file id. Ask the sender for the full link — copying part of it is the usual cause.'),
    el('a', { className: 'btn', href: '/' }, 'What is DriveClip?'));
}

function renderPlayer(fileId) {
  const player = el('div', { className: 'player' },
    el('div', { className: 'player-placeholder' }, el('span', { className: 'dot' }), el('span', {}, 'Loading player')));
  const markReady = () => player.classList.add('is-ready');

  const video = el('video', {
    controls: true,
    playsInline: true,
    preload: 'metadata',
    src: `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&key=${DRIVE_API_KEY}`
  });
  video.addEventListener('loadeddata', markReady);
  // A key without access, a deleted file, or a codec this browser can't
  // decode all surface here; the transcoded player handles those cases.
  video.addEventListener('error', () => {
    console.warn('Original stream unavailable, falling back to the Drive player');
    player.classList.remove('is-ready');
    const frame = el('iframe', {
      src: `https://drive.google.com/file/d/${fileId}/preview`,
      title: 'DriveClip recording',
      allow: 'autoplay; fullscreen',
      allowFullscreen: true,
      referrerPolicy: 'no-referrer'
    });
    frame.addEventListener('load', markReady);
    video.replaceWith(frame);
  }, { once: true });
  player.append(video);
  return player;
}

function renderCopyButton(shareLink) {
  const copy = el('button', { className: 'btn', type: 'button' }, 'Copy link');
  let flashTimer = 0;
  const flash = (text, className) => {
    copy.textContent = text;
    copy.classList.add(className);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      copy.textContent = 'Copy link';
      copy.classList.remove('is-ok', 'is-warn');
    }, 1600);
  };
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(shareLink);
      flash('Copied', 'is-ok');
    } catch (err) {
      console.error('Clipboard write failed', err);
      flash('Press Ctrl/Cmd+C', 'is-warn');
    }
  });
  return copy;
}

function renderViewer(fileId) {
  return el('div', { className: 'viewer' },
    el('div', { className: 'viewer-head' },
      el('span', { className: 'eyebrow' }, 'Recording'),
      el('span', { className: 'file-id' }, fileId)),
    renderPlayer(fileId),
    el('div', { className: 'viewer-actions' },
      renderCopyButton(`${location.origin}/v/${fileId}`),
      el('a', {
        className: 'btn btn-quiet',
        href: `https://drive.google.com/file/d/${fileId}/view`,
        target: '_blank',
        rel: 'noopener noreferrer'
      }, 'Open in Drive'),
      el('span', { className: 'spacer' }),
      el('span', { className: 'hint' }, 'Anyone with the link can watch')),
    el('p', { className: 'viewer-note' }, 'Just recorded? Drive needs a minute to process a fresh upload — reload if the player says it is still working.'));
}

const fileId = readFileId();
if (!fileId) document.title = 'Recording not found — DriveClip';
document.getElementById('main').append(fileId ? renderViewer(fileId) : renderNotFound());
