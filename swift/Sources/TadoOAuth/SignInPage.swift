import Crypto
import Foundation
public import TadoKit

/// A page of the sign-in, and the content security policy to send with it.
///
/// Links and forms start with "/": the same pages are served from /authorize, /login and
/// /login/complete, where a relative address would lead elsewhere.
public struct SignInPage: Sendable, Redacted {
    public let html: String
    public let contentSecurityPolicy: String

    /// Step 1: the sign-in passphrase, asked before tado is involved at all.
    ///
    /// - Parameter sealed: The request, posted back with the form.
    public static func passphrase(sealed: String, request: PendingRequest, error: String? = nil) -> SignInPage {
        SignInPage(
            title: "Connect your tado home",
            body: """
                <h1>Connect your tado home</h1>
                <p>Give access to your tado heating. First, enter this server's sign-in passphrase.</p>
                \(destination(request.redirect, clientName: request.clientName))
                \(errorLine(error))
                <form method="post" action="/login" autocomplete="off">
                  <input type="hidden" name="request" value="\(escape(sealed))">
                  <label for="passphrase">Sign-in passphrase</label>
                  <input id="passphrase" name="passphrase" type="password" autocomplete="current-password"
                    required maxlength="256" autofocus>
                  <button type="submit">Continue</button>
                </form>
                <p class="small">Next you'll approve the sign-in in tado. Your tado password never comes to this
                server.</p>
                """,
            redirect: request.redirect)
    }

    /// Step 2: approve the sign-in in tado. Checks in the background, with a button as a fallback.
    ///
    /// - Parameters:
    ///   - sealed: The sign-in, posted back while waiting.
    ///   - error: Shown when the user pressed the button before approving, or the check failed.
    public static func approve(
        sealed: String, device: DeviceSignIn, interval: Int, error: String? = nil
    ) -> SignInPage {
        let nonce = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0).base64EncodedString() }
        let address = device.verificationURL.prefix { $0 != "?" }.trimmingPrefix("https://")
        return SignInPage(
            title: "Approve in tado",
            body: """
                <h1>Approve in tado</h1>
                <p>Open tado, sign in if asked, and approve the request. Check it shows this code:</p>
                <p class="code">\(escape(device.userCode))</p>
                <a id="open" class="button" href="\(escape(device.verificationURL))" target="_blank"
                  rel="noopener noreferrer">Open tado to approve</a>
                <p class="warn">Keep this page open: it carries on by itself once you approve. If you're signing
                in from an app, tado may open in place of this page; instead, approve in another browser or on
                another device: go to <strong>\(escape(String(address)))</strong> and enter the code above, or copy the link.</p>
                <button id="copy" type="button" class="secondary" hidden>Copy tado link</button>
                \(destination(device.redirect, clientName: device.clientName))
                \(errorLine(error))
                <p id="status" class="small" role="status">Waiting for you to approve in tado…</p>
                <form id="complete" method="post" action="/login/complete">
                  <input type="hidden" name="device" value="\(escape(sealed))">
                  <button type="submit" class="secondary">I've approved it</button>
                </form>
                <script nonce="\(nonce)">
                \(script(sealed: sealed, device: device, interval: interval))
                </script>
                """,
            redirect: device.redirect, nonce: nonce)
    }

    /// A plain message (expired link, rate limited...).
    public static func message(title: String, _ text: String) -> SignInPage {
        SignInPage(title: title, body: "<h1>\(escape(title))</h1><p>\(escape(text))</p>")
    }

    private init(title: String, body: String, redirect: RedirectURI? = nil, nonce: String? = nil) {
        // form-action must allow the redirect target too: browsers apply it to the redirect after POST.
        let formAction = ["'self'"] + (redirect.map { [$0.origin] } ?? [])
        let script = nonce.map { "script-src 'nonce-\($0)'; connect-src 'self'; " } ?? ""
        contentSecurityPolicy =
            "default-src 'none'; style-src 'unsafe-inline'; \(script)"
            + "form-action \(formAction.joined(separator: " ")); frame-ancestors 'none'; base-uri 'none'"
        html = """
            <!doctype html>
            <html lang="en">
            <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <meta name="robots" content="noindex">
            <title>\(Self.escape(title))</title>
            \(Self.style)
            </head>
            <body><main>
            \(body)
            </main></body>
            </html>

            """
    }

    private static func destination(_ redirect: RedirectURI, clientName: String?) -> String {
        let place = escape(redirect.displayName)
        if redirect.isLoopback {
            return """
                <p class="warn">You're signing in to an app on <strong>this computer</strong> (\(place)), such as \
                Claude Code. Only continue if you started this from that app just now.</p>
                """
        }
        let name = clientName.map { " (\(escape($0)))" } ?? ""
        return "<p>After you sign in, you'll go back to <strong>\(place)</strong>\(name).</p>"
    }

    private static func errorLine(_ error: String?) -> String {
        error.map { #"<p class="error" role="alert">\#(escape($0))</p>"# } ?? ""
    }

    // MARK: Escaping

    /// By Unicode scalar, as browsers read HTML. A Swift `Character` can be a quote plus a combining
    /// accent, which doesn't equal a quote but still ends an attribute.
    static func escape(_ text: String) -> String {
        var out = ""
        for scalar in text.unicodeScalars {
            switch scalar {
            case "&": out += "&amp;"
            case "<": out += "&lt;"
            case ">": out += "&gt;"
            case "\"": out += "&quot;"
            case "'": out += "&#39;"
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    /// A JavaScript string literal that can't end the script it's in.
    static func literal(_ text: String) -> String {
        var out = ""
        for scalar in JSON.string(text).text().unicodeScalars {
            if scalar == "<" { out += "\\u003c" } else { out.unicodeScalars.append(scalar) }
        }
        return out
    }

    // MARK: Script and style

    private static func script(sealed: String, device: DeviceSignIn, interval: Int) -> String {
        """
        (() => {
          const device = \(literal(sealed));
          const link = \(literal(device.verificationURL));
          const status = document.getElementById('status');
          const copy = document.getElementById('copy');
          let wait = \(max(1, interval)) * 1000;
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
        """
    }

    private static let style = """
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
        """
}
