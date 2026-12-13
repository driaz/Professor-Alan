import {
  cancelRunwaySession,
  checkPasscode,
  errorResponse,
  getRunwaySession,
  HttpError,
  validSessionId,
} from '@/lib/server';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

async function idFrom(ctx: Ctx): Promise<string> {
  const { id } = await ctx.params;
  if (!validSessionId(id)) throw new HttpError(400, 'Bad session id');
  return id;
}

/** Poll: status, and the session key once READY. */
export async function GET(req: Request, ctx: Ctx) {
  try {
    checkPasscode(req.headers.get('x-passcode'));
    const id = await idFrom(ctx);
    const s = await getRunwaySession(id);
    return Response.json({
      status: s.status,
      sessionKey: s.status === 'READY' ? s.sessionKey : undefined,
      failure: s.failure,
      duration: s.duration,
    });
  } catch (err) {
    return errorResponse(err);
  }
}

async function cancel(id: string, why: string) {
  const r = await cancelRunwaySession(id);
  console.info('[smoke] cancel', { id, why, status: r.status });
  return Response.json({ cancelled: true, upstreamStatus: r.status });
}

/** End the session from the app (End button, onEnd, errors, timers). */
export async function DELETE(req: Request, ctx: Ctx) {
  try {
    checkPasscode(req.headers.get('x-passcode'));
    const id = await idFrom(ctx);
    const why = new URL(req.url).searchParams.get('why') ?? 'client';
    return await cancel(id, why);
  } catch (err) {
    return errorResponse(err);
  }
}

/** Same as DELETE, for navigator.sendBeacon on tab close (beacons can only POST). */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const body = (await req.json().catch(() => ({}))) as { passcode?: string; why?: string };
    checkPasscode(body.passcode);
    const id = await idFrom(ctx);
    return await cancel(id, body.why ?? 'beacon');
  } catch (err) {
    return errorResponse(err);
  }
}
