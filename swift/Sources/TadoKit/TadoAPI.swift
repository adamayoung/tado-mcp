public import Foundation
public import Logging

/// tado's REST API for one signed-in account, for one request. Every response's rate-limit headers
/// go to the quota tracker, and once tado says the quota is used up, calls stop until it refills
/// instead of spending more requests on 429s.
public struct TadoAPI: Sendable {
    private let transport: any TadoTransport
    private let accessToken: Secret<String>
    private let account: String
    private let quota: QuotaTracker
    private let logger: Logger

    public init(transport: any TadoTransport, session: TadoSession, quota: QuotaTracker, logger: Logger) {
        self.init(
            transport: transport, accessToken: session.accessToken, account: session.accountKey, quota: quota,
            logger: logger)
    }

    /// For signing in, before there's a session. `account` is the key the quota is tracked under.
    public init(
        transport: any TadoTransport, accessToken: Secret<String>, account: String, quota: QuotaTracker, logger: Logger
    ) {
        self.transport = transport
        self.accessToken = accessToken
        self.account = account
        self.quota = quota
        self.logger = logger
    }

    /// The signed-in user: email and the homes they can see.
    public func getMe() async throws -> Me {
        let me = try await get(Me.self, from: .my, "me")
        guard me.isPlausible else { throw TadoError.unexpectedAnswer }
        return me
    }

    public func getHome(_ homeID: Int) async throws -> HomeDetails {
        let home = try await get(HomeDetails.self, from: .my, "homes/\(TadoPath.id(homeID))")
        guard home.isPlausible else { throw TadoError.unexpectedAnswer }
        return home
    }

    /// GET a JSON resource. `path` is relative to the host's base and built from ids checked with
    /// `TadoPath`; a query string, if any, holds only values we built (dates), never user text.
    public func get<Answer: Decodable>(_ type: Answer.Type, from host: TadoHost, _ path: String) async throws -> Answer
    {
        try Self.decode(type, from: try await request(.get, host, path, body: nil))
    }

    /// A write with an optional JSON body we built. Answers tado's body, or nil when it sends none
    /// (204, or 200 with nothing). Writes are never retried: a repeat could apply twice.
    @discardableResult
    public func send(_ method: WriteMethod, to host: TadoHost, _ path: String, body: JSON? = nil) async throws -> Data?
    {
        let answer = try await request(method.http, host, path, body: body.map { Data($0.text().utf8) })
        return answer.isBlank ? nil : answer
    }

    /// Decode a tado answer; a shape we do not expect is an upstream failure.
    public static func decode<Answer: Decodable>(_ type: Answer.Type, from body: Data) throws -> Answer {
        do {
            return try JSONDecoder().decode(type, from: body)
        } catch {
            throw TadoError.unexpectedAnswer
        }
    }

    private func request(_ method: HTTPMethod, _ host: TadoHost, _ path: String, body: Data?) async throws -> Data {
        if host.countsTowardsQuota {
            let blocked = quota.blockedForSeconds(account: account)
            if blocked > 0 { throw TadoError.rateLimited(retryAfterSeconds: blocked) }
        }
        guard let url = TadoPath.url(host, path) else { throw TadoError.invalid("Bad tado path") }

        let fields: Logger.Metadata = ["host": .string(host.rawValue), "method": .string(method.rawValue)]
        let response: TadoResponse
        do {
            response = try await transport.send(
                TadoRequest(method: method, host: host, url: url, accessToken: accessToken, body: body))
            // Redirects aren't followed, so one is as good as no answer.
            if (300..<400).contains(response.status) { throw TadoError.upstream("tado sent a redirect") }
        } catch {
            // Only the type: an error's text can quote the request.
            logger.warning("tado unreachable", metadata: fields.merging(["error": "\(type(of: error))"]) { $1 })
            throw TadoError.upstream("Could not reach tado")
        }
        if host.countsTowardsQuota {
            quota.record(account: account, status: response.status, headers: response.headers)
        }
        let status: Logger.Metadata = ["status": .stringConvertible(response.status)]
        logger.debug("tado call", metadata: fields.merging(status) { $1 })

        switch response.status {
        case 200..<300: return response.body
        case 401: throw TadoError.auth
        case 403: throw TadoError.forbidden
        case 404: throw TadoError.notFound
        case 429:
            throw TadoError.rateLimited(
                retryAfterSeconds: host.countsTowardsQuota ? quota.blockedForSeconds(account: account) : nil,
                dailyQuota: host.countsTowardsQuota)
        default:
            logger.warning("tado call failed", metadata: fields.merging(status) { $1 })
            if (400..<500).contains(response.status) { throw TadoError.rejected(status: response.status) }
            throw TadoError.upstream("tado could not answer")
        }
    }
}

