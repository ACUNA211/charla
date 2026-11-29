// Prompt building for the tutor and the corrector. Prompts stay short because
// Groq's free tier has tight token limits. Language names come from the
// profile; nothing here assumes a particular pair of languages.
// Rules follow docs/research/language-learning.md §8.
import { RECENT_TURNS } from './config';
import { shortLangName } from './lang';
import type { ChatMsg } from './llm';
import type { Difficulty, Profile } from './supabase';

export interface Turn {
  id?: string;
  role: 'tutor' | 'learner';
  text: string;
}

/** Per-difficulty rules from docs/research/language-learning.md §8. */
export const DIFFICULTY: Record<Difficulty, { speed: number; maxCorrections: number; rule: (native: string) => string }> = {
  easy: {
    speed: 0.85,
    maxCorrections: 2,
    rule: (native) => `Use simple, high-frequency words; concrete questions. If the learner is stuck, give one key word in ${native}.`,
  },
  normal: { speed: 1, maxCorrections: 3, rule: () => 'Use everyday words at the learner\'s level; open why/how questions.' },
  challenge: {
    speed: 1.1,
    maxCorrections: 3,
    rule: () => 'Use slightly harder, topic-specific words; follow-ups asking for reasons, hypotheticals, precision.',
  },
};

/** Max words per tutor sentence by CEFR level (research §8). Unknown level → 15. */
function maxWords(level?: string): number {
  if (!level) return 15;
  if (/^A/i.test(level)) return 10;
  if (/^B1/i.test(level)) return 15;
  return 20;
}

export function tutorMessages(opts: {
  profile: Profile;
  difficulty: Difficulty;
  topic: string;
  rule?: string;
  summary: string;
  turns: Turn[];
  wrapUp: boolean;
}): ChatMsg[] {
  const target = shortLangName(opts.profile.target_lang);
  const native = shortLangName(opts.profile.native_lang);
  const level = opts.profile.levels?.speaking ?? opts.profile.levels?.overall;
  const system = [
    `You are a friendly ${target} conversation partner for a ${native} speaker${level ? ` (level ${level})` : ''}.`,
    `Scenario: ${opts.topic}`,
    opts.rule ?? '',
    `Speak only ${target}. Reply in at most 2 short sentences, then 1 open question. Max ${maxWords(level)} words per sentence.`,
    'Never correct mistakes; another system does that. You may naturally reuse the correct form.',
    'If the learner seems confused, rephrase more simply. If their meaning is unclear, ask "Do you mean...?". Let them talk most. Stay in role.',
    DIFFICULTY[opts.difficulty].rule(native),
    opts.summary ? `Earlier in this session: ${opts.summary}` : '',
    opts.wrapUp ? 'Time is up: close warmly in 1-2 sentences, with no question.' : '',
  ]
    .filter(Boolean)
    .join('\n');

  const recent = opts.turns.slice(-RECENT_TURNS).map<ChatMsg>((t) => ({
    role: t.role === 'tutor' ? 'assistant' : 'user',
    content: t.text,
  }));
  if (!recent.length || recent[0].role === 'assistant') recent.unshift({ role: 'user', content: '(Start the conversation.)' });
  return [{ role: 'system', content: system }, ...recent];
}

export type Category = 'grammar' | 'vocabulary' | 'native_word' | 'pronunciation';

export interface Mistake {
  original: string;
  corrected: string;
  category: Category;
  explanation: string;
}

export interface Correction {
  mistakes: Mistake[];
  corrected: string;
  natural: string;
  top: number;
}

