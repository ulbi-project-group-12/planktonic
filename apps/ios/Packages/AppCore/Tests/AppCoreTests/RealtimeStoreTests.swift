import Foundation
import Testing

@testable import AppCore

private let channel = "0190f5c4-0000-7000-8000-0000000000c1"
private let ada = "00000000-0000-4000-8000-000000000001"
private let grace = "00000000-0000-4000-8000-000000000002"
private let messagesPath = "/api/channels/\(channel)/messages"

private func wireMessage(seq: Int, body: String = "hi", deleted: Bool = false, edited: Bool = false) -> String {
    let id = String(format: "0190f5c4-0000-7000-9000-%012d", seq)
    let key = String(format: "0190f5c4-0000-7000-8000-%012d", seq)
    let deletedAt = deleted ? #""2026-12-10T10:05:00.000Z""# : "null"
    let editedAt = edited ? #""2026-12-10T10:04:00.000Z""# : "null"
    return #"{"id":"\#(id)","seq":"\#(seq)","channelId":"\#(channel)","authorId":"\#(grace)","clientMsgId":"\#(key)","body":"\#(body)","createdAt":"2026-12-10T10:00:00.000Z","version":1,"editedAt":\#(editedAt),"deletedAt":\#(deletedAt),"deletedByModerator":false}"#
}

private func page(_ seqs: ClosedRange<Int>, hasMore: Bool) -> String {
    #"{"messages":[\#(seqs.map { wireMessage(seq: $0) }.joined(separator: ","))],"hasMore":\#(hasMore)}"#
}

