// azure-token: signed-in Charla user -> 10-minute Azure Speech token.
// Secrets: AZURE_SPEECH_KEY, AZURE_SPEECH_REGION
import { cors, json, requireCharlaUser } from '../_shared/auth.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const denied = await requireCharlaUser(req);
  if (denied) return denied;

  const key = Deno.env.get('AZURE_SPEECH_KEY');
  const region = Deno.env.get('AZURE_SPEECH_REGION');
  if (!key || !region) return json({ error: 'Azure secrets not set' }, 500);

  const res = await fetch(`https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
    method: 'POST',
    headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Length': '0' },
  });
  if (!res.ok) return json({ error: `Azure token request failed (${res.status})` }, 502);
  return json({ token: await res.text(), region });
});
