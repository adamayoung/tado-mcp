import TadoKit
import Testing
import TestSupport

@testable import TadoOAuth

struct SignInPageTests {
    @Test func `escapes by scalar, not by character`() {
        #expect(SignInPage.escape(#"<a href="x">'&"#) == "&lt;a href=&quot;x&quot;&gt;&#39;&amp;")
        // With a combining accent, Swift sees one character that isn't a quote. A browser sees the quote.
        #expect(SignInPage.escape("\"\u{301} onclick=x <\u{338}b") == "&quot;\u{301} onclick=x &lt;\u{338}b")
    }

    @Test func `keeps strings inside the script`() {
        #expect(SignInPage.literal(#"</script>"\"#) == #""\u003c/script>\"\\""#)
        #expect(SignInPage.literal("<\u{338}/script>") == "\"\\u003c\u{338}/script>\"")
    }

    @Test func `shows nothing of what's sealed when printed`() {
        let payloads: [any Redacted] = [
            RequestPayload(cid: "secret", r: "secret", cc: "secret", st: "secret", n: nil, exp: 0),
            DevicePayload(
                cid: "secret", r: "secret", cc: "secret", exp: 0, dc: "secret", uc: "secret", url: "secret", iv: 1),
            CodePayload(
                cid: "secret", r: "secret", cc: "secret", jti: "secret", exp: 0, sub: "secret", at: "secret", atx: 0,
                rt: "secret", h: []),
            RefreshPayload(cid: "secret", exp: 0, sub: "secret", rt: "secret", h: []),
            AccessPayload(cid: "secret", n: nil, exp: 0, sub: "secret", at: "secret", h: []),
            IssuedTokens(accessToken: "secret", refreshToken: "secret", expiresIn: 0),
        ]
        for payload in payloads {
            var dumped = ""
            dump(payload, to: &dumped)
            dump([payload], to: &dumped)
            // Inside something else, too, which is how they'd reach a log by accident.
            dump(Result<any Redacted, OAuthError>.success(payload), to: &dumped)
            #expect(!"\(payload) \(String(reflecting: payload)) \([payload]) \(dumped)".contains("secret"))
        }
    }
}
