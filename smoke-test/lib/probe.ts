'use client';

import type { CallSamples, Series } from './detect';

/** Mouth box as fractions of the video frame (intrinsic pixels, not the element). */
export interface Roi {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const DEFAULT_ROI: Roi = { x: 0.44, y: 0.56, w: 0.12, h: 0.1 };

export interface TimelineEvent {
  t: number;
  type: string;
  data?: unknown;
}

const TICK_MS = 20;
const CANVAS_W = 48;
const CANVAS_H = 32;

function rms(buf: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

class Meter {
  private analyser: AnalyserNode;
  private source: MediaStreamAudioSourceNode;
  private buf: Float32Array<ArrayBuffer>;

  constructor(ctx: AudioContext, track: MediaStreamTrack) {
    this.source = ctx.createMediaStreamSource(new MediaStream([track]));
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024; // ~21 ms at 48 kHz
    this.buf = new Float32Array(this.analyser.fftSize);
    this.source.connect(this.analyser);
  }

  read(): number {
    this.analyser.getFloatTimeDomainData(this.buf);
    return rms(this.buf);
  }

  stop() {
    try {
      this.source.disconnect();
    } catch {
      /* already disconnected */
    }
  }
}

/**
 * Records what the browser sees and hears during a call, on one clock
 * (performance.now()): microphone level, avatar audio level, and pixel change
 * inside the mouth box of each video frame.
 */
export class Probe {
  readonly ctx: AudioContext;
  readonly samples: CallSamples = {
    mic: { t: [], v: [] },
    agent: { t: [], v: [] },
    motion: { t: [], v: [] },
  };
  readonly events: TimelineEvent[] = [];
  roi: Roi;

  private mic: Meter | null = null;
  private agent: Meter | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private video: HTMLVideoElement | null = null;
  private frameHandle: number | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private prev: Uint8ClampedArray | null = null;
  private firstFrameLogged = false;
  private firstAgentAudioLogged = false;
  private stopped = false;
  /** Latest values, for the live meters. */
  last = { mic: 0, agent: 0, motion: 0 };

  constructor(ctx: AudioContext, roi: Roi) {
    this.ctx = ctx;
    this.roi = roi;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  mark(type: string, data?: unknown) {
    this.events.push({ t: performance.now(), type, data });
  }

  attachMic(track: MediaStreamTrack) {
    if (this.stopped) return;
    this.mic?.stop();
    this.mic = new Meter(this.ctx, track);
    this.mark('mic_track');
  }

  attachAgent(track: MediaStreamTrack) {
    if (this.stopped) return;
    this.agent?.stop();
    this.agent = new Meter(this.ctx, track);
    this.mark('agent_audio_track');
  }

  attachVideo(video: HTMLVideoElement) {
    if (this.stopped || this.video === video) return;
    this.video = video;
    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    this.prev = null;
    this.mark('video_element');
    this.scheduleFrame();
  }

  private scheduleFrame() {
    const v = this.video;
    if (!v || this.stopped) return;
    if ('requestVideoFrameCallback' in v) {
      this.frameHandle = v.requestVideoFrameCallback((now, meta) => {
        this.onFrame(meta.expectedDisplayTime ?? now);
        this.scheduleFrame();
      });
    } else {
      this.frameHandle = requestAnimationFrame((now) => {
        this.onFrame(now);
        this.scheduleFrame();
      });
    }
  }

  private onFrame(t: number) {
    const v = this.video;
    const c = this.canvas;
    if (!v || !c || !v.videoWidth) return;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return;
    const sx = this.roi.x * v.videoWidth;
    const sy = this.roi.y * v.videoHeight;
    const sw = Math.max(2, this.roi.w * v.videoWidth);
    const sh = Math.max(2, this.roi.h * v.videoHeight);
    g.drawImage(v, sx, sy, sw, sh, 0, 0, CANVAS_W, CANVAS_H);
    const px = g.getImageData(0, 0, CANVAS_W, CANVAS_H).data;
    const gray = new Uint8ClampedArray(CANVAS_W * CANVAS_H);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      gray[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
    }
    if (!this.firstFrameLogged) {
      this.firstFrameLogged = true;
      this.mark('first_video_frame', { w: v.videoWidth, h: v.videoHeight });
    }
    if (this.prev) {
      let diff = 0;
      for (let i = 0; i < gray.length; i++) diff += Math.abs(gray[i] - this.prev[i]);
      const score = diff / gray.length;
      this.samples.motion.t.push(Math.round(t));
      this.samples.motion.v.push(Math.round(score * 100) / 100);
      this.last.motion = score;
    }
    this.prev = gray;
  }

  private tick() {
    const t = Math.round(performance.now());
    const m = this.mic ? this.mic.read() : 0;
    const a = this.agent ? this.agent.read() : 0;
    push(this.samples.mic, t, m);
    push(this.samples.agent, t, a);
    this.last.mic = m;
    this.last.agent = a;
    if (!this.firstAgentAudioLogged && a > 0.01) {
      this.firstAgentAudioLogged = true;
      this.mark('first_agent_audio');
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const v = this.video;
    if (v && this.frameHandle !== null) {
      if ('cancelVideoFrameCallback' in v) v.cancelVideoFrameCallback(this.frameHandle);
      else cancelAnimationFrame(this.frameHandle);
    }
    this.mic?.stop();
    this.agent?.stop();
  }
}

function push(s: Series, t: number, v: number) {
  s.t.push(t);
  s.v.push(Math.round(v * 10000) / 10000);
}
