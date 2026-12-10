import AppCore
import SwiftUI

/// The placeholder home screen until sign-in (UL-499): the brand, the environment of a non-store
/// build, and the settings.
struct HomeView: View {
    let configuration: AppConfiguration
    @State private var showsSettings = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 24) {
                BrandHeader()
                Text("Sign-in is coming soon.")
                    .foregroundStyle(.secondary)
                if configuration.environment != .prod {
                    EnvironmentBadge(environment: configuration.environment)
                }
            }
            .padding()
            .toolbar {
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
    HomeView(
        configuration: AppConfiguration(
            environment: .dev,
            apiBaseURL: URL(string: "http://localhost:3001")!,
            appVersion: AppVersion(major: 0, minor: 1, patch: 0)))
}
