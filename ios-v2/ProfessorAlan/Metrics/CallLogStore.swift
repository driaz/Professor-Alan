import Foundation

/// Saves each finished call's log to Documents/calls/<date>-<id>.json. The
/// folder shows in the Files app (On My iPhone > Professor Alan), and the
/// metrics panel can share all of them as one file for tools/analyze.mjs.
enum CallLogStore {
    static var folder: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("calls", isDirectory: true)
    }

    static func save(_ log: CallLog) {
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let stamp = log.startedAtISO.replacingOccurrences(of: ":", with: "-")
            let url = folder.appendingPathComponent("\(stamp)-\(log.id.prefix(8)).json")
            try CallLogFile(calls: [log]).encoded().write(to: url, options: .atomic)
        } catch {
            print("[alan] could not save call log:", error)
        }
    }

    /// Writes the given calls to one temporary file to share.
    static func exportFile(_ logs: [CallLog]) -> URL? {
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("alan-ios-\(stamp).json")
        do {
            try CallLogFile(calls: logs).encoded().write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }
}
