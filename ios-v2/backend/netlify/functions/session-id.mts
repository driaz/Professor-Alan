import type { Config, Context } from '@netlify/functions';
import {
  cancelRunwaySession,
  checkPasscode,
  consumeRunwaySession,
  errorResponse,
  getRunwaySession,
  HttpError,
  json,
  validSessionId,
} from '../../lib/server.mts';

/**
 * GET    /api/session/:id  status; when READY, also the LiveKit url + token
 *                          (one time only, Runway allows a single consume).
 * DELETE /api/session/:id  end the session so Runway stops billing.
 */
export default async (req: Request, context: Context): Promise<Response> => {
  try {
    checkPasscode(req);
    const id = context.params.id;
    if (!validSessionId(id)) throw new HttpError(400, 'Bad session id');

    if (req.method === 'GET') {
      const s = await getRunwaySession(id);
      if (s.status !== 'READY') {
        return json({ status: s.status, failure: s.failure ?? null });
      }
      if (!s.sessionKey) throw new HttpError(502, 'Runway session is READY but has no sessionKey');
      const creds = await consumeRunwaySession(id, s.sessionKey);
      return json({ status: 'READY', livekit: creds });
    }

    if (req.method === 'DELETE') {
      const why = new URL(req.url).searchParams.get('why') ?? 'app';
      const r = await cancelRunwaySession(id);
      console.info('[alan] cancel', { id, why, status: r.status });
      return json({ cancelled: true, upstreamStatus: r.status });
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    return errorResponse(err);
  }
};

export const config: Config = { path: '/api/session/:id' };
