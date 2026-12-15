import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Talks to the Netlify backend (ios-v2/backend). The app never holds the
/// ElevenLabs or Runway keys: it only knows the backend URL and a passcode.
struct Backend: Sendable {
    struct StartResponse: Decodable, Sendable {
        var sessionId: String
        var llm: String?
        var maxSeconds: Int?
    }

    struct LiveKitCredentials: Decodable, Sendable {
        var url: String
        var token: String
        var roomName: String?
    }

    struct PollResponse: Decodable, Sendable {
        var status: String
        var livekit: LiveKitCredentials?
    }

    struct BackendError: LocalizedError {
        var status: Int
        var message: String
        var errorDescription: String? { "Backend \(status): \(message)" }
    }

    let baseURL: URL
    let passcode: String
    var session: URLSession = .shared

    private func request(_ path: String, method: String) -> URLRequest {
        var r = URLRequest(url: baseURL.appendingPathComponent(path))
        r.httpMethod = method
        r.setValue(passcode, forHTTPHeaderField: "x-app-passcode")
        r.timeoutInterval = 15
        return r
    }

    private func send<T: Decodable>(_ r: URLRequest, as: T.Type) async throws -> T {
        let (data, res) = try await session.data(for: r)
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let msg = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
                ?? String(decoding: data.prefix(200), as: UTF8.self)
            throw BackendError(status: status, message: msg)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// Creates the Runway session (with a fresh ElevenLabs signed URL).
    func start() async throws -> StartResponse {
        try await send(request("api/session", method: "POST"), as: StartResponse.self)
    }

    /// One poll. Returns LiveKit credentials once the session is READY.
    func poll(_ id: String) async throws -> PollResponse {
        try await send(request("api/session/\(id)", method: "GET"), as: PollResponse.self)
    }

    /// Polls until READY. Runway was READY about 1.1 s after create in testing.
    func waitUntilReady(_ id: String, timeout: TimeInterval = 30, interval: TimeInterval = 0.3) async throws -> LiveKitCredentials {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            try Task.checkCancellation()
            let p = try await poll(id)
            if p.status == "READY", let lk = p.livekit { return lk }
            if ["FAILED", "CANCELLED", "COMPLETED"].contains(p.status) {
                throw BackendError(status: 0, message: "Runway session \(p.status.lowercased())")
            }
            try await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
        }
        throw BackendError(status: 0, message: "Runway session was not ready after \(Int(timeout)) s")
    }

    /// Ends the Runway session so it stops billing. Safe to call more than once.
    func cancel(_ id: String, why: String) async {
        var r = request("api/session/\(id)", method: "DELETE")
        r.url = r.url.flatMap { URL(string: $0.absoluteString + "?why=\(why)") }
        _ = try? await session.data(for: r)
    }
}
