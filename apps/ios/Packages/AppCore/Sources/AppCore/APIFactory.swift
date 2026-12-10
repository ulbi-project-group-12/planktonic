import APIClient
import Foundation
import OpenAPIRuntime
import OpenAPIURLSession

/// Builds the generated client for one configuration. Auth (UL-499) adds its middleware here, after
/// the headers one.
public enum APIFactory {
    public static func client(
        configuration: AppConfiguration,
        transport: any ClientTransport = URLSessionTransport(),
        onUpdateRequired: @escaping @Sendable (UpdateRequirement) async -> Void
    ) -> Client {
        Client(
            serverURL: configuration.apiBaseURL,
            transport: transport,
            middlewares: [
                AppHeadersMiddleware(
                    appVersion: configuration.appVersion, onUpdateRequired: onUpdateRequired)
            ]
        )
    }

    /// The iOS rule of `GET /api/config/mobile`, for `UpdateGate`.
    public static func iosRule(from client: Client) async throws -> MobilePlatformRule {
        let config = try await client.configMobile().ok.body.json
        return MobilePlatformRule(minVersion: config.ios.minVersion, storeURL: config.ios.storeUrl)
    }
}
