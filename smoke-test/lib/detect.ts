/**
 * Turn, latency and barge-in detection over a recorded call.
 *
 * Pure functions, no DOM: the page runs them live on the growing buffers, and
 * scripts/analyze.mjs runs the same code on downloaded logs. Keep this file free
 * of TypeScript-only runtime syntax (enums, parameter properties) so Node can
 * load it directly with type stripping.
 *
 * All times are milliseconds on the page's performance.now() clock.
 */

export interface Series {
  /** Sample times (ms). */
  t: number[];
  /** Values, same length as t. */
  v: number[];
}

export interface CallSamples {
  /** Local microphone RMS (0..1), sampled on a fixed tick. */
  mic: Series;
  /** Remote (avatar) audio RMS (0..1), same tick. */
  agent: Series;
  /** Mean absolute pixel change inside the mouth box, one value per video frame. */
  motion: Series;
}

export interface Segment {
  start: number;
  end: number;
}

export interface Thresholds {
  mic: number;
  agent: number;
  motion: number;
  motionBaseline: number;
}

export interface Turn {
  index: number;
  /** When the user stopped speaking (end of last voiced mic segment). */
  userEnd: number;
  /** First avatar audio after that. */
  audioStart: number;
  /** First mouth movement after that, or null if none was detected. */
  mouthStart: number | null;
  /** audioStart - userEnd */
  toAudioMs: number;
  /** mouthStart - userEnd */
  toMouthMs: number | null;
  /** mouthStart - audioStart: positive means the mouth lags the sound. */
  mouthMinusAudioMs: number | null;
  /** How long the avatar kept talking (this audio segment). */
  replyMs: number;
}

export interface BargeIn {
  /** When the user started talking over the avatar. */
  userStart: number;
  /** How long the avatar had been talking before the interruption. */
  intoReplyMs: number;
  /** Time from userStart until avatar audio went quiet. */
  audioStopMs: number;
  /** Time from userStart until the mouth stopped moving, or null if not detected. */
  mouthStopMs: number | null;
  /** True if the avatar audio ended while the user was still speaking (a real cut-off). */
  cutOff: boolean;
}

export interface Analysis {
  thresholds: Thresholds;
  micSegments: Segment[];
  agentSegments: Segment[];
  motionSegments: Segment[];
  /** First avatar audio (the greeting), relative to `connectedAt` if given. */
  greeting: { audioStart: number; mouthStart: number | null } | null;
  turns: Turn[];
  bargeIns: BargeIn[];
  /** Motion while the user talks, divided by idle motion while nobody talks. */
  listeningMotionRatio: number | null;
  summary: Summary;
}

export interface Stat {
  n: number;
  median: number | null;
  p90: number | null;
  min: number | null;
  max: number | null;
}

export interface Summary {
  toAudio: Stat;
  toMouth: Stat;
  mouthMinusAudio: Stat;
  bargeAudioStop: Stat;
  bargeMouthStop: Stat;
}

export interface DetectOptions {
  /** Silence inside one user utterance shorter than this is bridged. */
  micMergeGapMs: number;
  micMinSegmentMs: number;
  /** Pauses between the avatar's sentences shorter than this are bridged. */
  agentMergeGapMs: number;
  agentMinSegmentMs: number;
  motionMergeGapMs: number;
  motionMinSegmentMs: number;
  /** A response later than this after the user stopped is not paired with that utterance. */
  maxResponseMs: number;
  /** User speech that starts this soon after avatar audio starts is treated as echo or crosstalk, not a barge-in. */
  bargeGraceMs: number;
  /** Fixed floors so a silent room does not set a near-zero threshold. */
  micFloor: number;
  agentFloor: number;
  motionFloor: number;
}

export const DEFAULTS: DetectOptions = {
  micMergeGapMs: 300,
  micMinSegmentMs: 180,
  agentMergeGapMs: 700,
  agentMinSegmentMs: 150,
  motionMergeGapMs: 350,
  motionMinSegmentMs: 120,
  maxResponseMs: 12000,
  bargeGraceMs: 400,
  micFloor: 0.012,
  agentFloor: 0.006,
  motionFloor: 1.5,
};

export function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function stat(values: Array<number | null>): Stat {
  const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return {
    n: v.length,
    median: quantile(v, 0.5),
    p90: quantile(v, 0.9),
    min: v.length ? Math.min(...v) : null,
    max: v.length ? Math.max(...v) : null,
  };
}

/**
 * Contiguous runs above `threshold`, with short gaps bridged and short runs dropped.
 * A run ends at the time of its last sample above threshold.
 */
export function segmentsAbove(
  s: Series,
  threshold: number,
  mergeGapMs: number,
  minSegmentMs: number,
): Segment[] {
  const raw: Segment[] = [];
  let cur: Segment | null = null;
  for (let i = 0; i < s.t.length; i++) {
    const above = s.v[i] > threshold;
    if (above) {
      if (cur) cur.end = s.t[i];
      else cur = { start: s.t[i], end: s.t[i] };
    } else if (cur) {
      raw.push(cur);
      cur = null;
    }
  }
  if (cur) raw.push(cur);

  const merged: Segment[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && seg.start - last.end <= mergeGapMs) last.end = seg.end;
    else merged.push({ ...seg });
  }
  return merged.filter((x) => x.end - x.start >= minSegmentMs);
}

