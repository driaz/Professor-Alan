'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AvatarCall } from '@runwayml/avatars-react';
import '@runwayml/avatars-react/styles.css';
import { Live } from '@/components/Live';
import { analyze, type Analysis, type Stat } from '@/lib/detect';
import { DEFAULT_ROI, Probe, type Roi } from '@/lib/probe';
import { allCalls, deleteCall, downloadJson, saveCall, type CallLog } from '@/lib/store';

type Config = 'haiku' | 'opus';
type Phase = 'idle' | 'creating' | 'waiting' | 'live' | 'ended';

interface Started {
  sessionId: string;
  sessionKey: string;
  avatarId: string;
  baseUrl: string;
}

/** End the call if nobody has spoken for this long. */
const IDLE_END_MS = 75_000;
const READY_TIMEOUT_MS = 60_000;

const fmt = (ms: number | null | undefined) => (ms === null || ms === undefined ? '–' : `${(ms / 1000).toFixed(2)} s`);
const fmtStat = (s: Stat) => (s.n ? `${fmt(s.median)} median · ${fmt(s.p90)} p90 · n=${s.n}` : '–');

export default function Home() {
  const [passcode, setPasscode] = useState('');
  const [config, setConfig] = useState<Config>('haiku');
  const [headphones, setHeadphones] = useState(true);
  const [phase, setPhase] = useState<Phase>('idle');
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  const [roi, setRoi] = useState<Roi>(DEFAULT_ROI);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [levels, setLevels] = useState({ mic: 0, agent: 0, motion: 0 });
  const [remaining, setRemaining] = useState<number | null>(null);
  const [calls, setCalls] = useState<CallLog[]>([]);
  const [lastLog, setLastLog] = useState<CallLog | null>(null);

  const probeRef = useRef<Probe | null>(null);
  const logRef = useRef<CallLog | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const passRef = useRef('');
  const endRef = useRef<(() => Promise<void>) | null>(null);
  const endingRef = useRef(false);
  const deadlineRef = useRef<number | null>(null);

  useEffect(() => {
    setPasscode(localStorage.getItem('smoke.passcode') ?? '');
    const saved = localStorage.getItem('smoke.roi');
    if (saved) {
      try {
        setRoi(JSON.parse(saved));
      } catch {
        /* ignore */
      }
    }
    allCalls().then(setCalls).catch(() => {});
  }, []);

  const cancelOnServer = useCallback((why: string, beacon = false) => {
    const id = sessionIdRef.current;
    if (!id) return;
    const url = `/api/session/${encodeURIComponent(id)}`;
    if (beacon && navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify({ passcode: passRef.current, why })], { type: 'application/json' });
      navigator.sendBeacon(url, blob);
      return;
    }
    fetch(`${url}?why=${encodeURIComponent(why)}`, {
      method: 'DELETE',
      headers: { 'x-passcode': passRef.current },
      keepalive: true,
    }).catch(() => {});
  }, []);

  /**
   * The one exit path. Every way a call can stop comes here: End button, the
   * SDK's onEnd, errors, the duration and idle timers, closing the tab. It
   * disconnects the room (SDK end) and cancels the Runway session server-side,
   * so billing stops even if the room never connected.
   */
  const endSession = useCallback(
    async (why: string, opts: { beacon?: boolean } = {}) => {
      if (endingRef.current) return;
      endingRef.current = true;
      const probe = probeRef.current;
      probe?.mark('end', { why });
      cancelOnServer(why, opts.beacon);
      const end = endRef.current;
      endRef.current = null;
      if (end) await end().catch(() => {});
      probe?.stop();
      void probe?.ctx.close().catch(() => {});
      deadlineRef.current = null;
      const log = logRef.current;
      if (log && probe) {
        log.endedAt = performance.now();
        log.endReason = why;
        log.samples = probe.samples;
        log.events = probe.events;
        await saveCall(log).catch((e) => console.error('save failed', e));
        setLastLog({ ...log });
        setAnalysis(analyze(probe.samples));
        allCalls().then(setCalls).catch(() => {});
      }
      setStarted(null);
      setPhase('ended');
      setStatus(`Ended: ${why}`);
      setRemaining(null);
    },
    [cancelOnServer],
  );

  // Closing or reloading the tab ends the session.
  useEffect(() => {
    const onHide = () => {
      if (sessionIdRef.current && !endingRef.current) void endSession('pagehide', { beacon: true });
    };
    window.addEventListener('pagehide', onHide);
    window.addEventListener('beforeunload', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('beforeunload', onHide);
    };
  }, [endSession]);

  // Live meters, live analysis, and the safety timers.
  useEffect(() => {
    if (phase !== 'live' && phase !== 'waiting' && phase !== 'creating') return;
    let lastSpeech = performance.now();
    const fast = setInterval(() => {
      const p = probeRef.current;
      if (!p) return;
      setLevels({ ...p.last });
      if (p.last.mic > 0.02 || p.last.agent > 0.01) lastSpeech = performance.now();
      if (deadlineRef.current) {
        const left = deadlineRef.current - performance.now();
        setRemaining(left);
        if (left <= 0) void endSession('max_duration');
      }
      if (phase === 'live' && performance.now() - lastSpeech > IDLE_END_MS) void endSession('idle');
    }, 100);
    const slow = setInterval(() => {
      const p = probeRef.current;
      if (p && phase === 'live') setAnalysis(analyze(p.samples));
    }, 1000);
    return () => {
      clearInterval(fast);
      clearInterval(slow);
    };
  }, [phase, endSession]);

  async function start() {
    setError(null);
    setAnalysis(null);
    setLastLog(null);
    endingRef.current = false;
    sessionIdRef.current = null;
    passRef.current = passcode;
    localStorage.setItem('smoke.passcode', passcode);

    // AudioContext must be created inside the click.
    const ctx = new AudioContext();
    void ctx.resume();
    const probe = new Probe(ctx, roi);
    probeRef.current = probe;
    const clickedAt = performance.now();
    probe.mark('click_start', { config });
    logRef.current = {
      id: `${new Date().toISOString()}-${config}`,
      config,
      startedAtIso: new Date().toISOString(),
      clickedAt,
      roi,
      userAgent: navigator.userAgent,
      headphones,
      events: probe.events,
      transcripts: [],
    };

    setPhase('creating');
    setStatus('Creating session…');
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode, config }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      sessionIdRef.current = body.sessionId;
      probe.mark('session_created', body.server);
      Object.assign(logRef.current, {
        runwaySessionId: body.sessionId,
        agentId: body.agentId,
        server: { ...body.server, maxDurationApplied: body.maxDurationApplied },
      });
      // Client-side cap, a little under the server's maxDuration.
      deadlineRef.current = performance.now() + (body.maxSeconds - 10) * 1000;
      if (endingRef.current) {
        // End was pressed while the session was being created: endSession had no id yet.
        cancelOnServer('ended_during_create');
        return;
      }

      setPhase('waiting');
      setStatus('Waiting for Runway to be ready…');
      const until = performance.now() + READY_TIMEOUT_MS;
      let key: string | undefined;
      while (!key) {
        if (endingRef.current) return;
        if (performance.now() > until) throw new Error('Runway session was not ready within 60 s');
        await new Promise((r) => setTimeout(r, 500));
        const p = await fetch(`/api/session/${body.sessionId}`, { headers: { 'x-passcode': passcode } });
        const s = await p.json();
        if (!p.ok) throw new Error(s.error ?? `HTTP ${p.status}`);
        if (['FAILED', 'CANCELLED', 'COMPLETED'].includes(s.status)) {
          throw new Error(`Session ${s.status}${s.failure ? `: ${JSON.stringify(s.failure)}` : ''}`);
        }
        key = s.sessionKey;
      }
      probe.mark('session_ready');
      setStarted({ sessionId: body.sessionId, sessionKey: key, avatarId: body.avatarId, baseUrl: body.baseUrl });
      setPhase('live');
      setStatus('Live');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      probe.mark('error', msg);
      await endSession('error');
    }
  }

  const registerEnd = useCallback((end: () => Promise<void>) => {
    endRef.current = end;
  }, []);

  const onTranscript = useCallback((who: string, text: string) => {
    logRef.current?.transcripts.push({ t: performance.now(), who, text });
  }, []);

  async function rate(patch: NonNullable<CallLog['rating']>) {
    if (!lastLog) return;
    const next = { ...lastLog, rating: { ...lastLog.rating, ...patch } };
    setLastLog(next);
    await saveCall(next);
    allCalls().then(setCalls).catch(() => {});
  }

  async function downloadAll() {
    const rows = await allCalls();
    downloadJson(`alan-smoke-${new Date().toISOString().slice(0, 16).replace(/:/g, '')}.json`, { calls: rows });
  }

  const busy = phase === 'creating' || phase === 'waiting' || phase === 'live';
  const roiChange = (r: Roi) => {
    setRoi(r);
    localStorage.setItem('smoke.roi', JSON.stringify(r));
  };

  return (
    <main className="page">
      <h1>Professor Alan · smoke test</h1>
      <p className="muted">
        ElevenLabs agent ({config === 'haiku' ? 'Claude Haiku' : 'Claude Opus'}) speaking through a Runway Character.
        Use headphones, keep this tab in front, and click Alan&apos;s mouth once to place the measuring box.
      </p>

      <section className="controls">
        <label>
          Passcode{' '}
          <input type="password" value={passcode} onChange={(e) => setPasscode(e.target.value)} disabled={busy} />
        </label>
        <fieldset disabled={busy}>
          <label>
            <input type="radio" checked={config === 'haiku'} onChange={() => setConfig('haiku')} /> Haiku
          </label>
          <label>
            <input type="radio" checked={config === 'opus'} onChange={() => setConfig('opus')} /> Opus
          </label>
          <label>
            <input type="checkbox" checked={headphones} onChange={(e) => setHeadphones(e.target.checked)} /> Headphones on
          </label>
        </fieldset>
        {busy ? (
          <>
            <button className="danger" onClick={() => void endSession('user_end')}>
              End call
            </button>
            <button onClick={() => probeRef.current?.mark('flag')} title="Flag this moment for review">
              Flag moment
            </button>
          </>
        ) : (
          <button className="primary" onClick={() => void start()} disabled={!passcode}>
            Start call
          </button>
        )}
        <span className="status">
          {status}
          {remaining !== null ? ` · ${Math.max(0, Math.ceil(remaining / 1000))} s left` : ''}
        </span>
      </section>

      {error ? <p className="error">{error}</p> : null}

      <section className="grid">
        <div className="call">
          {started ? (
            <AvatarCall
              avatarId={started.avatarId}
              sessionId={started.sessionId}
              sessionKey={started.sessionKey}
              baseUrl={started.baseUrl}
              video={false}
              onEnd={() => void endSession('onEnd')}
              onError={(err) => {
                setError(err.message);
                probeRef.current?.mark('sdk_error', err.message);
                void endSession('sdk_error');
              }}
            >
              {probeRef.current ? (
                <Live
                  probe={probeRef.current}
                  roi={roi}
                  onRoiChange={roiChange}
                  registerEnd={registerEnd}
                  onTranscript={onTranscript}
                />
              ) : null}
            </AvatarCall>
          ) : (
            <div className="placeholder">{busy ? status : 'No call running'}</div>
          )}
          {busy ? (
            <div className="meters">
              <Meter label="You" value={levels.mic} max={0.2} />
              <Meter label="Alan audio" value={levels.agent} max={0.2} />
              <Meter label="Mouth box motion" value={levels.motion} max={20} mark={analysis?.thresholds.motion} />
            </div>
          ) : null}
        </div>

        <div className="results">
          <h2>This call</h2>
          {analysis ? <Results a={analysis} /> : <p className="muted">Numbers appear once you start talking.</p>}

          {phase === 'ended' && lastLog ? (
            <div className="rating">
              <h3>Your read (1 = bad, 5 = great)</h3>
              <RatingRow label="Stayed Alan" value={lastLog.rating?.character} onPick={(v) => void rate({ character: v })} />
              <RatingRow label="Reasoned well" value={lastLog.rating?.reasoning} onPick={(v) => void rate({ reasoning: v })} />
              <RatingRow label="Looked like listening" value={lastLog.rating?.listening} onPick={(v) => void rate({ listening: v })} />
              <textarea
                placeholder="Notes: lag feel, barge-in, odd moments"
                defaultValue={lastLog.rating?.notes ?? ''}
                onBlur={(e) => void rate({ notes: e.target.value })}
              />
            </div>
          ) : null}

          <h2>Saved calls ({calls.length})</h2>
          <ul className="calls">
            {calls.map((c) => {
              const a = c.samples ? analyze(c.samples) : null;
              return (
                <li key={c.id}>
                  {c.startedAtIso.slice(11, 19)} · {c.config} · {c.endReason ?? '?'} · audio{' '}
                  {a ? fmt(a.summary.toAudio.median) : '–'} · mouth {a ? fmt(a.summary.toMouth.median) : '–'}{' '}
                  <button
                    className="link"
                    onClick={() => void deleteCall(c.id).then(() => allCalls().then(setCalls))}
                    disabled={busy}
                  >
                    delete
                  </button>
                </li>
              );
            })}
          </ul>
          <button onClick={() => void downloadAll()} disabled={!calls.length}>
            Download all calls (JSON)
          </button>
        </div>
      </section>
    </main>
  );
}

