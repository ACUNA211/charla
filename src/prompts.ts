// Prompts library API (issue #4). A prompt is an instruction to the tutor;
// topics and scenarios are one thing. Bodies are written as instructions in
// English so the tutor can follow them in whatever target language the profile
// sets. Role-play mode and the session planner build on this module.
import { supabase } from './supabase';

export type Mode =
  | 'conversation'
  | 'role_play'
  | 'tell_me_about'
  | 'listen_answer'
  | 'explain_it'
  | 'repeat_after_me'
  | 'fix_it';

export const MODES: Record<Mode, string> = {
  conversation: 'Conversation',
  role_play: 'Role-play',
  tell_me_about: 'Tell me about',
  listen_answer: 'Listen & answer',
  explain_it: 'Explain it',
  repeat_after_me: 'Repeat after me',
  fix_it: 'Fix-it drill',
};

export interface Prompt {
  id: string;
  user_id: string;
  title: string;
  body: string;
  mode: Mode;
  tags: string[];
  favorite: boolean;
  seed: string | null;
  created_at: string;
}

export type PromptInput = Pick<Prompt, 'title' | 'body' | 'mode' | 'tags'> & { favorite?: boolean };

type Starter = PromptInput & { seed: string };

/** ~15 starters for new profiles: special-ed / school-psychology work plus everyday life. */
export const STARTERS: Starter[] = [
  {
    seed: 'iep-worried-parent',
    title: 'IEP meeting with a worried parent',
    body: 'You are the mother of a 7-year-old with autism at an IEP meeting. You are worried about speech therapy hours. I am the school psychologist.',
    mode: 'role_play',
    tags: ['work', 'special-ed'],
    favorite: true,
  },
  {
    seed: 'parent-phone-call',
    title: 'Phone call with a parent',
    body: 'You are a parent calling me, the school psychologist, because your son came home upset after a hard day. Interrupt sometimes and ask direct questions.',
    mode: 'role_play',
    tags: ['work', 'special-ed'],
  },
  {
    seed: 'explain-assessment',
    title: 'Explaining an assessment result',
    body: 'You are a parent hearing your daughter\'s evaluation results. Her scores are below average in reading. Ask me what standard scores and percentiles mean and what happens next.',
    mode: 'role_play',
    tags: ['work', 'assessment'],
  },
  {
    seed: 'team-meeting',
    title: 'Team meeting about a student',
    body: 'You are a special-education teacher in a team meeting. We are planning a behavior intervention plan for a student with ADHD. Ask for my opinion and push back politely.',
    mode: 'role_play',
    tags: ['work', 'special-ed'],
  },
  {
    seed: 'calming-student',
    title: 'Calming an upset student',
    body: 'You are a 10-year-old student who is angry and refuses to go back to class. I am the school psychologist trying to calm you down. Answer in short, emotional sentences.',
    mode: 'role_play',
    tags: ['work', 'de-escalation'],
  },
  {
    seed: 'job-interview',
    title: 'Job interview: school psychologist',
    body: 'You are interviewing me for a school psychologist job. Ask about my experience, a difficult case, and how I work with families.',
    mode: 'role_play',
    tags: ['work', 'interview'],
    favorite: true,
  },
  {
    seed: 'colleague-chat',
    title: 'Chat with a colleague',
    body: 'You are a colleague at school. Ask me about my week and my students.',
    mode: 'conversation',
    tags: ['work', 'small talk'],
  },
  {
    seed: 'explain-accommodations',
    title: 'Accommodation vs modification',
    body: 'Ask me to explain the difference between an accommodation and a modification, with examples. Ask follow-ups as a curious new teacher.',
    mode: 'tell_me_about',
    tags: ['work', 'special-ed'],
  },
  {
    seed: 'my-work',
    title: 'Tell me about your work',
    body: 'Ask me to describe a typical day in my job, then ask follow-up questions about the hardest and best parts.',
    mode: 'tell_me_about',
    tags: ['work'],
  },
  {
    seed: 'doctor',
    title: 'At the doctor',
    body: 'You are a doctor. I have had headaches for a week. Ask about my symptoms and give simple advice.',
    mode: 'role_play',
    tags: ['everyday', 'health'],
  },
  {
    seed: 'bank',
    title: 'At the bank',
    body: 'You are a bank employee. I want to open an account and ask about fees. Ask for the details you need.',
    mode: 'role_play',
    tags: ['everyday'],
  },
  {
    seed: 'small-talk',
    title: 'Small talk with a neighbour',
    body: 'You are my friendly neighbour. Make small talk about the weather, the neighbourhood and our families.',
    mode: 'conversation',
    tags: ['everyday', 'small talk'],
  },
  {
    seed: 'ordering-food',
    title: 'Ordering food',
    body: 'You are a waiter at a busy restaurant. Take my order, suggest a special, and handle a small problem with my dish.',
    mode: 'role_play',
    tags: ['everyday', 'food'],
  },
  {
    seed: 'weekend-plans',
    title: 'Weekend plans',
    body: 'Chat with me about my weekend plans and what I did last weekend.',
    mode: 'conversation',
    tags: ['everyday'],
  },
  {
    seed: 'news-opinion',
    title: 'Something in the news',
    body: 'Ask me about something I read or heard recently. Ask for my opinion and my reasons.',
    mode: 'conversation',
    tags: ['everyday', 'opinion'],
  },
];

