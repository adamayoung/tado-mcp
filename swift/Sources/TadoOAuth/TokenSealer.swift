import Crypto
public import Foundation
public import TadoKit

/// What a sealed token is for. It's bound into the AES-GCM additional data, so a token of one kind
/// can never be opened as another (a refresh token can't be replayed as an access token, etc.).
public enum TokenKind: String, Sendable, CaseIterable {
    case client, request, device, code, access, refresh
}

/// Seals small JSON payloads into opaque, tamper-proof tokens with AES-256-GCM.
///
/// This is what lets the server stay stateless: tokens carry their own data (including the caller's
/// tado tokens) encrypted under one server key, instead of living in a database.
///
/// Byte-compatible with the TypeScript server's `TokenSealer`, both ways, so clients stay signed in
/// when one replaces the other. Layout (base64url): version (1) | IV (12) | GCM tag (16) | ciphertext.
public struct TokenSealer: Sendable {
    private static let version: UInt8 = 1
    private static let nonceBytes = 12
    private static let tagBytes = 16
    private static let maxTokenBytes = 16_384

    private let key: SymmetricKey

    public init(key: Secret<Data>) throws {
        guard key.value.count == 32 else { throw InvalidKey() }
        self.key = SymmetricKey(data: key.value)
    }

    public struct InvalidKey: Error {}

    public func seal(_ kind: TokenKind, _ payload: some Encodable) throws -> String {
        let box = try AES.GCM.seal(JSONEncoder().encode(payload), using: key, authenticating: Self.aad(kind))
        let sealed = Data([Self.version]) + Data(box.nonce) + box.tag + box.ciphertext
        return sealed.base64URLEncodedString()
    }

    /// The payload, or nil if the token is malformed, forged, of another kind or another shape.
    public func open<Payload: Decodable>(_ kind: TokenKind, _ token: String, as: Payload.Type) -> Payload? {
        guard token.utf8.count <= Self.maxTokenBytes, let raw = Data(base64URLEncoded: token),
            raw.count > 1 + Self.nonceBytes + Self.tagBytes, raw.first == Self.version
        else { return nil }
        let nonce = raw.dropFirst().prefix(Self.nonceBytes)
        let rest = raw.dropFirst(1 + Self.nonceBytes)
        do {
            let box = try AES.GCM.SealedBox(
                nonce: AES.GCM.Nonce(data: nonce),
                ciphertext: rest.dropFirst(Self.tagBytes),
                tag: rest.prefix(Self.tagBytes))
            let plain = try AES.GCM.open(box, using: key, authenticating: Self.aad(kind))
            return try JSONDecoder().decode(Payload.self, from: plain)
        } catch {
            return nil
        }
    }

    private static func aad(_ kind: TokenKind) -> Data {
        Data("tado-mcp/\(kind.rawValue)/v\(version)".utf8)
    }
}

/// A short, stable fingerprint of a (long, sealed) client id, for binding codes and tokens to it and
/// for naming it in logs.
func fingerprint(_ clientID: String) -> String {
    String(digest(clientID).prefix(22))
}

/// SHA-256, in base64url: a key for remembering a token by without holding it.
func digest(_ text: String) -> String {
    Data(SHA256.hash(data: Data(text.utf8))).base64URLEncodedString()
}
