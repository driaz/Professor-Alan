import Foundation

/// Build-time settings from Config/Secrets.xcconfig, passed through Info.plist.
/// Only the backend address and its passcode live in the app; the ElevenLabs
/// and Runway keys stay on the server.
enum AppConfig {
    static var backendHost: String? { value("BackendHost") }
    static var passcode: String? { value("AppPasscode") }

    static var backend: Backend? {
        guard let host = backendHost, let passcode,
              let url = URL(string: host.hasPrefix("http") ? host : "https://\(host)")
        else { return nil }
        return Backend(baseURL: url, passcode: passcode)
    }

    private static func value(_ key: String) -> String? {
        guard let v = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
        let trimmed = v.trimmingCharacters(in: .whitespaces)
        // An unset build setting arrives empty or as the literal "$(NAME)".
        return trimmed.isEmpty || trimmed.hasPrefix("$(") ? nil : trimmed
    }
}
