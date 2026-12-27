public import TadoKit

/// An OAuth error answer (RFC 6749 section 5.2). Descriptions are ours and never quote a secret.
public struct OAuthError: Error, Equatable, Sendable {
    public enum Code: String, Sendable {
        case invalidRequest = "invalid_request"
        case invalidClient = "invalid_client"
        case invalidGrant = "invalid_grant"
        case unsupportedGrantType = "unsupported_grant_type"
        /// RFC 8707: a token was asked for some other server.
        case invalidTarget = "invalid_target"
        case invalidClientMetadata = "invalid_client_metadata"
        case methodNotAllowed = "method_not_allowed"
        case tooManyRequests = "too_many_requests"
        case serverError = "server_error"
    }

    public let code: Code
    public let description: String

    public init(_ code: Code, _ description: String) {
        self.code = code
        self.description = description
    }

    public var status: Int {
        switch code {
        case .methodNotAllowed: 405
        case .tooManyRequests: 429
        case .serverError: 500
        default: 400
        }
    }

    public var json: JSON {
        ["error": .string(code.rawValue), "error_description": .string(description)]
    }
}
