import Foundation
import TadoKit
import Testing
import TestSupport

@testable import TadoOAuth

/// Tokens the TypeScript server sealed. If these stop opening, so does every real sign-in.
private struct GoldenTokens: Decodable {
    struct Token: Decodable {
        let name: String
        let kind: String
        let token: String
        let payload: AnyJSON?
    }

    struct Fingerprint: Decodable {
        let value: String
        let fingerprint: String
    }

    struct PKCE: Decodable {
        let verifier: String
        let challenge: String
    }

    let key: String
    let fingerprints: [Fingerprint]
    let pkce: [PKCE]
    let valid: [Token]
    let invalid: [Token]

    static func load() throws -> GoldenTokens {
        try JSONDecoder().decode(GoldenTokens.self, from: Golden.file("tokens.json"))
    }
}

private struct AnyJSON: Codable, Equatable {
    let value: NSObject

    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let object = try? container.decode([String: AnyJSON].self) {
            value = object.mapValues(\.value) as NSDictionary
        } else if let array = try? container.decode([AnyJSON].self) {
            value = array.map(\.value) as NSArray
        } else if let number = try? container.decode(Double.self) {
            value = NSNumber(value: number)
        } else {
            value = try container.decode(String.self) as NSString
        }
    }

    func encode(to encoder: any Encoder) throws {
        fatalError("only read")
    }
}

struct TokenSealerTests {
    let sealer: TokenSealer
    fileprivate let golden: GoldenTokens

    init() throws {
        golden = try GoldenTokens.load()
        sealer = try TokenSealer(key: Secret(#require(Data(base64Encoded: golden.key))))
    }

    @Test func `opens every kind of token the TypeScript server sealed`() throws {
        #expect(Set(golden.valid.map(\.kind)) == Set(TokenKind.allCases.map(\.rawValue)))
        for token in golden.valid {
            let kind = try #require(TokenKind(rawValue: token.kind))
            #expect(sealer.open(kind, token.token, as: AnyJSON.self) == token.payload, "\(token.name)")
            for other in TokenKind.allCases where other != kind {
                #expect(sealer.open(other, token.token, as: AnyJSON.self) == nil, "\(token.name) as \(other)")
            }
        }
    }

    @Test func `refuses the tokens the TypeScript server refuses`() throws {
        #expect(!golden.invalid.isEmpty)
        for token in golden.invalid {
            let kind = try #require(TokenKind(rawValue: token.kind))
            #expect(sealer.open(kind, token.token, as: AnyJSON.self) == nil, "\(token.name)")
        }
    }

    @Test func `reads the TypeScript server's payloads as its own types`() throws {
        for token in golden.valid {
            let opens =
                switch try #require(TokenKind(rawValue: token.kind)) {
                case .client: sealer.open(.client, token.token, as: ClientPayload.self) != nil
                case .request: sealer.open(.request, token.token, as: RequestPayload.self) != nil
                case .device: sealer.open(.device, token.token, as: DevicePayload.self) != nil
                case .code: sealer.open(.code, token.token, as: CodePayload.self)?.isComplete == true
                case .access: sealer.open(.access, token.token, as: AccessPayload.self) != nil
                case .refresh: sealer.open(.refresh, token.token, as: RefreshPayload.self)?.isComplete == true
                }
            #expect(opens, "\(token.name)")
        }
    }

    @Test func `makes the same fingerprints and PKCE challenges`() {
        #expect(!golden.fingerprints.isEmpty && !golden.pkce.isEmpty)
        for example in golden.fingerprints { #expect(fingerprint(example.value) == example.fingerprint) }
        for example in golden.pkce { #expect(digest(example.verifier) == example.challenge) }
    }

    @Test func `opens what it seals, differently each time`() throws {
        let first = try sealer.seal(.refresh, ["rt": "secret"])
        #expect(try sealer.seal(.refresh, ["rt": "secret"]) != first)
        #expect(!first.contains("secret"))
        #expect(sealer.open(.refresh, first, as: [String: String].self) == ["rt": "secret"])
        let other = try TokenSealer(key: Secret(Data(repeating: 1, count: 32)))
        #expect(other.open(.refresh, first, as: [String: String].self) == nil)
    }

    @Test func `needs a 32-byte key`() {
        #expect(throws: TokenSealer.InvalidKey.self) { try TokenSealer(key: Secret(Data(count: 16))) }
    }
}

struct AccessTokensTests {
    let clock = TestClock(1_000_000)
    let sealer: TokenSealer

    init() throws {
        sealer = try TokenSealer(key: Secret(Data(repeating: 7, count: 32)))
    }

    var tokens: AccessTokens { AccessTokens(sealer: sealer, now: clock.now) }

    func token(expiresAt: Double = 1600, email: String = "User@example.com") throws -> String {
        var payload = AccessPayload(
            clientID: "client", clientName: "Claude", expiresAt: expiresAt,
            session: TadoSession(email: email, accessToken: FakeTado.accessToken, homes: [FakeTado.home]))
        payload.sub = email
        return try sealer.seal(.access, payload)
    }

    @Test func `opens to the caller it was issued to`() throws {
        let caller = try #require(try tokens.caller(for: token()))
        #expect(caller.session.email.value == "user@example.com")
        #expect(caller.session.accessToken.value == FakeTado.accessToken)
        #expect(caller.session.homes == [FakeTado.home])
        #expect(caller.clientID == "client")
        #expect(caller.clientName == "Claude")
    }

    @Test func `expires`() throws {
        let token = try token()
        clock.advance(seconds: 599)
        #expect(tokens.caller(for: token) != nil)
        clock.advance(seconds: 1)
        #expect(tokens.caller(for: token) == nil)
    }

    @Test func `needs an email, and to be an access token`() throws {
        #expect(try tokens.caller(for: token(email: "")) == nil)
        #expect(try tokens.caller(for: sealer.seal(.refresh, ["rt": "x"])) == nil)
        #expect(tokens.caller(for: "") == nil)
        #expect(tokens.caller(for: "not a token") == nil)
    }
}
