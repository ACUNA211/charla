// Shared by the Charla edge functions: CORS + "is this a signed-in Charla user?"

export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Expose-Headers': 'retry-after',
};

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', ...extra },
  });
}

/**
 * Checks the caller's Supabase JWT and that they have a charla_profiles row.
 * The project is shared with other apps, so a valid JWT alone is not enough:
 * only invited Charla users (who have a profile) may spend the Azure/Groq quota.
 * Returns an error Response, or null when the caller is allowed.
 */
export async function requireCharlaUser(req: Request): Promise<Response | null> {
  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return json({ error: 'missing token' }, 401);

  const url = Deno.env.get('SUPABASE_URL')!;
  const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
  const headers = { Authorization: auth, apikey: anon };

  const userRes = await fetch(`${url}/auth/v1/user`, { headers });
  if (!userRes.ok) return json({ error: 'invalid token' }, 401);
  const user = await userRes.json();

  // RLS lets a user read their own profile row.
  const profRes = await fetch(
    `${url}/rest/v1/charla_profiles?select=user_id&user_id=eq.${encodeURIComponent(user.id)}`,
    { headers },
  );
  const rows = profRes.ok ? await profRes.json() : [];
  if (!Array.isArray(rows) || rows.length === 0) return json({ error: 'not a Charla user' }, 403);
  return null;
}
