import Foundation
import MCP
import TadoKit
import Testing
import TestSupport

@testable import TadoTools

struct ToolDefinitionTests {
    /// Every tool here must be exactly what the TypeScript server lists.
    @Test func `match the TypeScript server's`() throws {
        struct Server: Decodable { let tools: [Tool] }
        let golden = try JSONDecoder().decode(Server.self, from: Golden.file("server.json")).tools
        #expect(!TadoTool.all.isEmpty)
        for tool in TadoTool.all {
            #expect(tool.definition == golden.first { $0.name == tool.name }, "\(tool.name)")
        }
    }

    @Test(arguments: TadoTool.all.map(\.name))
    func `follow the naming rules`(name: String) throws {
        let tool = try #require(TadoTool.all.first { $0.name == name })
        #expect((name.hasPrefix("get_") || name.hasPrefix("list_")) == (tool.effect == .read))
        #expect(!name.contains("tado"))
        #expect(TadoTool.all.filter { $0.name == name }.count == 1)
    }
}

struct ToolRegistryTests {
    struct RoomArguments: Decodable {
        let roomId: Int
    }

    /// Reads (or fails to read) one thing from tado, as real tools do.
    static func probe(
        _ effect: ToolEffect = .read, fail error: (any Error & Sendable)? = nil
    ) -> TadoTool {
        TadoTool(
            name: "probe", title: "Probe", description: "", input: InputSchema(.roomID), effect: effect,
            arguments: RoomArguments.self
        ) { arguments, context in
            if let error { throw error }
            let home = try context.resolveHome(nil)
            let rooms = try await context.cached(.roomState, "rooms:\(home.id)") {
                try await context.tado.get([Int].self, from: .hops, "homes/\(TadoPath.id(home.id))/rooms")
            }
            return .json(
                .object([.init("rooms", .array(rooms.value.map(JSON.int)))] + rooms.freshness),
                details: ["tadoCalls": rooms.fromCache ? 0 : 1, "room": .int(arguments.roomId)])
        }
    }

