'use client';

import { useEffect, useRef, useState } from 'react';
import { useRoomContext } from '@livekit/components-react';
import { RoomEvent, Track, type RemoteTrack, type LocalTrackPublication, type Participant } from 'livekit-client';
import { AvatarVideo, useAvatarSession, useTranscription } from '@runwayml/avatars-react';
import type { Probe, Roi } from '@/lib/probe';

interface Props {
  probe: Probe;
  roi: Roi;
  onRoiChange: (roi: Roi) => void;
  /** Gives the page the SDK's end(), which tells the avatar to end and disconnects. */
  registerEnd: (end: () => Promise<void>) => void;
  onTranscript: (who: string, text: string) => void;
}

/** Where the video's pixels actually sit inside the element (object-fit aware). */
function contentBox(v: HTMLVideoElement) {
  const ew = v.clientWidth;
  const eh = v.clientHeight;
  const vw = v.videoWidth || ew;
  const vh = v.videoHeight || eh;
  const fit = getComputedStyle(v).objectFit;
  const scale = fit === 'cover' ? Math.max(ew / vw, eh / vh) : Math.min(ew / vw, eh / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { left: (ew - w) / 2, top: (eh - h) / 2, width: w, height: h };
}

export function Live({ probe, roi, onRoiChange, registerEnd, onTranscript }: Props) {
  const room = useRoomContext();
  const session = useAvatarSession();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useEffect(() => {
    registerEnd(session.end);
  }, [session.end, registerEnd]);

  useEffect(() => {
    probe.mark(`session_state_${session.state}`);
  }, [session.state, probe]);

  // Audio tracks: the avatar's (remote) and the user's microphone (local).
  useEffect(() => {
    const onSubscribed = (track: RemoteTrack) => {
      if (track.kind === Track.Kind.Audio) probe.attachAgent(track.mediaStreamTrack);
      if (track.kind === Track.Kind.Video) probe.mark('agent_video_track');
    };
    const onLocal = (pub: LocalTrackPublication) => {
      if (pub.source === Track.Source.Microphone && pub.track) probe.attachMic(pub.track.mediaStreamTrack);
    };
    const onSpeakers = (speakers: Participant[]) =>
      probe.mark('active_speakers', speakers.map((s) => (s.isLocal ? 'user' : 'avatar')));
    const onState = (state: string) => probe.mark(`room_${state}`);
    const onParticipant = () => probe.mark('avatar_joined');

    room.on(RoomEvent.TrackSubscribed, onSubscribed);
    room.on(RoomEvent.LocalTrackPublished, onLocal);
    room.on(RoomEvent.ActiveSpeakersChanged, onSpeakers);
    room.on(RoomEvent.ConnectionStateChanged, onState);
    room.on(RoomEvent.ParticipantConnected, onParticipant);

    room.remoteParticipants.forEach((p) =>
      p.audioTrackPublications.forEach((pub) => {
        if (pub.track) probe.attachAgent(pub.track.mediaStreamTrack);
      }),
    );
    const mic = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    if (mic?.track) probe.attachMic(mic.track.mediaStreamTrack);

    return () => {
      room.off(RoomEvent.TrackSubscribed, onSubscribed);
      room.off(RoomEvent.LocalTrackPublished, onLocal);
      room.off(RoomEvent.ActiveSpeakersChanged, onSpeakers);
      room.off(RoomEvent.ConnectionStateChanged, onState);
      room.off(RoomEvent.ParticipantConnected, onParticipant);
    };
  }, [room, probe]);

  useTranscription((entry) => {
    const who = entry.participantIdentity === room.localParticipant.identity ? 'user' : 'avatar';
    onTranscript(who, entry.text);
  });

  // Find the avatar's <video> once it renders, and keep the mouth box overlay aligned.
  useEffect(() => {
    const id = setInterval(() => {
      const v = wrapRef.current?.querySelector('video');
      if (v) {
        probe.attachVideo(v);
        if (v.videoWidth) setBox(contentBox(v));
      }
    }, 300);
    return () => clearInterval(id);
  }, [probe]);

  function onClick(e: React.MouseEvent<HTMLDivElement>) {
    const v = wrapRef.current?.querySelector('video');
    if (!v || !v.videoWidth) return;
    const b = contentBox(v);
    const r = v.getBoundingClientRect();
    const fx = (e.clientX - r.left - b.left) / b.width;
    const fy = (e.clientY - r.top - b.top) / b.height;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return;
    const next = {
      ...roi,
      x: Math.min(1 - roi.w, Math.max(0, fx - roi.w / 2)),
      y: Math.min(1 - roi.h, Math.max(0, fy - roi.h / 2)),
    };
    probe.roi = next;
    probe.mark('roi_changed', next);
    onRoiChange(next);
  }

  return (
    <div className="stage" ref={wrapRef} onClick={onClick} title="Click Alan's mouth to move the measuring box">
      <AvatarVideo />
      {box ? (
        <div
          className="roi"
          style={{
            left: box.left + roi.x * box.width,
            top: box.top + roi.y * box.height,
            width: roi.w * box.width,
            height: roi.h * box.height,
          }}
        />
      ) : null}
    </div>
  );
}