/// The workspace "team" with no projects or conversations, and a channel whose newest page is
/// 1...10; `afterSeq` answers what was "posted" since.
private func server(after: @escaping @Sendable (String) -> (Int, String) = { _ in (200, #"{"messages":[],"hasMore":false}"#) }) -> ScriptedTransport {
    ScriptedTransport { path, _, _ in
        if path.hasPrefix(messagesPath + "?afterSeq=") { return after(path) }
        switch path {
        case messagesPath: return (200, page(1...10, hasMore: false))
        case "/api/workspaces/team/projects", "/api/workspaces/team/direct-messages", "/api/workspaces/team/group-conversations":
            return (200, "[]")
        default: return (200, #"{"canInvite":false,"inviteCandidates":[],"members":[]}"#)
        }
    }
}

@MainActor
private func openChannel(_ transport: ScriptedTransport) async -> (RealtimeStore, ChannelDirectory, MessageFeed) {
    let tokens = InMemoryTokenStore(SessionTokens(accessToken: "a1", refreshToken: "r1"))
    let directory = ChannelDirectory(client: client(transport, tokens))
    await directory.load(workspace: "team")
    let feed = directory.feed(for: channel, authorID: ada)!
    await feed.loadLatest()
    let store = RealtimeStore(
        apiBaseURL: URL(string: "http://localhost:3001")!, directory: directory, connector: FakeConnector([]),
        token: { "a1" }, refreshToken: {})
    return (store, directory, feed)
}

private func event(_ name: String, _ argument: String) -> SocketEvent {
    SocketEvent(payload: #"["\#(name)",\#(argument)]"#)!
}

@MainActor
struct RealtimeStoreTests {
    @Test func aNewMessageJoinsTheOpenFeed() async {
        let (store, _, feed) = await openChannel(server())
        await store.handle(event("message:new", #"{"message":\#(wireMessage(seq: 11, body: "live"))}"#))
        #expect(feed.messages.last?.seq == 11)
        #expect(feed.messages.last?.body == "live")
        // The same event again (the sender's other socket, a retry): no duplicate.
        await store.handle(event("message:new", #"{"message":\#(wireMessage(seq: 11, body: "live"))}"#))
        #expect(feed.messages.count == 11)
    }

    @Test func eventsTheAppDoesNotShowYetAreIgnored() async {
        let (store, _, feed) = await openChannel(server())
        // Server events the app has no screen for yet (typing, pins, presence, threads), and an
        // argument of an unexpected shape: the feed stays as it was.
        await store.handle(event("typing", #"{"channelId":"\#(channel)","userId":"\#(grace)"}"#))
        await store.handle(event("pin:added", #"{"channelId":"\#(channel)","messageId":"x"}"#))
        await store.handle(event("presence:changed", #"[1,2,3]"#))
        await store.handle(event("thread:reply:new", "null"))
        await store.handle(event("message:new", #""not a message""#))
        #expect(feed.messages.count == 10)
        #expect(feed.messages.last?.seq == 10)
    }

    @Test func editsAndDeletionsReplaceInPlace() async {
        let (store, _, feed) = await openChannel(server())
        await store.handle(event("message:updated", #"{"message":\#(wireMessage(seq: 5, body: "fixed", edited: true))}"#))
        #expect(feed.messages[4].body == "fixed")
        #expect(feed.messages[4].editedAt != nil)
        await store.handle(event("message:deleted", #"{"message":\#(wireMessage(seq: 6, body: "", deleted: true))}"#))
        #expect(feed.messages[5].deletedAt != nil)
        #expect(feed.messages.count == 10)
        // An edit of a message not loaded is left to its page.
        await store.handle(event("message:updated", #"{"message":\#(wireMessage(seq: 99, body: "x"))}"#))
        #expect(feed.messages.count == 10)
    }

    @Test func aMessagePastAGapFetchesWhatWasMissed() async {
        let transport = server { path in
            path.hasSuffix("afterSeq=10") ? (200, page(11...14, hasMore: false)) : (200, #"{"messages":[],"hasMore":false}"#)
        }
        let (store, _, feed) = await openChannel(transport)
        await store.handle(event("message:new", #"{"message":\#(wireMessage(seq: 14))}"#))
        #expect(feed.messages.compactMap(\.seq) == Array(1...14).map { Int64($0) })
    }

    @Test func everyConnectCatchesUpTheOpenFeeds() async {
        let transport = server { _ in (200, page(11...12, hasMore: false)) }
        let (store, _, feed) = await openChannel(transport)
        await store.connected()
        #expect(feed.messages.last?.seq == 12)
        #expect(store.state == .connected)
        #expect(await transport.count("/api/workspaces/team/projects") == 2)
    }

    @Test func tooFarBehindLoadsTheNewestPage() async {
        let transport = server { _ in (200, page(11...110, hasMore: true)) }
        let (store, _, feed) = await openChannel(transport)
        await store.connected()
        // `hasMore` after `afterSeq`: the newest page instead (here still 1...10 from the fake).
        #expect(await transport.count(messagesPath) >= 2)
        #expect(feed.loadedOnce)
    }

    @Test func aStaleCopyNeverUndoesALiveEdit() async {
        let (store, _, feed) = await openChannel(server())
        let edited = wireMessage(seq: 5, body: "fixed", edited: true).replacingOccurrences(of: #""version":1"#, with: #""version":2"#)
        await store.handle(event("message:updated", #"{"message":\#(edited)}"#))
        // The newest page, taken before the edit, comes back with version 1.
        await feed.loadLatest()
        #expect(feed.messages[4].body == "fixed")
    }

    @Test func aMessageDuringTheFirstLoadIsCaughtUp() async {
        let transport = server { _ in (200, page(11...11, hasMore: false)) }
        let tokens = InMemoryTokenStore(SessionTokens(accessToken: "a1", refreshToken: "r1"))
        let directory = ChannelDirectory(client: client(transport, tokens))
        await directory.load(workspace: "team")
        let feed = directory.feed(for: channel, authorID: ada)!
        let store = RealtimeStore(
            apiBaseURL: URL(string: "http://localhost:3001")!, directory: directory, connector: FakeConnector([]),
            token: { "a1" }, refreshToken: {})
        await store.handle(event("message:new", #"{"message":\#(wireMessage(seq: 11))}"#))
        await feed.loadLatest()
        #expect(feed.messages.last?.seq == 11)
    }

    @Test func aRemovedChannelLosesItsFeed() async {
        let (store, directory, _) = await openChannel(server())
        await store.handle(event("channel:removed", #"{"channelIds":["\#(channel)"]}"#))
        #expect(directory.openFeed(channel) == nil)
    }

    @Test func statusesBecomeScreenStates() {
        let tokens = InMemoryTokenStore()
        let store = RealtimeStore(
            apiBaseURL: URL(string: "http://localhost:3001")!,
            directory: ChannelDirectory(client: client(ScriptedTransport { _, _, _ in (200, "[]") }, tokens)),
            connector: FakeConnector([]), token: { nil }, refreshToken: {})
        store.apply(.connecting)
        #expect(store.state == .connecting)
        store.apply(.reconnecting)
        #expect(store.state == .reconnecting)
        store.apply(.offline)
        #expect(store.state == .offline)
        store.apply(.refused)
        #expect(store.refused)
    }
}
