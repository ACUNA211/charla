// Listen & answer: prompts and parsing. The tutor writes a short listening
// text with comprehension questions; each spoken answer is checked for meaning
// (did she understand?) and, briefly, for language. Prompts stay short for
// Groq's free limits. Languages come from the profile, never hardcoded.
import { shortLangName } from './lang';
import type { ChatMsg } from './llm';
import type { Difficulty, Profile } from './supabase';
import { cleanCorrection, DIFFICULTY, type Correction } from './tutor';

export interface Question {
  q: string;
  answer: string;
  /** Exact words in the text that hold the answer (highlighted on reveal). */
  key: string;
}

export interface Listening {
  title: string;
  text: string;
  questions: Question[];
}

export type Verdict = 'right' | 'partial' | 'wrong';

export interface AnswerCheck {
  verdict: Verdict;
  missed: string;
  correction: Correction;
}

/** Topics for the listening text: work situations and everyday life. */
export const LISTEN_TOPICS = [
  'A school psychologist meets a worried parent about their child’s evaluation.',
  'A special-education teacher describes a hard morning with a student and what calmed him.',
  'A team meeting plans support for a new student with ADHD.',
  'A parent calls the school to change an appointment.',
  'A patient visits the doctor with a problem that started last week.',
  'Two friends plan a weekend trip and change plans because of the weather.',
  'Someone orders food at a busy restaurant and there is a mix-up.',
];

/** Text length (words) and question count by CEFR level and difficulty. */
export function sizeFor(level: string | undefined, difficulty: Difficulty): { words: number; questions: number } {
  const base = !level ? 90 : /^A1/i.test(level) ? 50 : /^A2/i.test(level) ? 70 : /^B1/i.test(level) ? 90 : /^B2/i.test(level) ? 120 : 150;
  const factor = difficulty === 'easy' ? 0.75 : difficulty === 'challenge' ? 1.3 : 1;
  return { words: Math.round((base * factor) / 10) * 10, questions: difficulty === 'easy' ? 3 : difficulty === 'challenge' ? 5 : 4 };
}

export function listeningLevel(profile: Profile): string | undefined {
  return profile.levels?.listening ?? profile.levels?.overall;
}

export function storyMessages(profile: Profile, difficulty: Difficulty, topic: string): ChatMsg[] {
  const target = shortLangName(profile.target_lang);
  const native = shortLangName(profile.native_lang);
  const level = listeningLevel(profile);
  const { words, questions } = sizeFor(level, difficulty);
  const vocab =
    difficulty === 'easy'
      ? 'simple, high-frequency words, short sentences'
      : difficulty === 'challenge'
        ? 'richer, topic-specific words, some longer sentences'
        : 'everyday words';
  const system = [
    `Write a ${target} listening text for a ${native} speaker${level ? ` (level ${level})` : ''}. Return JSON only:`,
    '{"title":"","text":"","questions":[{"q":"","answer":"","key":""}]}',
    `text: about ${words} words, spoken style, ${vocab}. A short story or work situation with names, times, numbers and reasons.`,
    `questions: exactly ${questions}, in ${target}, short. Check key details, the last one a simple inference. answer: brief. key: the exact words from text that hold the answer.`,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: `Topic: ${topic}` },
  ];
}

/** Validate the model's listening JSON; null if unusable. */
export function cleanListening(raw: Partial<Listening> | null, max: number): Listening | null {
  const text = typeof raw?.text === 'string' ? raw.text.trim() : '';
  const questions = (Array.isArray(raw?.questions) ? raw!.questions : [])
    .filter((q) => q && typeof q.q === 'string' && q.q.trim() && typeof q.answer === 'string')
    .map((q) => ({ q: q.q.trim(), answer: q.answer.trim(), key: typeof q.key === 'string' ? q.key.trim() : '' }))
    .slice(0, max);
  if (!text || !questions.length) return null;
  return { title: typeof raw?.title === 'string' ? raw.title.trim() : '', text, questions };
}

export function checkMessages(opts: {
  profile: Profile;
  difficulty: Difficulty;
  question: Question;
  learnerText: string;
  lowWords: { word: string; score: number }[];
}): ChatMsg[] {
  const target = shortLangName(opts.profile.target_lang);
  const native = shortLangName(opts.profile.native_lang);
  const explain = shortLangName(opts.profile.explain_lang);
  const max = Math.min(2, DIFFICULTY[opts.difficulty].maxCorrections);
  const system = [
    `A ${native} speaker answered a ${target} listening question aloud. Return JSON only:`,
    '{"verdict":"right|partial|wrong","missed":"","mistakes":[{"original":"exact words from the answer","corrected":"fixed words","category":"grammar|vocabulary|native_word|pronunciation","explanation":""}],"corrected":"","top":0}',
    'verdict: meaning only, compared with the expected answer; ignore grammar and speech-recognition noise.',
    `missed: if not right, what she missed or misheard, in ${explain}, max 15 words; else "".`,
    `mistakes: max ${max} language errors in her answer, explanation one short rule in ${explain}, max 15 words. pronunciation only for listed low words. corrected: her answer corrected. top: index of the most important mistake, -1 if none.`,
  ].join('\n');
  const low = opts.lowWords.length ? `\nLow pronunciation words: ${opts.lowWords.map((w) => `${w.word}(${w.score})`).join(', ')}` : '';
  return [
    { role: 'system', content: system },
    {
      role: 'user',
      content: `Question: ${opts.question.q}\nExpected: ${opts.question.answer}\nAnswer: ${opts.learnerText}${low}`,
    },
  ];
}

export function cleanCheck(raw: (Partial<Correction> & { verdict?: string; missed?: string }) | null, learnerText: string, max: number): AnswerCheck {
  const verdict: Verdict = raw?.verdict === 'right' || raw?.verdict === 'partial' ? raw.verdict : 'wrong';
  return {
    verdict,
    missed: verdict !== 'right' && typeof raw?.missed === 'string' ? raw.missed.trim() : '',
    correction: cleanCorrection({ ...raw, natural: '' }, learnerText, max),
  };
}

/** Split the text into plain and highlighted pieces at each question's key phrase. */
export function markKeys(text: string, keys: { key: string; verdict?: Verdict }[]): { text: string; verdict?: Verdict | 'none' }[] {
  const spans: { start: number; end: number; verdict: Verdict | 'none' }[] = [];
  const lower = text.toLowerCase();
  for (const k of keys) {
    const phrase = k.key.replace(/[.,;:!?]+$/, '');
    if (!phrase) continue;
    const i = lower.indexOf(phrase.toLowerCase());
    if (i >= 0 && !spans.some((s) => i < s.end && i + phrase.length > s.start)) {
      spans.push({ start: i, end: i + phrase.length, verdict: k.verdict ?? 'none' });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  const out: { text: string; verdict?: Verdict | 'none' }[] = [];
  let pos = 0;
  for (const s of spans) {
    if (s.start > pos) out.push({ text: text.slice(pos, s.start) });
    out.push({ text: text.slice(s.start, s.end), verdict: s.verdict });
    pos = s.end;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}
