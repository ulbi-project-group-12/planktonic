import AppCore
import SwiftUI

/// Picks the first screen: the update screen wins over everything once the api says this version is
/// too old.
struct RootView: View {
    let model: AppModel

    var body: some View {
        switch model {
        case .misconfigured(let failure):
            ConfigurationErrorView(failure: failure)
        case .ready(let configuration, let gate, let session, let workspaces):
            if case .updateRequired(let requirement) = gate.state {
                UpdateRequiredView(requirement: requirement)
            } else if case .signedIn(let user) = session.state {
                HomeView(configuration: configuration, session: session, workspaces: workspaces, user: user)
            } else {
                AuthFlowView(configuration: configuration, session: session)
            }
        }
    }
}
