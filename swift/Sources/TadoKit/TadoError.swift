/// Why a tado call failed, coarsely. Messages are ours, never tado's own text.
public enum TadoError: Error, Equatable, Sendable {
    /// tado refused the token (expired or revoked); the user needs to reconnect.
    case auth
    /// The account may not use this, often because it needs a tado subscription.
    case forbidden
    /// No such home, room or device, or the feature isn't installed.
    case notFound
    /// The account's daily API quota is used up, or (with `dailyQuota` false) a service outside
    /// that quota is asking us to slow down.
    case rateLimited(retryAfterSeconds: Int?, dailyQuota: Bool = true)
    /// The request is malformed; the message is ours and safe to show.
    case invalid(String)
    /// tado answered another 4xx, e.g. 422 for a change it won't make right now.
    case rejected(status: Int)
    /// tado failed, timed out or answered something unexpected.
    case upstream(String)
}
