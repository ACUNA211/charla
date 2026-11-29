// Fix-it drill: her own past mistakes come back on the spaced schedule in
// src/srs.ts until she gets each right enough times to resolve it.
// Works standalone (home → Fix-it drill) and as a time-boxed warm-up:
//   renderFixIt(profile, { maxMinutes: 2, sessionId, container, onDone })
// Item types: say the corrected sentence, fix this sentence, use this word.
import { REPEAT_PASS_SCORE } from '../config';
import { h, mount, toast } from '../dom';
import { shortLangName } from '../lang';
import { llm, parseJson, type ChatMsg } from '../llm';
import { listen, scoreAgainst, speak, type Heard, type Listening } from '../speech';
import { dueMistakes, mistakeSentences, recordResult, similarity, type ReviewItem, type SrsState } from '../srs';
import { supabase, type Profile } from '../supabase';
import { DIFFICULTY, highlight } from '../tutor';
import { renderHome } from './home';

export const MODE = 'fix_it';
export type DrillKind = 'say' | 'fix' | 'use_word';

export interface FixItResult {
  sessionId: string | null;
  reviewed: number;
  right: number;
  items: { id: string; kind: DrillKind; right: boolean; resolved: boolean }[];
}

export interface FixItOptions {
  /** Time box: no new item starts after this many minutes (the warm-up uses ~2). */
  maxMinutes?: number;
  /** Max items; defaults to 5 for a time-boxed warm-up (research §3), 15 standalone. */
  maxItems?: number;
  /** Attach to an existing session (e.g. the session planner's) instead of creating a 'fix_it' one. */
  sessionId?: string;
  /** Render inside this element instead of replacing the whole page. */
  container?: HTMLElement;
  /** Called when the drill ends. Without it the drill returns to home. */
  onDone?: (result: FixItResult) => void;
}

const KIND_PROMPT: Record<DrillKind, string> = {
  say: 'Say it correctly',
  fix: 'Fix this sentence',
  use_word: 'Use this in a sentence of your own',
};

/** Pick an item type that suits the mistake, rotating so the same item is practised different ways. */
export function kindFor(item: ReviewItem): DrillKind {
  if (item.category === 'pronunciation') return 'say';
  const short = item.corrected.split(/\s+/).length <= 4;
  if ((item.category === 'vocabulary' || item.category === 'native_word') && short) {
    return item.times_seen % 2 ? 'use_word' : 'fix';
  }
  return item.times_seen % 2 ? 'fix' : 'say';
}

const nodes = (...xs: (Node | null)[]) => xs.filter((x): x is Node => !!x);

