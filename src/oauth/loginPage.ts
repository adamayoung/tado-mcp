import { randomBytes } from 'node:crypto';
import type { Response } from 'express';

interface PageContext {
  /** Where the browser goes after a successful sign-in. Shown to the user. */
  redirectUri: string;
  clientName?: string;
}

export interface PassphrasePageOptions extends PageContext {
  /** Sealed authorization request, posted back with the form. */
  request: string;
  error?: string;
}

export interface ApprovePageOptions extends PageContext {
  /** Sealed device sign-in, posted back while waiting. */
  device: string;
  userCode: string;
  verificationUrl: string;
  intervalSeconds: number;
  /** Shown when the user pressed "Continue" before approving, or the check failed. */
  error?: string;
}

// Form and fetch URLs below start with "/": the same pages are served from /authorize, /login and
// /login/complete, where a relative URL would resolve differently.

/** Step 1: the sign-in passphrase, asked before tado is involved at all. */
export function sendPassphrasePage(
  res: Response,
  status: number,
  options: PassphrasePageOptions,
): void {
  setPageHeaders(res, { redirectOrigin: new URL(options.redirectUri).origin });
  res.status(status).type('html').send(renderPassphrasePage(options));
}

/** Step 2: approve the sign-in in tado. Polls in the background, with a button as a fallback. */
export function sendApprovePage(res: Response, status: number, options: ApprovePageOptions): void {
  const nonce = randomBytes(16).toString('base64');
  setPageHeaders(res, { redirectOrigin: new URL(options.redirectUri).origin, nonce });
  res.status(status).type('html').send(renderApprovePage(options, nonce));
}

/** Sends a plain message page (expired link, rate limited...). */
export function sendMessagePage(res: Response, status: number, title: string, message: string) {
  setPageHeaders(res, {});
  res
    .status(status)
    .type('html')
    .send(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`));
}

function setPageHeaders(res: Response, options: { redirectOrigin?: string; nonce?: string }): void {
  // form-action must allow the redirect target too: browsers apply it to the redirect after POST.
  const formAction =
    options.redirectOrigin === undefined ? "'self'" : `'self' ${options.redirectOrigin}`;
  const script =
    options.nonce === undefined ? '' : `script-src 'nonce-${options.nonce}'; connect-src 'self'; `;
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; ${script}form-action ${formAction}; ` +
      "frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function destination(context: PageContext): string {
  const redirect = new URL(context.redirectUri);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);
  return loopback
    ? `<p class="warn">You're signing in to an app on <strong>this computer</strong> ` +
        `(${escapeHtml(redirect.host)}), such as Claude Code. Only continue if you started this ` +
        `from that app just now.</p>`
    : `<p>After you sign in, you'll go back to <strong>${escapeHtml(redirect.hostname)}</strong>` +
        `${context.clientName === undefined ? '' : ` (${escapeHtml(context.clientName)})`}.</p>`;
}

function errorLine(error: string | undefined): string {
  return error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(error)}</p>`;
}

export function renderPassphrasePage(options: PassphrasePageOptions): string {
  return page(
    'Connect your tado home',
    `<h1>Connect your tado home</h1>
<p>Give access to your tado heating. First, enter this server's sign-in passphrase.</p>
${destination(options)}
${errorLine(options.error)}
<form method="post" action="/login" autocomplete="off">
  <input type="hidden" name="request" value="${escapeHtml(options.request)}">
  <label for="passphrase">Sign-in passphrase</label>
  <input id="passphrase" name="passphrase" type="password" autocomplete="current-password"
    required maxlength="256" autofocus>
  <button type="submit">Continue</button>
</form>
<p class="small">Next you'll approve the sign-in in tado. Your tado password never comes to this
server.</p>`,
  );
}

export function renderApprovePage(options: ApprovePageOptions, nonce: string): string {
  const device = escapeHtml(options.device);
  const link = escapeHtml(options.verificationUrl);
  const shortLink = escapeHtml(displayUrl(options.verificationUrl));
  return page(
    'Approve in tado',
    `<h1>Approve in tado</h1>
<p>Open tado, sign in if asked, and approve the request. Check it shows this code:</p>
<p class="code">${escapeHtml(options.userCode)}</p>
<a id="open" class="button" href="${link}" target="_blank"
  rel="noopener noreferrer">Open tado to approve</a>
