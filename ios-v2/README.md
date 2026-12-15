# Professor Alan v2 (native iOS)

The app opens on Alan's portrait and starts the call straight away. Once the first video frame arrives, it fades to the live Runway avatar, which fills the screen. You just talk to him. Two small buttons sit at the bottom: mute and end call.

The old app in `iOS/` is untouched and still works as a reference.

**Framing:** plain aspect-fill cropped Runway's frame at the sides, cutting off Alan's ears. The app now shows the video at 82% of fill size, pinned to the bottom of the screen. The strip above his head is painted in the video's own background colour (sampled from its top corners) and the video fades into it, so the screen still looks full. Pinch to adjust the zoom between 60% and 100%; the app remembers it. The default lives in `Framing.defaultZoom` (`Metrics/Framing.swift`).

## How it works

```
iPhone app ──POST /api/session──▶ Netlify backend ──signed URL──▶ ElevenLabs
           ◀─ session id ───────                  ──create────▶ Runway (session with ElevenLabs integration)
           ──GET /api/session/:id (poll)──▶ READY → /consume → LiveKit url + token
           ══ LiveKit room (WebRTC): mic up, Alan's video + voice down ══ Runway worker ⇄ ElevenLabs agent
           ──DELETE /api/session/:id──▶ cancel (billing stops)
```

- **The avatar runs on the LiveKit Swift SDK, with no WebView.** Runway's web SDK is a thin layer over LiveKit. It makes one `/consume` call for room credentials and sends one `END_CALL` data message to hang up. The app does the same two things natively.
- **The app doesn't use the ElevenLabs SDK.** In Runway's ElevenLabs integration, Runway's worker is the ElevenLabs client: mic audio goes Runway → ElevenLabs, and Alan's reply audio drives the lip sync. Barge-in is handled by ElevenLabs' turn-taking on the server. The app sends echo-cancelled mic audio and plays what comes back.
- **The agent is the existing one, "Professor Alan - Humanities Tutor".** You choose its LLM on the ElevenLabs dashboard. Each call reads and logs the model that actually ran.
- **Ending a call always does three things.** It sends `END_CALL` to the worker, cancels the Runway session through the backend, and leaves the room. That happens on the End button, when the app goes to the background, on errors, when the avatar leaves, and when the 5-minute cap arrives. If the app is killed, the `maxDuration` the backend sets on the Runway session is the backstop.

## Setup

### 1. Netlify backend (one time)

1. In Netlify, click **Add new project**, then **Import an existing project**, then **GitHub**, and pick `driaz/Professor-Alan`.
2. Fill in these settings:
   - **Branch to deploy:** `v2` (switch it to `main` after the PR merges).
   - **Base directory:** `ios-v2/backend`.
   - Leave the build command and publish directory empty, because `netlify.toml` sets them.
3. Before the first deploy, open **Environment variables** (or later, **Site configuration** then **Environment variables**) and add:

   | Name | Value |
   |---|---|
   | `ELEVENLABS_API_KEY` | same as the smoke test |
   | `ELEVENLABS_AGENT_ID` | same as the smoke test (the "Professor Alan - Humanities Tutor" agent) |
   | `RUNWAYML_API_SECRET` | same as the smoke test |
   | `RUNWAY_AVATAR_ID` | same as the smoke test |
   | `APP_PASSCODE` | your smoke test `SMOKE_PASSCODE` value, or a new one. Use letters, digits and dashes only. |
   | `SESSION_MAX_SECONDS` | optional. Runway's cap and the default are both 300. |

4. Deploy. Your site's host, such as `something-123.netlify.app`, is your `BACKEND_HOST`. You can rename it under **Site configuration**, then **Change site name**.
5. Check that it works:
   ```sh
   curl -H "x-app-passcode: YOUR_PASSCODE" https://YOUR_HOST/api/health
   # {"ok":true,"missing":[],"maxSeconds":300}
   ```

### 2. The app (Xcode 26 or later, iOS 18 or later)

1. `git checkout v2`
2. `cp ios-v2/Config/Secrets.example.xcconfig ios-v2/Config/Secrets.xcconfig` and set `BACKEND_HOST` (without `https://`) and `APP_PASSCODE`. The copy is gitignored.
3. Open `ios-v2/ProfessorAlan.xcodeproj`. Xcode fetches the LiveKit package on its own.
4. Pick your iPhone and press Run. Signing uses team `34WTSH7K75`, the same as the v1 app. You can override it in `Secrets.xcconfig`.

Test on a real phone. The simulator's audio path has no proper echo cancellation, so barge-in misbehaves there.

### 3. ElevenLabs dashboard checks

- Input and output format: PCM 16000 Hz (Runway needs this).
- **Interruptions:** enabled, or barge-in can't work.
- **Recommended:** turn agent authentication on. The backend already uses a signed URL for each call, so nothing else changes.

## Measuring lag and barge-in

**Long-press anywhere** to open the timing panel. It updates every second during a call and shows:

- Start-up time: when Runway is ready, the first video frame, and the greeting.
- **You stop → first audio** and **you stop → mouth moving**, as median and p90.
- Barge-in: **audio stops** and **mouth stops** after you start talking over him, plus a "listening motion" ratio. That ratio compares mouth movement while you talk with idle movement.
- Live meters and a **Flag moment** button.

Each call's log is saved to `Documents/calls/`. You can find them in the Files app under On My iPhone, Professor Alan, or use **Prepare log** and then **Share log** in the panel. The logs use the same format as the smoke test's, so this works on them:

```sh
node ios-v2/tools/analyze.mjs alan-ios-*.json
```

The app's detector (`Metrics/Detect.swift`) is a port of the smoke test's `detect.ts`. `tools/check-swift.sh` runs both on the same synthetic call, and their numbers match exactly.

How it's measured: mic level is taken after echo cancellation. Mouth movement is the pixel change in a box over the mouth (`Roi` in `Metrics/MouthMotion.swift`, the same default as the smoke test). If Runway's frame puts Alan's mouth somewhere else, adjust that box. The panel shows the video size.

## Folder map

```
ios-v2/
  ProfessorAlan.xcodeproj    Xcode project (folder-synced: new files under ProfessorAlan/ are picked up)
  Config/                    Base.xcconfig, Secrets.example.xcconfig (copy to Secrets.xcconfig)
  ProfessorAlan/
    App/                     app entry, AppConfig (reads BACKEND_HOST / APP_PASSCODE)
    Call/                    Backend client, CallController (lifecycle), LiveKit renderers
    Metrics/                 Probe, Detect (lag/barge-in detector), MouthMotion, call logs
    Views/                   RootView (launch → full-screen avatar), MetricsOverlay
  backend/                   Netlify Functions: /api/session, /api/session/:id, /api/health
  tools/                     analyze.mjs + detect.ts (from the smoke test), Swift checks
```

Backend checks: `cd ios-v2/backend && npm install && npm test`. To test against the real APIs (one short Runway session, always cancelled), run `npm run live-check` with the four keys in your environment.

## Known limits

- Runway caps a session at 5 minutes. The app shows a countdown in the last minute, then ends the call. Starting again opens a fresh session, and Alan doesn't remember the earlier conversation.
- Going to the background ends the call so nothing keeps billing. When you come back, it starts a fresh call.
- Runway's docs describe `/consume` as something their web SDK calls. Calling it from a native app is the same HTTP call, but Runway doesn't document it for this use. It worked in testing: the backend had LiveKit credentials about 1.9 s after the request.