export async function renderFixIt(profile: Profile, opts: FixItOptions = {}): Promise<void> {
  const locale = profile.target_lang;
  const settings = profile.settings;
  const startedAt = Date.now();
  const timeBoxed = typeof opts.maxMinutes === 'number';
  const maxItems = opts.maxItems ?? (timeBoxed ? 5 : 15);
  const results: FixItResult['items'] = [];
  let sessionId: string | null = opts.sessionId ?? null;
  let ownSession = false;
  let finished = false;

  const root = h('div.fixit');
  const progress = h('span.muted.small');
  const stage = h('section.card.drill');
  root.append(
    h('header.bar', h('strong', 'Fix-it drill'), progress, h('span', { style: 'flex:1' }), h('button.chip', { type: 'button', onclick: () => void done() }, timeBoxed ? 'Skip' : 'End')),
    stage,
  );
  if (opts.container) opts.container.replaceChildren(root);
  else mount(root);

  stage.replaceChildren(h('p.muted', 'Loading your review items…'));
  let items: ReviewItem[];
  try {
    items = await dueMistakes(profile.user_id, { limit: maxItems });
  } catch (e) {
    toast(`Could not load review items: ${(e as Error).message}`);
    return done();
  }

  if (!items.length) {
    // A warm-up with nothing due just steps aside.
    if (opts.onDone) return done();
    const early = await dueMistakes(profile.user_id, { limit: maxItems, withinDays: 7 }).catch(() => []);
    stage.replaceChildren(
      ...nodes(
      h('h2', 'Nothing due today'),
      h('p.muted', 'Every past mistake is resting until its next review. Practise a conversation to collect new ones.'),
      early.length
        ? h('button.primary', { type: 'button', onclick: () => void run(early) }, `Review ${early.length} early`)
        : null,
      h('button.link', { type: 'button', onclick: () => void done() }, 'Back'),
      ),
    );
    return;
  }
  await run(items);

  // ---------------------------------------------------------------- flow

  async function run(list: ReviewItem[]) {
    if (!sessionId) {
      const { data, error } = await supabase
        .from('charla_sessions')
        .insert({ mode: MODE, difficulty: settings.difficulty ?? 'normal', plan: { kind: timeBoxed ? 'warmup' : 'standalone' } })
        .select('id')
        .single();
      if (error) console.warn('fix-it session not saved', error);
      sessionId = data?.id ?? null;
      ownSession = !!sessionId;
    }
    for (let i = 0; i < list.length && !finished; i++) {
      if (timeBoxed && Date.now() - startedAt >= opts.maxMinutes! * 60000) break;
      progress.textContent = `${i + 1} / ${list.length}`;
      await drill(list[i]);
    }
    if (!finished) await done();
  }

  async function done() {
    if (finished) return;
    finished = true;
    const right = results.filter((r) => r.right).length;
    if (ownSession && sessionId) {
      await supabase
        .from('charla_sessions')
        .update({
          ended_at: new Date().toISOString(),
          plan: { kind: timeBoxed ? 'warmup' : 'standalone', items: results },
          summary: `Fix-it: ${right}/${results.length} right`,
        })
        .eq('id', sessionId);
    }
    const result: FixItResult = { sessionId, reviewed: results.length, right, items: results };
    if (opts.onDone) return opts.onDone(result);
    if (results.length) toast(`Fix-it done: ${right} of ${results.length} right.`);
    renderHome(profile);
  }

  // ---------------------------------------------------------------- one item

  function explanation(item: ReviewItem): string {
    const preferNative = profile.explain_lang === profile.native_lang;
    return (preferNative ? item.explanation_native ?? item.explanation_target : item.explanation_target ?? item.explanation_native) ?? '';
  }

  function drill(item: ReviewItem): Promise<void> {
    const kind = kindFor(item);
    const { wrong, right: expected } = mistakeSentences(item, locale);
    const before: SrsState & { id: string } = { ...item };

    return new Promise((resolve) => {
      let listening: Listening | null = null;
      let answered = false;

      const shown =
        kind === 'use_word'
          ? h('p.target', item.corrected)
          : kind === 'say'
            ? h('p.target', ...highlight(wrong, [{ ...item, explanation: '' }]).map((p) => (p.mark ? h(`mark.${p.mark}`, p.text) : p.text)))
            : h('p.target', wrong);
      const hint =
        kind === 'say' && item.category !== 'pronunciation' && explanation(item) ? h('p.small.muted', explanation(item)) : null;
      const live = h('p.live.muted');
      const input = h('input', { placeholder: 'Or type it…', enterkeyhint: 'send' });
      const micBtn = h('button.mic', { type: 'button', 'aria-label': 'Tap to talk', onclick: () => void mic() }, '🎤');
      const form = h(
        'form.composer',
        {
          onsubmit: (e: Event) => {
            e.preventDefault();
            const t = input.value.trim();
            if (t) void answer({ text: t, pron: null });
          },
        },
        micBtn,
        input,
        h('button.primary', { type: 'submit' }, 'Check'),
      );
      const feedback = h('div.feedback');
      const skip = h('button.link', { type: 'button', onclick: () => void answer(null) }, "I don't know");

      stage.replaceChildren(
        ...nodes(
        h('p.small.muted', KIND_PROMPT[kind] + (item.category === 'pronunciation' ? ' — clearly' : '')),
        shown,
        hint,
        kind === 'use_word' && item.original.toLowerCase() !== item.corrected.toLowerCase()
          ? h('p.small.muted', `Instead of “${item.original}”`)
          : null,
        live,
        form,
        skip,
        feedback,
        ),
      );
      input.focus({ preventScroll: true });

      async function mic() {
        if (answered) return;
        if (listening) {
          const l = listening;
          listening = null;
          micBtn.classList.remove('on');
          live.textContent = 'Processing…';
          const heard = await l.stop().catch(() => ({ text: '', pron: null }) as Heard);
          live.textContent = heard.text;
          if (heard.text) void answer(heard);
          else live.textContent = 'I did not catch that — try again or type it.';
          return;
        }
        try {
          if (kind === 'say') {
            // One utterance, scored against the corrected sentence; ends when she pauses.
            micBtn.classList.add('on');
            live.textContent = 'Listening…';
            const heard = await scoreAgainst(expected, locale);
            micBtn.classList.remove('on');
            live.textContent = heard.text;
            if (heard.text) void answer(heard);
            else live.textContent = 'I did not catch that — try again or type it.';
          } else {
            listening = await listen(locale, (t) => (live.textContent = t));
            micBtn.classList.add('on');
            live.textContent = 'Listening… tap again when you finish.';
          }
        } catch (e) {
          micBtn.classList.remove('on');
          listening = null;
          live.textContent = '';
          toast(`Microphone unavailable (${(e as Error).message}). You can type instead.`);
        }
      }

      async function answer(heard: Heard | null) {
        if (answered) return;
        answered = true;
        listening?.cancel();
        form.querySelectorAll('button, input').forEach((el) => ((el as HTMLButtonElement).disabled = true));
        skip.remove();
        feedback.replaceChildren(h('span.muted.small', 'Checking…'));

        let verdict: { ok: boolean; tip: string; score?: number };
        try {
          verdict = heard ? await judge(kind, item, wrong, expected, heard) : { ok: false, tip: '' };
        } catch (e) {
          // Grader unavailable: fall back to a strict local comparison.
          verdict = { ok: heard ? similarity(heard.text, expected) >= 0.9 : false, tip: '' };
          console.warn('grader failed', e);
        }

        let state = await recordResult(before, verdict.ok).catch((e) => {
          toast(`Result not saved: ${(e as Error).message}`);
          return null;
        });
        const entry = { id: item.id, kind, right: verdict.ok, resolved: !!state?.resolved };
        results.push(entry);

        const nextBtn = h('button.primary', { type: 'button', onclick: () => resolve() }, 'Next');
        const play = settings.mute
          ? null
          : h('button.icon.small', { type: 'button', 'aria-label': 'Play', onclick: () => void playIt(expected) }, '▶');
        const override = verdict.ok
          ? null
          : h(
              'button.link.small',
              {
                type: 'button',
                onclick: async () => {
                  // Speech recognition can mishear: let her count it as right.
                  state = await recordResult(before, true).catch(() => state);
                  entry.right = true;
                  entry.resolved = !!state?.resolved;
                  override?.remove();
                  verdictLine.textContent = '✓ Counted as right.';
                },
              },
              'I was right',
            );
        const verdictLine = h(
          'p',
          { class: verdict.ok ? 'ok' : 'miss' },
          verdict.ok
            ? state?.resolved
              ? '✓ Right — mastered! It will not come back.'
              : `✓ Right${typeof verdict.score === 'number' ? ` (${verdict.score}/100)` : ''} — next review in ${state?.interval_days ?? '?'} days.`
            : `Not yet${typeof verdict.score === 'number' ? ` (${verdict.score}/100)` : ''} — it comes back tomorrow.`,
        );
        feedback.replaceChildren(
          ...nodes(
          verdictLine,
          verdict.tip ? h('p.small', verdict.tip) : null,
          kind === 'use_word' ? null : h('p.corrected', h('span.small.muted', 'Correct: '), expected, play),
          explanation(item) && !hint ? h('p.small.muted', explanation(item)) : null,
          h('div.row', nextBtn, override),
          ),
        );
        nextBtn.focus({ preventScroll: true });
      }
    });
  }

  async function playIt(text: string) {
    try {
      const s = await speak(text, locale, Math.min(1.5, Math.max(0.7, settings.voice_speed * DIFFICULTY[settings.difficulty ?? 'normal'].speed)));
      await s.done;
    } catch (e) {
      console.warn('speech failed', e);
    }
  }

  /** Local check first; Groq only when the answer is close but not the expected wording, or for use_word. */
  async function judge(kind: DrillKind, item: ReviewItem, wrong: string, expected: string, heard: Heard) {
    const score = heard.pron ? heard.pron.pron : undefined;
    if (kind === 'say') {
      const sim = similarity(heard.text, expected);
      const pronOk = item.category !== 'pronunciation' || score === undefined || score >= REPEAT_PASS_SCORE;
      return { ok: sim >= 0.8 && pronOk, tip: '', score };
    }
    if (kind === 'fix') {
      const sim = similarity(heard.text, expected);
      if (sim >= 0.9) return { ok: true, tip: '' };
      if (sim < 0.4 || similarity(heard.text, wrong) >= 0.95) return { ok: false, tip: '' };
    }
    const raw = await llm('correct', gradeMessages(kind, item, wrong, expected, heard.text), true);
    const g = parseJson<{ ok?: boolean; tip?: string }>(raw);
    return { ok: !!g?.ok, tip: String(g?.tip ?? '').slice(0, 160) };
  }

  function gradeMessages(kind: DrillKind, item: ReviewItem, wrong: string, expected: string, answer: string): ChatMsg[] {
    const target = shortLangName(profile.target_lang);
    const native = shortLangName(profile.native_lang);
    const explain = shortLangName(profile.explain_lang);
    const task =
      kind === 'use_word'
        ? `Task: say a correct sentence using "${item.corrected}".\nAnswer: "${answer}"\nok = uses it correctly in a grammatical sentence.`
        : `Task: fix the mistake in "${wrong}". Expected: "${expected}".\nAnswer: "${answer}"\nok = the mistake is fixed (other correct wording is fine).`;
    return [
      {
        role: 'system',
        content: `You grade a ${native} speaker's ${target} drill answer. Ignore punctuation, case and small speech-recognition noise. Return JSON only: {"ok":true,"tip":""}. tip: if not ok, one hint in ${explain}, max 12 words; else "".`,
      },
      { role: 'user', content: task },
    ];
  }
}
