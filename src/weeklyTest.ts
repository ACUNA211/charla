// Weekly test (issue #13): ~10 items from this week's sessions and mistakes,
// graded in ONE Groq call, saved to charla_tests. Missed mistakes go back into
// the review queue (due now, interval reset to 1 day: research §3 step 6).
// Nothing here assumes a language pair: everything comes from the profile.
import { shortLangName } from './lang';
import { llm, parseJson, type ChatMsg } from './llm';
import { supabase, type Profile } from './supabase';
import { maybeReestimateFromTests } from './levels';

export type ItemKind = 'fix' | 'vocab' | 'answer';

export interface TestItem {
  kind: ItemKind;
  /** Mistake category (grammar | vocabulary | native_word | pronunciation); absent for open questions. */
  category?: string;
  /** Skill the item tests (the mistake's skill; 'interaction' for open questions). Read by the level re-estimate. */
  skill: string;
  /** What the learner sees. */
  prompt: string;
  /** Hint shown under the prompt (e.g. the wrong word to avoid). */
  hint?: string;
  /** Expected answer; empty for open answer-out-loud questions. */
  expected: string;
  mistake_id?: string;
  answer?: string;
  ok?: boolean;
  note?: string;
  /** A new error found in an open answer; saved as a mistake, not stored in the test row. */
  fix?: { wrong: string; right: string };
}

export interface WeeklyScore {
  week_start: string; // YYYY-MM-DD (Monday)
  score: number; // 0-100
  created_at: string;
}

export interface SavedTest extends WeeklyScore {
  id: string;
  items: TestItem[];
}

const TOTAL = 10;
const MAX_FIX = 5;
const MAX_VOCAB = 3;

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Monday 00:00 (local) of the week containing `d`. Weeks run Monday–Sunday; the test is on Sunday. */
export function weekStartDate(d = new Date()): Date {
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
  return m;
}
export const weekStart = (d = new Date()) => ymd(weekStartDate(d));
export const isTestDay = (d = new Date()) => d.getDay() === 0;

/**
 * Weekly test score history for a user, oldest first. RLS lets viewers read it,
 * so the progress page and the 4-weekly level re-estimate can both use this.
 */
