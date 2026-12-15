// Route tests with a fake fetch: no network, no keys.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import start from '../netlify/functions/session.mts';
import byId from '../netlify/functions/session-id.mts';

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
let calls: Call[] = [];
let runwayStatus = 'NOT_READY';
let consumeCount = 0;

beforeEach(() => {
  calls = [];
  runwayStatus = 'NOT_READY';
  consumeCount = 0;
  Object.assign(process.env, {
    APP_PASSCODE: 'pw',
    ELEVENLABS_API_KEY: 'el-key',
    ELEVENLABS_AGENT_ID: 'agent_1',
    RUNWAYML_API_SECRET: 'rw-secret',
    RUNWAY_AVATAR_ID: 'avatar_1',
  });
  delete process.env.SESSION_MAX_SECONDS;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, headers: init.headers as Record<string, string>, body: init.body as string });
    const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes('get-signed-url')) return ok({ signed_url: 'wss://el/signed' });
    if (url.includes('/v1/convai/agents/')) return ok({ conversation_config: { agent: { prompt: { llm: 'claude-sonnet-5-5' } } } });
    if (url.endsWith('/v1/realtime_sessions') && method === 'POST') return ok({ id: 'sess_123456' });
    if (url.endsWith('/consume')) {
      consumeCount++;
      return consumeCount > 1 ? new Response('used', { status: 409 }) : ok({ url: 'wss://lk', token: 'jwt', roomName: 'r' });
    }
    if (url.includes('/v1/realtime_sessions/') && method === 'GET') return ok({ id: 'sess_123456', status: runwayStatus, sessionKey: runwayStatus === 'READY' ? 'key' : undefined });
    if (url.includes('/v1/realtime_sessions/') && method === 'DELETE') return new Response(null, { status: 204 });
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
});

const req = (path: string, method: string, passcode = 'pw') =>
  new Request(`https://x${path}`, { method, headers: { 'x-app-passcode': passcode } });
const ctx = (id: string) => ({ params: { id } }) as never;

test('wrong passcode is refused before any upstream call', async () => {
  const res = await start(req('/api/session', 'POST', 'nope'));
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0);
});

test('start creates a Runway session from an ElevenLabs signed URL', async () => {
  const res = await start(req('/api/session', 'POST'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sessionId, 'sess_123456');
  assert.equal(body.llm, 'claude-sonnet-5-5');
  assert.equal(body.maxSeconds, 300);
  const create = calls.find((c) => c.url.endsWith('/v1/realtime_sessions'))!;
  const sent = JSON.parse(create.body!);
  assert.deepEqual(sent.integration, { type: 'elevenlabs', signedUrl: 'wss://el/signed' });
  assert.deepEqual(sent.avatar, { type: 'custom', avatarId: 'avatar_1' });
  assert.equal(sent.maxDuration, 300);
  assert.equal(create.headers.Authorization, 'Bearer rw-secret');
});

test('SESSION_MAX_SECONDS is capped at Runway\'s 300', async () => {
  process.env.SESSION_MAX_SECONDS = '900';
  await start(req('/api/session', 'POST'));
  const create = calls.find((c) => c.url.endsWith('/v1/realtime_sessions'))!;
  assert.equal(JSON.parse(create.body!).maxDuration, 300);
});

test('poll returns status until READY, then LiveKit credentials once', async () => {
  let res = await byId(req('/api/session/sess_123456', 'GET'), ctx('sess_123456'));
  assert.deepEqual(await res.json(), { status: 'NOT_READY', failure: null });
  runwayStatus = 'READY';
  res = await byId(req('/api/session/sess_123456', 'GET'), ctx('sess_123456'));
  assert.deepEqual(await res.json(), { status: 'READY', livekit: { url: 'wss://lk', token: 'jwt', roomName: 'r' } });
  const consume = calls.find((c) => c.url.endsWith('/consume'))!;
  assert.equal(consume.headers.Authorization, 'Bearer key');
  res = await byId(req('/api/session/sess_123456', 'GET'), ctx('sess_123456'));
  assert.equal(res.status, 502);
});

test('delete cancels the Runway session', async () => {
  const res = await byId(req('/api/session/sess_123456?why=end_button', 'DELETE'), ctx('sess_123456'));
  assert.equal(res.status, 200);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/v1/realtime_sessions/sess_123456')));
});

test('bad session ids never reach Runway', async () => {
  const res = await byId(req('/api/session/..%2Fx', 'DELETE'), ctx('../x'));
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});
