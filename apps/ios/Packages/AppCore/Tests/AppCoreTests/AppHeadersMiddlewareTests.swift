import APIClient
import Foundation
import HTTPTypes
import OpenAPIRuntime
import Testing

@testable import AppCore

/// Drives the generated client over a fake transport, so the headers and the 426 handling are
/// checked on the requests the app really sends.
struct AppHeadersMiddlewareTests {
    /// The shared 426 fixture (packages/contracts/fixtures), also checked against the zod schema.
    private static let updateRequiredFixture = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()  // AppCoreTests
        .deletingLastPathComponent()  // Tests
        .deletingLastPathComponent()  // AppCore
        .deletingLastPathComponent()  // Packages
        .deletingLastPathComponent()  // ios
        .deletingLastPathComponent()  // apps
        .deletingLastPathComponent()  // repository root
        .appendingPathComponent("packages/contracts/fixtures/app-update-required.json")

    /// Records the requests and answers each with one canned response.
    private actor FakeTransport: ClientTransport {
        private(set) var requests: [HTTPRequest] = []
        private let status: Int
        private let body: Data

        init(status: Int, body: Data) {
            self.status = status
            self.body = body
        }

        func send(
            _ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String
        ) async throws -> (HTTPResponse, HTTPBody?) {
            requests.append(request)
            var response = HTTPResponse(status: .init(code: status))
            response.headerFields[.contentType] = "application/json"
            return (response, HTTPBody(self.body))
        }
    }

    private actor Recorder {
        private(set) var requirements: [UpdateRequirement] = []
        func record(_ requirement: UpdateRequirement) { requirements.append(requirement) }
    }

    private static let configuration = AppConfiguration(
        environment: .dev,
        apiBaseURL: URL(string: "http://localhost:3001")!,
        appVersion: AppVersion(major: 1, minor: 9, patch: 0))

    private static let mobileConfig = Data(
        #"{"ios":{"minVersion":"1.10.0","storeUrl":"https://apps.apple.com/app/id1"},"android":{"minVersion":"1.0.0"}}"#
            .utf8)

    @Test func everyRequestNamesThePlatformAndVersion() async throws {
        let transport = FakeTransport(status: 200, body: Self.mobileConfig)
        let client = APIFactory.client(configuration: Self.configuration, transport: transport) { _ in }
        _ = try await APIFactory.iosRule(from: client)

        let request = try #require(await transport.requests.first)
        #expect(request.headerFields[AppHeadersMiddleware.clientHeader] == "ios")
        #expect(request.headerFields[AppHeadersMiddleware.versionHeader] == "1.9.0")
        #expect(request.path == "/api/config/mobile")
    }

    @Test func readsTheIosRule() async throws {
        let transport = FakeTransport(status: 200, body: Self.mobileConfig)
        let client = APIFactory.client(configuration: Self.configuration, transport: transport) { _ in }
        let rule = try await APIFactory.iosRule(from: client)
        #expect(rule == MobilePlatformRule(minVersion: "1.10.0", storeURL: "https://apps.apple.com/app/id1"))
    }

    @Test func aRefusalReachesTheGateAndTheCaller() async throws {
        let fixture = try Data(contentsOf: Self.updateRequiredFixture)
        let transport = FakeTransport(status: 426, body: fixture)
        let recorder = Recorder()
        let client = APIFactory.client(configuration: Self.configuration, transport: transport) {
            await recorder.record($0)
        }

        let output = try await client.healthLive()
        guard case .undocumented(let status, _) = output else {
            Issue.record("expected the 426 to reach the caller, got \(output)")
            return
        }
        #expect(status == 426)
        #expect(
            await recorder.requirements == [
                UpdateRequirement(
                    minVersion: AppVersion(major: 1, minor: 10, patch: 0),
                    storeURL: URL(string: "https://apps.apple.com/app/id0000000000"))
            ])
    }

    @Test func anotherErrorIsNotARefusal() async throws {
        let body = Data(#"{"statusCode":426,"code":"something.else","message":"x"}"#.utf8)
        #expect(AppHeadersMiddleware.requirement(from: body) == nil)
        #expect(AppHeadersMiddleware.requirement(from: Data("not json".utf8)) == nil)
    }
}
