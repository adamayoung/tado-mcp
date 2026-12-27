import Foundation
import Synchronization
import Testing
import TestSupport

@testable import TadoKit

/// Answers every request with the same thing, and remembers what was sent.
private final class Canned: TadoTransport {
    let answer: TadoResponse
    private let requests = Mutex<[TadoRequest]>([])
    var sent: [TadoRequest] { requests.withLock { $0 } }

    init(_ status: Int, _ body: String) {
        answer = TadoResponse(status: status, body: Data(body.utf8))
    }

    func send(_ request: TadoRequest) async throws -> TadoResponse {
        requests.withLock { $0.append(request) }
        return answer
    }
}

struct TadoSignInTests {
    let logs = CapturedLogs()

    private func signIn(_ transport: any TadoTransport) -> TadoSignIn {
        TadoSignIn(transport: transport, clientID: defaultTadoClientID, logger: logs.logger)
    }

    @Test func `sends a refresh once, as a form, without a token header`() async throws {
        let tado = Canned(200, #"{"access_token":"a","refresh_token":"r","expires_in":599}"#)
        let tokens = try await signIn(tado).refresh(Secret("old+token"))
        #expect(tokens.accessToken.value == "a" && tokens.refreshToken.value == "r" && tokens.expiresInSeconds == 599)
        let request = try #require(tado.sent.first)
        #expect(tado.sent.count == 1)
        #expect(request.url.absoluteString == "https://login.tado.com/oauth2/token")
        #expect(request.method == .post && request.accessToken == nil)
        #expect(request.contentType == "application/x-www-form-urlencoded")
        #expect(
            request.body.map { String(decoding: $0, as: UTF8.self) }
                == "client_id=\(defaultTadoClientID)&grant_type=refresh_token&refresh_token=old%2Btoken")
        for leaky in ["\(request)", "\(tado.answer)", String(reflecting: request), "\(tokens)"] {
            #expect(!leaky.contains("old") && !leaky.contains("access_token") && !leaky.contains(#""a""#))
        }
    }

    /// Only tado saying so may end a sign-in: a client drops its tokens on `invalid_grant`.
    @Test(arguments: [
        (400, #"{"error":"invalid_grant"}"#, true), (401, #"{"error":"invalid_client"}"#, true),
        (400, "{}", false), (400, "<html>", false), (429, #"{"error":"slow_down"}"#, false),
        (503, #"{"error":"invalid_grant"}"#, false), (302, "", false), (200, "", false),
        (200, #"{"access_token":"","refresh_token":"r","expires_in":599}"#, false),
        (200, #"{"access_token":"a","refresh_token":"r","expires_in":-1}"#, false),
    ])
    func `tells a finished sign-in from tado being unwell`(status: Int, body: String, over: Bool) async throws {
        let signIn = signIn(Canned(status, body))
        let error = await #expect(throws: TadoError.self) { try await signIn.refresh(Secret("r")) }
        #expect((error == .auth) == over)
    }

    @Test(arguments: [
        ("https://login.tado.com/oauth2/device", "https://login.tado.com/oauth2/device?user_code=A%26B&client_id="),
        ("https://login.tado.com/d?x=1&user_code=no", "https://login.tado.com/d?x=1&user_code=A%26B&client_id="),
        ("http://login.tado.com/oauth2/device", nil), ("javascript:alert(1)", nil), ("", nil),
    ])
    func `builds the link to approve at, https only`(page: String, link: String?) async throws {
        let tado = Canned(
            200, #"{"device_code":"d","user_code":"A&B","verification_uri":"\#(page)","expires_in":300}"#)
        let device = try? await signIn(tado).start()
        #expect(device?.verificationURL.value == link.map { $0 + defaultTadoClientID })
        #expect(device == nil || device?.intervalSeconds == 5)
    }
}