export function correctionMessages(opts: {
  profile: Profile;
  difficulty: Difficulty;
  tutorText: string;
  learnerText: string;
  lowWords: { word: string; score: number }[];
  frequent: string[];
}): ChatMsg[] {
  const target = shortLangName(opts.profile.target_lang);
  const native = shortLangName(opts.profile.native_lang);
  const explain = shortLangName(opts.profile.explain_lang);
  const max = DIFFICULTY[opts.difficulty].maxCorrections;
  const system = [
    `You correct a ${native} speaker's spoken ${target}. Return JSON only:`,
    '{"mistakes":[{"original":"exact words from the text","corrected":"fixed words","category":"grammar|vocabulary|native_word|pronunciation","explanation":""}],"corrected":"whole text corrected","natural":"","top":0}',
    `Rules: max ${max} mistakes, ranked: meaning-blocking, then the learner's frequent past errors, then others. Ignore filler, punctuation and speech-recognition noise.`,
    'Keep the learner\'s words; change only what is wrong. native_word = a ' + native + ' word used instead of ' + target + '.',
    `explanation: one short rule in ${explain}, max 15 words.`,
    '"natural": a more natural version only if theirs is correct but awkward, else "".',
    'pronunciation: only for the low-scoring words listed, with a short tip. top: index of the most important mistake.',
    'No errors: {"mistakes":[],"corrected":"","natural":"","top":-1}.',
  ].join('\n');
  const low = opts.lowWords.length ? `\nLow pronunciation words: ${opts.lowWords.map((w) => `${w.word}(${w.score})`).join(', ')}` : '';
  const freq = opts.frequent.length ? `\nFrequent past errors: ${opts.frequent.join(', ')}` : '';
  return [
    { role: 'system', content: system },
    { role: 'user', content: `Tutor: ${opts.tutorText}\nLearner: ${opts.learnerText}${low}${freq}` },
  ];
}

const CATEGORIES: Category[] = ['grammar', 'vocabulary', 'native_word', 'pronunciation'];

/** Validate the model's JSON; drop anything malformed. */
export function cleanCorrection(raw: Partial<Correction> | null, learnerText: string, max = 3): Correction {
  const mistakes = (Array.isArray(raw?.mistakes) ? raw!.mistakes : [])
    .filter((m) => m && typeof m.original === 'string' && typeof m.corrected === 'string' && m.original.trim())
    .filter((m) => m.original.trim().toLowerCase() !== m.corrected.trim().toLowerCase() || m.category === 'pronunciation')
    .map((m) => ({
      original: m.original.trim(),
      corrected: m.corrected.trim(),
      category: CATEGORIES.includes(m.category) ? m.category : 'grammar',
      explanation: String(m.explanation ?? '').trim(),
    }))
    .slice(0, max);
  const top = typeof raw?.top === 'number' && raw.top >= 0 && raw.top < mistakes.length ? raw.top : mistakes.length ? 0 : -1;
  const corrected = typeof raw?.corrected === 'string' && raw.corrected.trim() ? raw.corrected.trim() : learnerText;
  const natural = typeof raw?.natural === 'string' ? raw.natural.trim() : '';
  return {
    mistakes,
    corrected,
    natural: natural && natural.toLowerCase() !== corrected.toLowerCase() ? natural : '',
    top,
  };
}

export function summaryMessages(profile: Profile, previous: string, turns: Turn[]): ChatMsg[] {
  const target = shortLangName(profile.target_lang);
  const log = turns.map((t) => `${t.role === 'tutor' ? 'Tutor' : 'Learner'}: ${t.text}`).join('\n');
  return [
    {
      role: 'system',
      content: `Summarise this ${target} practice conversation in at most 50 words, in English: topics covered, facts about the learner, open threads. Plain text.`,
    },
    { role: 'user', content: (previous ? `Earlier summary: ${previous}\n` : '') + log },
  ];
}

/** Split text into plain and highlighted pieces where mistakes' `original` occur. */
export function highlight(text: string, mistakes: Mistake[]): { text: string; mark?: Category }[] {
  const spans: { start: number; end: number; cat: Category }[] = [];
  const lower = text.toLowerCase();
  for (const m of mistakes) {
    const i = lower.indexOf(m.original.toLowerCase());
    if (i >= 0 && !spans.some((s) => i < s.end && i + m.original.length > s.start)) {
      spans.push({ start: i, end: i + m.original.length, cat: m.category });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  const out: { text: string; mark?: Category }[] = [];
  let pos = 0;
  for (const s of spans) {
    if (s.start > pos) out.push({ text: text.slice(pos, s.start) });
    out.push({ text: text.slice(s.start, s.end), mark: s.cat });
    pos = s.end;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}
