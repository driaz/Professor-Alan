import Foundation

/// One timestamped event in a call, such as "session_ready" or "first_video_frame".
struct TimelineEvent: Codable, Sendable {
    var t: Double
    var type: String
    var data: [String: String]?
}

/// Everything recorded about one call. The JSON shape matches the smoke
/// test's browser log, so `node tools/analyze.mjs <file>` reads it unchanged.
/// Times are milliseconds since the call started (`clickedAt` is 0).
struct CallLog: Codable, Sendable {
    var id: String
    /// The agent's LLM at call start (read from ElevenLabs), e.g. "claude-sonnet-5-5".
    var config: String
    var runwaySessionId: String?
    var endReason: String?
    var headphones: Bool
    var clickedAt: Double = 0
    var endedAt: Double?
    var startedAtISO: String
    var device: String
    var videoSize: String?
    var events: [TimelineEvent] = []
    var samples = CallSamples()
    var transcripts: [String] = []
}

/// The file the app exports: `{ "calls": [...] }`.
struct CallLogFile: Codable, Sendable {
    var app = "professor-alan-ios-v2"
    var calls: [CallLog]

    func encoded() throws -> Data {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys]
        return try e.encode(self)
    }
}
