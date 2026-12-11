import Foundation
import Observation

/// The connection states a screen shows (CONNECTION_STATES in packages/contracts/src/realtime.ts).
public enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected
    /// Connected, still catching up on what was missed.
    case syncing
    case reconnecting
    case offline
}

/// A message of a realtime event: `MessageResponse` (packages/contracts/src/message.ts).
struct RealtimeMessage: Decodable, Sendable {
    let id: String
    let seq: String
    let channelId: String
    let authorId: String
    let clientMsgId: String
    let body: String
    let createdAt: String
    let editedAt: String?
    let deletedAt: String?
    let deletedByModerator: Bool
    let version: Int

    var feedMessage: FeedMessage? {
        let dates = ServerDateTranscoder()
        guard let seq = Int64(seq), let created = try? dates.decode(createdAt) else { return nil }
        return FeedMessage(
            id: id, clientMsgId: clientMsgId.lowercased(), seq: seq, authorId: authorId, body: body,
            createdAt: created, editedAt: editedAt.flatMap { try? dates.decode($0) },
            deletedAt: deletedAt.flatMap { try? dates.decode($0) }, deletedByModerator: deletedByModerator,
            version: version)
    }
}

private struct MessageEvent: Decodable { let message: RealtimeMessage }
private struct ChannelsRemovedEvent: Decodable { let channelIds: [String] }
private struct ChannelEvent: Decodable {
    let workspaceSlug: String
    let channelId: String
}

/// Live updates for the signed-in user (UL-506): one socket while the app is in the foreground,
/// events applied to the open feeds and lists, a catch-up over REST after every connect.
@MainActor
@Observable
public final class RealtimeStore {
    /// Starts as connecting: the socket opens as soon as the main screen appears, and a stopped
    /// socket (signed out, in the background) is about to open again, not waiting for a network.
    public private(set) var state: ConnectionState = .connecting
    /// The server refused the socket for an unconfirmed email: no live updates until confirmed.
    public private(set) var refused = false

    private let directory: ChannelDirectory
    @ObservationIgnored private var socket: RealtimeSocket?
    @ObservationIgnored private let makeSocket: (RealtimeSocket.Hooks) -> RealtimeSocket?
    @ObservationIgnored private var catchUps = 0
    /// Between `start` and `stop`: a network change reconnects only a socket that should run.
    @ObservationIgnored private var running = false
    @ObservationIgnored private var networkWatch: Task<Void, Never>?
    /// Bumped by `reset`: the hooks of an older socket check it and fall silent.
    @ObservationIgnored private var socketGeneration = 0

    /// [token] is the access token of the moment; [refreshToken] renews it (an authenticated
    /// request that meets a 401 refreshes through the client's middleware).
    public init(
        apiBaseURL: URL, directory: ChannelDirectory, connector: any WebSocketConnector = URLSessionWebSocketConnector(),
        timing: RealtimeSocket.Timing = .live,
        token: @escaping @Sendable () async -> String?, refreshToken: @escaping @Sendable () async -> Void
    ) {
        self.directory = directory
        let url = RealtimeSocket.url(apiBaseURL: apiBaseURL)
        makeSocket = { partial in
            guard let url else { return nil }
            let hooks = RealtimeSocket.Hooks(
                token: token, refreshToken: refreshToken, status: partial.status, connected: partial.connected,
                event: partial.event)
            return RealtimeSocket(url: url, connector: connector, hooks: hooks, timing: timing)
        }
    }

    /// Signed in and in the foreground.
    public func start() async {
        running = true
        if socket == nil { socket = makeSocket(socketHooks()) }
        await socket?.start()
    }

    /// Hooks for a new socket. They go quiet after `reset`: what the old socket still had on its
    /// way (a status, an event mid-delivery) must not reach the next account's screen.
    func socketHooks() -> RealtimeSocket.Hooks {
        let current = socketGeneration
        return RealtimeSocket.Hooks(
            token: { nil }, refreshToken: {},
            status: { @MainActor [weak self] status in
                guard let self, self.socketGeneration == current else { return }
                self.apply(status)
            },
            connected: { @MainActor [weak self] in
                guard let self, self.socketGeneration == current else { return }
                await self.connected()
            },
            event: { @MainActor [weak self] event in
                guard let self, self.socketGeneration == current else { return }
                await self.handle(event)
            })
    }

    /// Signed out, or in the background: the socket closes (iOS would freeze it anyway).
    public func stop() async {
        running = false
        await socket?.stop()
    }

    /// The network changed under a running socket that may be dead without knowing it.
    public func reconnect() async {
        guard running else { return }
        await socket?.reconnect()
    }

    /// Network changes, watched once for the whole app (every window shares this store). A burst
    /// of path updates (a Wi-Fi to cellular handover) settles for a second before one reconnect.
    /// [changes] is called only for the first watch, so a window that appears again does not
    /// start a monitor of its own.
    public func watchNetwork(_ changes: () -> AsyncStream<Void>) {
        guard networkWatch == nil else { return }
        let stream = changes()
        networkWatch = Task { [weak self] in
            for await _ in stream {
                try? await Task.sleep(for: .seconds(1))
                await self?.reconnect()
            }
        }
    }

    /// Signed out: the next sign-in starts from a fresh socket.
    public func reset() async {
        running = false
        socketGeneration += 1
        let old = socket
        socket = nil
        refused = false
        state = .connecting
        await old?.stop()
    }

    func apply(_ status: RealtimeSocket.Status) {
        switch status {
        case .connecting: state = .connecting
        // Every connect runs a catch-up, which ends in `.connected`: no connected→syncing blink.
        case .connected: state = .syncing
        case .reconnecting: state = .reconnecting
        case .offline: state = .offline
        case .stopped: state = .connecting
        case .refused:
            state = .offline
            refused = true
        }
    }

    /// Every connect: events sent while the socket was down are lost, so the lists and the open
    /// feeds are fetched again.
    func connected() async {
        refused = false
        catchUps += 1
        state = .syncing
        defer {
            catchUps -= 1
            if catchUps == 0, state == .syncing { state = .connected }
        }
        if let slug = directory.workspaceSlug { await directory.load(workspace: slug) }
        await withTaskGroup(of: Void.self) { group in
            for feed in directory.openFeeds {
                group.addTask { await feed.catchUp() }
            }
        }
    }

    func handle(_ event: SocketEvent) async {
        switch event.name {
        case "message:new":
            guard let message = try? event.argument(MessageEvent.self).message, let feed = message.feedMessage else { return }
            await directory.openFeed(message.channelId)?.receive(feed)
        case "message:updated", "message:deleted":
            guard let message = try? event.argument(MessageEvent.self).message, let feed = message.feedMessage else { return }
            directory.openFeed(message.channelId)?.replace(feed)
        case "channel:removed":
            guard let removed = try? event.argument(ChannelsRemovedEvent.self) else { return }
            directory.forget(channels: removed.channelIds)
            await reloadLists()
        case "direct-messages:changed", "channel:updated", "channel:changed":
            guard let changed = try? event.argument(ChannelEvent.self), changed.workspaceSlug == directory.workspaceSlug
            else { return }
            await reloadLists()
        default:
            break
        }
    }

    private func reloadLists() async {
        if let slug = directory.workspaceSlug { await directory.load(workspace: slug) }
    }
}
