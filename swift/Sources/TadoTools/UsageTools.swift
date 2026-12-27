import TadoKit

extension TadoTool {
    /// tado's daily API quota, as last reported. Never calls tado itself.
    static let getAPIUsage = TadoTool(
        name: "get_api_usage",
        title: "Get tado API usage",
        description: "How much of the account's daily tado API quota is left: the daily limit, calls "
            + "remaining and when it refills, as of the last tado call. Costs no tado API calls. "
            + "tado allows 100 calls a day, or 20,000 with a tado subscription, shared by every app "
            + "on the account.",
        effect: .read
    ) { context in
        let account = context.session.accountKey
        guard let snapshot = context.quota.snapshot(account: account) else {
            let note =
                "No tado calls have been made for this account since the server started, so the quota is "
                + "not known yet. It is reported after the next call."
            return .json(["known": false, "note": .string(note)], details: ["known": false])
        }

        let blocked = context.quota.blockedForSeconds(account: account) > 0
        var answer: [JSON.Member] = [
            .init("known", true),
            .init("asOf", .string(isoTimestamp(snapshot.observedAt))),
            .init("dailyLimit", snapshot.limit.map(JSON.int) ?? .null),
            .init("remaining", snapshot.remaining.map(JSON.int) ?? .null),
        ]
        if let window = snapshot.windowSeconds {
            answer.append(.init("windowHours", .double(Double(window) / 3600)))
        }
        if let refill = snapshot.refillSeconds {
            answer.append(.init("refillsAt", .string(isoTimestamp(snapshot.observedAt + Milliseconds(refill) * 1000))))
        }
        let plan =
            switch snapshot.limit {
            case nil: "unknown"
            case let limit? where limit >= CacheKind.subscriptionQuota: "tado subscription (Auto-Assist)"
            default: "standard"
            }
        answer += [
            .init("plan", .string(plan)),
            .init("blocked", .bool(blocked)),
            .init("callsByThisServerSinceRestart", .int(snapshot.callsSinceStart)),
        ]
        return .json(.object(answer), details: ["known": true, "blocked": .bool(blocked)])
    }
}
