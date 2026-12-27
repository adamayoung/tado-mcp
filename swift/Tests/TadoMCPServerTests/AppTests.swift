import Foundation
import HTTPTypes
import Hummingbird
import HummingbirdTesting
import Logging
import NIOCore
import TadoKit
import Testing
import TestSupport

@testable import TadoMCPServer
@testable import TadoOAuth

/// The whole app over a real socket.
struct AppTests {
    typealias Method = HTTPRequest.Method

    let tado = FakeTado()
    let logs = CapturedLogs()

    func withApp(
        _ environment: [String: String] = [:], _ test: @escaping @Sendable (Client) async throws -> Void
    ) async throws {
        let config = try Config(environment: ConfigTests.base.merging(environment) { $1 })
        let logger = JSONLogHandler.logger(.debug, sink: logs.append)
        let app = try await buildApp(config, .init(transport: tado, logger: logger))
        try await app.test(.live) { http in
            try await test(Client(http: http, token: try Self.token(config)))
        }
        #expect(logs.leaks().isEmpty)
    }

    static func token(_ config: Config, expiresIn: Double = 600) throws -> String {
        try TokenSealer(key: config.oauth.tokenKey).seal(
            .access,
            AccessPayload(
                clientID: "test-client", clientName: "Test", expiresAt: Date().timeIntervalSince1970 + expiresIn,
                session: TadoSession(
                    email: FakeTado.email, accessToken: FakeTado.accessToken, homes: [FakeTado.home])))
    }

    struct Answer {
        let status: Int
        let headers: HTTPFields
        let text: String

