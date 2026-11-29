// CEFR level estimates stored in charla_profiles.levels, and the helpers other
// features use: is a check needed, which difficulty to suggest, and the 4-weekly
// re-estimate from weekly test results (docs/research/language-learning.md §6, §8).
import { supabase, type Difficulty, type Profile } from './supabase';

export const CEFR = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const;
export type Cefr = (typeof CEFR)[number];

/** Skills rated by the level check (SPEC "Level check"). */
export const SKILLS = ['accuracy', 'fluency', 'vocabulary', 'pronunciation', 'listening'] as const;
export type Skill = (typeof SKILLS)[number];

export const SKILL_LABEL: Record<Skill, string> = {
  accuracy: 'Speaking accuracy',
  fluency: 'Fluency',
  vocabulary: 'Vocabulary range',
  pronunciation: 'Pronunciation',
  listening: 'Listening',
};

/**
 * Shape of charla_profiles.levels. `speaking` (lowest of accuracy, fluency,
 * vocabulary) is what the tutor prompt reads; `overall` is the median skill.
 */
export type Levels = Partial<Record<Skill | 'speaking' | 'overall', Cefr>> & {
  checked_at?: string; // YYYY-MM-DD of the last level check or re-estimate
  source?: 'check' | 'tests';
  note?: string;
};

/** Re-estimate this often (SPEC: every 4 weeks). */
export const REESTIMATE_DAYS = 28;

const idx = (l?: string) => CEFR.indexOf(String(l ?? '').toUpperCase().slice(0, 2) as Cefr);

export function asCefr(l: unknown): Cefr | undefined {
  const i = idx(String(l ?? ''));
  return i >= 0 ? CEFR[i] : undefined;
}

export function shiftLevel(l: Cefr, by: number): Cefr {
  return CEFR[Math.min(CEFR.length - 1, Math.max(0, idx(l) + by))];
}

export function getLevels(profile: Profile): Levels {
  return (profile.levels ?? {}) as Levels;
}

/** True when no skill has a level yet: offer the level check. */
export function levelsEmpty(profile: Profile): boolean {
  const l = getLevels(profile);
  return !SKILLS.some((s) => asCefr(l[s]));
}

/** Fill in the derived `speaking` and `overall` levels. */
export function withDerived(l: Levels): Levels {
  const speak = (['accuracy', 'fluency', 'vocabulary'] as Skill[]).map((s) => asCefr(l[s])).filter(Boolean) as Cefr[];
  const all = SKILLS.map((s) => asCefr(l[s])).filter(Boolean) as Cefr[];
  const sorted = all.map(idx).sort((a, b) => a - b);
  return {
    ...l,
    speaking: speak.length ? CEFR[Math.min(...speak.map(idx))] : undefined,
    // lower median: when in doubt, the lower level (research §6)
    overall: sorted.length ? CEFR[sorted[Math.floor((sorted.length - 1) / 2)]] : undefined,
  };
}

/**
 * Suggest a session difficulty from the levels (design default):
 * A1–A2 → easy, B1–B2 → normal, C1–C2 → challenge; one step easier when a
 * speaking skill lags the overall level by two or more.
 */
export function suggestDifficulty(levels: Levels): Difficulty {
  const l = withDerived(levels);
  if (!l.overall) return 'normal';
  const order: Difficulty[] = ['easy', 'normal', 'challenge'];
  let d = idx(l.overall) <= 1 ? 0 : idx(l.overall) <= 3 ? 1 : 2;
  if (l.speaking && idx(l.overall) - idx(l.speaking) >= 2) d = Math.max(0, d - 1);
  return order[d];
}

export function daysSince(date?: string): number {
  if (!date) return Infinity;
  const t = Date.parse(date);
  return Number.isNaN(t) ? Infinity : (Date.now() - t) / 86_400_000;
}

export const today = () => new Date().toISOString().slice(0, 10);

/** Map an Azure 0–100 pronunciation score to CEFR phonological control (design default, not calibrated). */
export function pronLevel(score: number): Cefr {
  if (score < 50) return 'A1';
  if (score < 62) return 'A2';
  if (score < 72) return 'B1';
  if (score < 82) return 'B2';
  if (score < 92) return 'C1';
  return 'C2';
}

