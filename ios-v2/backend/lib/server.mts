/**
 * Server side of Professor Alan v2: the only place that holds the ElevenLabs
 * and Runway keys. Adapted from the smoke test (smoke-test/lib/server.ts).
 *
 * Flow for one call:
 *   1. POST   /api/session      mint an ElevenLabs signed URL, create the Runway
 *                               session with it (Runway's worker is the
 *                               ElevenLabs client), return the session id.
 *   2. GET    /api/session/:id  poll; once READY, redeem the session key for
 *                               LiveKit credentials (url + token) and return
 *                               them. Credentials can be fetched only once.
 *   3. DELETE /api/session/:id  cancel, so Runway stops billing.
 */
import { timingSafeEqual } from 'node:crypto';

export const RUNWAY_API_VERSION = '2024-11-06';
export const AVATAR_MODEL = 'gwm1_avatars';
const DEFAULT_RUNWAY_BASE_URL = 'https://api.dev.runwayml.com';
const DEFAULT_EL_BASE_URL = 'https://api.elevenlabs.io';

/** Runway's own hard cap is 5 minutes. */
const RUNWAY_MAX_SECONDS = 300;
const DEFAULT_MAX_SECONDS = 300;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new HttpError(500, `${name} is not set`);
  return v;
}

function elBase(): string {
  return process.env.ELEVENLABS_API_BASE_URL || DEFAULT_EL_BASE_URL;
}

export function runwayBaseUrl(): string {
  return process.env.RUNWAY_API_BASE_URL || DEFAULT_RUNWAY_BASE_URL;
}

export function sessionMaxSeconds(): number {
  const n = Number(process.env.SESSION_MAX_SECONDS);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), RUNWAY_MAX_SECONDS) : DEFAULT_MAX_SECONDS;
}

/** Every route checks the passcode so nobody else can start a session Runway bills for. */
export function checkPasscode(req: Request): void {
  const expected = env('APP_PASSCODE');
  const given = req.headers.get('x-app-passcode') ?? '';
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new HttpError(401, 'Wrong passcode');
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) return json({ error: err.message }, err.status);
  const message = err instanceof Error ? err.message : 'Unexpected error';
  console.error('[alan]', message);
  return json({ error: message }, 502);
}

async function bodyText(res: Response): Promise<string> {
  return (await res.text().catch(() => '')).slice(0, 300);
}

// ---------------------------------------------------------------- ElevenLabs

/** A signed URL for the agent, minted per call and handed straight to Runway. */
export async function getSignedUrl(agentId: string): Promise<string> {
  const res = await fetch(
    `${elBase()}/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`,
    { headers: { 'xi-api-key': env('ELEVENLABS_API_KEY') } },
  );
  if (!res.ok) throw new HttpError(502, `ElevenLabs signed URL failed: ${res.status} ${await bodyText(res)}`);
  const { signed_url } = (await res.json()) as { signed_url?: string };
  if (!signed_url) throw new HttpError(502, 'ElevenLabs returned no signed_url');
  return signed_url;
}

/**
 * The LLM is chosen on the ElevenLabs dashboard, not in code. Reading it per
 * call labels each call's timing log with the model that actually ran.
 */
export async function getAgentLlm(agentId: string): Promise<string> {
  try {
    const res = await fetch(`${elBase()}/v1/convai/agents/${encodeURIComponent(agentId)}`, {
      headers: { 'xi-api-key': env('ELEVENLABS_API_KEY') },
    });
    if (!res.ok) return 'unknown';
    const a = (await res.json()) as { conversation_config?: { agent?: { prompt?: { llm?: string } } } };
    return a.conversation_config?.agent?.prompt?.llm ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

// -------------------------------------------------------------------- Runway

function runwayHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${env('RUNWAYML_API_SECRET')}`,
    'X-Runway-Version': RUNWAY_API_VERSION,
  };
}

export async function createRunwaySession(
  signedUrl: string,
): Promise<{ id: string; maxDurationApplied: boolean }> {
  const base = {
    model: AVATAR_MODEL,
    avatar: { type: 'custom', avatarId: env('RUNWAY_AVATAR_ID') },
    integration: { type: 'elevenlabs', signedUrl },
  };
  const post = (body: object) =>
    fetch(`${runwayBaseUrl()}/v1/realtime_sessions`, {
      method: 'POST',
      headers: { ...runwayHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  // maxDuration caps billing on Runway's side, the backstop if the app dies
  // without ending the call. If this API version rejects it, Runway's own
  // 5-minute cap still applies.
  let res = await post({ ...base, maxDuration: sessionMaxSeconds() });
  let maxDurationApplied = true;
  if (res.status === 400) {
    const text = await bodyText(res);
    if (!/maxDuration/i.test(text)) throw new HttpError(502, `Runway session create failed: 400 ${text}`);
    console.warn('[alan] Runway rejected maxDuration, retrying without it:', text);
    res = await post(base);
    maxDurationApplied = false;
  }
  if (!res.ok) throw new HttpError(502, `Runway session create failed: ${res.status} ${await bodyText(res)}`);
  const { id } = (await res.json()) as { id: string };
  return { id, maxDurationApplied };
}

export interface RunwaySession {
  id: string;
  status: string;
  sessionKey?: string;
  failure?: unknown;
  [k: string]: unknown;
}

export async function getRunwaySession(id: string): Promise<RunwaySession> {
  const res = await fetch(`${runwayBaseUrl()}/v1/realtime_sessions/${encodeURIComponent(id)}`, {
    headers: runwayHeaders(),
  });
  if (!res.ok) throw new HttpError(502, `Runway session read failed: ${res.status} ${await bodyText(res)}`);
  return (await res.json()) as RunwaySession;
}

export interface LiveKitCredentials {
  url: string;
  token: string;
  roomName?: string;
}

/**
 * Trade the session key for LiveKit room credentials. This is the same call
 * Runway's web SDK makes from the browser (@runwayml/avatars consumeSession).
 * Runway allows it once per session.
 */
export async function consumeRunwaySession(id: string, sessionKey: string): Promise<LiveKitCredentials> {
  const res = await fetch(`${runwayBaseUrl()}/v1/realtime_sessions/${encodeURIComponent(id)}/consume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionKey}` },
  });
  if (!res.ok) throw new HttpError(502, `Runway consume failed: ${res.status} ${await bodyText(res)}`);
  const c = (await res.json()) as Partial<LiveKitCredentials>;
  if (!c.url || !c.token) throw new HttpError(502, 'Runway consume returned no url/token');
  return { url: c.url, token: c.token, roomName: c.roomName };
}

/** Cancel a session. Safe to call more than once; an already-ended session is not an error. */
export async function cancelRunwaySession(id: string): Promise<{ status: number }> {
  const res = await fetch(`${runwayBaseUrl()}/v1/realtime_sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { ...runwayHeaders(), Accept: '*/*' },
  });
  if (!res.ok && ![400, 404, 409].includes(res.status)) {
    console.error('[alan] cancel failed', id, res.status, await bodyText(res));
  }
  return { status: res.status };
}

export function validSessionId(id: string | undefined): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{6,80}$/.test(id);
}
