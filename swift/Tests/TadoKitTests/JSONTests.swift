import Testing

@testable import TadoKit

struct JSONTests {
    @Test func `keeps key order and nulls, and indents like JSON.stringify`() {
        let json: JSON = ["b": 1, "a": nil, "list": [true, "x"], "none": [], "empty": [:]]
        #expect(json.text() == #"{"b":1,"a":null,"list":[true,"x"],"none":[],"empty":{}}"#)
        #expect(
            json.text(pretty: true) == """
                {
                  "b": 1,
                  "a": null,
                  "list": [
                    true,
                    "x"
                  ],
                  "none": [],
                  "empty": {}
                }
                """)
    }

    @Test(arguments: [
        (21.0, "21"), (21.5, "21.5"), (-0.1, "-0.1"), (.nan, "null"), (.infinity, "null"),
    ])
    func `writes numbers as JavaScript does`(value: Double, text: String) {
        #expect(JSON.double(value).text() == text)
    }

    @Test func `escapes text`() {
        #expect(JSON.string("a\"b\\c\n\u{01}é°").text() == #""a\"b\\c\n\u0001é°""#)
    }
}

struct ClockTests {
    @Test func `writes timestamps like toISOString`() {
        #expect(isoTimestamp(1_796_817_600_007) == "2026-12-09T12:00:00.007Z")
        #expect(isoTimestamp(0) == "1970-01-01T00:00:00.000Z")
    }
}

struct SecretTests {
    @Test func `never prints a secret`() {
        let session = TadoSession(email: " User@Example.com ", accessToken: "token-1", homes: [])
        var text = "\(session) \(session.accessToken) \(String(reflecting: session)) \([session.email])"
        dump(session, to: &text)
        dump(["a": session.email], to: &text)
        #expect(!text.lowercased().contains("example"))
        #expect(!text.contains("token-1"))
        #expect(session.email.value == "user@example.com")
    }

    @Test func `derives the same account key as the TypeScript server`() {
        // accountKey('user@example.com') in src/tado/session.ts
        #expect(TadoSession.accountKey(email: "User@example.com") == "NUkTf-N1H1-tkIKvS8b8vF")
    }
}
