import AppCore
import SwiftUI

/// Signed in: the current workspace with a switcher (UL-503), who is signed in, the email
/// confirmation, sign-out and the settings. An invitation link is answered here; a sign-in's
/// return address (`next`) opens its invitation or workspace. The channels arrive with UL-504.
struct HomeView: View {
    let configuration: AppConfiguration
    let session: SessionStore
    let workspaces: WorkspaceStore
    let user: CurrentUser?
    @State private var showsSettings = false
    @State private var showsCreate = false
    @State private var signingOut = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    WorkspaceSummary(workspaces: workspaces) { showsCreate = true }
                    if let user {
                        VStack(spacing: 4) {
                            Text(verbatim: user.name).font(.title2.bold())
                            Text(verbatim: user.email).foregroundStyle(.secondary)
                        }
                        if !user.emailVerified {
                            ConfirmEmailCard(session: session, email: user.email)
                        }
                    }
                    Button(role: .destructive) {
                        Task {
                            signingOut = true
                            await session.signOut()
                            signingOut = false
                        }
                    } label: {
                        Text("Sign out").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .disabled(signingOut)
                    if configuration.environment != .prod {
                        EnvironmentBadge(environment: configuration.environment)
                    }
                }
                .padding()
                .frame(maxWidth: 420)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle(workspaces.current?.name ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable {
                await session.refreshProfile()
                await workspaces.load()
            }
            .task {
                await session.refreshProfile()
                await workspaces.load()
                await openDestination()
            }
            // Signed out (or the update screen took over): the next user starts from their own list.
            .onDisappear { workspaces.reset() }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    WorkspaceSwitcher(workspaces: workspaces) { showsCreate = true }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showsSettings = true
                    } label: {
                        Label("Settings", systemImage: "gearshape")
                    }
                }
            }
            .sheet(isPresented: $showsSettings) {
                SettingsView(configuration: configuration)
            }
            .sheet(isPresented: $showsCreate) {
                CreateWorkspaceSheet(workspaces: workspaces)
            }
            .sheet(item: Bindable(workspaces).pendingInvite) { invite in
                InviteSheet(workspaces: workspaces, invite: invite)
            }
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

/// The address is not confirmed yet: paste the link (or its token) from the letter, or ask again.
private struct ConfirmEmailCard: View {
    let session: SessionStore
    let email: String
    @State private var link = ""
    @State private var busy = false
    @State private var failure: AuthFailure?
    @State private var sent = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Confirm your email").font(.headline)
            Text("We sent a link to \(email). Open it, or paste it here.")
                .font(.callout)
            TextField("Link from the letter", text: $link)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            FailureText(failure: failure)
            if sent {
                Text("A new letter is on its way.").font(.callout).foregroundStyle(.tint)
            }
            Button {
                run { await session.confirmEmail(link) }
            } label: {
                Text("Confirm").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(busy || link.trimmingCharacters(in: .whitespaces).isEmpty)
            Button("Send the letter again") {
                run {
                    let result = await session.resendConfirmation()
                    sent = result == nil
                    return result
                }
            }
            .disabled(busy)
        }
        .padding()
        .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 12))
    }

    private func run(_ action: @escaping @MainActor () async -> AuthFailure?) {
        Task {
            busy = true
            sent = false
            failure = await action()
            busy = false
        }
    }
}

/// Tells a dev or staging build apart from the store app at a glance.
struct EnvironmentBadge: View {
    let environment: AppEnvironment

    var body: some View {
        Text(environment.title)
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(.tint.opacity(0.15), in: Capsule())
            .foregroundStyle(.tint)
    }
}

extension AppEnvironment {
    var title: LocalizedStringKey {
        switch self {
        case .dev: "Development"
        case .staging: "Staging"
        case .prod: "Production"
        }
    }
}

#Preview {
    let tokens = InMemoryTokenStore(SessionTokens(accessToken: "a", refreshToken: "r"))
    let configuration = AppConfiguration(
        environment: .dev,
        apiBaseURL: URL(string: "http://localhost:3001")!,
        appVersion: AppVersion(major: 0, minor: 1, patch: 0))
    let client = APIFactory.authenticatedClient(
        configuration: configuration, tokens: tokens, onSessionEnded: {}, onUpdateRequired: { _ in })
    HomeView(
        configuration: configuration,
        session: SessionStore(client: client, tokens: tokens),
        workspaces: WorkspaceStore(client: client, defaults: UserDefaults(suiteName: "preview")!),
        user: CurrentUser(id: "1", email: "ada@example.com", name: "Ada", emailVerified: false))
}
