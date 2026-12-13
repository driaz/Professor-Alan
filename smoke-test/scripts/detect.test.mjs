// Synthetic call: greeting, two normal turns, one barge-in. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../lib/detect.ts';

function build({ dt = 10, ms = 30000, mic = [], agent = [], mouth = [], idleMotion = 1, talkMotion = 8 }) {
  const on = (t, segs) => segs.some(([a, b]) => t >= a && t <= b);
  const s = { mic: { t: [], v: [] }, agent: { t: [], v: [] }, motion: { t: [], v: [] } };
  for (let t = 0; t <= ms; t += dt) {
    s.mic.t.push(t); s.mic.v.push(on(t, mic) ? 0.1 : 0.002);
    s.agent.t.push(t); s.agent.v.push(on(t, agent) ? 0.08 : 0.0005);
  }
  for (let t = 0; t <= ms; t += 33) {
    s.motion.t.push(t);
    s.motion.v.push(on(t, mouth) ? talkMotion : idleMotion + (t % 99) / 99);
  }
  return s;
}

test('turn latency, mouth offset and barge-in', () => {
  const s = build({
    // greeting 1000-3000; user 5000-7000; reply 8500-12000; user 14000-16000; reply 17200-26000; barge-in 20000-21500
    agent: [[1000, 3000], [8500, 12000], [17200, 20600]],
    mouth: [[1100, 3100], [8700, 12200], [17400, 20900]],
    mic: [[5000, 7000], [14000, 16000], [20000, 21500]],
  });
  const a = analyze(s);
  assert.ok(a.greeting, 'greeting found');
  assert.equal(a.turns.length, 2);
  assert.ok(Math.abs(a.turns[0].toAudioMs - 1500) <= 20, `toAudio ${a.turns[0].toAudioMs}`);
  assert.ok(Math.abs(a.turns[0].toMouthMs - 1700) <= 40, `toMouth ${a.turns[0].toMouthMs}`);
  assert.ok(Math.abs(a.turns[1].toAudioMs - 1200) <= 20);
  assert.equal(a.bargeIns.length, 1);
  assert.ok(Math.abs(a.bargeIns[0].audioStopMs - 600) <= 20, `audioStop ${a.bargeIns[0].audioStopMs}`);
  assert.ok(a.bargeIns[0].mouthStopMs !== null && Math.abs(a.bargeIns[0].mouthStopMs - 900) <= 40);
  assert.equal(a.bargeIns[0].cutOff, true);
});

test('no mouth movement gives null mouth timings', () => {
  const s = build({ agent: [[1000, 3000], [8500, 12000]], mouth: [], mic: [[5000, 7000]] });
  const a = analyze(s);
  assert.equal(a.turns.length, 1);
  assert.equal(a.turns[0].mouthStart, null);
});
