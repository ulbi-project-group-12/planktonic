import AppCore
import SwiftUI

/// Signed in (UL-535): the navigation shell every screen from UL-504 on stands in. A compact
/// width (iPhone, or a narrow Split View window on iPad) gets tabs; a regular width gets three
/// columns. The choice follows `horizontalSizeClass`, not the device, and both layouts draw one
/// `AppNavigation`, so rotating or resizing keeps the open section and channel.
///
/// It also loads the workspaces (UL-503), answers an invitation, and follows a sign-in's return
/// address (`next`, UL-501).
struct MainShell: View {
    let configuration: AppConfiguration
    let session: SessionStore
    let workspaces: WorkspaceStore
    let user: CurrentUser?
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var navigation = AppNavigation()
    @State private var showsCreate = false

    var body: some View {
        Group {
            if sizeClass == .regular {
                SplitShell(
                    configuration: configuration, session: session, workspaces: workspaces, user: user,
                    navigation: navigation
                ) { showsCreate = true }
            } else {
                TabShell(
                    configuration: configuration, session: session, workspaces: workspaces, user: user,
                    navigation: navigation
                ) { showsCreate = true }
            }
        }
        .background { KeyboardShortcuts(navigation: navigation) }
        .task {
            await session.refreshProfile()
            await workspaces.load()
            await openDestination()
        }
        .onChange(of: workspaces.currentSlug) { navigation.workspaceChanged() }
        .sheet(isPresented: $showsCreate) {
            CreateWorkspaceSheet(workspaces: workspaces)
        }
        .sheet(item: Bindable(workspaces).pendingInvite) { invite in
            InviteSheet(workspaces: workspaces, invite: invite)
        }
        .sheet(isPresented: Bindable(navigation).showsChannelSwitcher) {
            ChannelSwitcherSheet()
        }
    }

    /// Where the sign-in asked to go (an emailed link with `next`, UL-501).
    private func openDestination() async {
        switch session.consumeDestination() {
        case .invite(let token)?:
            workspaces.pendingInvite = PendingInvite(token: token)
        case .workspace(let slug)?:
            await workspaces.select(slug)
        case .channelInvite?, .home?, nil:
            // Channel invitations need the channels (UL-504).
            break
        }
    }
}

/// iPhone: Chats · Tasks · Search · Profile. Chats is a stack: the channel list, then a channel.
private struct TabShell: View {
    let configuration: AppConfiguration
    let session: SessionStore
    let workspaces: WorkspaceStore
    let user: CurrentUser?
    let navigation: AppNavigation
    let onCreateWorkspace: () -> Void

    var body: some View {
        @Bindable var navigation = navigation
        TabView(selection: $navigation.section) {
            Tab("Chats", systemImage: "bubble.left.and.bubble.right", value: AppSection.chats) {
                NavigationStack(path: $navigation.chatsPath) {
                    ChannelListColumn(
                        workspaces: workspaces, navigation: navigation, onCreateWorkspace: onCreateWorkspace
                    )
                    .navigationDestination(for: String.self) { channelID in
                        ChannelPlaceholder(channelID: channelID)
                    }
                }
            }
            Tab("Tasks", systemImage: "checklist", value: AppSection.tasks) {
                NavigationStack { SectionPlaceholder(section: .tasks) }
            }
            Tab(value: AppSection.search, role: .search) {
                NavigationStack { SectionPlaceholder(section: .search) }
            }
            Tab("Profile", systemImage: "person.crop.circle", value: AppSection.profile) {
                ProfileView(configuration: configuration, session: session, user: user)
            }
        }
        .modifier(MinimizeTabBarOnScroll())
    }
}

/// iPad, regular width: sidebar (workspace, sections, later projects and DMs) → the section's list
/// → the channel.
private struct SplitShell: View {
    let configuration: AppConfiguration
    let session: SessionStore
    let workspaces: WorkspaceStore
    let user: CurrentUser?
    let navigation: AppNavigation
    let onCreateWorkspace: () -> Void

    var body: some View {
        @Bindable var navigation = navigation
        NavigationSplitView {
            List(selection: $navigation.sidebarSelection) {
                Section {
                    ForEach(AppSection.allCases, id: \.self) { section in
                        NavigationLink(value: section) {
                            Label(section.title, systemImage: section.systemImage)
                        }
                    }
                }
                Section("Projects") {
                    Text("Projects are coming soon.").foregroundStyle(.secondary)
                }
                Section("Direct messages") {
                    Text("Direct messages are coming soon.").foregroundStyle(.secondary)
                }
            }
            .navigationTitle(workspaces.current?.name ?? "")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    WorkspaceSwitcher(workspaces: workspaces, onCreate: onCreateWorkspace)
                }
            }
        } content: {
            switch navigation.section {
            case .chats:
                ChannelListColumn(
                    workspaces: workspaces, navigation: navigation, onCreateWorkspace: onCreateWorkspace)
            case .tasks, .search:
                SectionPlaceholder(section: navigation.section)
            case .profile:
                ProfileView(configuration: configuration, session: session, user: user)
            }
        } detail: {
            if navigation.section == .chats, let channelID = navigation.channelID {
                ChannelPlaceholder(channelID: channelID)
            } else {
                ContentUnavailableView("Select a channel", systemImage: "bubble.left.and.bubble.right")
            }
        }
    }
}

