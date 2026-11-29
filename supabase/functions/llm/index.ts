// llm: signed-in Charla user -> Groq chat completion.
// The client sends a `purpose`, never a model name; each purpose maps to one
// whitelisted model. Conversation and correction use different models because
// Groq's free limits are per model.
// Secrets: GROQ_API_KEY. Optional: GROQ_CHAT_MODEL, GROQ_CORRECT_MODEL.
import { cors, json, requireCharlaUser } from '../_shared/auth.ts';

const MODELS: Record<string, string> = {
  chat: Deno.env.get('GROQ_CHAT_MODEL') ?? 'llama-3.3-70b-versatile',
  correct: Deno.env.get('GROQ_CORRECT_MODEL') ?? 'openai/gpt-oss-120b',
};
const MAX_TOKENS: Record<string, number> = { chat: 200, correct: 1000 };
const MAX_MESSAGES = 24;
const MAX_CHARS = 12000;

type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const denied = await requireCharlaUser(req);
  if (denied) return denied;

  const key = Deno.env.get('GROQ_API_KEY');
  if (!key) return json({ error: 'GROQ_API_KEY not set' }, 500);

  let body: { purpose?: string; messages?: Msg[]; json?: boolean };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'bad JSON' }, 400);
  }
  const purpose = body.purpose ?? '';
  const model = MODELS[purpose];
  if (!model) return json({ error: 'unknown purpose' }, 400);

  const messages = (body.messages ?? []).filter(
    (m) => ['system', 'user', 'assistant'].includes(m?.role) && typeof m?.content === 'string',
  );
  const size = messages.reduce((n, m) => n + m.content.length, 0);
  if (!messages.length || messages.length > MAX_MESSAGES || size > MAX_CHARS) {
    return json({ error: 'messages missing or too long' }, 400);
  }

  const groq = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      temperature: purpose === 'chat' ? 0.7 : 0.2,
      max_completion_tokens: MAX_TOKENS[purpose],
      ...(body.json ? { response_format: { type: 'json_object' } } : {}),
      // reasoning models spend completion tokens on thinking; keep it small
      ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
    }),
  });

  // Pass rate limits through untouched so the client can wait and retry.
  if (groq.status === 429) {
    const retry = groq.headers.get('retry-after') ?? '10';
    return json({ error: 'rate_limited', retry_after: Number(retry) || 10 }, 429, { 'retry-after': retry });
  }
  if (!groq.ok) return json({ error: `Groq error ${groq.status}`, detail: (await groq.text()).slice(0, 500) }, 502);

  const data = await groq.json();
  return json({ content: data.choices?.[0]?.message?.content ?? '', model });
});