public enum WriteMethod: Sendable {
    case post, put, patch, delete

    var http: HTTPMethod {
        switch self {
        case .post: .post
        case .put: .put
        case .patch: .patch
        case .delete: .delete
        }
    }
}

/// Checks for everything that goes into a tado URL path.
public enum TadoPath {
    /// The largest whole number JavaScript and JSON clients can send exactly.
    public static let maxID = 9_007_199_254_740_991

    /// A numeric tado id.
    public static func id(_ value: Int) throws -> String {
        guard value > 0, value <= maxID else { throw TadoError.invalid("Bad id") }
        return String(value)
    }

    /// An id that is a string: Energy IQ tariff and meter-reading ids are UUIDs, though some clients
    /// see numbers. Letters, digits and hyphens only.
    public static func opaqueID(_ value: String) throws -> String {
        guard (1...64).contains(value.utf8.count),
            value.utf8.allSatisfy({ $0.isAlphanumeric || $0 == UInt8(ascii: "-") })
        else { throw TadoError.invalid("Bad id") }
        return value
    }

    /// A device serial number, e.g. `VA` and digits.
    public static func serial(_ value: String) throws -> String {
        guard (4...32).contains(value.utf8.count), value.utf8.allSatisfy({ $0.isAlphanumeric && !$0.isLowercase })
        else { throw TadoError.invalid("Bad serial number") }
        return value
    }

    /// The path under the host's base, or nil if it would leave it.
    static func url(_ host: TadoHost, _ path: String) -> URL? {
        guard let base = URL(string: host.base),
            let url = URL(string: path, relativeTo: base)?.absoluteURL.standardized,
            url.absoluteString.hasPrefix(host.base)
        else { return nil }
        return url
    }
}

public struct Me: Decodable, Sendable, Redacted {
    public struct Home: Decodable, Sendable {
        public let id: Int
        public let name: String
    }

    public let email: String
    public let homes: [Home]

    var isPlausible: Bool {
        (1...320).contains(email.count) && homes.count <= 50 && homes.allSatisfy { $0.id > 0 && $0.name.count <= 200 }
    }
}

public struct HomeDetails: Decodable, Sendable {
    public let id: Int
    public let name: String
    public let dateTimeZone: String
    /// tado's hardware line: `LINE_X` is tado X, `PRE_LINE_X` the older V3/V3+ range.
    public let generation: String?

    var isPlausible: Bool {
        id > 0 && name.count <= 200 && (1...64).contains(dateTimeZone.count) && (generation?.count ?? 0) <= 32
    }
}

extension TadoError {
    static let unexpectedAnswer = TadoError.upstream("Unexpected answer from tado")
}

extension Data {
    fileprivate var isBlank: Bool {
        allSatisfy { $0 == 0x20 || (0x09...0x0D).contains($0) }
    }
}

extension UInt8 {
    fileprivate var isLowercase: Bool { (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(self) }

    fileprivate var isAlphanumeric: Bool {
        isLowercase || (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains(self)
            || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(self)
    }
}
