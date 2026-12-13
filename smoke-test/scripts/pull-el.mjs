// Pull ElevenLabs conversations (transcript + per-turn latency metrics) for the
// test agents, and Runway session status/duration for each logged call.
// In the cloud session the API keys are added by the network proxy, so no key
// is needed here; locally set ELEVENLABS_API_KEY / RUNWAYML_API_SECRET.
// Usage: node scripts/pull-el.mjs <agent_id>... [--since 2026-12-13T00:00:00Z] [--logs file.json] > el.json
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const since = opt('--since');
const logsFile = opt('--logs');
const agents = args;

const EL = 'https://api.elevenlabs.io';
const RW = process.env.RUNWAY_API_BASE_URL || 'https://api.dev.runwayml.com';
const elHeaders = process.env.ELEVENLABS_API_KEY ? { 'xi-api-key': process.env.ELEVENLABS_API_KEY } : {};
const rwHeaders = {
  'X-Runway-Version': '2024-11-06',
  ...(process.env.RUNWAYML_API_SECRET ? { Authorization: `Bearer ${process.env.RUNWAYML_API_SECRET}` } : {}),
};

async function get(url, headers) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`${r.status} ${url}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

const out = { agents: {}, conversations: [], runway: [] };
for (const agent of agents) {
  try {
    const a = await get(`${EL}/v1/convai/agents/${agent}`, elHeaders);
    const cc = a.conversation_config ?? {};
    out.agents[agent] = {
      name: a.name,
      llm: cc.agent?.prompt?.llm,
      temperature: cc.agent?.prompt?.temperature,
      thinking: cc.agent?.prompt?.thinking_budget ?? cc.agent?.prompt?.reasoning_effort,
      voice: cc.tts?.voice_id,
      ttsModel: cc.tts?.model_id,
      inputFormat: cc.asr?.user_input_audio_format,
      outputFormat: cc.tts?.agent_output_audio_format,
      turn: cc.turn,
      auth: a.platform_settings?.auth,
      maxDuration: cc.conversation?.max_duration_seconds,
      prompt: cc.agent?.prompt?.prompt,
      firstMessage: cc.agent?.first_message,
    };
  } catch (e) {
    out.agents[agent] = { error: String(e) };
  }
  let cursor;
  do {
    const q = new URLSearchParams({ agent_id: agent, page_size: '100' });
    if (since) q.set('call_start_after_unix', String(Math.floor(Date.parse(since) / 1000)));
    if (cursor) q.set('cursor', cursor);
    const page = await get(`${EL}/v1/convai/conversations?${q}`, elHeaders);
    for (const c of page.conversations ?? []) {
      const d = await get(`${EL}/v1/convai/conversations/${c.conversation_id}`, elHeaders);
      out.conversations.push({
        agent,
        id: c.conversation_id,
        start: d.metadata?.start_time_unix_secs,
        durationS: d.metadata?.call_duration_secs,
        termination: d.metadata?.termination_reason,
        status: d.status,
        cost: d.metadata?.cost,
        charging: d.metadata?.charging,
        turns: (d.transcript ?? []).map((t) => ({
          role: t.role,
          text: t.message,
          at: t.time_in_call_secs,
          interrupted: t.interrupted,
          metrics: Object.fromEntries(
            Object.entries(t.conversation_turn_metrics?.metrics ?? {}).map(([k, v]) => [k, v?.elapsed_time ?? v]),
          ),
          llm: t.llm_usage ? Object.keys(t.llm_usage.model_usage ?? {}) : undefined,
        })),
      });
    }
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
}

if (logsFile) {
  const { readFileSync } = await import('node:fs');
  const calls = JSON.parse(readFileSync(logsFile, 'utf8')).calls ?? [];
  for (const c of calls) {
    if (!c.runwaySessionId) continue;
    try {
      const s = await get(`${RW}/v1/realtime_sessions/${c.runwaySessionId}`, rwHeaders);
      delete s.sessionKey;
      out.runway.push({ callId: c.id, ...s });
    } catch (e) {
      out.runway.push({ callId: c.id, error: String(e) });
    }
  }
}

console.log(JSON.stringify(out, null, 2));
