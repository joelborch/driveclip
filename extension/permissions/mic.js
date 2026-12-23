const $ = (id) => document.getElementById(id);
const SITE_SETTINGS_URL = `chrome://settings/content/siteDetails?site=${encodeURIComponent(`chrome-extension://${chrome.runtime.id}`)}`;
$('settings-url').value = SITE_SETTINGS_URL;

function showResult(granted, title = '', message = '') {
  $('note-granted').hidden = !granted;
  $('note-denied').hidden = granted;
  $('denied-title').textContent = title;
  $('denied-message').textContent = message;
  $('btn-request').disabled = granted;
  $('btn-request').textContent = granted ? 'Microphone allowed' : 'Try again';
}

$('btn-request').addEventListener('click', async () => {
  $('btn-request').disabled = true;
  $('btn-request').textContent = 'Waiting for Chrome…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of stream.getTracks()) t.stop();
    showResult(true);
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') showResult(false, 'Microphone blocked.', 'Chrome denied the request for this extension.');
    else if (err?.name === 'NotFoundError') showResult(false, 'No microphone found.', 'Chrome could not find a microphone on this device.');
    else showResult(false, 'Microphone unavailable.', err?.message || String(err));
  }
});

$('btn-settings').addEventListener('click', () => chrome.tabs.create({ url: SITE_SETTINGS_URL }).catch(() => $('settings-url').select()));
$('settings-url').addEventListener('focus', () => $('settings-url').select());

navigator.permissions?.query?.({ name: 'microphone' }).then((status) => {
  if (status.state === 'granted') showResult(true);
  status.addEventListener('change', () => { if (status.state === 'granted') showResult(true); });
}).catch(() => {});
