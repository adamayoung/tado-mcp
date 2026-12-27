import Foundation
public import Logging

/// tado's answer to a device authorization request (RFC 8628).
public struct DeviceAuthorization: Sendable {
    public let deviceCode: Secret<String>
    public let userCode: Secret<String>
    /// Where the user approves the sign-in, with the code and client id filled in.
    public let verificationURL: Secret<String>
    public let expiresInSeconds: Int
    public let intervalSeconds: Int
}

public struct TadoTokens: Sendable {
    public let accessToken: Secret<String>
    public let refreshToken: Secret<String>
    /// Lifetime of the access token, from tado's `expires_in`.
    public let expiresInSeconds: Int
}

public enum DevicePoll: Sendable {
    case pending, slowDown, denied, expired
    case approved(TadoTokens)
}

/// Talks to tado's OAuth server: the device-code sign-in and token refresh.
///
/// tado refresh tokens rotate: every refresh revokes the token it was given. So nothing here is ever
/// retried, and only the OAuth server may call `refresh`.
///
/// Everything thrown is a `TadoError`, whose words are ours, so it's safe to log.
public struct TadoSignIn: Sendable {
    private let transport: any TadoTransport
    private let clientID: String
    private let logger: Logger

    public init(transport: any TadoTransport, clientID: String, logger: Logger) {
        self.transport = transport
        self.clientID = clientID
        self.logger = logger
    }

    public func start() async throws(TadoError) -> DeviceAuthorization {
        let response = try await post("device_authorize", [.init("scope", "offline_access")])
        guard response.isSuccess else {
            logger.warning(
                "tado device authorization refused", metadata: ["status": .stringConvertible(response.status)])
            throw .upstream("tado did not start the sign-in")
        }
        guard let answer = Self.decode(DeviceAnswer.self, response), answer.isPlausible,
            let link = answer.link(clientID: clientID)
        else { throw .upstream("Unexpected answer from tado sign-in") }
        return DeviceAuthorization(
            deviceCode: Secret(answer.device_code), userCode: Secret(answer.user_code), verificationURL: Secret(link),
            expiresInSeconds: answer.expires_in, intervalSeconds: answer.interval ?? 5)
    }

    /// Ask once whether the user has approved the device code yet.
    public func poll(deviceCode: Secret<String>) async throws(TadoError) -> DevicePoll {
        let response = try await post(
            "token",
            [
                .init("device_code", deviceCode.value),
                .init("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ])
        if response.isSuccess { return .approved(try Self.tokens(response)) }
        switch Self.decode(ErrorAnswer.self, response)?.error {
        case "authorization_pending": return .pending
        case "slow_down": return .slowDown
        case "access_denied": return .denied
        case "expired_token", "invalid_grant": return .expired
        default:
            logger.warning("tado device token poll failed", metadata: ["status": .stringConvertible(response.status)])
            throw .upstream("tado sign-in check failed")
        }
    }

    /// Exchange a refresh token for new tokens. The old one is dead afterwards. Throws `.auth` only
    /// when tado says the sign-in is over, as opposed to tado being unwell.
    public func refresh(_ refreshToken: Secret<String>) async throws(TadoError) -> TadoTokens {
        let response = try await post(
            "token", [.init("grant_type", "refresh_token"), .init("refresh_token", refreshToken.value)])
        if response.isSuccess { return try Self.tokens(response) }
        if (400..<500).contains(response.status), let error = Self.decode(ErrorAnswer.self, response)?.error,
            ["invalid_grant", "invalid_client", "unauthorized_client", "invalid_request"].contains(error)
        {
            throw .auth
        }
        logger.warning("tado token refresh failed", metadata: ["status": .stringConvertible(response.status)])
        throw .upstream("tado could not refresh the sign-in")
    }

    private func post(_ path: String, _ fields: [URLForm.Field]) async throws(TadoError) -> TadoResponse {
        guard let url = TadoPath.url(.login, path) else { throw .invalid("Bad tado path") }
        let form = URLForm([.init("client_id", clientID)] + fields)
        do {
            return try await transport.send(
                TadoRequest(
                    method: .post, host: .login, url: url, accessToken: nil, body: Data(form.encoded.utf8),
                    contentType: "application/x-www-form-urlencoded"))
        } catch {
            // Only the type: an error's text can quote the request.
            logger.warning("tado sign-in server unreachable", metadata: ["error": "\(type(of: error))"])
            throw .upstream("Could not reach tado")
        }
    }

    private static func tokens(_ response: TadoResponse) throws(TadoError) -> TadoTokens {
        guard let answer = decode(TokenAnswer.self, response), answer.isPlausible else {
            throw .upstream("Unexpected token answer from tado")
        }
        return TadoTokens(
            accessToken: Secret(answer.access_token), refreshToken: Secret(answer.refresh_token),
            expiresInSeconds: answer.expires_in)
    }

    /// Nil rather than an error, which could quote the tokens it failed on.
    private static func decode<Answer: Decodable>(_ type: Answer.Type, _ response: TadoResponse) -> Answer? {
        try? JSONDecoder().decode(type, from: response.body)
    }
}

// tado's own field names, in OAuth's snake case.

private struct DeviceAnswer: Decodable, Redacted {
    let device_code: String
    let user_code: String
    let verification_uri: String
    let expires_in: Int
    let interval: Int?

    var isPlausible: Bool {
        (1...4096).contains(device_code.utf8.count) && (1...64).contains(user_code.utf8.count)
            && (1...3600).contains(expires_in) && interval.map((1...60).contains) ?? true
    }

    /// Built here, because tado's verification_uri_complete has been seen without client_id, which
    /// makes its page fail.
    func link(clientID: String) -> String? {
        guard let url = URLComponents(string: verification_uri), url.scheme?.lowercased() == "https",
            url.host?.isEmpty == false, url.fragment == nil
        else { return nil }
        let page = verification_uri.prefix { $0 != "?" }
        var query = URLForm(encoded: verification_uri.dropFirst(page.count + 1))
        query.set("user_code", user_code)
        query.set("client_id", clientID)
        return "\(page)?\(query.encoded)"
    }
}

private struct TokenAnswer: Decodable, Redacted {
    let access_token: String
    let refresh_token: String
    let expires_in: Int

    var isPlausible: Bool {
        (1...8192).contains(access_token.utf8.count) && (1...4096).contains(refresh_token.utf8.count)
            && (1...Int(Int32.max)).contains(expires_in)
    }
}

private struct ErrorAnswer: Decodable {
    let error: String
}
