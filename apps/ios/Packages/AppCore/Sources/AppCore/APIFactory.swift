import APIClient
import Foundation
import OpenAPIRuntime
import OpenAPIURLSession

/// Builds the generated client for one configuration.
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

    /// The client the signed-in app uses (UL-499). Middlewares, outermost first: the native headers
    /// and the 426 watch; error answers become `APIError`; the access token, with one refresh and a
    /// retry on 401. The refresh itself goes through a client without the auth middleware, so a
    /// refresh can never start another one. [onSessionEnded] runs when the server rejects the
    /// refresh token: the pair is already gone from [tokens] by then.
    public static func authenticatedClient(
        configuration: AppConfiguration,
        transport: any ClientTransport = URLSessionTransport(),
        tokens: any TokenStore,
        onSessionEnded: @escaping @Sendable () async -> Void,
        onUpdateRequired: @escaping @Sendable (UpdateRequirement) async -> Void
    ) -> Client {
        let headers = AppHeadersMiddleware(
            appVersion: configuration.appVersion, onUpdateRequired: onUpdateRequired)
        let refreshClient = Client(
            serverURL: configuration.apiBaseURL,
            transport: transport,
            middlewares: [headers, APIErrorMiddleware()]
        )
        let refresher = TokenRefresher(
            tokens: tokens,
            refresh: { refreshToken in
                let answer = try await refreshClient.authRefresh(
                    body: .json(.init(refreshToken: refreshToken))
                ).ok.body.json
                // X-Client: ios always gets the new refresh token in the body (UL-492).
                guard let rotated = answer.refreshToken else {
                    throw APIError(status: 502, code: "app.refresh_token_missing")
                }
                return SessionTokens(accessToken: answer.accessToken, refreshToken: rotated)
            },
            onSessionEnded: onSessionEnded
        )
        return Client(
            serverURL: configuration.apiBaseURL,
            transport: transport,
            middlewares: [headers, APIErrorMiddleware(), AuthMiddleware(tokens: tokens, refresher: refresher)]
        )
    }

    /// The iOS rule of `GET /api/config/mobile`, for `UpdateGate`.
    public static func iosRule(from client: Client) async throws -> MobilePlatformRule {
        let config = try await client.configMobile().ok.body.json
        return MobilePlatformRule(minVersion: config.ios.minVersion, storeURL: config.ios.storeUrl)
    }
}