/** Save levels (with derived fields) to the profile row and the in-memory profile. */
export async function saveLevels(profile: Profile, levels: Levels): Promise<Levels> {
  const full = withDerived(levels);
  const clean = Object.fromEntries(Object.entries(full).filter(([, v]) => v !== undefined && v !== '')) as Record<string, string>;
  const { error } = await supabase
    .from('charla_profiles')
    .update({ levels: clean, updated_at: new Date().toISOString() })
    .eq('user_id', profile.user_id);
  if (error) throw error;
  profile.levels = clean;
  return full;
}

// ---------------------------------------------------------------- re-estimate from weekly tests

/** What the re-estimate needs from a weekly test. Matches charla_tests (score, items jsonb). */
export interface TestResult {
  week_start?: string;
  /** 0–100 (0–1 is also accepted). */
  score: number | null;
  /** Optional per-item results; `skill` or `category` maps an item to a skill. */
  items?: { skill?: string; category?: string; correct?: boolean }[] | null;
}

const CATEGORY_SKILL: Record<string, Skill> = {
  grammar: 'accuracy',
  vocabulary: 'vocabulary',
  native_word: 'vocabulary',
  pronunciation: 'pronunciation',
  listening: 'listening',
  fluency: 'fluency',
};

const pct = (n: number) => (n <= 1 ? n * 100 : n);

/**
 * Pure re-estimate (design default, kept simple): over the given tests, a skill
 * scoring ≥85% moves up one level, <50% moves down one, otherwise stays. Skills
 * with per-item results use their own rate; the rest use the average test score.
 * Pronunciation only moves on its own items (Azure measures it directly).
 */
export function reestimate(levels: Levels, tests: TestResult[]): Levels {
  const scores = tests.map((t) => t.score).filter((s): s is number => typeof s === 'number');
  if (!scores.length) return levels;
  const avg = scores.reduce((a, b) => a + pct(b), 0) / scores.length;

  const per = new Map<Skill, { right: number; n: number }>();
  for (const t of tests) {
    for (const it of t.items ?? []) {
      if (typeof it?.correct !== 'boolean') continue;
      const s = (SKILLS as readonly string[]).includes(it.skill ?? '') ? (it.skill as Skill) : CATEGORY_SKILL[it.category ?? it.skill ?? ''];
      if (!s) continue;
      const r = per.get(s) ?? { right: 0, n: 0 };
      r.n++;
      if (it.correct) r.right++;
      per.set(s, r);
    }
  }

  const next: Levels = { ...levels };
  for (const s of SKILLS) {
    const cur = asCefr(levels[s]);
    if (!cur) continue;
    const own = per.get(s);
    const rate = own && own.n >= 3 ? (own.right / own.n) * 100 : s === 'pronunciation' ? null : avg;
    if (rate === null) continue;
    next[s] = rate >= 85 ? shiftLevel(cur, 1) : rate < 50 ? shiftLevel(cur, -1) : cur;
  }
  return withDerived({ ...next, checked_at: today(), source: 'tests' });
}

/**
 * Call after a weekly test is saved (or on app start). If the levels are at
 * least 4 weeks old, re-estimate them from the weekly tests taken since and
 * save. Returns the new levels, or null when nothing changed or no data yet.
 */
export async function maybeReestimateFromTests(profile: Profile): Promise<Levels | null> {
  const levels = getLevels(profile);
  if (levelsEmpty(profile) || daysSince(levels.checked_at) < REESTIMATE_DAYS) return null;
  let q = supabase.from('charla_tests').select('week_start, score, items').eq('user_id', profile.user_id);
  if (levels.checked_at) q = q.gte('week_start', levels.checked_at);
  const { data, error } = await q.order('week_start', { ascending: false }).limit(4);
  if (error || !data?.length) return null; // table not there yet, or no tests since the last estimate
  return saveLevels(profile, reestimate(levels, data as TestResult[]));
}
