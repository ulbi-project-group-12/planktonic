import AppCore
import Foundation

/// What the app runs with: the configuration of this build and the minimum-version gate, or why the
/// build cannot run (a staging or prod build made without APP_DOMAIN).
@MainActor
enum AppModel {
    case ready(AppConfiguration, UpdateGate)
    case misconfigured(AppConfiguration.Failure)

    static func launch(bundle: Bundle = .main, processInfo: ProcessInfo = .processInfo) -> AppModel {
        let configuration: AppConfiguration
        do {
            configuration = try AppConfiguration(
                info: bundle.infoDictionary ?? [:], processEnvironment: processInfo.environment)
        } catch {
            return .misconfigured(error)
        }
        // The client reports a 426 to the gate, and the gate asks the client for the rule: the
        // reference breaks that cycle.
        let reference = GateReference()
        let client = APIFactory.client(configuration: configuration) { requirement in
            await reference.require(requirement)
        }
        let gate = UpdateGate(appVersion: configuration.appVersion) {
            try await APIFactory.iosRule(from: client)
        }
        reference.gate = gate
        return .ready(configuration, gate)
    }
}

@MainActor
private final class GateReference {
    weak var gate: UpdateGate?

    func require(_ requirement: UpdateRequirement) {
        gate?.require(requirement)
    }
}
