/// The tado services this server calls. Tokens go to these bases and nowhere else.
public enum TadoHost: String, Sendable, CaseIterable {
    /// Account, home details, presence, weather, phones and day reports (shared with older tado).
    case my
    /// tado X: rooms, devices, schedules, manual control, quick actions and hot water.
    case hops
    /// Heating running times per day, for the whole home and each room.
    case minder
    /// Energy IQ: tariffs and meter readings. Known from community clients only.
    case energy
    /// tado's app GraphQL API. Only for making a device flash when hops can't.
    case graphql
    /// tado's OAuth server. Only `TadoSignIn` calls it.
    case login

    public var base: String {
        switch self {
        case .my: "https://my.tado.com/api/v2/"
        case .hops: "https://hops.tado.com/"
        case .minder: "https://minder.tado.com/v1/"
        case .energy: "https://energy-insights.tado.com/api/"
        case .graphql: "https://ext.api.tado.com/apps/"
        case .login: "https://login.tado.com/oauth2/"
        }
    }

    /// Whether answers drive the daily quota. Energy IQ and the app GraphQL API may have limits of
    /// their own (unverified), so their headers and 429s neither block nor overwrite tado's quota.
    public var countsTowardsQuota: Bool {
        switch self {
        case .my, .hops, .minder: true
        case .energy, .graphql, .login: false
        }
    }
}

/// The public OAuth client id tado documents for REST API access. It has no secret.
public let defaultTadoClientID = "1bb50063-6b0c-4d11-bd99-387f4a91cc46"