export async function weeklyScores(userId: string, limit = 26): Promise<WeeklyScore[]> {
  const { data, error } = await supabase
    .from('charla_tests')
    .select('week_start, score, created_at')
    .eq('user_id', userId)
    .order('week_start', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return ((data ?? []) as WeeklyScore[]).reverse();
}

export async function loadTest(userId: string, week = weekStart()): Promise<SavedTest | null> {
  const { data, error } = await supabase
    .from('charla_tests')
    .select('id, week_start, score, created_at, items')
    .eq('user_id', userId)
    .eq('week_start', week)
    .maybeSingle();
  if (error) throw error;
  return (data as SavedTest | null) ?? null;
}

// ---------------------------------------------------------------- building

interface MistakeRow {
  id: string;
  original: string;
  corrected: string;
  category: string;
  skill: string;
  explanation_native: string | null;
  explanation_target: string | null;
  turn_id: string | null;
}

const shuffle = <T>(a: T[]) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Build ~10 items. Returns [] when there was no practice this week. */
export async function buildTest(profile: Profile): Promise<TestItem[]> {
  const start = weekStartDate();
  const inAWeek = new Date(Date.now() + 7 * 864e5).toISOString();

  // Mistakes due in the next 7 days (research §3) or made this week; unresolved only.
  const { data: rows, error } = await supabase
    .from('charla_mistakes')
    .select('id, original, corrected, category, skill, explanation_native, explanation_target, turn_id, due_at, created_at')
    .eq('user_id', profile.user_id)
    .eq('resolved', false)
    .or(`due_at.lte.${inAWeek},created_at.gte.${start.toISOString()}`)
    .order('due_at', { ascending: true })
    .limit(60);
  if (error) throw error;
  const mistakes = (rows ?? []) as MistakeRow[];

  // Full sentences the mistakes came from, so "fix this sentence" has context.
  const turnIds = [...new Set(mistakes.map((m) => m.turn_id).filter(Boolean))] as string[];
  const turnText = new Map<string, string>();
  if (turnIds.length) {
    const { data } = await supabase.from('charla_turns').select('id, text').in('id', turnIds.slice(0, 50));
    for (const t of data ?? []) turnText.set(t.id, t.text);
  }
  const sentenceFor = (m: MistakeRow) => {
    const t = m.turn_id ? turnText.get(m.turn_id) : undefined;
    if (!t || !t.toLowerCase().includes(m.original.toLowerCase())) return null;
    // Narrow long turns to the sentence that holds the mistake.
    const sentence = t.split(/(?<=[.!?])\s+/).find((s) => s.toLowerCase().includes(m.original.toLowerCase())) ?? t;
    return sentence.split(/\s+/).length <= 30 ? sentence : null;
  };

  const seen = new Set<string>();
  const fresh = (m: MistakeRow) => {
    const k = m.original.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };

  const vocab: TestItem[] = mistakes
    .filter((m) => (m.category === 'vocabulary' || m.category === 'native_word') && fresh(m))
    .slice(0, MAX_VOCAB)
    .map((m) => {
      const s = sentenceFor(m);
      const blanked = s ? s.replace(new RegExp(escapeRe(m.original), 'i'), '____') : '';
      const native = m.category === 'native_word';
      const target = shortLangName(profile.target_lang);
      if (!blanked || blanked === s) {
        return {
          kind: 'vocab',
          category: m.category,
          skill: m.skill,
          prompt: native ? `“${m.original}” in ${target}?` : `A better word than “${m.original}”?`,
          expected: m.corrected,
          mistake_id: m.id,
        };
      }
      return {
        kind: 'vocab',
        category: m.category,
        skill: m.skill,
        prompt: blanked,
        hint: native ? `In ${target}: “${m.original}”` : `Not “${m.original}”`,
        expected: m.corrected,
        mistake_id: m.id,
      };
    });

  const fix: TestItem[] = mistakes
    .filter((m) => m.category === 'grammar' && fresh(m))
    .map((m) => ({ m, s: sentenceFor(m) }))
    .slice(0, MAX_FIX)
    .map(({ m, s }) => ({
      kind: 'fix',
      category: m.category,
      skill: m.skill,
      prompt: s ?? m.original,
      expected: s ? s.replace(new RegExp(escapeRe(m.original), 'i'), m.corrected) : m.corrected,
      mistake_id: m.id,
    }));

  // Answer-out-loud questions about this week's topics fill the rest.
  const { data: sessions } = await supabase
    .from('charla_sessions')
    .select('prompt_text, summary')
    .eq('user_id', profile.user_id)
    .gte('started_at', start.toISOString())
    .order('started_at', { ascending: false })
    .limit(6);
  const topics = (sessions ?? [])
    .map((s) => (s.summary || s.prompt_text || '').slice(0, 160))
    .filter(Boolean);
  if (!topics.length && !fix.length && !vocab.length) return [];

  const want = Math.max(2, TOTAL - fix.length - vocab.length);
  let questions: string[] = [];
  if (topics.length) {
    try {
      questions = await answerQuestions(profile, topics, want);
    } catch (e) {
      console.warn('questions failed', e);
    }
  }
  const answer: TestItem[] = questions.slice(0, want).map((q) => ({ kind: 'answer', skill: 'interaction', prompt: q, expected: '' }));

  return [...shuffle([...fix, ...vocab]), ...answer].slice(0, TOTAL);
}

async function answerQuestions(profile: Profile, topics: string[], n: number): Promise<string[]> {
  const target = shortLangName(profile.target_lang);
  const level = profile.levels?.speaking ?? profile.levels?.overall;
  const msgs: ChatMsg[] = [
    {
      role: 'system',
      content:
        `Write ${n} short open questions in ${target} that a learner${level ? ` (level ${level})` : ''} answers out loud in 2-3 sentences, ` +
        `about the topics below. Max 15 words each. JSON only: {"q":["..."]}`,
    },
    { role: 'user', content: topics.map((t) => `- ${t}`).join('\n') },
  ];
  const parsed = parseJson<{ q?: unknown }>(await llm('chat', msgs, true));
  return (Array.isArray(parsed?.q) ? parsed!.q : []).filter((q): q is string => typeof q === 'string' && !!q.trim()).map((q) => q.trim());
}

// ---------------------------------------------------------------- grading

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}\s']/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Grade every item: exact matches locally, the rest in ONE Groq call. Mutates and returns items. */
export async function gradeTest(profile: Profile, items: TestItem[]): Promise<TestItem[]> {
  const pending: number[] = [];
  items.forEach((it, i) => {
    const a = norm(it.answer ?? '');
    if (!a) {
      it.ok = false;
      it.note = it.expected ? `Answer: ${it.expected}` : 'No answer.';
    } else if (it.expected && (a === norm(it.expected) || (it.kind === 'vocab' && a.includes(norm(it.expected))))) {
      it.ok = true;
    } else pending.push(i);
  });
  if (!pending.length) return items;

  const target = shortLangName(profile.target_lang);
  const explain = shortLangName(profile.explain_lang);
  const lines = pending.map((i, n) => {
    const it = items[i];
    const task =
      it.kind === 'fix' ? `Fix: "${it.prompt}" expected "${it.expected}"` :
      it.kind === 'vocab' ? `Word for blank in "${it.prompt}" expected "${it.expected}"` :
      `Question: "${it.prompt}"`;
    return `${n}. ${task} | Learner: "${it.answer}"`;
  });
  const msgs: ChatMsg[] = [
    {
      role: 'system',
      content: [
        `Grade a ${target} learner's spoken test answers (speech-to-text: ignore punctuation, case, filler).`,
        'Fix/word items: ok if the error is fixed; other wording is fine if correct.',
        'Question items: ok if it answers understandably with no serious error.',
        `note: max 12 words in ${explain}; if not ok, include the correct form.`,
        'For a not-ok question item also give wrong (exact learner words) and right.',
        'JSON only: {"r":[{"i":0,"ok":true,"note":"","wrong":"","right":""}]}',
      ].join('\n'),
    },
    { role: 'user', content: lines.join('\n') },
  ];

  let results: { i?: number; ok?: boolean; note?: string; wrong?: string; right?: string }[] = [];
  try {
    results = parseJson<{ r?: typeof results }>(await llm('correct', msgs, true))?.r ?? [];
  } catch (e) {
    console.warn('grading failed', e);
  }
  pending.forEach((itemIdx, n) => {
    const r = results.find((x) => x?.i === n);
    const it = items[itemIdx];
    if (!r || typeof r.ok !== 'boolean') {
      // Could not grade: fall back to a strict comparison (open questions count as answered).
      it.ok = it.kind === 'answer';
      it.note = it.expected && !it.ok ? `Answer: ${it.expected}` : '';
      return;
    }
    it.ok = r.ok;
    it.note = String(r.note ?? '').slice(0, 160);
    if (!r.ok && it.kind === 'answer' && r.wrong && r.right && r.wrong.trim() !== r.right.trim()) {
      it.fix = { wrong: r.wrong.trim(), right: r.right.trim() };
    }
  });
  return items;
}