    @Test func `answers JSON as text and structured content, and audits the call`() async throws {
        let harness = Harness()
        let result = try await harness.call("list_homes")
        #expect(!result.isError)
        #expect(
            result.text == """
                {
                  "homes": [
                    {
                      "homeId": 1234,
                      "name": "Home",
                      "timeZone": "Europe/London"
                    }
                  ]
                }
                """)
        #expect(
            result.structuredContent == ["homes": [["homeId": 1234, "name": "Home", "timeZone": "Europe/London"]]])
        #expect(harness.tado.current.apiCalls == 0)
        let audit = try #require(harness.audits.first)
        #expect(harness.audits.count == 1)
        #expect(audit.contains(#"client={"auth":"oauth","id":"test-client","name":"Test"}"#))
        #expect(audit.contains(#"details={"homes":1,"tadoCalls":0}"#))
        #expect(audit.contains("outcome=ok") && audit.contains("tool=list_homes") && audit.contains("requestId=req-1"))
        #expect(harness.logs.leaks(["1234", "Home"]).isEmpty)
    }

    @Test func `serves a second call from cache, and a stale one when the quota runs out`() async throws {
        let harness = Harness(tools: [Self.probe()])
        harness.tado.fixture("hops /homes/1234/rooms", "[1,2]")
        let first = try await harness.call("probe", ["roomId": 1])
        #expect(first.structuredContent == ["rooms": [1, 2], "asOf": "2026-12-09T12:00:00.000Z"])
        _ = try await harness.call("probe", ["roomId": 1])
        #expect(harness.tado.current.apiCalls == 1)

        harness.clock.advance(minutes: 3)
        harness.tado.update { $0.quotaUsedUp = true }
        let stale = try await harness.call("probe", ["roomId": 1])
        #expect(stale.structuredContent?.objectValue?["stale"] == true)
        #expect(stale.structuredContent?.objectValue?["asOf"] == "2026-12-09T12:00:00.000Z")
        #expect(harness.logs.leaks().isEmpty)
    }

    @Test func `refuses bad arguments without counting or auditing the call`() async throws {
        let harness = Harness(tools: [Self.probe()], callsPerMinute: 1)
        for _ in 0..<3 {
            let result = try await harness.call("probe", ["roomId": "private"])
            #expect(result.isError)
            #expect(result.text == "Invalid arguments for probe: roomId must be a whole number above 0.")
        }
        #expect(harness.logs.lines.isEmpty)
    }

    @Test func `answers an unknown tool with a protocol error that doesn't quote it`() async {
        let error = await #expect(throws: MCPError.self) { try await Harness().call("private-value") }
        #expect(error?.code.rawValue == -32602)
        #expect(error.map { "\($0)".contains("private-value") } == false)
    }

    @Test func `limits calls per account and says when to try again`() async throws {
        let harness = Harness(callsPerMinute: 2)
        for _ in 0..<2 { #expect(try await !harness.call("list_homes").isError) }
        harness.clock.advance(seconds: 20)
        let refused = try await harness.call("list_homes")
        #expect(refused.isError)
        #expect(
            refused.text.contains(
                "allowed 2 tool calls per minute, so list_homes was not run. Try again in 40 seconds."))
        #expect(harness.audits.last?.contains("errorClass=rate_limited") == true)
        harness.clock.advance(seconds: 40)
        #expect(try await !harness.call("list_homes").isError)
    }

    @Test(arguments: [
        (TadoError.auth, "auth", "tado refused the saved sign-in"),
        (.forbidden, "forbidden", "It may need a tado subscription"),
        (.notFound, "not_found", "no such home, room or device"),
        (.rateLimited(retryAfterSeconds: 3601), "quota", "It refills in about 61 minutes"),
        (.rateLimited(retryAfterSeconds: nil), "quota", "It refills later"),
        (.rateLimited(retryAfterSeconds: nil, dailyQuota: false), "quota", "Try again later; nothing was changed."),
        (.invalid("Pass homeId."), "invalid", "Pass homeId."),
        (.rejected(status: 422), "invalid", "tado refused this change"),
        (.upstream("private detail"), "upstream", "the change may or may not have been made"),
    ])
    func `words tado's failures for a write`(error: TadoError, errorClass: String, message: String) async throws {
        let harness = Harness(tools: [Self.probe(.write, fail: error)])
        let result = try await harness.call("probe", ["roomId": 1])
        #expect(result.isError)
        #expect(result.text.contains(message))
        #expect(harness.audits.last?.contains("errorClass=\(errorClass) ") == true)
        #expect(harness.logs.leaks(["private detail"]).isEmpty)
    }

    @Test func `hides unexpected errors`() async throws {
        struct Private: Error { let detail = "private detail" }
        let harness = Harness(tools: [Self.probe(fail: Private())])
        #expect(try await harness.call("probe", ["roomId": 1]).text == "Could not reach tado. Try again in a minute.")
        #expect(harness.audits.last?.contains("errorClass=internal") == true)
        #expect(harness.logs.leaks(["private detail"]).isEmpty)
    }

    @Test func `asks for a homeId when there is more than one home`() async throws {
        let other = Home(id: 5678, name: "Other", timeZone: "Europe/London")
        let harness = Harness(tools: [Self.probe()], homes: [FakeTado.home, other])
        #expect(
            try await harness.call("probe", ["roomId": 1]).text == "This account has more than one home: pass homeId.")
    }
}

struct UsageToolTests {
    @Test func `says the quota is unknown before any tado call`() async throws {
        let result = try await Harness().call("get_api_usage")
        #expect(result.structuredContent?.objectValue?["known"] == false)
    }

    @Test func `reports the quota as of the last call`() async throws {
        let harness = Harness()
        harness.quota.record(
            account: harness.session.accountKey, status: 200,
            headers: ["ratelimit-policy": #""perday";q=20000;w=86400"#, "ratelimit": #""perday";r=17833"#])
        #expect(
            try await harness.call("get_api_usage").structuredContent == [
                "known": true, "asOf": "2026-12-09T12:00:00.000Z", "dailyLimit": 20000, "remaining": 17833,
                "windowHours": 24, "plan": "tado subscription (Auto-Assist)", "blocked": false,
                "callsByThisServerSinceRestart": 1,
            ])
        #expect(harness.tado.current.apiCalls == 0)
    }

    @Test func `reports a used-up quota, with nulls for what tado didn't say`() async throws {
        let harness = Harness()
        harness.quota.record(
            account: harness.session.accountKey, status: 429, headers: ["ratelimit": #""perday";r=0;t=3600"#])
        #expect(
            try await harness.call("get_api_usage").structuredContent == [
                "known": true, "asOf": "2026-12-09T12:00:00.000Z", "dailyLimit": nil, "remaining": 0,
                "refillsAt": "2026-12-09T13:00:00.000Z", "plan": "unknown", "blocked": true,
                "callsByThisServerSinceRestart": 1,
            ])
    }
}
