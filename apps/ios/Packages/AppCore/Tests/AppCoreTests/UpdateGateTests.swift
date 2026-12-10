import Foundation
import Testing

@testable import AppCore

@MainActor
struct UpdateGateTests {
    private struct Offline: Error {}

    private func gate(
        version: String = "1.9.0", rule: @escaping @Sendable () async throws -> MobilePlatformRule
    ) throws -> UpdateGate {
        UpdateGate(appVersion: try #require(AppVersion(version)), loadRule: rule)
    }

    @Test func startsOpen() throws {
        let gate = try gate { MobilePlatformRule(minVersion: "1.0.0", storeURL: nil) }
        #expect(gate.state == .unverified)
        #expect(!gate.isUpdateRequired)
    }

    @Test func opensWhenTheBuildMeetsTheMinimum() async throws {
        let gate = try gate(version: "1.10.0") {
            MobilePlatformRule(minVersion: "1.10.0", storeURL: nil)
        }
        await gate.check()
        #expect(gate.state == .upToDate)
    }

    @Test func closesBelowTheMinimumComparingAsNumbers() async throws {
        let gate = try gate(version: "1.9.0") {
            MobilePlatformRule(minVersion: "1.10.0", storeURL: "https://apps.apple.com/app/id1")
        }
        await gate.check()
        #expect(
            gate.state
                == .updateRequired(
                    UpdateRequirement(
                        minVersion: AppVersion(major: 1, minor: 10, patch: 0),
                        storeURL: URL(string: "https://apps.apple.com/app/id1"))))
    }

    @Test func staysOpenOffline() async throws {
        let gate = try gate { throw Offline() }
        await gate.check()
        #expect(gate.state == .unverified)
    }

    @Test func ignoresAMinimumItCannotRead() async throws {
        let gate = try gate { MobilePlatformRule(minVersion: "latest", storeURL: nil) }
        await gate.check()
        #expect(gate.state == .unverified)
    }

    @Test func dropsAStoreLinkThatIsNotHttps() async throws {
        let gate = try gate {
            MobilePlatformRule(minVersion: "2.0.0", storeURL: "javascript:alert(1)")
        }
        await gate.check()
        #expect(
            gate.state
                == .updateRequired(
                    UpdateRequirement(minVersion: AppVersion(major: 2, minor: 0, patch: 0), storeURL: nil)))
    }

    @Test func aRefusalFromTheApiClosesTheGate() throws {
        let gate = try gate(version: "3.0.0") {
            MobilePlatformRule(minVersion: "1.0.0", storeURL: nil)
        }
        let requirement = UpdateRequirement(minVersion: AppVersion(major: 4, minor: 0, patch: 0), storeURL: nil)
        gate.require(requirement)
        #expect(gate.state == .updateRequired(requirement))
    }
}
