import type { Config } from '@netlify/functions';
import { checkPasscode, errorResponse, json, sessionMaxSeconds } from '../../lib/server.mts';

const REQUIRED = ['ELEVENLABS_API_KEY', 'ELEVENLABS_AGENT_ID', 'RUNWAYML_API_SECRET', 'RUNWAY_AVATAR_ID'] as const;

/** GET /api/health: checks the deploy has every secret set. Never returns their values. */
export default async (req: Request): Promise<Response> => {
  try {
    checkPasscode(req);
    const missing = REQUIRED.filter((k) => !process.env[k]);
    return json({ ok: missing.length === 0, missing, maxSeconds: sessionMaxSeconds() }, missing.length ? 500 : 200);
  } catch (err) {
    return errorResponse(err);
  }
};

export const config: Config = { path: '/api/health' };
