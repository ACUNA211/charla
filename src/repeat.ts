// Repeat after me: sentence sourcing (recent mistakes + prompt vocabulary,
// sized by level) and scripted pronunciation assessment down to the sound.
// Shadowing works best on content already understood (research §4), so each
// sentence carries a short meaning in the learner's native language.
import { PRON_WORD_THRESHOLD } from './config';
import { shortLangName } from './lang';
import { llm, parseJson, type ChatMsg } from './llm';
import { speechConfig } from './speech';
import { supabase, type Difficulty, type Profile } from './supabase';

export interface Sentence {
  text: string;
  meaning: string;
  /** The past mistake this sentence practises, if any. */
  focus?: string;
}

export interface PhonemeScore {
  phoneme: string;
  score: number;
}

export interface WordResult {
  word: string;
  score: number;
  error: string; // None | Mispronunciation | Omission | Insertion | ...
  phonemes: PhonemeScore[];
}

export interface Assessment {
  text: string;
  pron: number;
  accuracy: number;
  fluency: number;
  completeness: number;
  prosody?: number;
  words: WordResult[];
}

// ---------------------------------------------------------------- sentences

/** Max words per sentence by CEFR level (research §8), nudged by difficulty. */
function sentenceWords(level: string | undefined, difficulty: Difficulty): number {
  const base = !level ? 12 : /^A/i.test(level) ? 8 : /^B1/i.test(level) ? 12 : 16;
  return base + (difficulty === 'easy' ? -3 : difficulty === 'challenge' ? 4 : 0);
}

