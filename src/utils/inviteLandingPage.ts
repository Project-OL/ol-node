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

export type InviteLandingAssets = {
  /** Background image, same origin (CSP img-src 'self'), e.g. /api/v1/invitation/assets/invite-bg-v1.webp */
  bgUrl: string
  /** Absolute URL of the same image for og:image (chat link previews); null when the host is unknown. */
  ogImageUrl: string | null
}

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
  assets: InviteLandingAssets,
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
${assets.ogImageUrl ? `<meta property="og:image" content="${escapeHtml(assets.ogImageUrl)}">\n<meta name="twitter:card" content="summary_large_image">\n` : ''}<meta name="theme-color" content="#120a3d">
<style nonce="${nonce}">
  :root { color-scheme: dark; --ink: #0d0730; --pink: #ff4fd8; --violet: #8b3dff; --cyan: #2fe3ff; }
  * { box-sizing: border-box; }
  html { background: var(--ink); }
  body { margin: 0; min-height: 100vh; min-height: 100svh; color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex; flex-direction: column; justify-content: flex-end; align-items: center;
    padding: 30vh 14px calc(18px + env(safe-area-inset-bottom)); }
  /* Hero art: fixed layer (background-attachment: fixed is broken on iOS). */
  .bg, .shade { position: fixed; inset: 0; z-index: -2; pointer-events: none; }
  /* Phones: the art fills the top (the mascot's face sits above the card), then fades to ink. */
  .bg { background: var(--ink) url("${escapeHtml(assets.bgUrl)}") 47% 0 / auto 60vh no-repeat;
    animation: drift 18s ease-in-out infinite alternate; }
  .shade { z-index: -1; background:
    radial-gradient(90% 45% at 50% 62%, rgba(139,61,255,.35), rgba(139,61,255,0) 70%),
    linear-gradient(180deg, rgba(13,7,48,0) 0%, rgba(13,7,48,0) 34%, rgba(13,7,48,.85) 58%, var(--ink) 66%); }
  @keyframes drift { from { transform: scale(1.04); } to { transform: scale(1.1) translateY(-1.5%); } }
  .card { position: relative; width: 100%; max-width: 400px; text-align: center; padding: 24px 20px 20px;
    border-radius: 26px; background: rgba(24, 14, 74, .5);
    -webkit-backdrop-filter: blur(16px) saturate(150%); backdrop-filter: blur(16px) saturate(150%);
    border: 1px solid rgba(255,255,255,.16);
    box-shadow: 0 20px 60px rgba(5,0,30,.55), 0 0 40px rgba(139,61,255,.25), inset 0 1px 0 rgba(255,255,255,.12); }
  .pill { display: inline-block; font-size: 12px; font-weight: 800; letter-spacing: 1.6px; text-transform: uppercase;
    padding: 6px 14px; border-radius: 999px; margin-bottom: 12px; color: #fff;
    background: linear-gradient(90deg, var(--pink), var(--violet)); box-shadow: 0 0 18px rgba(255,79,216,.55); }
  h1 { font-size: 30px; line-height: 1.12; margin: 0 0 8px; font-weight: 900; letter-spacing: -.5px;
    background: linear-gradient(92deg, #fff 10%, #ffc6f4 45%, var(--cyan) 95%);
    -webkit-background-clip: text; background-clip: text; color: transparent;
    filter: drop-shadow(0 2px 12px rgba(139,61,255,.45)); }
  p { margin: 0 0 16px; color: #d9d0ff; font-size: 15px; line-height: 1.45; }
  .label { font-size: 12px; font-weight: 700; letter-spacing: 1.4px; text-transform: uppercase; color: #a9f4ff;
    margin: 0 0 8px; }
  /* Code chip with an animated neon gradient border. */
  .chip { position: relative; padding: 2px; border-radius: 18px;
    background: linear-gradient(90deg, var(--pink), var(--violet), var(--cyan), var(--pink)) 0 0 / 300% 100%;
    animation: flow 6s linear infinite; box-shadow: 0 0 26px rgba(47,227,255,.35), 0 0 26px rgba(255,79,216,.3); }
  .code { border-radius: 16px; background: rgba(12,6,44,.88); padding: 14px 12px;
    font: 800 34px/1.1 ui-monospace, "SF Mono", Menlo, Consolas, monospace; letter-spacing: 4px; color: #fff;
    text-shadow: 0 0 14px rgba(47,227,255,.7); user-select: all; -webkit-user-select: all; overflow-wrap: anywhere; }
  @keyframes flow { to { background-position: 300% 0; } }
  .copy { margin-top: 10px; font: inherit; font-size: 14px; font-weight: 700; color: #fff; cursor: pointer;
    padding: 8px 18px; border-radius: 999px; border: 1px solid rgba(47,227,255,.55); background: rgba(47,227,255,.12); }
  .copy:active { transform: scale(.97); }
  .btns { display: flex; flex-direction: column; gap: 10px; margin-top: 18px; }
  .btns p { margin: 0; }
  .btn { position: relative; overflow: hidden; font: inherit; font-size: 16px; font-weight: 800; padding: 15px;
    border-radius: 16px; cursor: pointer; color: #fff;
    border: 1px solid rgba(255,255,255,.22); background: rgba(255,255,255,.08);
    transition: transform .12s ease, box-shadow .2s ease; }
  .btn:active { transform: scale(.98); }
  .btn.primary { border: 0; font-size: 17px; padding: 17px;
    background: linear-gradient(95deg, var(--pink) 0%, var(--violet) 55%, #3f6bff 100%);
    box-shadow: 0 10px 30px rgba(255,79,216,.45), 0 0 0 1px rgba(255,255,255,.18) inset;
    animation: pulse 2.4s ease-in-out infinite; }
  .btn.primary::after { content: ""; position: absolute; top: 0; bottom: 0; width: 40%; left: -60%;
    background: linear-gradient(100deg, transparent, rgba(255,255,255,.45), transparent);
    animation: shine 3.2s ease-in-out infinite; }
  @keyframes pulse { 50% { box-shadow: 0 10px 40px rgba(255,79,216,.7), 0 0 26px rgba(47,227,255,.45), 0 0 0 1px rgba(255,255,255,.18) inset; } }
  @keyframes shine { 0%, 55% { left: -60%; } 100% { left: 130%; } }
  .status { min-height: 20px; font-size: 14px; font-weight: 700; color: #7dffc8; margin-top: 10px; }
  .note { font-size: 13px; color: #b8addf; margin: 6px 0 0; }
  .note strong { color: #fff; }
  @media (min-width: 820px) and (min-aspect-ratio: 1/1) {
    body { justify-content: center; align-items: flex-start; padding: 40px 6vw; }
    .bg { background-position: 70% 40%; background-size: cover; }
    .shade { background: linear-gradient(90deg, rgba(13,7,48,.88) 0%, rgba(13,7,48,.55) 38%, rgba(13,7,48,0) 65%); }
    .card { max-width: 420px; }
    h1 { font-size: 36px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .bg, .chip, .btn.primary, .btn.primary::after { animation: none; }
  }
</style>
</head>
<body>
  <div class="bg" aria-hidden="true"></div>
  <div class="shade" aria-hidden="true"></div>
  <main class="card">
    <span class="pill">You're invited</span>
    <h1>Join me on Offoo Live</h1>
    <p>Download the app and sign up with my invite code.</p>
    <div class="label">Invite code</div>
    <div class="chip"><div class="code" id="code">${codeHtml}</div></div>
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
