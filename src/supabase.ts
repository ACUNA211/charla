import { createClient } from '@supabase/supabase-js';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config';

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

export type Difficulty = 'easy' | 'normal' | 'challenge';

export interface Settings {
  voice_speed: number; // 0.7–1.5
  mute: boolean;
  difficulty: Difficulty;
}

export interface Profile {
  user_id: string;
  display_name: string;
  native_lang: string;
  target_lang: string;
  explain_lang: string;
  levels: Record<string, string>;
  settings: Settings;
}

export const DEFAULT_SETTINGS: Settings = { voice_speed: 1, mute: false, difficulty: 'normal' };

export async function loadProfile(userId: string): Promise<Profile | null> {
  const { data, error } = await supabase.from('charla_profiles').select('*').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return { ...data, settings: { ...DEFAULT_SETTINGS, ...(data.settings ?? {}) } } as Profile;
}

export async function saveProfile(p: Profile, isNew: boolean): Promise<void> {
  const row = {
    user_id: p.user_id,
    display_name: p.display_name,
    native_lang: p.native_lang,
    target_lang: p.target_lang,
    explain_lang: p.explain_lang,
    settings: p.settings,
    updated_at: new Date().toISOString(),
  };
  const { error } = isNew
    ? await supabase.from('charla_profiles').insert(row)
    : await supabase.from('charla_profiles').update(row).eq('user_id', p.user_id);
  if (error) throw error;
}

/** POST to one of our edge functions with the user's JWT. */
export async function callFunction(name: string, body: unknown): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return fetch(`${SUPABASE_URL}/functions/v1/${name}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_PUBLISHABLE_KEY,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
}
