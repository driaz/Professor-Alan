import AVFoundation
import Foundation
import LiveKit
import Observation
import UIKit

/// Runs one call at a time: create the Runway session through the backend,
/// join its LiveKit room, publish the mic, show the avatar, and end cleanly.
///
/// Ending always does three things: tells the avatar worker to hang up
/// (END_CALL), cancels the Runway session through the backend (billing stops),
/// and leaves the room. If the app dies before that, the session's
/// maxDuration on Runway's side is the backstop.
@MainActor
@Observable
final class CallController {
    enum Phase: Equatable {
        case idle
        case starting
        case connecting
        case live
        case ending
        case ended(reason: String)
        case failed(message: String)

        var isActive: Bool {
            switch self {
            case .starting, .connecting, .live: true
            default: false
            }
        }
    }

    private(set) var phase: Phase = .idle
    /// The avatar's video. Set as soon as Runway publishes it.
    private(set) var avatarVideo: VideoTrack?
    /// True once the first frame is on screen; the launch image fades out then.
    var isVideoRendering = false
    private(set) var isMuted = false
    private(set) var llm: String?
    private(set) var endsAt: Date?
    /// Width / height of Runway's video, once frames arrive.
    private(set) var videoAspect: Double?
    /// Colour of the video's top edge, painted above the zoomed-out avatar.
    private(set) var backdrop: RGB?
    /// Finished calls from this app run, newest last (also saved to Documents/calls).
    private(set) var finishedLogs: [CallLog] = []

    @ObservationIgnored let backend: Backend?
    @ObservationIgnored private(set) var probe: Probe?

    @ObservationIgnored private var room: Room?
    @ObservationIgnored private var bridge: RoomBridge?
    @ObservationIgnored private var sessionId: String?
    @ObservationIgnored private var endRequested: String?
    @ObservationIgnored private var finished = false
    @ObservationIgnored private var maxTimer: Task<Void, Never>?
    @ObservationIgnored private var micRenderer: LevelRenderer?
    @ObservationIgnored private var agentRenderer: LevelRenderer?
    @ObservationIgnored private var motionRenderer: MotionRenderer?
    @ObservationIgnored private var agentAudioTrack: RemoteAudioTrack?
    @ObservationIgnored private var videoTrackWithProbe: RemoteVideoTrack?

    init(backend: Backend? = AppConfig.backend) {
        self.backend = backend
    }

    // MARK: - Start

