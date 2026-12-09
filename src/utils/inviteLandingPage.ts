import { randomBytes } from 'node:crypto'

/**
 * Host Invitation share-link landing page (GET /invitation/open/:code).
 *
 * iPhones have no install referrer, so the page puts `OFFOO-INVITE:<code>` on the
 * clipboard when the visitor taps a download button (iOS only allows a clipboard
 * write inside a tap), then opens the store. After install, the app reads the
 * clipboard on the signup / complete-profile screen and fills the invite code.
 * On Android the Play link also carries `referrer=invite_code=<code>`.
 *
 * The code is validated as digits only before it gets here, and links are
 * JSON-encoded into the script, so nothing user-controlled reaches the HTML raw.
 */

export const INVITE_CLIPBOARD_PREFIX = 'OFFOO-INVITE:'

export type InviteLandingLinks = {
  ios: string | null
  playStore: string | null // already carries the referrer
  apk: string | null
}

export type InviteLandingPage = { html: string; csp: string }

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  )
}

/** JSON for embedding inside <script>: neutralises `</script>` and `<!--`. */
function jsonForScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
}

export function renderInviteLandingPage(
  code: string,
  links: InviteLandingLinks,
  platform: 'ios' | 'android' | 'other',
): InviteLandingPage {
  const nonce = randomBytes(16).toString('base64')
  const codeHtml = escapeHtml(code)
  const clip = `${INVITE_CLIPBOARD_PREFIX}${code}`

  type Btn = { id: string; label: string; url: string }
  const all: Btn[] = []
  if (links.ios) all.push({ id: 'ios', label: 'Download for iPhone', url: links.ios })
  if (links.playStore)
    all.push({ id: 'play', label: 'Get it on Google Play', url: links.playStore })
  if (links.apk) all.push({ id: 'apk', label: 'Download Android APK', url: links.apk })

  // The visitor's own platform first.
  const order: Record<string, number> =
    platform === 'ios' ? { ios: 0, play: 1, apk: 2 } : { play: 0, apk: 1, ios: 2 }
  all.sort((a, b) => (order[a.id] ?? 9) - (order[b.id] ?? 9))

  const buttons = all
    .map(
      (b, i) =>
        `<button type="button" class="btn${i === 0 ? ' primary' : ''}" data-go="${b.id}">${escapeHtml(b.label)}</button>`,
    )
    .join('\n      ')

  const urls: Record<string, string> = {}
  for (const b of all) urls[b.id] = b.url

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>You're invited to Offoo Live</title>
<meta property="og:title" content="You're invited to Offoo Live">
<meta property="og:description" content="Join with invite code ${codeHtml}">
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #f6f4fa; color: #1d1a24; padding: 24px; }
  .card { width: 100%; max-width: 380px; background: #fff; border-radius: 20px; padding: 28px 22px;
    box-shadow: 0 6px 24px rgba(40, 20, 80, .08); text-align: center; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  p { margin: 0 0 18px; color: #5d5868; font-size: 15px; line-height: 1.45; }
  .code { font-size: 30px; font-weight: 700; letter-spacing: 2px; padding: 14px; border-radius: 14px;
    background: #f1ecfb; color: #4b2a9b; margin: 0 0 8px; user-select: all; -webkit-user-select: all; }
  .copy { background: none; border: 0; color: #4b2a9b; font-size: 14px; padding: 6px; cursor: pointer; }
  .btns { display: flex; flex-direction: column; gap: 10px; margin-top: 18px; }
  .btn { font: inherit; font-size: 16px; font-weight: 600; padding: 14px; border-radius: 14px;
    border: 1px solid #d9d2ea; background: #fff; color: #1d1a24; cursor: pointer; }
  .btn.primary { background: #6a3fd1; border-color: #6a3fd1; color: #fff; }
  .note { font-size: 13px; color: #7a7485; margin-top: 16px; }
  .status { min-height: 20px; font-size: 14px; color: #1f7a45; margin-top: 10px; }
  @media (prefers-color-scheme: dark) {
    body { background: #121016; color: #eeeaf5; }
    .card { background: #1c1922; box-shadow: none; }
    p, .note { color: #aaa3b8; }
    .code { background: #2a2140; color: #cdb8ff; }
    .copy { color: #cdb8ff; }
    .btn { background: #1c1922; color: #eeeaf5; border-color: #3a3347; }
    .btn.primary { background: #7b52e0; border-color: #7b52e0; color: #fff; }
    .status { color: #6fd39b; }
  }
</style>
</head>
<body>
  <main class="card">
    <h1>You're invited to Offoo Live</h1>
    <p>Your invite code</p>
    <div class="code" id="code">${codeHtml}</div>
    <button type="button" class="copy" id="copy">Copy code</button>
    <div class="btns">
      ${buttons || '<p>The download link is not available yet.</p>'}
    </div>
    <div class="status" id="status" role="status"></div>
    <p class="note">Tapping download copies your code. After installing, open the app and sign up: the code fills in by itself. If it doesn't, enter <strong>${codeHtml}</strong> as the invite code.</p>
  </main>
<script nonce="${nonce}">
(function () {
  var CLIP = ${jsonForScript(clip)};
  var URLS = ${jsonForScript(urls)};
  var statusEl = document.getElementById('status');
  function fallbackCopy() {
    try {
      var t = document.createElement('textarea');
      t.value = CLIP; t.setAttribute('readonly', '');
      t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select(); t.setSelectionRange(0, CLIP.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(t);
      return ok;
    } catch (e) { return false; }
  }
  function copy() {
    var done = function (ok) { statusEl.textContent = ok ? 'Invite code copied' : ''; return ok; };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(CLIP).then(function () { return done(true); },
        function () { return done(fallbackCopy()); });
    }
    return Promise.resolve(done(fallbackCopy()));
  }
  document.getElementById('copy').addEventListener('click', function () { copy(); });
  var btns = document.querySelectorAll('[data-go]');
  for (var i = 0; i < btns.length; i++) {
    btns[i].addEventListener('click', function (ev) {
      var url = URLS[ev.currentTarget.getAttribute('data-go')];
      var go = function () { if (url) window.location.href = url; };
      copy().then(function () { setTimeout(go, 250); }, go);
    });
  }
})();
</script>
</body>
</html>
`

  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')

  return { html, csp }
}