function Meter({ label, value, max, mark }: { label: string; value: number; max: number; mark?: number }) {
  return (
    <div className="meter">
      <span>{label}</span>
      <div className="bar">
        <div style={{ width: `${Math.min(100, (value / max) * 100)}%` }} />
        {mark ? <i style={{ left: `${Math.min(100, (mark / max) * 100)}%` }} /> : null}
      </div>
    </div>
  );
}

function RatingRow({ label, value, onPick }: { label: string; value?: number; onPick: (v: number) => void }) {
  return (
    <div className="rate">
      <span>{label}</span>
      {[1, 2, 3, 4, 5].map((n) => (
        <button key={n} className={value === n ? 'on' : ''} onClick={() => onPick(n)}>
          {n}
        </button>
      ))}
    </div>
  );
}

function Results({ a }: { a: Analysis }) {
  return (
    <>
      <table>
        <tbody>
          <tr>
            <th>You stop → Alan&apos;s first audio</th>
            <td>{fmtStat(a.summary.toAudio)}</td>
          </tr>
          <tr>
            <th>You stop → first mouth movement</th>
            <td>{fmtStat(a.summary.toMouth)}</td>
          </tr>
          <tr>
            <th>Mouth minus audio</th>
            <td>{fmtStat(a.summary.mouthMinusAudio)}</td>
          </tr>
          <tr>
            <th>Barge-in → audio stops</th>
            <td>{fmtStat(a.summary.bargeAudioStop)}</td>
          </tr>
          <tr>
            <th>Barge-in → mouth stops</th>
            <td>{fmtStat(a.summary.bargeMouthStop)}</td>
          </tr>
          <tr>
            <th>Motion while listening vs idle</th>
            <td>{a.listeningMotionRatio !== null ? `${a.listeningMotionRatio.toFixed(2)}×` : '–'}</td>
          </tr>
        </tbody>
      </table>
      <details>
        <summary>Per turn</summary>
        <ol>
          {a.turns.map((t) => (
            <li key={t.index}>
              audio {fmt(t.toAudioMs)} · mouth {fmt(t.toMouthMs)} · reply {fmt(t.replyMs)}
            </li>
          ))}
        </ol>
        {a.bargeIns.length ? (
          <>
            <p>Barge-ins</p>
            <ol>
              {a.bargeIns.map((b, i) => (
                <li key={i}>
                  audio stops {fmt(b.audioStopMs)} · mouth stops {fmt(b.mouthStopMs)} {b.cutOff ? '' : '(not cut off)'}
                </li>
              ))}
            </ol>
          </>
        ) : null}
      </details>
    </>
  );
}
