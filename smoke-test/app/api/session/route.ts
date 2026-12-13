import {
  CONFIGS,
  checkPasscode,
  createRunwaySession,
  env,
  errorResponse,
  getSignedUrl,
  HttpError,
  isConfigName,
  runwayBaseUrl,
  sessionMaxSeconds,
} from '@/lib/server';

export const dynamic = 'force-dynamic';

/**
 * Start a session: mint an ElevenLabs signed URL for the chosen agent, create
 * the Runway session with it. Returns at once; the client polls
 * GET /api/session/:id until READY (keeps each function call short).
 */
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { passcode?: string; config?: string };
    checkPasscode(body.passcode);
    if (!isConfigName(body.config)) throw new HttpError(400, 'config must be haiku or opus');
    const agentId = env(CONFIGS[body.config]);
    env('RUNWAY_AVATAR_ID');

    const t0 = Date.now();
    const signedUrl = await getSignedUrl(agentId);
    const t1 = Date.now();
    const { id, maxDurationApplied } = await createRunwaySession(signedUrl);
    const t2 = Date.now();

    console.info('[smoke] session created', { id, config: body.config, signedUrlMs: t1 - t0, createMs: t2 - t1 });
    return Response.json({
      sessionId: id,
      config: body.config,
      agentId,
      avatarId: env('RUNWAY_AVATAR_ID'),
      baseUrl: runwayBaseUrl(),
      maxSeconds: sessionMaxSeconds(),
      maxDurationApplied,
      server: { signedUrlMs: t1 - t0, runwayCreateMs: t2 - t1, startedAt: new Date(t0).toISOString() },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
