public import Logging

public enum AuthEvent: String, Sendable {
    case loginStarted = "login_started"
    case login
    case loginFailed = "login_failed"
    case loginNotAllowed = "login_not_allowed"
    case loginRateLimited = "login_rate_limited"
    case refresh
    case refreshFailed = "refresh_failed"
    case notAllowed = "not_allowed"
}

/// One audit line per sign-in event. `client` is the fingerprint of a client id, never the id.
public func auditAuth(
    _ logger: Logger, _ event: AuthEvent, ip: String? = nil, client: String? = nil, step: String? = nil
) {
    var fields: Logger.Metadata = ["audit": "auth", "event": .string(event.rawValue)]
    for (name, value) in [("ip", ip), ("client", client), ("step", step)] {
        if let value { fields[name] = .string(value) }
    }
    logger.info("audit", metadata: fields)
}
