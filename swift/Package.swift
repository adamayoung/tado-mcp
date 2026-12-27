// swift-tools-version: 6.4

import PackageDescription

let settings: [SwiftSetting] = [
    .enableUpcomingFeature("ExistentialAny"),
    .enableUpcomingFeature("InternalImportsByDefault"),
    .enableUpcomingFeature("MemberImportVisibility"),
]

let mcp = Target.Dependency.product(name: "MCP", package: "swift-sdk")
let hummingbird = Target.Dependency.product(name: "Hummingbird", package: "hummingbird")
let httpClient = Target.Dependency.product(name: "AsyncHTTPClient", package: "async-http-client")
let crypto = Target.Dependency.product(name: "Crypto", package: "swift-crypto")
let logging = Target.Dependency.product(name: "Logging", package: "swift-log")
let lifecycle = Target.Dependency.product(name: "ServiceLifecycle", package: "swift-service-lifecycle")

let signals = Target.Dependency.product(name: "UnixSignals", package: "swift-service-lifecycle")
let nio = Target.Dependency.product(name: "NIOCore", package: "swift-nio")
let nioLocks = Target.Dependency.product(name: "NIOConcurrencyHelpers", package: "swift-nio")
let nioFoundation = Target.Dependency.product(name: "NIOFoundationCompat", package: "swift-nio")
let nioHTTP1 = Target.Dependency.product(name: "NIOHTTP1", package: "swift-nio")
let httpTypes = Target.Dependency.product(name: "HTTPTypes", package: "swift-http-types")

let package = Package(
    name: "tado-mcp",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "TadoKit", targets: ["TadoKit"]),
        .executable(name: "TadoMCP", targets: ["TadoMCP"]),
    ],
    dependencies: [
        // 1.0.0 is new: move to each release on purpose, with the parity suite green.
        .package(url: "https://github.com/modelcontextprotocol/swift-sdk.git", exact: "1.0.0"),
        .package(url: "https://github.com/hummingbird-project/hummingbird.git", from: "2.30.0"),
        .package(url: "https://github.com/swift-server/async-http-client.git", from: "1.37.1"),
        .package(url: "https://github.com/apple/swift-crypto.git", from: "5.4.0"),
        .package(url: "https://github.com/apple/swift-log.git", from: "1.18.0"),
        .package(url: "https://github.com/apple/swift-nio.git", from: "2.106.1"),
        .package(url: "https://github.com/apple/swift-http-types.git", from: "1.9.0"),
        .package(url: "https://github.com/swift-server/swift-service-lifecycle.git", from: "2.13.0"),
    ],
    targets: [
        // tado's API: client, quota, cache, session. Knows nothing about MCP or HTTP servers.
        .target(
            name: "TadoKit", dependencies: [httpClient, crypto, logging, nio, nioFoundation, nioHTTP1],
            swiftSettings: settings),
        // The OAuth server, apart from its routes: sealed tokens, sign-in through tado, refreshes, pages.
        .target(name: "TadoOAuth", dependencies: ["TadoKit", crypto, logging, nioLocks], swiftSettings: settings),
        // The MCP tools, their schemas, and the registry that runs, limits and audits them.
        .target(name: "TadoTools", dependencies: ["TadoKit", mcp, logging], swiftSettings: settings),
        // Config, logs and HTTP. A library, so tests can run the whole app in process.
        .target(
            name: "TadoMCPServer",
            dependencies: [
                "TadoKit", "TadoOAuth", "TadoTools", mcp, hummingbird, crypto, httpClient, lifecycle, signals, logging,
                nio, nioFoundation, httpTypes,
            ],
            swiftSettings: settings
        ),
        .executableTarget(name: "TadoMCP", dependencies: ["TadoMCPServer"], swiftSettings: settings),

        .target(
            name: "TestSupport",
            dependencies: ["TadoKit", logging],
            path: "Tests/TestSupport",
            swiftSettings: settings
        ),
        .testTarget(name: "TadoKitTests", dependencies: ["TadoKit", "TestSupport", logging], swiftSettings: settings),
        .testTarget(
            name: "TadoOAuthTests", dependencies: ["TadoOAuth", "TadoKit", "TestSupport", logging],
            swiftSettings: settings),
        .testTarget(
            name: "TadoToolsTests",
            dependencies: ["TadoTools", "TadoKit", "TestSupport", mcp, logging],
            swiftSettings: settings
        ),
        .testTarget(
            name: "TadoMCPServerTests",
            dependencies: [
                "TadoMCPServer", "TadoKit", "TadoOAuth", "TestSupport", hummingbird, logging, nio, httpTypes, crypto,
                .product(name: "HummingbirdTesting", package: "hummingbird"),
            ],
            swiftSettings: settings
        ),
    ]
)
