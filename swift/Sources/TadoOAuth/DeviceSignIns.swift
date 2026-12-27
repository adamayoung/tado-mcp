import Foundation
public import Logging
import NIOConcurrencyHelpers
public import TadoKit

/// Signing in through tado's device-code flow, after the passphrase: starts it, asks tado whether it
/// was approved, then checks the account and sends the browser back to the client with a code.
public final class DeviceSignIns: Sendable {
    public enum Outcome: Sendable {
        /// Check again after this many seconds.
        case pending(interval: Int)
        /// Approved. Go to this address, which holds the code.
        case done(redirect: Secret<String>)
        case failed(Failure)
    }

    public struct Failure: Sendable, Error {
        public let status: Int
        public let title: String
        public let message: String

        /// The same answer for a declined, refused or not-allowed account, so none is revealed.
        static let refused = Failure(
            status: 403, title: "Sign-in failed",
            message: "This server didn't accept that tado sign-in. Go back to your app to start again.")
        static let expired = Failure(
            status: 400, title: "Sign-in expired",
            message: "The code expired before it was approved. Go back to your app and start again.")
        static let noTadoXHome = Failure(
            status: 400, title: "No tado X home",
            message: "This server works with tado X homes, and this tado account has none.")
        static let unreachable = Failure(
            status: 502, title: "Couldn't reach tado",
            message: "tado approved the sign-in, but its account details didn't load. Start again.")
        static let internalError = Failure(
            status: 500, title: "Something went wrong", message: "Go back to your app and start again.")
    }

    private enum Check: Sendable {
        case pending(interval: Int)
        case failed(Failure)
        case approved(SignedIn)
    }

    /// Homes looked up at sign-in: one tado call each, so keep it bounded.
    private static let maxHomes = 10

    private let server: AuthorizationServer
    private let signIn: TadoSignIn
    private let transport: any TadoTransport
    private let quota: QuotaTracker
    private let limiter: AttemptLimiter
    private let logger: Logger
    private let now: Clock
    /// Checks in flight or finished, by a hash of the device code. tado gives the tokens for a device
    /// code only once, so if the browser loses our answer (a dropped connection, a phone app put in the
    /// background) or two checks race, the next one gets the same result.
    private let checks: SharedWork<Check>
    /// When tado was last asked about each device code, by the same hash, to honour its interval.
    private let lastAsked = NIOLockedValueBox(ExpiringMap<Milliseconds>(capacity: 1000))

    /// - Parameters:
    ///   - quota: Shared with the tools, so home lookups at sign-in count too.
    ///   - limiter: Counts accounts that aren't allowed, along with wrong passphrases.
    public init(
        server: AuthorizationServer, signIn: TadoSignIn, transport: any TadoTransport, quota: QuotaTracker,
        limiter: AttemptLimiter, logger: Logger, now: @escaping Clock = systemClock
    ) {
        self.server = server
        self.signIn = signIn
        self.transport = transport
        self.quota = quota
        self.limiter = limiter
        self.logger = logger
        self.now = now
        checks = SharedWork(keepFor: AuthorizationServer.replayFor, now: now) { check in
            if case .pending = check { false } else { true }
        }
    }

    /// Asks tado for a device code. Call it only once the passphrase has been checked.
    public func start(_ request: PendingRequest, ip: String) async throws(Failure) -> StartedSignIn {
        do {
            let started = try server.seal(request, try await signIn.start())
            auditAuth(logger, .loginStarted, ip: ip, client: request.payload.cid)
            return started
        } catch {
            logger.error("oauth login could not start tado sign-in", metadata: ["error": .string(Self.name(error))])
            throw Failure(status: 502, title: "Couldn't reach tado", message: "Try again in a minute.")
        }
    }

