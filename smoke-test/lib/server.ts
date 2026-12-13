import { timingSafeEqual } from 'node:crypto';

export const RUNWAY_API_VERSION = '2024-11-06';
export const AVATAR_MODEL = 'gwm1_avatars';
const DEFAULT_RUNWAY_BASE_URL = 'https://api.dev.runwayml.com';
function elBase(): string {
  return process.env.ELEVENLABS_API_BASE_URL || 'https://api.elevenlabs.io';
}
function elSignedUrlEndpoint(): string {
  return `${elBase()}/v1/convai/conversation/get-signed-url`;
}

/**
 * The model A/B runs on one agent: the LLM is switched in the ElevenLabs
 * dashboard between batches of calls. Each call records the LLM the agent
 * has at start, so results are labelled by what actually ran.
 */
export async function getAgentLlm(agentId: string): Promise<string> {
  try {
    const res = await fetch(`${elBase()}/v1/convai/agents/${encodeURIComponent(agentId)}`, {
      headers: { 'xi-api-key': env('ELEVENLABS_API_KEY') },
      cache: 'no-store',
    });
    if (!res.ok) return 'unknown';
    const a = (await res.json()) as { conversation_config?: { agent?: { prompt?: { llm?: string } } } };
    return a.conversation_config?.agent?.prompt?.llm ?? 'unknown';
  } catch {
    return 'unknown';
  }
}


export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new HttpError(500, `${name} is not set`);
  return v;
}

export function runwayBaseUrl(): string {
  return process.env.RUNWAY_API_BASE_URL || DEFAULT_RUNWAY_BASE_URL;
}

export function sessionMaxSeconds(): number {
  const n = Number(process.env.SESSION_MAX_SECONDS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 300) : 240;
}

/** Every route checks the passcode so nobody else can start a session Runway bills for. */
export function checkPasscode(given: string | null | undefined): void {
  const expected = env('SMOKE_PASSCODE');
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new HttpError(401, 'Wrong passcode');
  }
}

export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return Response.json({ error: err.message }, { status: err.status });
  }
  const message = err instanceof Error ? err.message : 'Unexpected error';
  console.error('[smoke]', message);
  return Response.json({ error: message }, { status: 502 });
}

function runwayHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${env('RUNWAYML_API_SECRET')}`,
    'X-Runway-Version': RUNWAY_API_VERSION,
  };
}

/**
 * A signed URL for a private agent (agent auth on). It is minted per call and
 * handed straight to Runway; it never reaches the browser.
 */
export async function getSignedUrl(agentId: string): Promise<string> {
  const res = await fetch(`${elSignedUrlEndpoint()}?agent_id=${encodeURIComponent(agentId)}`, {
    headers: { 'xi-api-key': env('ELEVENLABS_API_KEY') },
    cache: 'no-store',
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw new HttpError(502, `ElevenLabs signed URL failed: ${res.status} ${body}`);
  }
  const { signed_url } = (await res.json()) as { signed_url?: string };
  if (!signed_url) throw new HttpError(502, 'ElevenLabs returned no signed_url');
  return signed_url;
}

export async function createRunwaySession(signedUrl: string): Promise<{ id: string; maxDurationApplied: boolean }> {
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
      cache: 'no-store',
    });

  // maxDuration caps billing server-side. If this API version rejects it with
  // the integration, fall back to Runway's own 5-minute cap.
  let res = await post({ ...base, maxDuration: sessionMaxSeconds() });
  let maxDurationApplied = true;
  if (res.status === 400) {
    const text = await res.text().catch(() => '');
    if (/maxDuration/i.test(text)) {
      console.warn('[smoke] Runway rejected maxDuration, retrying without it:', text.slice(0, 200));
      res = await post(base);
      maxDurationApplied = false;
    } else {
      throw new HttpError(502, `Runway session create failed: 400 ${text.slice(0, 300)}`);
    }
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw new HttpError(502, `Runway session create failed: ${res.status} ${body}`);
  }
  const { id } = (await res.json()) as { id: string };
  return { id, maxDurationApplied };
}

export interface RunwaySession {
  id: string;
  status: string;
  sessionKey?: string;
  [k: string]: unknown;
}

export async function getRunwaySession(id: string): Promise<RunwaySession> {
  const res = await fetch(`${runwayBaseUrl()}/v1/realtime_sessions/${encodeURIComponent(id)}`, {
    headers: runwayHeaders(),
    cache: 'no-store',
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw new HttpError(502, `Runway session read failed: ${res.status} ${body}`);
  }
  return (await res.json()) as RunwaySession;
}

/** Cancel a session. Safe to call more than once; an already-ended session is not an error. */
export async function cancelRunwaySession(id: string): Promise<{ status: number }> {
  const res = await fetch(`${runwayBaseUrl()}/v1/realtime_sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { ...runwayHeaders(), Accept: '*/*' },
    cache: 'no-store',
  });
  if (!res.ok && res.status !== 404 && res.status !== 409 && res.status !== 400) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    console.error('[smoke] cancel failed', id, res.status, body);
  }
  return { status: res.status };
}

export function validSessionId(id: string): boolean {
  return /^[A-Za-z0-9_-]{6,80}$/.test(id);
}