<p class="warn">Keep this page open: it carries on by itself once you approve. If you're signing
in from an app, tado may open in place of this page; instead, approve in another browser or on
another device: go to <strong>${shortLink}</strong> and enter the code above, or copy the link.</p>
<button id="copy" type="button" class="secondary" hidden>Copy tado link</button>
${destination(options)}
${errorLine(options.error)}
<p id="status" class="small" role="status">Waiting for you to approve in tado…</p>
<form id="complete" method="post" action="/login/complete">
  <input type="hidden" name="device" value="${device}">
  <button type="submit" class="secondary">I've approved it</button>
</form>
<script nonce="${nonce}">
(() => {
  const device = ${scriptString(options.device)};
  const link = ${scriptString(options.verificationUrl)};
  const status = document.getElementById('status');
  const copy = document.getElementById('copy');
  let wait = ${Math.max(1, options.intervalSeconds)} * 1000;
  let timer;
  let busy = false;
  let finished = false;
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(poll, ms); };
  async function poll() {
    if (busy || finished) return;
    busy = true;
    try {
      const res = await fetch('/login/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ device }),
      });
      const body = await res.json();
      if (body.status === 'done') {
        finished = true;
        status.textContent = 'Approved. Returning to your app…';
        window.location.assign(body.redirect);
        return;
      }
      if (body.status === 'pending') {
        if (typeof body.interval === 'number') wait = body.interval * 1000;
        later(wait);
        return;
      }
      finished = true;
      status.textContent = body.message || 'Sign-in failed. Start again from your app.';
      status.className = 'error';
    } catch {
      later(wait * 2);
    } finally {
      busy = false;
    }
  }
  // Coming back from tado (another tab, app or the back button): check straight away rather than
  // waiting for a timer the browser may have paused while this page was hidden.
  const check = () => { if (document.visibilityState === 'visible') poll(); };
  document.addEventListener('visibilitychange', check);
  window.addEventListener('focus', check);
  window.addEventListener('pageshow', check);
  if (navigator.clipboard) {
    copy.hidden = false;
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(link);
        copy.textContent = 'Link copied';
      } catch {
        copy.textContent = 'Could not copy: use the address above';
      }
    });
  }
  later(wait);
})();
</script>`,
  );
}

/** A URL without its query, for people to type: e.g. login.tado.com/device. */
function displayUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return value;
  }
}

/** A JSON string literal that is safe inside an inline script. */
function scriptString(value: string): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f5f5f7; --card: #fff; --fg: #1d1d1f; --muted: #6e6e73;
    --accent: #0071e3; --border: #d2d2d7; --error: #c9252d; --warn-bg: #fff4ce; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #000; --card: #1c1c1e; --fg: #f5f5f7; --muted: #98989d; --accent: #2997ff;
      --border: #38383a; --error: #ff6961; --warn-bg: #3a3000; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
    background: var(--bg); color: var(--fg);
    font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  main { width: 100%; max-width: 420px; background: var(--card); border-radius: 16px;
    padding: 28px; box-shadow: 0 2px 16px rgb(0 0 0 / 8%); }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  p { margin: 0 0 14px; }
  a { color: var(--accent); }
  label { display: block; font-weight: 600; margin: 14px 0 6px; font-size: 0.95rem; }
  input { width: 100%; padding: 11px 12px; font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--border); border-radius: 10px; }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  button { width: 100%; margin-top: 20px; padding: 12px; font: inherit; font-weight: 600;
    color: #fff; background: var(--accent); border: 0; border-radius: 10px; cursor: pointer; }
  .error { color: var(--error); font-weight: 600; }
  .button { display: block; text-align: center; text-decoration: none; margin: 16px 0;
    padding: 12px; font-weight: 600; color: #fff; background: var(--accent); border-radius: 10px; }
  button.secondary { color: var(--accent); background: transparent;
    border: 1px solid var(--border); }
  .code { font: 600 1.6rem/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.15em; text-align: center; padding: 12px; border-radius: 10px;
    border: 1px dashed var(--border); }
  .warn { background: var(--warn-bg); padding: 10px 12px; border-radius: 10px; }
  .small { color: var(--muted); font-size: 0.85rem; margin: 18px 0 0; }
</style>
</head>
<body><main>
${body}
</main></body>
</html>
`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