// ---------------------------------------------------------------- saving

/**
 * Save the score and send misses back to the weak areas:
 * existing mistakes are due now with interval 1 day and unresolved;
 * open-question errors become new mistakes, due now.
 */
export async function saveTest(profile: Profile, items: TestItem[]): Promise<number> {
  const score = items.length ? Math.round((100 * items.filter((i) => i.ok).length) / items.length) : 0;
  const now = new Date().toISOString();

  const missedIds = items.filter((i) => !i.ok && i.mistake_id).map((i) => i.mistake_id!);
  if (missedIds.length) {
    const { error } = await supabase
      .from('charla_mistakes')
      .update({ due_at: now, interval_days: 1, resolved: false })
      .in('id', missedIds);
    if (error) console.warn('could not reschedule misses', error);
  }

  const explainsNative = profile.explain_lang === profile.native_lang;
  const newRows = items
    .filter((it) => it.fix)
    .map((it) => ({
      original: it.fix!.wrong,
      corrected: it.fix!.right,
      category: 'grammar',
      skill: 'interaction',
      explanation_native: explainsNative ? it.note || null : null,
      explanation_target: explainsNative ? null : it.note || null,
      due_at: now,
    }));
  if (newRows.length) {
    const { error } = await supabase.from('charla_mistakes').insert(newRows);
    if (error) console.warn('could not save new mistakes', error);
  }

  // `correct` duplicates `ok` under the name the level re-estimate (#5) reads.
  const stored = items.map(({ kind, category, skill, prompt, hint, expected, mistake_id, answer, ok, note }) => ({
    kind, category, skill, prompt, hint, expected, mistake_id, answer, ok: !!ok, correct: !!ok, note,
  }));
  const { error } = await supabase
    .from('charla_tests')
    .upsert({ user_id: profile.user_id, week_start: weekStart(), items: stored, score }, { onConflict: 'user_id,week_start' });
  if (error) throw error;
  void maybeReestimateFromTests(profile).catch(() => undefined);
  return score;
}