    func start() {
        guard !phase.isActive, phase != .ending else { return }
        guard let backend else {
            phase = .failed(message: "BACKEND_HOST and APP_PASSCODE are not set. See ios-v2/README.md.")
            return
        }
        let probe = Probe(callId: UUID().uuidString, headphones: Self.headphonesConnected(), device: UIDevice.current.model)
        self.probe = probe
        endRequested = nil
        finished = false
        sessionId = nil
        avatarVideo = nil
        isVideoRendering = false
        isMuted = false
        llm = nil
        endsAt = nil
        phase = .starting
        UIApplication.shared.isIdleTimerDisabled = true
        probe.mark("start")

        Task {
            do {
                // Not cancellable on purpose: once the backend has created a
                // Runway session we must learn its id so we can cancel it.
                let s = try await backend.start()
                sessionId = s.sessionId
                llm = s.llm
                probe.update {
                    $0.runwaySessionId = s.sessionId
                    $0.config = s.llm ?? "unknown"
                }
                probe.mark("session_created")
                if let why = endRequested { return await finishEnd(why) }

                var creds: Backend.LiveKitCredentials?
                let deadline = Date().addingTimeInterval(30)
                while creds == nil {
                    if let why = endRequested { return await finishEnd(why) }
                    guard Date() < deadline else { throw Backend.BackendError(status: 0, message: "Runway session was not ready after 30 s") }
                    let p = try await backend.poll(s.sessionId)
                    if p.status == "READY" { creds = p.livekit; break }
                    if ["FAILED", "CANCELLED", "COMPLETED"].contains(p.status) {
                        throw Backend.BackendError(status: 0, message: "Runway session \(p.status.lowercased())")
                    }
                    try await Task.sleep(nanoseconds: 300_000_000)
                }
                guard let creds else { throw Backend.BackendError(status: 0, message: "No LiveKit credentials") }
                probe.mark("session_ready")
                if let why = endRequested { return await finishEnd(why) }

                phase = .connecting
                let bridge = RoomBridge(controller: self)
                let room = Room(delegate: bridge)
                self.bridge = bridge
                self.room = room
                try await room.connect(url: creds.url, token: creds.token)
                probe.mark("room_connected")
                if let why = endRequested { return await finishEnd(why) }

                try await room.localParticipant.setMicrophone(enabled: true)
                // The call may have ended while the mic was starting.
                if finished { return }
                if let why = endRequested { return await finishEnd(why) }
                let mic = LevelRenderer { [weak probe] in probe?.addMic($0) }
                AudioManager.shared.add(localAudioRenderer: mic)
                micRenderer = mic
                probe.mark("mic_published")

                // The avatar may have joined and published before our delegate saw it.
                for p in room.remoteParticipants.values {
                    for pub in p.trackPublications.values {
                        if let pub = pub as? RemoteTrackPublication { attach(pub) }
                    }
                }

                phase = .live
                let seconds = max(30, (s.maxSeconds ?? 300) - 3)
                endsAt = Date().addingTimeInterval(TimeInterval(seconds))
                maxTimer = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: UInt64(seconds) * 1_000_000_000)
                    if !Task.isCancelled { self?.end(reason: "max_duration") }
                }
            } catch {
                if finished { return }
                probe.mark("error", ["message": error.localizedDescription])
                await finishEnd("error", failure: error.localizedDescription)
            }
        }
    }

    // MARK: - End

    /// End the call. Safe to call any time and more than once.
    func end(reason: String) {
        switch phase {
        case .starting:
            // The start task is mid-request; it sees this and cleans up.
            endRequested = reason
            phase = .ending
        case .connecting, .live:
            endRequested = reason
            Task { await finishEnd(reason) }
        default:
            break
        }
    }

    /// Runs once per call, whichever path gets here first.
    private func finishEnd(_ reason: String, failure: String? = nil) async {
        guard !finished else { return }
        finished = true
        phase = .ending
        maxTimer?.cancel()
        maxTimer = nil
        probe?.mark("end", ["reason": reason])

        // Keep running long enough to cancel the session if we are going to the background.
        let bg = UIApplication.shared.beginBackgroundTask(withName: "end-call")
        let room = self.room
        let sid = sessionId
        let backend = self.backend

        // Stop billing first, in parallel with telling the avatar to hang up.
        async let hangUp: Void = Self.sendEndCall(room)
        async let cancel: Void = Self.cancelSession(sid, backend: backend, why: reason)
        _ = await (hangUp, cancel)
        if let room { await room.disconnect() }

        detachRenderers()
        self.room = nil
        bridge = nil
        sessionId = nil
        avatarVideo = nil
        isVideoRendering = false
        endsAt = nil
        UIApplication.shared.isIdleTimerDisabled = false

        if let probe {
            probe.update {
                $0.endReason = reason
                $0.endedAt = probe.now()
            }
            let log = probe.snapshot()
            finishedLogs.append(log)
            CallLogStore.save(log)
        }
        if let failure {
            phase = .failed(message: failure)
        } else {
            phase = .ended(reason: reason)
        }
        UIApplication.shared.endBackgroundTask(bg)
    }

    /// The same hang-up message Runway's web SDK sends (AvatarSession.end()).
    private nonisolated static func sendEndCall(_ room: Room?) async {
        guard let room else { return }
        let msg = Data(#"{"type":"END_CALL"}"#.utf8)
        try? await room.localParticipant.publish(data: msg, options: DataPublishOptions(reliable: true))
    }

    private nonisolated static func cancelSession(_ id: String?, backend: Backend?, why: String) async {
        guard let id, let backend else { return }
        await backend.cancel(id, why: why)
    }

    // MARK: - Controls

    func toggleMute() {
        guard let room, phase == .live else { return }
        isMuted.toggle()
        let enabled = !isMuted
        probe?.mark(enabled ? "unmute" : "mute")
        Task { try? await room.localParticipant.setMicrophone(enabled: enabled) }
    }

    func flag() { probe?.mark("flag") }

    func micDenied() {
        phase = .failed(message: "Professor Alan needs the microphone. Turn it on in Settings > Professor Alan, then try again.")
    }

    // MARK: - Tracks (called by RoomBridge on the main actor)

    func attach(_ pub: RemoteTrackPublication) {
        guard let probe else { return }
        if let video = pub.track as? RemoteVideoTrack, pub.source == .camera {
            if videoTrackWithProbe !== video {
                let r = motionRenderer ?? MotionRenderer(probe: probe) { [weak self] w, h, edge in
                    Task { @MainActor in self?.noteFrameInfo(width: w, height: h, edge: edge) }
                }
                motionRenderer = r
                videoTrackWithProbe?.remove(videoRenderer: r)
                video.add(videoRenderer: r)
                videoTrackWithProbe = video
            }
            avatarVideo = video
            probe.mark("agent_video_track")
        } else if let audio = pub.track as? RemoteAudioTrack {
            if agentAudioTrack !== audio {
                let r = agentRenderer ?? LevelRenderer { [weak probe] in probe?.addAgent($0) }
                agentRenderer = r
                agentAudioTrack?.remove(audioRenderer: r)
                audio.add(audioRenderer: r)
                agentAudioTrack = audio
            }
            probe.mark("agent_audio_track")
        }
    }

    func detach(_ pub: RemoteTrackPublication) {
        if let video = pub.track as? RemoteVideoTrack, video === videoTrackWithProbe {
            if let r = motionRenderer { video.remove(videoRenderer: r) }
            videoTrackWithProbe = nil
            if avatarVideo === video { avatarVideo = nil }
        }
        if let audio = pub.track as? RemoteAudioTrack, audio === agentAudioTrack {
            if let r = agentRenderer { audio.remove(audioRenderer: r) }
            agentAudioTrack = nil
        }
    }

    /// Updates framing inputs, only when they change enough to matter.
    func noteFrameInfo(width: Int, height: Int, edge: RGB?) {
        guard width > 0, height > 0 else { return }
        let aspect = Double(width) / Double(height)
        if videoAspect.map({ abs($0 - aspect) > 0.001 }) ?? true { videoAspect = aspect }
        if let edge, !(backdrop?.isClose(to: edge) ?? false) { backdrop = edge }
    }

    func noteTranscript(who: String, text: String) {
        probe?.update { $0.transcripts.append("\(who): \(text)") }
    }

    func roomEnded(_ why: String) {
        guard phase == .live || phase == .connecting else { return }
        end(reason: why)
    }

    private func detachRenderers() {
        if let mic = micRenderer { AudioManager.shared.remove(localAudioRenderer: mic) }
        micRenderer = nil
        if let r = agentRenderer { agentAudioTrack?.remove(audioRenderer: r) }
        if let r = motionRenderer { videoTrackWithProbe?.remove(videoRenderer: r) }
        agentRenderer = nil
        motionRenderer = nil
        agentAudioTrack = nil
        videoTrackWithProbe = nil
    }

    private static func headphonesConnected() -> Bool {
        let wired: Set<AVAudioSession.Port> = [.headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE, .usbAudio]
        return AVAudioSession.sharedInstance().currentRoute.outputs.contains { wired.contains($0.portType) }
    }
}

