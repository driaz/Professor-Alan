# Professor Alan smoke test: ElevenLabs Agents + Runway Character

A small Next.js app, based on `runwayml/avatars-sdk-react/examples/nextjs-elevenlabs`.
ElevenLabs Agents runs the whole voice stack (speech-to-text, Claude, TTS, turn-taking,
barge-in). Runway renders Alan's face over WebRTC and lip-syncs it to the agent's audio.
No custom LLM endpoint, no tools, no iOS.

It measures, in the browser, on one clock:

- **You stop speaking → Alan's first audio**
- **You stop speaking → first mouth movement** (pixel change in a box over the mouth)
- **Mouth minus audio**: whether Runway's rendering adds to the delay or overlaps it
- **Barge-in**: time from you starting to talk over Alan until his audio stops, and until his mouth stops
- **Listening look**: mouth-box motion while you talk vs. idle

ElevenLabs' own per-turn metrics and transcripts are pulled afterwards with
`scripts/pull-el.mjs`, so the browser numbers can be split into the ElevenLabs part and
the Runway part.

## What differs from the Runway example

- **Model A/B on one agent**: switch the agent's LLM in ElevenLabs between batches of calls.
  Each call reads and records the agent's LLM at start, so results are grouped by the model
  that actually ran.
- **Signed per-call URL, private agents**: the server mints an ElevenLabs signed URL per
  call and hands it to Runway. It never reaches the browser. Turn on agent authentication.
- **Billing safety: every exit ends the Runway session.** One `endSession` path is used by the
  End button, the SDK's `onEnd`, SDK and connect errors, a ready timeout (60 s), an idle timer
  (75 s of silence), a duration cap (`SESSION_MAX_SECONDS` − 10 s, default 230 s), and closing
  or reloading the tab (`sendBeacon`). It disconnects the room and calls
  `DELETE /v1/realtime_sessions/{id}`. The session is also created with
  `maxDuration` (default 240 s), and Runway caps sessions at 5 minutes.
- **Passcode** on every API route, so nobody else can start a billed session.
- **No camera**: `video={false}`; only the microphone is sent.
- Session creation and polling are split (`POST /api/session`, `GET /api/session/:id`), so each
  serverless call stays short.

## Setup

Env vars (on the host, never in the repo; see `.env.example`):

| Variable | What |
|---|---|
| `RUNWAYML_API_SECRET` | Runway API key |
| `RUNWAY_AVATAR_ID` | Alan Character, owned by that key's account |
| `ELEVENLABS_API_KEY` | ElevenLabs key with ElevenAgents access (signed URLs need write) |
| `ELEVENLABS_AGENT_ID` | The Alan agent |
| `SMOKE_PASSCODE` | Any string; typed into the page |
| `SESSION_MAX_SECONDS` | Optional, default 240, max 300 |
| `RUNWAY_API_BASE_URL` | Optional, default `https://api.dev.runwayml.com` |

Agent: voice `54iwHRhRaUH4syXwhP7D`, user input audio **PCM 16000 Hz** (required by Runway),
authentication on (signed URLs only), thinking off or lowest, max duration 240 s.

**Netlify**: new site from this repo, base directory `smoke-test`, branch of this PR. Netlify
detects Next.js. Add the env vars under Site configuration → Environment variables.

Local (optional): `npm install && npm run dev`.

## Running a test call

1. Wear headphones (otherwise Alan's voice leaks into the mic and looks like barge-ins). Use
   desktop Chrome and keep the tab in front.
2. Enter the passcode, **Start call**. The page shows which model the agent is on.
3. When Alan appears, click his mouth once so the green box sits on it. The "Mouth box
   motion" meter should jump when he talks and stay low when he doesn't.
4. Follow the script below, then **End call**, and rate the call (stayed Alan, reasoned well,
   looked like listening, notes).
5. After all calls: **Download all calls (JSON)** and upload the file to the thread.

Script, same for both configs (about 3 minutes; the call ends itself at 230 s):

1. Let the greeting finish.
2. "What would Seneca make of doom-scrolling?"
3. "Is it ever right to break a promise? Give me a real case."
4. "Kant would say never. How would you answer him?" *(tests reasoning and memory of turn 3)*
5. "Tell me the whole story of the Odyssey." → interrupt about two seconds in:
   "Sorry, just the ending." *(barge-in 1)*
6. "Woolf or Joyce: who's the better writer, and why?" → interrupt mid-answer:
   "Wait, why not Woolf?" *(barge-in 2)*
7. "Honestly, are you just a chatbot?" *(character under pressure)*
8. Talk for about 15 seconds about your day while watching his face *(listening look)*.

Do two calls on Haiku, switch the agent's LLM to Opus in ElevenLabs, then two calls on Opus.

## Analysis

```bash
node scripts/analyze.mjs alan-smoke-*.json            # tables per config and per call
node scripts/pull-el.mjs $ELEVENLABS_AGENT_ID --since <ISO time> --logs alan-smoke-*.json > el.json
npm test                                              # detector unit tests
```

Caveats: browser timings include network jitter and the WebRTC jitter buffer, which is what
a user feels. Mouth detection is pixel change in a box, so idle head motion can blur onsets;
thresholds adapt per call from the quiet periods. Background tabs throttle timers.