function inAny(t: number, segs: Segment[], pad = 0): boolean {
  for (const s of segs) if (t >= s.start - pad && t <= s.end + pad) return true;
  return false;
}

export function computeThresholds(samples: CallSamples, opts: DetectOptions): Thresholds {
  const micNoise = quantile(samples.mic.v, 0.2) ?? 0;
  const agentNoise = quantile(samples.agent.v, 0.2) ?? 0;
  const mic = Math.max(opts.micFloor, micNoise * 4);
  const agent = Math.max(opts.agentFloor, agentNoise * 4);

  // Mouth baseline: motion while the avatar is not making sound.
  const agentSegs = segmentsAbove(samples.agent, agent, opts.agentMergeGapMs, opts.agentMinSegmentMs);
  const quiet: number[] = [];
  for (let i = 0; i < samples.motion.t.length; i++) {
    if (!inAny(samples.motion.t[i], agentSegs, 400)) quiet.push(samples.motion.v[i]);
  }
  const base = quantile(quiet.length > 20 ? quiet : samples.motion.v, 0.5) ?? 0;
  const dev = quiet.map((x) => Math.abs(x - base));
  const mad = quantile(dev, 0.5) ?? 0;
  const motion = Math.max(opts.motionFloor, base + 6 * mad, base * 1.8);
  return { mic, agent, motion, motionBaseline: base };
}

export function analyze(samples: CallSamples, options: Partial<DetectOptions> = {}): Analysis {
  const opts = { ...DEFAULTS, ...options };
  const th = computeThresholds(samples, opts);
  const micSegs = segmentsAbove(samples.mic, th.mic, opts.micMergeGapMs, opts.micMinSegmentMs);
  const agentSegs = segmentsAbove(samples.agent, th.agent, opts.agentMergeGapMs, opts.agentMinSegmentMs);
  const motionSegs = segmentsAbove(samples.motion, th.motion, opts.motionMergeGapMs, opts.motionMinSegmentMs);

  // User speech heard while the avatar talks is either a barge-in or echo; it
  // does not count as a turn the avatar is answering.
  const turns: Turn[] = [];
  let greeting: Analysis['greeting'] = null;
  let prevAgentEnd = -Infinity;

  for (const a of agentSegs) {
    // Latest user segment that ended before this audio and after the previous reply ended.
    let user: Segment | null = null;
    for (const m of micSegs) {
      if (m.end <= a.start && m.end > prevAgentEnd) {
        if (!user || m.end > user.end) user = m;
      }
    }
    // Mouth onset: the first motion run that starts after the user stopped (or,
    // for the greeting, near the first sound) and no later than 3 s after the sound.
    const after = user ? user.end : a.start - 1500;
    const mouth = motionSegs.find((m) => m.start >= after && m.start <= a.start + 3000) ?? null;
    if (!user && turns.length === 0 && greeting === null) {
      greeting = { audioStart: a.start, mouthStart: mouth ? mouth.start : null };
    } else if (user && a.start - user.end <= opts.maxResponseMs) {
      const mouthStart = mouth ? mouth.start : null;
      turns.push({
        index: turns.length + 1,
        userEnd: user.end,
        audioStart: a.start,
        mouthStart,
        toAudioMs: a.start - user.end,
        toMouthMs: mouthStart !== null ? mouthStart - user.end : null,
        mouthMinusAudioMs: mouthStart !== null ? mouthStart - a.start : null,
        replyMs: a.end - a.start,
      });
    }
    prevAgentEnd = a.end;
  }

  const bargeIns: BargeIn[] = [];
  for (const m of micSegs) {
    const a = agentSegs.find((x) => m.start > x.start + opts.bargeGraceMs && m.start < x.end);
    if (!a) continue;
    const mouth = motionSegs.find((x) => x.start <= m.start && x.end >= m.start) ?? null;
    bargeIns.push({
      userStart: m.start,
      intoReplyMs: m.start - a.start,
      audioStopMs: a.end - m.start,
      mouthStopMs: mouth ? Math.max(0, mouth.end - m.start) : null,
      cutOff: a.end <= m.end + 200,
    });
  }

  // Does the avatar move while it listens? Compare mouth-box motion during user
  // speech with motion while nobody talks.
  const whileListening: number[] = [];
  const idle: number[] = [];
  for (let i = 0; i < samples.motion.t.length; i++) {
    const t = samples.motion.t[i];
    if (inAny(t, agentSegs, 400)) continue;
    if (inAny(t, micSegs)) whileListening.push(samples.motion.v[i]);
    else idle.push(samples.motion.v[i]);
  }
  const lm = quantile(whileListening, 0.5);
  const im = quantile(idle, 0.5);
  const listeningMotionRatio = lm !== null && im !== null && im > 0 ? lm / im : null;

  return {
    thresholds: th,
    micSegments: micSegs,
    agentSegments: agentSegs,
    motionSegments: motionSegs,
    greeting,
    turns,
    bargeIns,
    listeningMotionRatio,
    summary: {
      toAudio: stat(turns.map((x) => x.toAudioMs)),
      toMouth: stat(turns.map((x) => x.toMouthMs)),
      mouthMinusAudio: stat(turns.map((x) => x.mouthMinusAudioMs)),
      bargeAudioStop: stat(bargeIns.map((x) => x.audioStopMs)),
      bargeMouthStop: stat(bargeIns.map((x) => x.mouthStopMs)),
    },
  };
}
