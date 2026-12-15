import type { Config } from '@netlify/functions';
import {
  checkPasscode,
  createRunwaySession,
  env,
  errorResponse,
  getAgentLlm,
  getSignedUrl,
  json,
  sessionMaxSeconds,
} from '../../lib/server.mts';

/**
 * POST /api/session: start a call. Mints an ElevenLabs signed URL and creates
 * the Runway session with it. Returns at once; the app then polls
 * GET /api/session/:id until it is READY.
 */
export default async (req: Request): Promise<Response> => {
  try {
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    checkPasscode(req);
    const agentId = env('ELEVENLABS_AGENT_ID');
    env('RUNWAY_AVATAR_ID');

    const t0 = Date.now();
    const [signedUrl, llm] = await Promise.all([getSignedUrl(agentId), getAgentLlm(agentId)]);
    const t1 = Date.now();
    const { id, maxDurationApplied } = await createRunwaySession(signedUrl);
    const t2 = Date.now();

    console.info('[alan] session created', { id, llm, signedUrlMs: t1 - t0, createMs: t2 - t1 });
    return json({
      sessionId: id,
      llm,
      maxSeconds: sessionMaxSeconds(),
      maxDurationApplied,
      server: { signedUrlMs: t1 - t0, runwayCreateMs: t2 - t1 },
    });
  } catch (err) {
    return errorResponse(err);
  }
};

export const config: Config = { path: '/api/session' };