const COLS = 'id,user_id,title,body,mode,tags,favorite,seed,created_at';

/** Trimmed, lower-case, unique, non-empty. */
export function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
}

function clean(input: PromptInput) {
  return {
    title: input.title.trim(),
    body: input.body.trim(),
    mode: input.mode,
    tags: normalizeTags(input.tags),
    ...(input.favorite !== undefined ? { favorite: input.favorite } : {}),
  };
}

/** A user's prompts, favourites first, then oldest first (starters stay in a stable order). */
export async function listPrompts(userId: string): Promise<Prompt[]> {
  const { data, error } = await supabase
    .from('charla_prompts')
    .select(COLS)
    .eq('user_id', userId)
    .order('favorite', { ascending: false })
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as Prompt[];
}

export async function getPrompt(id: string): Promise<Prompt | null> {
  const { data, error } = await supabase.from('charla_prompts').select(COLS).eq('id', id).maybeSingle();
  if (error) throw error;
  return (data as Prompt) ?? null;
}

/** Insert the starters (skipping any already there). Safe to call twice at once. */
export async function seedPrompts(userId: string): Promise<void> {
  // Stagger created_at so the starters keep their listed order.
  const t0 = Date.now();
  const rows = STARTERS.map((s, i) => ({
    ...clean(s),
    favorite: !!s.favorite,
    seed: s.seed,
    user_id: userId,
    created_at: new Date(t0 + i).toISOString(),
  }));
  const { error } = await supabase
    .from('charla_prompts')
    .upsert(rows, { onConflict: 'user_id,seed', ignoreDuplicates: true });
  if (error) throw error;
}

/**
 * The user's prompts; seeds the starters first when the library is empty
 * (a new profile, or one where every prompt was deleted).
 */
export async function loadPrompts(userId: string): Promise<Prompt[]> {
  const list = await listPrompts(userId);
  if (list.length) return list;
  await seedPrompts(userId);
  return listPrompts(userId);
}

export async function addPrompt(userId: string, input: PromptInput): Promise<Prompt> {
  const { data, error } = await supabase
    .from('charla_prompts')
    .insert({ ...clean(input), user_id: userId })
    .select(COLS)
    .single();
  if (error) throw error;
  return data as Prompt;
}

export async function updatePrompt(id: string, patch: Partial<PromptInput>): Promise<void> {
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.title !== undefined) row.title = patch.title.trim();
  if (patch.body !== undefined) row.body = patch.body.trim();
  if (patch.mode !== undefined) row.mode = patch.mode;
  if (patch.tags !== undefined) row.tags = normalizeTags(patch.tags);
  if (patch.favorite !== undefined) row.favorite = patch.favorite;
  const { error } = await supabase.from('charla_prompts').update(row).eq('id', id);
  if (error) throw error;
}

export async function deletePrompt(id: string): Promise<void> {
  const { error } = await supabase.from('charla_prompts').delete().eq('id', id);
  if (error) throw error;
}

export const setFavorite = (id: string, favorite: boolean) => updatePrompt(id, { favorite });