    /// Whether the sign-in is approved yet; if so, the address that takes it back to the client.
    public func check(_ device: DeviceSignIn, ip: String) async -> Outcome {
        let key = digest(device.payload.dc)
        switch await checks.result(for: key, { await self.askTado(device, key: key, ip: ip) }).value {
        case .pending(let interval): return .pending(interval: interval)
        case .failed(let failure): return .failed(failure)
        case .approved(let signedIn):
            // A fresh code each time: the one that got lost may have expired since.
            guard let redirect = try? server.redirectWithCode(device, signedIn) else { return .failed(.internalError) }
            return .done(redirect: Secret(redirect))
        }
    }

    /// Asks tado, at most once per interval, whether the device code was approved.
    private func askTado(_ device: DeviceSignIn, key: String, ip: String) async -> Check {
        let now = now()
        let interval = device.intervalSeconds
        guard Milliseconds(device.payload.exp) * 1000 > now else { return .failed(.expired) }
        let tooSoon = lastAsked.withLockedValue { lastAsked in
            if lastAsked.entry(key, at: now) != nil { return true }
            lastAsked.set(key, now, until: now + Milliseconds(interval) * 1000, at: now)
            return false
        }
        if tooSoon { return .pending(interval: interval) }

        do {
            switch try await signIn.poll(deviceCode: Secret(device.payload.dc)) {
            case .pending: return .pending(interval: interval)
            case .slowDown: return .pending(interval: interval + 5)
            case .denied:
                auditAuth(logger, .loginFailed, ip: ip, step: "declined")
                return .failed(.refused)
            case .expired: return .failed(.expired)
            case .approved(let tokens): return await finish(device, tokens, ip: ip)
            }
        } catch {
            logger.warning("oauth login could not check tado sign-in", metadata: ["error": "\(error)"])
            return .pending(interval: interval * 2)
        }
    }

    /// tado approved: check the account is allowed and record its tado X homes.
    private func finish(_ device: DeviceSignIn, _ tokens: TadoTokens, ip: String) async -> Check {
        let issuedAt = now()
        let session: TadoSession
        do {
            // Whose quota this call spends isn't known until it answers, so it gets a tracker of its own: in
            // the shared one, an account that had run out would block every other account's sign-in.
            let me = try await TadoAPI(
                transport: transport, accessToken: tokens.accessToken, account: "sign-in",
                quota: QuotaTracker(now: now),
                logger: logger
            ).getMe()
            let account = TadoSession(email: me.email, accessToken: tokens.accessToken.value, homes: [])
            guard server.settings.isAllowed(account.email.value) else {
                limiter.recordFailure(ip)
                auditAuth(logger, .loginNotAllowed, ip: ip)
                return .failed(.refused)
            }
            let api = TadoAPI(transport: transport, session: account, quota: quota, logger: logger)
            var homes: [Home] = []
            for home in me.homes.prefix(Self.maxHomes) {
                let details = try await api.getHome(home.id)
                if details.generation == "LINE_X" {
                    homes.append(Home(id: details.id, name: details.name, timeZone: details.dateTimeZone))
                }
            }
            session = TadoSession(email: me.email, accessToken: tokens.accessToken.value, homes: homes)
        } catch {
            logger.error("oauth login could not load the tado account", metadata: ["error": .string(Self.name(error))])
            return .failed(.unreachable)
        }
        guard !session.homes.isEmpty else {
            auditAuth(logger, .loginFailed, ip: ip, step: "no_tado_x_home")
            return .failed(.noTadoXHome)
        }
        auditAuth(logger, .login, ip: ip, client: device.payload.cid)
        return .approved(SignedIn(id: Self.randomID(), session: session, tokens: tokens, issuedAt: issuedAt))
    }

    /// Our own errors in full; of any other only the type, since its text can quote a request.
    private static func name(_ error: any Error) -> String {
        (error as? TadoError).map { "\($0)" } ?? "\(type(of: error))"
    }

    /// 128 random bits. Swift's default generator is the system's secure one.
    private static func randomID() -> String {
        Data((0..<16).map { _ in UInt8.random(in: .min ... .max) }).base64URLEncodedString()
    }
}
