import AppCore
import SwiftUI

/// Entry point (UL-498): reads the build's environment, checks the minimum app version, applies the
/// theme the user picked, then signs in (UL-499).
@main
struct MobileApp: App {
    @State private var model = AppModel.launch()
    @AppStorage(Appearance.storageKey) private var appearance: Appearance = .system
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .preferredColorScheme(appearance.colorScheme)
                // Universal Links (UL-501): the sign-in letter's `https://<host>/login/link#<token>`.
                // The api and the web app share the host, so the link's host is the api's.
                .onOpenURL { url in
                    guard case .ready(let configuration, _, let session) = model,
                        let host = configuration.apiBaseURL.host()
                    else { return }
                    session.open(url, host: host)
                }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            // At launch and on every return to the foreground: the minimum can rise meanwhile.
            guard phase == .active, case .ready(_, let gate, let session) = model else { return }
            Task { await gate.check() }
            // Back in the foreground: the profile may have changed meanwhile (email confirmed on the web).
            Task { await session.refreshProfile() }
        }
    }
}