/** Recent, unresolved mistakes: the corrected forms are what she should practise saying. */
async function recentFixes(userId: string): Promise<string[]> {
  const { data } = await supabase
    .from('charla_mistakes')
    .select('corrected, category')
    .eq('user_id', userId)
    .eq('resolved', false)
    .order('created_at', { ascending: false })
    .limit(30);
  const seen = new Set<string>();
  const out: string[] = [];
  // Pronunciation mistakes first: this mode is where they get fixed.
  const rows = [...(data ?? [])].sort((a, b) => Number(b.category === 'pronunciation') - Number(a.category === 'pronunciation'));
  for (const r of rows) {
    const c = String(r.corrected ?? '').trim();
    const key = c.toLowerCase();
    if (!c || c.length > 80 || seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out.slice(0, 6);
}

/** Topic words from her prompts library. The table may not exist yet, so errors are ignored. */
async function promptTopics(userId: string): Promise<string[]> {
  try {
    const { data, error } = await supabase
      .from('charla_prompts')
      .select('title, tags, favorite')
      .eq('user_id', userId)
      .order('favorite', { ascending: false })
      .limit(8);
    if (error || !data) return [];
    const topics = data.flatMap((r) => [String(r.title ?? ''), ...(Array.isArray(r.tags) ? r.tags.map(String) : [])]);
    return [...new Set(topics.map((t) => t.trim()).filter(Boolean))].slice(0, 10);
  } catch {
    return [];
  }
}

function sentenceMessages(profile: Profile, difficulty: Difficulty, fixes: string[], topics: string[], count: number, avoid: string[]): ChatMsg[] {
  const target = shortLangName(profile.target_lang);
  const native = shortLangName(profile.native_lang);
  const level = profile.levels?.pronunciation ?? profile.levels?.speaking ?? profile.levels?.overall;
  const system = [
    `Write ${count} natural spoken ${target} sentences for a ${native} speaker${level ? ` (level ${level})` : ''} to read aloud for pronunciation practice.`,
    `Max ${sentenceWords(level, difficulty)} words each. Vary the sounds. Plain everyday or work speech.`,
    `Return JSON only: {"sentences":[{"text":"","meaning":"short ${native} translation","focus":""}]}`,
    'If practice phrases are given, use each one in one sentence, word for word, and copy it into "focus". Other sentences: "focus":"".',
  ].join('\n');
  const user = [
    fixes.length ? `Practice phrases: ${fixes.join(' | ')}` : '',
    `Topics: ${topics.length ? topics.join(', ') : 'daily life, work'}`,
    avoid.length ? `Do not repeat: ${avoid.slice(-10).join(' | ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** A batch of sentences. Falls back to longer corrected phrases if the model is unavailable. */
export async function loadSentences(profile: Profile, difficulty: Difficulty, avoid: string[] = [], count = 8): Promise<Sentence[]> {
  const [fixes, topics] = await Promise.all([recentFixes(profile.user_id), promptTopics(profile.user_id)]);
  const avoidSet = new Set(avoid.map((a) => a.toLowerCase()));
  try {
    const raw = parseJson<{ sentences?: Partial<Sentence>[] }>(
      await llm('correct', sentenceMessages(profile, difficulty, fixes, topics, count, avoid), true),
    );
    const sentences = (Array.isArray(raw?.sentences) ? raw!.sentences : [])
      .filter((s) => s && typeof s.text === 'string' && s.text.trim())
      .map((s) => ({
        text: s.text!.trim(),
        meaning: typeof s.meaning === 'string' ? s.meaning.trim() : '',
        focus: typeof s.focus === 'string' && s.focus.trim() ? s.focus.trim() : undefined,
      }))
      .filter((s) => !avoidSet.has(s.text.toLowerCase()))
      .slice(0, count);
    if (sentences.length) return sentences;
  } catch (e) {
    console.warn('sentence generation failed', e);
  }
  return fixes
    .filter((f) => f.split(/\s+/).length >= 3 && !avoidSet.has(f.toLowerCase()))
    .map((f) => ({ text: f, meaning: '', focus: f }));
}

// ---------------------------------------------------------------- scoring

type RawWord = {
  Word: string;
  PronunciationAssessment?: { AccuracyScore?: number; ErrorType?: string };
  Phonemes?: { Phoneme?: string; PronunciationAssessment?: { AccuracyScore?: number } }[];
};
type RawBest = {
  PronunciationAssessment?: {
    AccuracyScore?: number;
    FluencyScore?: number;
    CompletenessScore?: number;
    ProsodyScore?: number;
    PronScore?: number;
  };
  Words?: RawWord[];
};

/** Scripted assessment against `reference` at phoneme granularity. Ends when she pauses. */
export async function assess(reference: string, locale: string): Promise<Assessment> {
  const { s, cfg } = await speechConfig(locale);
  cfg.setProperty(s.PropertyId.Speech_SegmentationSilenceTimeoutMs, '1500');
  const rec = new s.SpeechRecognizer(cfg, s.AudioConfig.fromDefaultMicrophoneInput());
  const pa = new s.PronunciationAssessmentConfig(
    reference,
    s.PronunciationAssessmentGradingSystem.HundredMark,
    s.PronunciationAssessmentGranularity.Phoneme,
    true,
  );
  // IPA symbols are only offered for English locales; others fall back to Azure's default alphabet.
  if (/^en-/i.test(locale)) pa.phonemeAlphabet = 'IPA';
  try {
    pa.enableProsodyAssessment = true;
  } catch {
    /* not supported for every locale */
  }
  pa.applyTo(rec);

  const json = await new Promise<string | undefined>((resolve, reject) =>
    rec.recognizeOnceAsync(
      (r) => {
        rec.close();
        resolve(r.properties?.getProperty(s.PropertyId.SpeechServiceResponse_JsonResult));
      },
      (err) => {
        rec.close();
        reject(new Error(err));
      },
    ),
  );
  let best: RawBest | null = null;
  let text = '';
  try {
    const parsed = JSON.parse(json ?? '{}');
    best = parsed.NBest?.[0] ?? null;
    text = String(parsed.DisplayText ?? '');
  } catch {
    /* empty result */
  }
  const pa0 = best?.PronunciationAssessment ?? {};
  const round = (n?: number) => Math.round(n ?? 0);
  return {
    text,
    pron: round(pa0.PronScore),
    accuracy: round(pa0.AccuracyScore),
    fluency: round(pa0.FluencyScore),
    completeness: round(pa0.CompletenessScore),
    prosody: typeof pa0.ProsodyScore === 'number' ? round(pa0.ProsodyScore) : undefined,
    words: (best?.Words ?? []).map((w) => ({
      word: w.Word,
      score: round(w.PronunciationAssessment?.AccuracyScore),
      error: w.PronunciationAssessment?.ErrorType ?? 'None',
      phonemes: (w.Phonemes ?? [])
        .filter((p) => p.Phoneme)
        .map((p) => ({ phoneme: p.Phoneme!, score: round(p.PronunciationAssessment?.AccuracyScore) })),
    })),
  };
}

/** Words she said but pronounced poorly (omissions/insertions are not pronunciation). */
export function weakWords(a: Assessment): WordResult[] {
  return a.words.filter(
    (w) => (w.error === 'Mispronunciation' || (w.error === 'None' && w.score < PRON_WORD_THRESHOLD)) && /\p{L}/u.test(w.word),
  );
}

/** "/θ/ 35 · /ɪ/ 52": the weakest sounds of a word, language-neutral. */
export function weakSounds(w: WordResult, max = 3): string {
  return [...w.phonemes]
    .filter((p) => p.score < 80)
    .sort((a, b) => a.score - b.score)
    .slice(0, max)
    .map((p) => `/${p.phoneme}/ ${p.score}`)
    .join(' · ');
}

export const band = (score: number) => (score >= 80 ? 'good' : score >= 60 ? 'fair' : 'poor');
