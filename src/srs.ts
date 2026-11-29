// Spaced repetition for charla_mistakes. Generic on purpose: the Fix-it drill,
// the session warm-up and the weekly test all pick items with dueMistakes()
// and write outcomes with recordResult().
//
// Schedule (docs/research/language-learning.md §3):
// - reviews at 1 → 3 → 7 → 14 → 30 → 60 days (`interval_days`)
// - right: move one step up the ladder; wrong: back to 1 day (times_seen kept and counted)
// - resolved: two correct in a row at the 30-day step or later. Because a miss
//   resets to 1 day, that is the same as a correct answer at the 60-day step
//   (right at 30 → 60, right at 60 → resolved), so no extra column is needed.
// - Fix-it warm-up: ≤5 due items, oldest due first. Weekly test: ~10 items due
//   within the next 7 days (dueMistakes({ limit: 10, withinDays: 7 })).
import { supabase } from './supabase';
import type { Category } from './tutor';

export const LADDER = [1, 3, 7, 14, 30, 60] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SrsState {
  due_at: string;
  interval_days: number;
  times_seen: number;
  times_right: number;
  resolved: boolean;
}

export interface ReviewItem extends SrsState {
  id: string;
  original: string;
  corrected: string;
  category: Category;
  skill: string;
  explanation_native: string | null;
  explanation_target: string | null;
  created_at: string;
  session_id: string | null;
  /** Full text of the learner turn the mistake came from, when known. */
  turn_text: string | null;
}

/** Ladder step index for an interval (the largest step ≤ interval). */
function stepOf(intervalDays: number): number {
  let i = 0;
  while (i + 1 < LADDER.length && LADDER[i + 1] <= intervalDays) i++;
  return i;
}

/** Pure: the next schedule after a review. */
export function schedule(state: SrsState, right: boolean, now = new Date()): SrsState {
  const times_seen = state.times_seen + 1;
  if (!right) {
    return {
      due_at: new Date(now.getTime() + LADDER[0] * DAY_MS).toISOString(),
      interval_days: LADDER[0],
      times_seen,
      times_right: state.times_right,
      resolved: false,
    };
  }
  const step = stepOf(state.interval_days);
  const resolved = LADDER[step] >= LADDER[LADDER.length - 1];
  const next = LADDER[Math.min(step + 1, LADDER.length - 1)];
  return {
    due_at: new Date(now.getTime() + next * DAY_MS).toISOString(),
    interval_days: next,
    times_seen,
    times_right: state.times_right + 1,
    resolved,
  };
}

const COLUMNS =
  'id,original,corrected,category,skill,explanation_native,explanation_target,due_at,interval_days,times_seen,times_right,resolved,created_at,session_id,turn:charla_turns(text)';

/**
 * Unresolved mistakes due by now (+ withinDays), oldest due first.
 * Defaults match the Fix-it warm-up: at most 5 items, due now.
 */
export async function dueMistakes(
  userId: string,
  opts: { limit?: number; withinDays?: number; now?: Date; excludeIds?: string[] } = {},
): Promise<ReviewItem[]> {
  const now = opts.now ?? new Date();
  const until = new Date(now.getTime() + (opts.withinDays ?? 0) * DAY_MS);
  let q = supabase
    .from('charla_mistakes')
    .select(COLUMNS)
    .eq('user_id', userId)
    .eq('resolved', false)
    .lte('due_at', until.toISOString())
    .order('due_at', { ascending: true })
    .limit(opts.limit ?? 5);
  if (opts.excludeIds?.length) q = q.not('id', 'in', `(${opts.excludeIds.join(',')})`);
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []).map((r: Record<string, unknown>) => {
    const turn = Array.isArray(r.turn) ? r.turn[0] : r.turn;
    const { turn: _t, ...rest } = r;
    return { ...(rest as unknown as ReviewItem), turn_text: (turn as { text?: string } | null)?.text ?? null };
  });
}

/** Number of unresolved mistakes due now (for badges and planners). */
export async function countDue(userId: string, now = new Date()): Promise<number> {
  const { count, error } = await supabase
    .from('charla_mistakes')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('resolved', false)
    .lte('due_at', now.toISOString());
  if (error) throw error;
  return count ?? 0;
}

/** Record one review outcome and save the new schedule. Returns it. */
export async function recordResult(item: SrsState & { id: string }, right: boolean, now = new Date()): Promise<SrsState> {
  const next = schedule(item, right, now);
  const { error } = await supabase.from('charla_mistakes').update(next).eq('id', item.id);
  if (error) throw error;
  return next;
}

// ---------------------------------------------------------------- text helpers

/**
 * The sentence the mistake appeared in, wrong and fixed. Mistakes store only
 * the wrong fragment; the turn text gives the surrounding sentence.
 */
export function mistakeSentences(item: Pick<ReviewItem, 'original' | 'corrected' | 'turn_text'>, locale: string): { wrong: string; right: string } {
  const fragment = { wrong: item.original, right: item.corrected };
  const text = item.turn_text?.trim();
  if (!text) return fragment;
  const lowerOrig = item.original.toLowerCase();
  let sentences: string[];
  try {
    const seg = new Intl.Segmenter(locale, { granularity: 'sentence' });
    sentences = [...seg.segment(text)].map((s) => s.segment.trim());
  } catch {
    sentences = text.split(/(?<=[.!?])\s+/);
  }
  const wrong = sentences.find((s) => s.toLowerCase().includes(lowerOrig));
  if (!wrong || wrong.split(/\s+/).length > 25) return fragment;
  const i = wrong.toLowerCase().indexOf(lowerOrig);
  const right = wrong.slice(0, i) + item.corrected + wrong.slice(i + item.original.length);
  return { wrong, right };
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

/** Word-level similarity 0–1 (1 − edit distance / longer length), ignoring case and punctuation. */
export function similarity(a: string, b: string): number {
  const x = norm(a);
  const y = norm(b);
  if (!x.length && !y.length) return 1;
  const d = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return 1 - d[y.length] / Math.max(x.length, y.length);
}
