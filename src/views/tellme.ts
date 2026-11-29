// "Tell me about" mode (fluency, 4/3/2-style; research §4): the learner talks
// about one subject with no interruptions, then retells it in less time.
// The tutor stays silent; after each telling come corrections, Repeat-it and
// a comparison of words per minute, pauses and pronunciation across tellings.
import { PRON_WORD_THRESHOLD, REPEAT_PASS_SCORE } from '../config';
import { h, mount, toast } from '../dom';
import { fluencyStats, PAUSE_S, recordMonologue, ROUND_SECONDS, type FluencyStats, type Monologue, type Recording } from '../fluency';
import { langName } from '../lang';
import { llm, parseJson } from '../llm';
import { scoreAgainst } from '../speech';
import { supabase, type Difficulty, type Profile } from '../supabase';
import { DIFFICULTY, cleanCorrection, correctionMessages, highlight, type Category, type Correction } from '../tutor';
import { renderHome } from './home';

const MODE = 'tell_me_about';
const SKILL = 'production';
const CATEGORY_LABEL: Record<Category, string> = {
  grammar: 'Grammar',
  vocabulary: 'Word choice',
  native_word: 'Native-language word',
  pronunciation: 'Pronunciation',
};
const SUBJECTS = [
  'A typical day at your work',
  'A student or case that taught you something',
  'How you explain an assessment result to a parent',
  'Your favourite place in your home town',
  'A trip you remember well',
  'What you did last weekend',
];

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.max(0, s) % 60).padStart(2, '0')}`;

/** Entry point: pick a subject, then run the tellings. */
export function renderTellMe(profile: Profile, initialSubject?: string) {
  const difficulty: Difficulty = profile.settings.difficulty ?? 'normal';
  const subject = h('textarea', { rows: 2, placeholder: 'What will you talk about?' });
  subject.value = initialSubject ?? SUBJECTS[new Date().getDate() % SUBJECTS.length];
  mount(
    h('header.hero', h('h1', 'Tell me about'), h('p.muted', `Fluency practice in ${langName(profile.target_lang)}`)),
    h(
      'section.card',
      h(
        'p',
        `Talk about one subject for ${clock(ROUND_SECONDS[0])} without stopping. Then tell it again in ${clock(ROUND_SECONDS[1])}, ` +
          `and once more in ${clock(ROUND_SECONDS[2])}. The tutor stays quiet while you talk; corrections and your numbers come after each telling.`,
      ),
      h('h2', 'Subject'),
      subject,
      h('div.chips', ...SUBJECTS.map((s) => h('button.chip', { type: 'button', onclick: () => (subject.value = s) }, s))),
      h(
        'button.primary',
        { type: 'button', onclick: () => void runTellMe(profile, difficulty, subject.value.trim() || SUBJECTS[0]) },
        'Start',
      ),
    ),
    h('nav.footer', h('button.link', { type: 'button', onclick: () => renderHome(profile) }, 'Back')),
  );
}

interface Round {
  monologue: Monologue;
  stats: FluencyStats;
  turnId?: string;
}

async function runTellMe(profile: Profile, difficulty: Difficulty, subject: string) {
  const locale = profile.target_lang;
  const rounds: Round[] = [];
  let recording: Recording | null = null;
  let countdown: ReturnType<typeof setInterval> | undefined;
  let wakeLock: { release(): Promise<void> } | null = null;

  const log = h('main.log');
  const stage = h('section.card.tm-stage');
  const endBtn = h('button.chip', { type: 'button', onclick: () => void end() }, 'End');
  mount(h('header.bar', h('strong.tm-subject', subject), endBtn), log, stage);

  const { data: sessionRow, error } = await supabase
    .from('charla_sessions')
    .insert({ mode: MODE, difficulty, prompt_text: subject, plan: { rounds_planned: ROUND_SECONDS } })
    .select('id')
    .single();
  if (error || !sessionRow) {
    toast(`Could not start a session: ${error?.message ?? 'unknown error'}`);
    return renderHome(profile);
  }
  const sessionId: string = sessionRow.id;
  void supabase.from('charla_turns').insert({ session_id: sessionId, idx: 0, role: 'tutor', text: `Tell me about: ${subject}` });
  const frequent = await frequentCategories();

  readyStage();

  // ---------------------------------------------------------------- stages

  function readyStage() {
    const i = rounds.length;
    const secs = ROUND_SECONDS[i];
    const typeBtn = h('button.link', { type: 'button', onclick: () => typedStage() }, 'Type instead');
    stage.replaceChildren(
      h('h2', i === 0 ? `Telling 1 of ${ROUND_SECONDS.length}` : `Telling ${i + 1} of ${ROUND_SECONDS.length}: same subject, less time`),
      h('p.tm-clock', clock(secs)),
      h('p.muted.small', i === 0 ? 'Take a few seconds to think. Start when you are ready.' : 'Say the same things, faster and smoother.'),
      h('button.primary', { type: 'button', onclick: () => void startRound() }, '🎤 Start talking'),
      typeBtn,
    );
    stage.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }

  async function startRound() {
    const secs = ROUND_SECONDS[rounds.length];
    const clockEl = h('p.tm-clock', clock(secs));
    const live = h('p.live.muted', 'Listening…');
    const stopBtn = h('button.chip', { type: 'button', onclick: () => void finishRound() }, 'I am done');
    stage.replaceChildren(h('h2', 'Talk — the tutor is listening'), clockEl, live, stopBtn);
    try {
      recording = await recordMonologue(locale, (t) => (live.textContent = lastWords(t)));
    } catch (e) {
      toast(`Microphone unavailable (${(e as Error).message}). You can type instead.`);
      return typedStage();
    }
    void keepAwake();
    const start = Date.now();
    countdown = setInterval(() => {
      const left = secs - Math.floor((Date.now() - start) / 1000);
      clockEl.textContent = clock(left);
      clockEl.classList.toggle('tm-low', left <= 10);
      if (left <= 0) void finishRound();
    }, 250);
  }

  async function finishRound() {
    clearInterval(countdown);
    const r = recording;
    recording = null;
    if (!r) return;
    void wakeLock?.release().catch(() => {});
    wakeLock = null;
    stage.replaceChildren(h('p.muted', 'Time! Processing…'));
    const m = await r.stop().catch((e) => {
      toast(`Speech failed: ${(e as Error).message}`);
      return null;
    });
    if (!m?.text) {
      toast('I did not catch anything — try again or type it.');
      return readyStage();
    }
    await afterRound(m);
  }

  function typedStage() {
    const secs = ROUND_SECONDS[rounds.length];
    const box = h('textarea', { rows: 6, placeholder: 'Write what you would say…' });
    const start = Date.now();
    stage.replaceChildren(
      h('h2', `Type it (aim for about ${clock(secs)})`),
      box,
      h(
        'button.primary',
        {
          type: 'button',
          onclick: () => {
            const text = box.value.trim();
            if (!text) return;
            void afterRound({ text, pron: null, timings: null, seconds: (Date.now() - start) / 1000, typed: true });
          },
        },
        'Done',
      ),
      h('button.link', { type: 'button', onclick: () => readyStage() }, 'Use the microphone'),
    );
    box.focus();
  }

  async function afterRound(m: Monologue) {
    const round: Round = { monologue: m, stats: fluencyStats(m) };
    rounds.push(round);
    const n = rounds.length;
    stage.replaceChildren();

    const textEl = h('p', m.text);
    const fixes = h('div.fixes', h('span.muted.small', 'Checking…'));
    const block = h('section.tm-round', h('h2', `Telling ${n} · ${clock(round.stats.seconds)}`), h('div.bubble.learner', textEl), fixes);
    log.append(block);
    block.scrollIntoView({ behavior: 'smooth', block: 'start' });

    const { data: turnRow, error } = await supabase
      .from('charla_turns')
      .insert({ session_id: sessionId, idx: n, role: 'learner', text: m.text, pron: m.pron })
      .select('id')
      .single();
    if (error) console.warn('turn not saved', error);
    round.turnId = turnRow?.id;
    void savePlan();

    const lowWords = (m.pron?.words ?? [])
      .filter((w) => w.error === 'Mispronunciation' || w.score < PRON_WORD_THRESHOLD)
      .slice(0, 4)
      .map((w) => ({ word: w.word, score: w.score }));
    let correction: Correction | null = null;
    try {
      const raw = await llm(
        'correct',
        correctionMessages({ profile, difficulty, tutorText: `Tell me about: ${subject}`, learnerText: m.text, lowWords, frequent }),
        true,
      );
      correction = cleanCorrection(parseJson(raw), m.text, DIFFICULTY[difficulty].maxCorrections);
    } catch (e) {
      fixes.replaceChildren(h('span.muted.small', `Corrections unavailable (${(e as Error).message}).`));
    }
    if (correction) {
      textEl.replaceChildren(...highlight(m.text, correction.mistakes).map((p) => (p.mark ? h(`mark.${p.mark}`, p.text) : p.text)));
      fixes.replaceChildren(...correctionView(correction));
      const ids = await saveMistakes(correction, round.turnId);
      if (correction.top >= 0) await repeatIt(correction, ids[correction.top], fixes);
    }

    block.append(comparison());
    nextStage();
  }

  function nextStage() {
    const n = rounds.length;
    const more = n < ROUND_SECONDS.length;
    const finish = h('button.link', { type: 'button', onclick: () => void end() }, n >= 2 || !more ? 'Finish' : 'End early');
    if (more) {
      stage.replaceChildren(
        h('p', `Next: tell it again in ${clock(ROUND_SECONDS[n])}.`),
        h('button.primary', { type: 'button', onclick: () => readyStage() }, 'Retell'),
        finish,
      );
    } else stage.replaceChildren(h('p', 'All tellings done — nice work.'), finish);
    stage.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }

  // ---------------------------------------------------------------- views

  function comparison(): HTMLElement {
    const rows: [string, (s: FluencyStats) => number | null, string, boolean][] = [
      // label, value, unit, higher is better
      ['Words per minute', (s) => s.wpm, '', true],
      [`Pauses (≥${PAUSE_S}s)`, (s) => s.pauses, '', false],
      ['Longest pause', (s) => s.longestPause, 's', false],
      ['Words between pauses', (s) => s.run, '', true],
      ['Pronunciation', (s) => s.pron, '', true],
      ['Accuracy', (s) => s.accuracy, '', true],
      ['Fluency (Azure)', (s) => s.fluency, '', true],
      ['Rhythm', (s) => s.prosody, '', true],
    ];
    const stats = rounds.map((r) => r.stats);
    const first = stats[0];
    const cell = (s: FluencyStats, get: (s: FluencyStats) => number | null, unit: string, up: boolean, i: number) => {
      const v = get(s);
      if (v === null) return h('td.muted', '—');
      const base = get(first);
      const diff = i > 0 && base !== null ? Math.round((v - base) * 10) / 10 : 0;
      const better = diff !== 0 && diff > 0 === up;
      return h('td', `${v}${unit}`, diff ? h(`span.small.${better ? 'tm-up' : 'tm-down'}`, ` ${diff > 0 ? '▲' : '▼'}`) : null);
    };
    return h(
      'div.tm-compare',
      h(
        'table',
        h('thead', h('tr', h('th', ''), ...stats.map((s, i) => h('th', `#${i + 1} ${clock(s.seconds)}`)))),
        h(
          'tbody',
          ...rows
            .filter(([, get]) => stats.some((s) => get(s) !== null))
            .map(([label, get, unit, up]) => h('tr', h('th', label), ...stats.map((s, i) => cell(s, get, unit, up, i)))),
        ),
      ),
      stats.some((s) => s.typed) ? h('p.small.muted', 'Typed tellings have no pause or pronunciation numbers.') : null,
    );
  }

  function correctionView(c: Correction): Node[] {
    if (!c.mistakes.length && !c.natural) return [h('p.ok.small', '✓ Nice — no corrections.')];
    const nodes: Node[] = [];
    if (c.mistakes.length) {
      nodes.push(
        h(
          'ul.mistakes',
          ...c.mistakes.map((m) =>
            h(
              'li',
              h(`span.tag.${m.category}`, CATEGORY_LABEL[m.category]),
              h('s', m.original),
              ' → ',
              h('strong', m.corrected),
              m.explanation ? h('div.small.muted', m.explanation) : null,
            ),
          ),
        ),
      );
    }
    if (c.natural) nodes.push(h('p.natural', h('span.small.muted', 'Sounds more natural as: '), c.natural));
    return nodes;
  }

  /** Repeat-it on the most important fix. A monologue is long, so only the fixed phrase is repeated. */
  function repeatIt(c: Correction, mistakeId: string | undefined, container: HTMLElement): Promise<void> {
    const target = c.mistakes[c.top].corrected;
    return new Promise((resolve) => {
      const result = h('div.small');
      const sayBtn = h('button.primary', { type: 'button' }, '🎤 Say it');
      const skipBtn = h('button.link', { type: 'button', onclick: () => (card.querySelector('.row')?.remove(), resolve()) }, 'Skip');
      const card = h('div.repeat', h('p.small.muted', 'Say it right:'), h('p.target', target), h('div.row', sayBtn, skipBtn), result);
      container.append(card);
      sayBtn.onclick = async () => {
        sayBtn.disabled = true;
        result.textContent = 'Listening…';
        try {
          const heard = await scoreAgainst(target, locale);
          const score = heard.pron?.pron ?? 0;
          const pass = !!heard.text && score >= REPEAT_PASS_SCORE;
          result.replaceChildren(
            h('p', pass ? `✓ ${score}/100 — well done!` : `${score}/100 — try once more or continue.`),
            ...(heard.pron?.words.length
              ? [h('p.words', ...heard.pron.words.map((w) => h(`span.w.${w.score >= 80 ? 'good' : w.score >= 60 ? 'fair' : 'poor'}`, `${w.word} `)))]
              : []),
          );
          if (mistakeId) {
            const { error } = await supabase.from('charla_mistakes').update({ repeat_score: score }).eq('id', mistakeId);
            if (error) console.warn('repeat score not saved', error);
          }
          skipBtn.textContent = 'Continue';
          sayBtn.disabled = pass;
        } catch (e) {
          result.textContent = `Could not score (${(e as Error).message}).`;
          sayBtn.disabled = false;
        }
      };
    });
  }

  // ---------------------------------------------------------------- data

  async function frequentCategories(): Promise<string[]> {
    const { data } = await supabase
      .from('charla_mistakes')
      .select('category')
      .eq('user_id', profile.user_id)
      .eq('resolved', false)
      .order('created_at', { ascending: false })
      .limit(50);
    const counts = new Map<string, number>();
    for (const r of data ?? []) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([c]) => c);
  }

  async function saveMistakes(c: Correction, turnId?: string): Promise<(string | undefined)[]> {
    if (!c.mistakes.length) return [];
    const explainsNative = profile.explain_lang === profile.native_lang;
    const rows = c.mistakes.map((m) => ({
      session_id: sessionId,
      turn_id: turnId ?? null,
      original: m.original,
      corrected: m.corrected,
      category: m.category,
      skill: m.category === 'pronunciation' ? 'pronunciation' : SKILL,
      explanation_native: explainsNative ? m.explanation : null,
      explanation_target: explainsNative ? null : m.explanation,
    }));
    const { data, error } = await supabase.from('charla_mistakes').insert(rows).select('id');
    if (error) console.warn('mistakes not saved', error);
    return (data ?? []).map((r) => r.id as string);
  }

  /** Fluency numbers per telling live in the session's plan, for the progress page. */
  function savePlan() {
    const plan = { rounds_planned: ROUND_SECONDS, rounds: rounds.map((r) => ({ turn_id: r.turnId ?? null, ...r.stats })) };
    return supabase.from('charla_sessions').update({ plan }).eq('id', sessionId);
  }

  async function keepAwake() {
    try {
      const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } };
      wakeLock = (await nav.wakeLock?.request('screen')) ?? null;
    } catch {
      /* not supported */
    }
  }

  async function end() {
    clearInterval(countdown);
    recording?.cancel();
    recording = null;
    void wakeLock?.release().catch(() => {});
    await savePlan();
    await supabase.from('charla_sessions').update({ ended_at: new Date().toISOString() }).eq('id', sessionId);
    const s = rounds.map((r) => r.stats.wpm);
    toast(rounds.length > 1 ? `Saved: ${rounds.length} tellings, ${s[0]} → ${s[s.length - 1]} words per minute.` : 'Session saved.');
    renderHome(profile);
  }
}

/** Keep the live transcript short so the learner looks at the clock, not the text. */
function lastWords(text: string) {
  const words = text.split(/\s+/);
  return (words.length > 12 ? '… ' : '') + words.slice(-12).join(' ');
}
