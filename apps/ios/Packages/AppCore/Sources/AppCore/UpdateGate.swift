import Foundation
import Observation

/// The api's answer that this app is too old (UL-493): from `GET /api/config/mobile` at launch, or
/// from a `426` on any request.
public struct UpdateRequirement: Equatable, Sendable {
    public let minVersion: AppVersion
    /// The App Store page; nil until the app is in the store (`MOBILE_STORE_URL_IOS` unset).
    public let storeURL: URL?

    public init(minVersion: AppVersion, storeURL: URL?) {
        self.minVersion = minVersion
        self.storeURL = storeURL
    }

    /// Nil when `minVersion` is not a version: the app then trusts the api's 426 instead.
    public init?(minVersion: String, storeURL: String?) {
        guard let version = AppVersion(minVersion) else { return nil }
        self.init(minVersion: version, storeURL: storeURL.flatMap(Self.storeURL))
    }

    /// Only https links open: the address comes from the network.
    private static func storeURL(_ string: String) -> URL? {
        guard let url = URL(string: string), url.scheme?.lowercased() == "https", url.host != nil
        else { return nil }
        return url
    }
}

/// The iOS entry of `GET /api/config/mobile`: the minimum version and the store page.
public struct MobilePlatformRule: Equatable, Sendable {
    public let minVersion: String
    public let storeURL: String?

    public init(minVersion: String, storeURL: String?) {
        self.minVersion = minVersion
        self.storeURL = storeURL
    }
}

/// Decides whether the app may be used or must be updated first. The app checks at launch and each
/// time it returns to the foreground; a `426` from any request closes the gate too, since the
/// minimum can rise while the app is open.
///
/// The check never locks the user out by itself: offline, or with an answer it cannot read, the gate
/// stays open (the api still refuses an old app with 426, which closes it).
@MainActor
@Observable
public final class UpdateGate {
    public enum State: Equatable, Sendable {
        /// Not asked yet, or no answer: the app is usable.
        case unverified
        case upToDate
        case updateRequired(UpdateRequirement)
    }

    public private(set) var state: State = .unverified

    private let appVersion: AppVersion
    private let loadRule: @Sendable () async throws -> MobilePlatformRule
    /// Bumped by every `check()` and `require(_:)`. A check applies its answer only if nothing newer
    /// happened while it waited: the app checks on each return to the foreground, so two requests
    /// can overlap and finish out of order.
    private var generation = 0

    public init(
        appVersion: AppVersion,
        loadRule: @escaping @Sendable () async throws -> MobilePlatformRule
    ) {
        self.appVersion = appVersion
        self.loadRule = loadRule
    }

    public var isUpdateRequired: Bool {
        if case .updateRequired = state { return true }
        return false
    }

    /// Asks the api for the minimum version and compares it with this build.
    public func check() async {
        generation += 1
        let current = generation
        let rule: MobilePlatformRule
        do {
            rule = try await loadRule()
        } catch {
            return  // offline or the api is down: keep the last known state
        }
        guard current == generation else { return }  // a newer check or a 426 came meanwhile
        guard let requirement = UpdateRequirement(minVersion: rule.minVersion, storeURL: rule.storeURL)
        else { return }
        apply(requirement)
    }

    /// A 426 from the api: it has already compared the versions, so the gate closes.
    public func require(_ requirement: UpdateRequirement) {
        generation += 1
        state = .updateRequired(requirement)
    }

    private func apply(_ requirement: UpdateRequirement) {
        state = appVersion < requirement.minVersion ? .updateRequired(requirement) : .upToDate
    }
}
