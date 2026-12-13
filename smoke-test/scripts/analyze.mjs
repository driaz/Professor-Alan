// Summarise downloaded call logs: per call and per model config.
// Usage: node scripts/analyze.mjs alan-smoke-*.json [--json]
import { readFileSync } from 'node:fs';
import { analyze, stat } from '../lib/detect.ts';

const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const asJson = process.argv.includes('--json');
if (!files.length) {
  console.error('usage: node scripts/analyze.mjs <log.json>... [--json]');
  process.exit(1);
}

const calls = files.flatMap((f) => JSON.parse(readFileSync(f, 'utf8')).calls ?? []);
const s = (ms) => (ms === null || ms === undefined ? '–' : (ms / 1000).toFixed(2));
const ev = (c, type) => c.events.find((e) => e.type === type)?.t ?? null;

const rows = calls
  .filter((c) => c.samples)
  .map((c) => {
    const a = analyze(c.samples);
    const ready = ev(c, 'session_ready');
    const frame = ev(c, 'first_video_frame');
    return {
      id: c.id,
      config: c.config,
      runwaySessionId: c.runwaySessionId,
      endReason: c.endReason,
      headphones: c.headphones,
      durationS: c.endedAt ? (c.endedAt - c.clickedAt) / 1000 : null,
      startup: {
        clickToReadyMs: ready !== null ? ready - c.clickedAt : null,
        clickToFirstFrameMs: frame !== null ? frame - c.clickedAt : null,
        clickToGreetingAudioMs: a.greeting ? a.greeting.audioStart - c.clickedAt : null,
      },
      turns: a.turns,
      bargeIns: a.bargeIns,
      summary: a.summary,
      listeningMotionRatio: a.listeningMotionRatio,
      thresholds: a.thresholds,
      flags: c.events.filter((e) => e.type === 'flag').map((e) => e.t - c.clickedAt),
      rating: c.rating ?? null,
      transcripts: c.transcripts,
    };
  });

const byConfig = {};
for (const r of rows) {
  const g = (byConfig[r.config] ??= { calls: 0, toAudio: [], toMouth: [], mouthMinusAudio: [], bargeAudioStop: [], bargeMouthStop: [], ratings: [] });
  g.calls++;
  for (const t of r.turns) {
    g.toAudio.push(t.toAudioMs);
    g.toMouth.push(t.toMouthMs);
    g.mouthMinusAudio.push(t.mouthMinusAudioMs);
  }
  for (const b of r.bargeIns) {
    g.bargeAudioStop.push(b.audioStopMs);
    g.bargeMouthStop.push(b.mouthStopMs);
  }
  if (r.rating) g.ratings.push(r.rating);
}
const summary = Object.fromEntries(
  Object.entries(byConfig).map(([k, g]) => [
    k,
    {
      calls: g.calls,
      toAudio: stat(g.toAudio),
      toMouth: stat(g.toMouth),
      mouthMinusAudio: stat(g.mouthMinusAudio),
      bargeAudioStop: stat(g.bargeAudioStop),
      bargeMouthStop: stat(g.bargeMouthStop),
      ratings: g.ratings,
    },
  ]),
);

if (asJson) {
  console.log(JSON.stringify({ summary, calls: rows }, null, 2));
} else {
  console.log('| config | calls | turns | stop→audio med / p90 (s) | stop→mouth med / p90 (s) | mouth−audio med (s) | barge-ins | barge→audio stop med (s) | barge→mouth stop med (s) |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const [k, g] of Object.entries(summary)) {
    console.log(`| ${k} | ${g.calls} | ${g.toAudio.n} | ${s(g.toAudio.median)} / ${s(g.toAudio.p90)} | ${s(g.toMouth.median)} / ${s(g.toMouth.p90)} | ${s(g.mouthMinusAudio.median)} | ${g.bargeAudioStop.n} | ${s(g.bargeAudioStop.median)} | ${s(g.bargeMouthStop.median)} |`);
  }
  console.log();
  for (const r of rows) {
    console.log(`## ${r.id} (${r.config}, ${r.endReason}, ${r.durationS?.toFixed(0)} s, headphones ${r.headphones})`);
    console.log(`startup: ready ${s(r.startup.clickToReadyMs)} s, first frame ${s(r.startup.clickToFirstFrameMs)} s, greeting audio ${s(r.startup.clickToGreetingAudioMs)} s; listening motion ${r.listeningMotionRatio?.toFixed(2) ?? '–'}x`);
    for (const t of r.turns) console.log(`  turn ${t.index}: audio ${s(t.toAudioMs)} mouth ${s(t.toMouthMs)} (mouth−audio ${s(t.mouthMinusAudioMs)}) reply ${s(t.replyMs)}`);
    for (const b of r.bargeIns) console.log(`  barge-in at +${s(b.intoReplyMs)}: audio stops ${s(b.audioStopMs)} mouth stops ${s(b.mouthStopMs)}${b.cutOff ? '' : ' (not cut off)'}`);
    if (r.rating) console.log(`  rating: ${JSON.stringify(r.rating)}`);
  }
}
