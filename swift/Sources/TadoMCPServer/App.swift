import AsyncHTTPClient
public import Hummingbird
public import Logging
import ServiceLifecycle
public import TadoKit
import TadoOAuth
import TadoTools
import UnixSignals

/// What the app talks to and keeps, replaceable in tests.
public struct AppDependencies: Sendable {
    public var transport: any TadoTransport
    public var logger: Logger
    public var clock: Clock

    public init(transport: any TadoTransport, logger: Logger, clock: @escaping Clock = systemClock) {
        self.transport = transport
        self.logger = logger
        self.clock = clock
    }
}

/// The whole HTTP app: `/healthz` and `/mcp`.
///
/// Phase 2 adds sign-in here: OAuth routes that seal an `AccessPayload` with this same sealer. Until
/// then the only way in is an access token issued by the TypeScript server under the same key.
public func buildApp(_ config: Config, _ dependencies: AppDependencies) async throws -> some ApplicationProtocol {
    let logger = dependencies.logger
    let tokens = AccessTokens(sealer: try TokenSealer(key: config.oauth.tokenKey), now: dependencies.clock)
    let registry = ToolRegistry(
        transport: dependencies.transport,
        cache: TadoCache(now: dependencies.clock),
        quota: QuotaTracker(now: dependencies.clock),
        limiter: ToolCallLimiter(
            windows: [
                .init(limit: config.callsPerMinute, seconds: 60), .init(limit: config.callsPerHour, seconds: 3600),
            ], now: dependencies.clock),
        logger: logger)
    let mcp = try await MCPServer(registry: registry) { request in
        MCPRoute.caller(request, tokens: tokens, config: config)
    }

    let router = Router(context: ServerRequestContext.self)
    router.add(middleware: RequestLog(logger: logger, trustProxy: config.trustProxy))
    router.get("/healthz") { _, _ -> Response in
        // The revision is baked into the image, so a deploy can tell the new container is live.
        var body: [JSON.Member] = [.init("status", "ok"), .init("version", .string(ServerInfo.version))]
        if let revision = config.revision { body.append(.init("revision", .string(revision))) }
        return .json(.ok, .object(body))
    }
    MCPRoute(config: config, tokens: tokens, mcp: mcp, logger: logger).add(to: router)

    // The framework's own lines (starting, connections) aren't in our format; keep its problems.
    var frameworkLogger = logger
    frameworkLogger.logLevel = max(logger.logLevel, .warning)
    return Application(
        router: router,
        configuration: .init(address: .hostname(config.host, port: config.port)),
        onServerRunning: { _ in
            logger.info(
                "tado-mcp listening",
                metadata: [
                    "host": .string(config.host),
                    "port": .stringConvertible(config.port),
                    "version": .string(ServerInfo.version),
                    "revision": .string(config.revision ?? ""),
                    "hostCheck": .stringConvertible(!config.allowedHosts.isEmpty),
                    "userAllowlist": .stringConvertible(!config.allowedUsers.value.isEmpty),
                ])
            if config.allowedUsers.value.isEmpty {
                logger.warning(
                    "ALLOWED_USERS is empty: any tado account that passes sign-in can use this server")
            }
        },
        logger: frameworkLogger)
}

/// Runs the server until SIGTERM or SIGINT. Answers the process's exit code.
public func runServer(environment: [String: String]) async -> Int32 {
    do {
        let config = try Config(environment: environment)
        try await run(config, logger: JSONLogHandler.logger(config.logLevel))
        return 0
    } catch let error as Config.Invalid {
        // Names the setting at fault, never its value.
        JSONLogHandler.logger(.error).error("\(error)")
    } catch {
        JSONLogHandler.logger(.error).error("server error", metadata: ["error": "\(error)"])
    }
    return 1
}

private func run(_ config: Config, logger: Logger) async throws {
    let client = HTTPClient(eventLoopGroupProvider: .singleton, configuration: HTTPTadoTransport.clientConfiguration)
    do {
        let app = try await buildApp(config, .init(transport: HTTPTadoTransport(client: client), logger: logger))
        var group = ServiceGroupConfiguration(
            services: [app, ShutdownNotice(logger: logger)], gracefulShutdownSignals: [.sigterm, .sigint],
            logger: Logger(label: "service-lifecycle") { _ in SwiftLogNoOpLogHandler() })
        // App Service kills the container after 5 seconds.
        group.maximumGracefulShutdownDuration = .seconds(4)
        try await ServiceGroup(configuration: group).run()
    } catch {
        try? await client.shutdown()
        throw error
    }
    try await client.shutdown()
}

private struct ShutdownNotice: Service {
    let logger: Logger

    func run() async throws {
        try await gracefulShutdown()
        logger.info("shutting down")
    }
}