/// LiveKit calls its delegate off the main thread; this hops each event to
/// the controller on the main actor.
final class RoomBridge: NSObject, RoomDelegate, @unchecked Sendable {
    private weak var controller: CallController?

    init(controller: CallController) {
        self.controller = controller
    }

    func room(_ room: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        Task { @MainActor [weak controller] in controller?.attach(publication) }
    }

    func room(_ room: Room, participant: RemoteParticipant, didUnsubscribeTrack publication: RemoteTrackPublication) {
        Task { @MainActor [weak controller] in controller?.detach(publication) }
    }

    func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        Task { @MainActor [weak controller] in controller?.probe?.mark("avatar_joined") }
    }

    func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        // Runway's worker left: the avatar is gone, so is the call.
        Task { @MainActor [weak controller] in controller?.roomEnded("avatar_left") }
    }

    func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor [weak controller] in controller?.roomEnded(error == nil ? "room_closed" : "room_error") }
    }

    func room(_ room: Room, didUpdateSpeakingParticipants participants: [Participant]) {
        let who = participants.map { $0 is LocalParticipant ? "user" : "avatar" }.joined(separator: ",")
        Task { @MainActor [weak controller] in controller?.probe?.mark("active_speakers", ["who": who]) }
    }

    func room(_ room: Room, participant: Participant, trackPublication: TrackPublication, didReceiveTranscriptionSegments segments: [TranscriptionSegment]) {
        let who = participant is LocalParticipant ? "user" : "alan"
        let finals = segments.filter(\.isFinal).map(\.text)
        guard !finals.isEmpty else { return }
        Task { @MainActor [weak controller] in
            for text in finals { controller?.noteTranscript(who: who, text: text) }
        }
    }
}