/// The channel list of the current workspace. Until channels exist (UL-504) it shows the
/// workspace and what to do without one.
private struct ChannelListColumn: View {
    let workspaces: WorkspaceStore
    let navigation: AppNavigation
    let onCreateWorkspace: () -> Void
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        ScrollView {
            WorkspaceSummary(workspaces: workspaces, onCreate: onCreateWorkspace)
                .padding()
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity)
        }
        .navigationTitle(workspaces.current?.name ?? String(localized: "Chats"))
        .refreshable { await workspaces.load() }
        .toolbar {
            // On iPad the switcher lives in the sidebar.
            if sizeClass != .regular {
                ToolbarItem(placement: .topBarLeading) {
                    WorkspaceSwitcher(workspaces: workspaces, onCreate: onCreateWorkspace)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    navigation.requestCompose()
                } label: {
                    Label("New message", systemImage: "square.and.pencil")
                }
                .disabled(workspaces.current == nil)
            }
        }
    }
}

/// A channel's feed, until UL-505.
private struct ChannelPlaceholder: View {
    let channelID: String

    var body: some View {
        ContentUnavailableView("The channel feed is coming soon.", systemImage: "text.bubble")
    }
}

private struct SectionPlaceholder: View {
    let section: AppSection

    var body: some View {
        ContentUnavailableView(section.comingSoon, systemImage: section.systemImage)
            .navigationTitle(section.title)
    }
}

/// ⌘K. The channels to jump to arrive with UL-504.
private struct ChannelSwitcherSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        NavigationStack {
            ContentUnavailableView("Channels are coming soon.", systemImage: "number")
                .navigationTitle("Go to channel")
                .navigationBarTitleDisplayMode(.inline)
                .searchable(text: $query)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
                    }
                }
        }
    }
}

/// Hardware keyboard commands of every layout (iPad, or an iPhone with a keyboard): ⌘N writes a
/// new message, ⌘K jumps to a channel. Holding ⌘ lists them.
private struct KeyboardShortcuts: View {
    let navigation: AppNavigation

    var body: some View {
        VStack {
            Button("New message") { navigation.requestCompose() }
                .keyboardShortcut("n", modifiers: .command)
            Button("Go to channel") { navigation.showsChannelSwitcher = true }
                .keyboardShortcut("k", modifiers: .command)
        }
        .opacity(0)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
    }
}

/// iOS 26: the tab bar shrinks while a list scrolls down (Liquid Glass).
private struct MinimizeTabBarOnScroll: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content.tabBarMinimizeBehavior(.onScrollDown)
        } else {
            content
        }
    }
}

extension AppSection {
    var title: LocalizedStringKey {
        switch self {
        case .chats: "Chats"
        case .tasks: "Tasks"
        case .search: "Search"
        case .profile: "Profile"
        }
    }

    var systemImage: String {
        switch self {
        case .chats: "bubble.left.and.bubble.right"
        case .tasks: "checklist"
        case .search: "magnifyingglass"
        case .profile: "person.crop.circle"
        }
    }

    var comingSoon: LocalizedStringKey {
        switch self {
        case .chats: "Channels are coming soon."
        case .tasks: "Tasks are coming soon."
        case .search: "Search is coming soon."
        case .profile: "Profile"
        }
    }
}

extension AppConfiguration {
    /// Previews only: a dev build against the local api.
    static var preview: AppConfiguration {
        AppConfiguration(
            environment: .dev,
            apiBaseURL: URL(string: "http://localhost:3001")!,
            appVersion: AppVersion(major: 0, minor: 1, patch: 0))
    }
}

/// Both size classes, as the ticket asks: compact (iPhone) and regular (iPad).
private struct MainShellPreview: View {
    var body: some View {
        let tokens = InMemoryTokenStore(SessionTokens(accessToken: "a", refreshToken: "r"))
        let client = APIFactory.authenticatedClient(
            configuration: .preview, tokens: tokens, onSessionEnded: {}, onUpdateRequired: { _ in })
        MainShell(
            configuration: .preview,
            session: SessionStore(client: client, tokens: tokens),
            workspaces: WorkspaceStore(client: client, defaults: UserDefaults(suiteName: "preview")!),
            user: CurrentUser(id: "1", email: "ada@example.com", name: "Ada", emailVerified: true))
    }
}

#Preview("iPhone", traits: .portrait) {
    MainShellPreview().environment(\.horizontalSizeClass, .compact)
}

#Preview("iPad", traits: .landscapeLeft) {
    MainShellPreview().environment(\.horizontalSizeClass, .regular)
}
