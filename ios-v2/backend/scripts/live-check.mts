// End-to-end check against the real ElevenLabs and Runway APIs, without the app:
// start a session, poll until READY, fetch LiveKit credentials, then cancel.
// Runway bills while the session runs, so it is always cancelled (finally).
// Needs ELEVENLABS_API_KEY, ELEVENLABS_AGENT_ID, RUNWAYML_API_SECRET, RUNWAY_AVATAR_ID.
// Usage: npm run live-check
import start from '../netlify/functions/session.mts';
import byId from '../netlify/functions/session-id.mts';

process.env.APP_PASSCODE ||= 'live-check';
const headers = { 'x-app-passcode': process.env.APP_PASSCODE };
const ctx = (id: string) => ({ params: { id } }) as never;
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(2)} s`;

let id: string | undefined;
try {
  const res = await start(new Request('https://x/api/session', { method: 'POST', headers }));
  const body = await res.json();
  if (!res.ok) throw new Error(`start ${res.status}: ${JSON.stringify(body)}`);
  id = body.sessionId as string;
  console.log(`[${at()}] created ${id} llm=${body.llm} maxSeconds=${body.maxSeconds} applied=${body.maxDurationApplied}`, body.server);

  for (;;) {
    const r = await byId(new Request(`https://x/api/session/${id}`, { headers }), ctx(id));
    const b = await r.json();
    if (!r.ok) throw new Error(`poll ${r.status}: ${JSON.stringify(b)}`);
    if (b.status === 'READY') {
      console.log(`[${at()}] READY, LiveKit url=${b.livekit.url} token=${String(b.livekit.token).slice(0, 12)}… room=${b.livekit.roomName}`);
      break;
    }
    if (['FAILED', 'CANCELLED', 'COMPLETED'].includes(b.status)) throw new Error(`session ${b.status}: ${JSON.stringify(b.failure)}`);
    await new Promise((r) => setTimeout(r, 400));
  }
} finally {
  if (id) {
    const r = await byId(new Request(`https://x/api/session/${id}?why=live-check`, { method: 'DELETE', headers }), ctx(id));
    console.log(`[${at()}] cancelled`, await r.json());
  }
}
