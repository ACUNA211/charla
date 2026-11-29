// Level check (placement) prompts and scoring, following
// docs/research/language-learning.md §6: warm-up → B1 level check → B2/C1 probe
// → wind-down, then one listening item. Prompts stay short (Groq free tier).
import { shortLangName } from './lang';
import { asCefr, pronLevel, type Levels } from './levels';
import type { ChatMsg } from './llm';
import type { Profile } from './supabase';
import type { PronResult } from './speech';

export type Phase = 'warmup' | 'check' | 'probe' | 'c1' | 'winddown';

/** Which phase the next tutor question belongs to, by learner answers so far. */
export const PLAN: Phase[] = ['warmup', 'warmup', 'check', 'check', 'check', 'probe', 'probe', 'c1', 'winddown'];
/** Soft limit: after this the next question is the wind-down (≈6 min total with listening). */
export const LEVEL_CHECK_MS = 5.5 * 60 * 1000;
/** Fewest answers needed to rate anything. */
export const MIN_ANSWERS = 3;

const TASK: Record<Phase, string> = {
  warmup: 'Warm-up (A2): ask an easy personal question: name, work, or their day.',
  check: 'Level check (B1): ask them to describe their job or a typical day, or to tell about a past event.',
  probe: 'Probe (B2): ask for an opinion with reasons, a hypothetical ("What would you do if...?"), or to explain a process.',
  c1: 'Probe (C1): if their last answers were strong, ask an abstract question needing nuance; otherwise stay at B2.',
  winddown: 'Wind-down: thank them warmly and ask one easy closing question.',
};

export interface LcTurn {
  role: 'tutor' | 'learner';
  text: string;
  phase?: Phase;
  pron?: PronResult | null;
  typed?: boolean;
}

export function questionMessages(profile: Profile, phase: Phase, turns: LcTurn[]): ChatMsg[] {
  const target = shortLangName(profile.target_lang);
  const native = shortLangName(profile.native_lang);
  const system = [
    `You are a friendly ${target} speaker having a relaxed placement chat with a ${native} speaker. Speak only ${target}.`,
    'Give at most 1 short reaction sentence, then exactly 1 question. Never correct mistakes. If they seem lost, rephrase more simply.',
    `Now: ${TASK[phase]}`,
  ].join('\n');
  const recent = turns.slice(-6).map<ChatMsg>((t) => ({ role: t.role === 'tutor' ? 'assistant' : 'user', content: t.text }));
  if (!recent.length || recent[0].role === 'assistant') recent.unshift({ role: 'user', content: '(Start the conversation.)' });
  return [{ role: 'system', content: system }, ...recent];
}

export interface ListeningItem {
  intro: string;
  story: string;
  question: string;
  answer: string;
}

export function listeningMessages(profile: Profile, level: string): ChatMsg[] {
  const target = shortLangName(profile.target_lang);
  return [
    {
      role: 'system',
      content:
        `Write a ${level}-level ${target} listening item: a 3-4 sentence everyday story with one clear detail to catch. Return JSON only: ` +
        `{"intro":"one sentence in ${target} saying: last thing, listen to a short story","story":"","question":"one ${target} question about it","answer":"short expected answer"}`,
    },
    { role: 'user', content: 'Write it.' },
  ];
}

export function cleanListening(raw: Partial<ListeningItem> | null): ListeningItem | null {
  if (!raw || typeof raw.story !== 'string' || typeof raw.question !== 'string' || !raw.story.trim() || !raw.question.trim()) return null;
  return {
    intro: String(raw.intro ?? '').trim(),
    story: raw.story.trim(),
    question: raw.question.trim(),
    answer: String(raw.answer ?? '').trim(),
  };
}

const PHASE_LEVEL: Record<Phase, string> = { warmup: 'A2', check: 'B1', probe: 'B2', c1: 'C1', winddown: 'easy' };
const clip = (s: string, n = 350) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function ratingMessages(opts: {
  profile: Profile;
  turns: LcTurn[];
  listening: { item: ListeningItem; reply: string; level: string } | null;
  azureFluency: number | null;
}): ChatMsg[] {
  const target = shortLangName(opts.profile.target_lang);
  const native = shortLangName(opts.profile.native_lang);
  const explain = shortLangName(opts.profile.explain_lang);
  const system = [
    `Rate a ${native} speaker's spoken ${target} on CEFR (A1-C2) from a placement chat whose questions rose from A2 to B2/C1.`,
    'Rate each skill at the level sustained across answers, not the best sentence. When unsure, choose the lower level. Ignore speech-to-text noise.',
    'accuracy = grammar control; fluency = length, flow, coherence; vocabulary = range; listening = understanding the questions and the story.',
    `Return JSON only: {"accuracy":"B1","fluency":"","vocabulary":"","listening":"","note":"max 20 words in ${explain}: main strength and main gap"}`,
  ].join('\n');

  const lines: string[] = [];
  for (const t of opts.turns) {
    if (t.role === 'tutor') lines.push(`Q(${PHASE_LEVEL[t.phase ?? 'check']}): ${clip(t.text, 200)}`);
    else lines.push(`A${t.typed ? '(typed)' : ''}: ${clip(t.text)}`);
  }
  if (opts.listening) {
    const l = opts.listening;
    lines.push(`Listening (${l.level}) story: ${l.item.story}`, `Q: ${l.item.question} Expected: ${l.item.answer}`, `A: ${clip(l.reply || '(no answer)')}`);
  }
  if (opts.azureFluency !== null) lines.push(`Speech fluency score (0-100, from audio): ${opts.azureFluency}`);
  return [
    { role: 'system', content: system },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** Word-weighted average of Azure scores over the spoken answers. */
export function azureAverages(turns: LcTurn[]): { pron: number; fluency: number } | null {
  const spoken = turns.filter((t) => t.role === 'learner' && t.pron);
  if (!spoken.length) return null;
  const w = (t: LcTurn) => Math.max(1, t.pron!.words.length);
  const total = spoken.reduce((n, t) => n + w(t), 0);
  const avg = (k: 'pron' | 'fluency') => Math.round(spoken.reduce((n, t) => n + t.pron![k] * w(t), 0) / total);
  return { pron: avg('pron'), fluency: avg('fluency') };
}

/** Combine the model's ratings with Azure's pronunciation into stored levels. */
export function toLevels(raw: Record<string, unknown> | null, azure: { pron: number } | null, previous: Levels): Levels {
  const out: Levels = {};
  for (const k of ['accuracy', 'fluency', 'vocabulary', 'listening'] as const) {
    const l = asCefr(raw?.[k]) ?? asCefr(previous[k]);
    if (l) out[k] = l;
  }
  // Pronunciation only from audio; typed-only checks keep the previous estimate.
  const pron = azure ? pronLevel(azure.pron) : asCefr(previous.pronunciation);
  if (pron) out.pronunciation = pron;
  const note = typeof raw?.note === 'string' ? raw.note.trim().slice(0, 200) : '';
  if (note) out.note = note;
  return out;
}
