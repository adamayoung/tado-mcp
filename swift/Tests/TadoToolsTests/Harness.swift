import Foundation
import MCP
import TadoKit
import TestSupport

@testable import TadoTools

/// Calls tools through the registry over the fake tado. One cache, quota tracker and clock are
/// shared across calls, as in the real server.
struct Harness {
    let tado = FakeTado()
    let logs = CapturedLogs()
    let clock = TestClock(1_796_817_600_000)  // 2026-12-09T12:00:00Z
    let quota: QuotaTracker
    let session: TadoSession
    let registry: ToolRegistry

    init(tools: [TadoTool] = TadoTool.all, homes: [Home] = [FakeTado.home], callsPerMinute: Int = 60) {
        quota = QuotaTracker(now: clock.now)
        session = TadoSession(email: FakeTado.email, accessToken: FakeTado.accessToken, homes: homes)
        registry = ToolRegistry(
            tools: tools, transport: tado, cache: TadoCache(now: clock.now), quota: quota,
            limiter: ToolCallLimiter(windows: [.init(limit: callsPerMinute, seconds: 60)], now: clock.now),
            logger: logs.logger)
    }

    func call(_ name: String, _ arguments: [String: Value] = [:]) async throws -> CallTool.Result {
        try await registry.call(
            name, arguments: arguments,
            caller: .init(session: session, client: .init(id: "test-client", name: "Test"), requestID: "req-1"))
    }

    var audits: [String] { logs.lines.filter { $0.contains("audit=tool_call") } }
}

extension CallTool.Result {
    var text: String {
        guard case .text(let text, _, _)? = content.first else { return "" }
        return text
    }
}