        func json() throws -> [String: Any] {
            try #require(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        }

        func result() throws -> [String: Any] { try #require(json()["result"] as? [String: Any]) }
        func errorCode() throws -> Int { try #require((json()["error"] as? [String: Any])?["code"] as? Int) }
    }

    struct Client: Sendable {
        let http: any TestClientProtocol
        let token: String

        func send(
            _ method: Method, _ path: String, headers: [String: String] = [:], body: String? = nil
        ) async throws -> Answer {
            var fields = HTTPFields()
            for (name, value) in headers { fields[HTTPField.Name(name)!] = value }
            return try await http.execute(
                uri: path, method: method, headers: fields, body: body.map(ByteBuffer.init(string:))
            ) { response in
                Answer(status: response.status.code, headers: response.headers, text: String(buffer: response.body))
            }
        }

        func post(_ body: String, headers: [String: String] = [:]) async throws -> Answer {
            let base = [
                "Accept": "application/json, text/event-stream", "Content-Type": "application/json",
                "Authorization": "Bearer \(token)",
            ]
            return try await send(.post, "/mcp", headers: base.merging(headers) { $1 }, body: body)
        }
    }

    static func rpc(_ method: String, _ params: String = "{}") -> String {
        #"{"jsonrpc":"2.0","id":1,"method":"\#(method)","params":\#(params)}"#
    }

    /// A 2026-07-28 request, which describes itself.
    static func modern(_ method: String, _ params: String = "") -> (String, [String: String]) {
        let meta =
            #""_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","#
            + #""io.modelcontextprotocol/clientInfo":{"name":"test","version":"0"},"#
            + #""io.modelcontextprotocol/clientCapabilities":{}}"#
        return (
            rpc(method, "{\(params.isEmpty ? "" : params + ",")\(meta)}"),
            ["MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method]
        )
    }

    @Test func `answers healthz and 404, and logs requests without query strings`() async throws {
        try await withApp(["GIT_SHA": "abc123"]) { client in
            let health = try await client.send(.get, "/healthz")
            #expect(health.status == 200)
            #expect(health.text == #"{"status":"ok","version":"0.1.0","revision":"abc123"}"#)
            let missing = try await client.send(.get, "/nope?private=value")
            #expect(missing.status == 404)
            #expect(missing.text == #"{"error":"Not found"}"#)
        }
        let line = try #require(logs.lines.first { $0.contains("/nope") })
        #expect(line.hasPrefix(#"{"time":""#))
        #expect(line.contains(#""level":"info","msg":"request","ip":"127.0.0.1","method":"GET","ms":"#))
        #expect(line.hasSuffix(#""path":"/nope","status":404}"#))
        #expect(logs.leaks(["private"]).isEmpty)
    }

    @Test(arguments: ["2025-11-25", "2025-06-18", "2025-03-26"])
    func `initializes a 2025 client with JSON and no session`(version: String) async throws {
        try await withApp { client in
            let params = #"{"protocolVersion":"\#(version)","capabilities":{},"clientInfo":{"name":"t","version":"0"}}"#
            let answer = try await client.post(Self.rpc("initialize", params))
            #expect(answer.status == 200)
            #expect(answer.headers[.contentType]?.hasPrefix("application/json") == true)
            #expect(answer.headers[HTTPField.Name("Mcp-Session-Id")!] == nil)
            #expect(try answer.result()["protocolVersion"] as? String == version)
        }
    }

    @Test func `calls a tool in both protocol generations`() async throws {
        try await withApp { client in
            let call = #""name":"list_homes","arguments":{}"#
            let legacy = try await client.post(Self.rpc("tools/call", "{\(call)}"))
            var (body, headers) = Self.modern("tools/call", call)
            headers["Mcp-Name"] = "list_homes"
            let modern = try await client.post(body, headers: headers)
            for answer in [legacy, modern] {
                #expect(answer.status == 200)
                let content = try #require(try answer.result()["structuredContent"] as? [String: Any])
                #expect((content["homes"] as? [[String: Any]])?.first?["homeId"] as? Int == 1234)
            }
        }
        let audits = logs.lines.filter { $0.contains(#""msg":"audit""#) }
        #expect(audits.count == 2)
        #expect(audits.allSatisfy { $0.contains(#""client":{"auth":"oauth","id":"test-client","name":"Test"}"#) })
        #expect(audits.allSatisfy { $0.contains(#""details":{"homes":1,"tadoCalls":0}"#) })
    }

    /// The MCP server is shared, so this is the test that one caller never sees another's session.
    @Test func `keeps concurrent callers apart`() async throws {
        try await withApp { client in
            let sealer = try TokenSealer(key: Config(environment: ConfigTests.base).oauth.tokenKey)
            try await withThrowingTaskGroup(of: Void.self) { group in
                for id in 1...40 {
                    group.addTask {
                        let session = TadoSession(
                            email: "caller\(id)@example.com", accessToken: "t\(id)",
                            homes: [Home(id: id, name: "Home \(id)", timeZone: "UTC")])
                        let token = try sealer.seal(
                            .access,
                            AccessPayload(clientID: "c\(id)", clientName: nil, expiresAt: 4e9, session: session))
                        let answer = try await client.post(
                            Self.rpc("tools/call", #"{"name":"list_homes","arguments":{}}"#),
                            headers: ["Authorization": "Bearer \(token)"])
                        #expect(
                            answer.text.contains(#""homeId":\#(id),"#) || answer.text.contains(#""homeId":\#(id)}"#))
                    }
                }
                try await group.waitForAll()
            }
        }
    }

    @Test func `ends a subscription at once: the tool list never changes`() async throws {
        try await withApp { client in
            let (body, headers) = Self.modern("subscriptions/listen", #""notifications":{"toolsListChanged":true}"#)
            let answer = try await client.post(body, headers: headers)
            #expect(answer.status == 200)
            #expect(answer.text.contains(#""resultType":"complete""#))
        }
    }

    @Test func `needs a valid token before anything else`() async throws {
        let metadata = #"resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp""#
        try await withApp { client in
            let expired = try Self.token(Config(environment: ConfigTests.base), expiresIn: -1)
            for (authorization, error) in [
                ("", ""), ("Basic dTpw", ""), ("Bearer nope", #"error="invalid_token", "#),
                ("Bearer \(expired)", #"error="invalid_token", "#),
            ] {
                let answer = try await client.post("{", headers: ["Authorization": authorization])
                #expect(answer.status == 401)
                #expect(answer.headers[.wwwAuthenticate] == "Bearer \(error)\(metadata)")
                #expect(try answer.errorCode() == -32001)
            }
        }
        #expect(tado.current.apiCalls == 0)
    }

    @Test func `refuses accounts that aren't on the allow-list`() async throws {
        try await withApp(["ALLOWED_USERS": "other@example.com"]) { client in
            let answer = try await client.post(Self.rpc("ping"))
            #expect(answer.status == 403)
            #expect(try answer.errorCode() == -32003)
        }
        #expect(logs.lines.contains { $0.contains(#""event":"not_allowed""#) })
    }

    @Test func `refuses other hosts when ALLOWED_HOSTS is set`() async throws {
        try await withApp(["ALLOWED_HOSTS": "mcp.example.com"]) { client in
            let answer = try await client.post(Self.rpc("ping"))
            #expect(answer.status == 403)
        }
        try await withApp(["ALLOWED_HOSTS": "localhost"]) { client in
            let answer = try await client.post(Self.rpc("ping"))
            #expect(answer.status == 200)
        }
    }

    @Test func `has no stream to open or session to end`() async throws {
        try await withApp { client in
            for method in [Method.get, .delete] {
                let answer = try await client.send(method, "/mcp")
                #expect(answer.status == 405)
                #expect(answer.headers[.allow] == "POST")
            }
        }
    }

    @Test func `refuses bad requests without logging what they said`() async throws {
        try await withApp { client in
            let broken = try await client.post(#"{"private""#)
            #expect(broken.status == 400)
            #expect(try broken.errorCode() == -32700)
            let large = try await client.post(
                Self.rpc("ping", #"{"x":"\#(String(repeating: "x", count: 1_100_000))"}"#))
            #expect(large.status == 413)
            var (body, headers) = Self.modern("tools/call", #""name":"list_homes","arguments":{}"#)
            headers["Mcp-Name"] = "private-value"
            #expect(try await client.post(body, headers: headers).status == 400)
            #expect(try await client.post(Self.rpc("nope")).errorCode() == -32601)
            body = Self.rpc("tools/call", #"{"name":"private-tool"}"#)
            #expect(try await client.post(body).errorCode() == -32602)
        }
        #expect(logs.lines.contains { $0.contains("mcp request refused") })
        #expect(logs.leaks(["private"]).isEmpty)
    }

    @Test func `ignores a request id the client made up`() async throws {
        try await withApp { client in
            _ = try await client.post(
                Self.rpc("tools/call", #"{"name":"list_homes"}"#), headers: [MCPServer.requestIDHeader: "forged"])
        }
        #expect(logs.leaks(["forged"]).isEmpty)
    }

    @Test(arguments: [
        ("mcp.example.com", true), ("localhost:3000", true), ("[::1]:3000", true), ("127.0.0.1", true),
        ("a b", false), ("x@mcp.example.com", false), ("a:99999", false), ("a:b", false), ("", false),
    ])
    func `checks the Host header is a host`(host: String, valid: Bool) {
        #expect(MCPRoute.isValidHost(host) == valid)
    }
}

struct JSONLogHandlerTests {
    @Test func `keeps types and nested values, and names levels as before`() throws {
        let logs = CapturedLogs()
        var logger = JSONLogHandler.logger(.info, sink: logs.append)
        logger[metadataKey: "requestId"] = "r1"
        logger.debug("hidden")
        logger.warning(
            "careful",
            metadata: [
                "count": .stringConvertible(3), "flag": .stringConvertible(true), "ratio": .stringConvertible(0.5),
                "client": .stringConvertible(JSON.object([.init("b", 1), .init("a", nil)])), "list": ["x"],
            ])
        #expect(logs.lines.count == 1)
        let line = try #require(logs.lines.first)
        #expect(
            line.hasSuffix(
                #""level":"warn","msg":"careful","client":{"b":1,"a":null},"count":3,"flag":true,"#
                    + #""list":["x"],"ratio":0.5,"requestId":"r1"}"#))
    }

    @Test func `can be silent`() {
        let logs = CapturedLogs()
        JSONLogHandler.logger(.silent, sink: logs.append).error("nothing")
        #expect(logs.lines.isEmpty)
    }
}
