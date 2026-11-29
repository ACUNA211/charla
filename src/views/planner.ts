// Session planner (issue #6): the home start flow and the planned ~15 min session.
//   difficulty → 3 suggested prompts (one aimed at a weak area) or a saved one
//   → ~2 min Fix-it warm-up → ~10 min main mode → ~3 min wrap-up review.
// Soft timer: the plan bar counts from the start; at 15:00 the conversation
// tutor closes naturally (tutorMessages wrapUp), she can end early or keep going.
import { SESSION_MS, REPEAT_PASS_SCORE } from '../config';
import { h, mount, toast } from '../dom';
import { scoreAgainst } from '../speech';
import { getLevels, levelsEmpty, suggestDifficulty } from '../levels';
import {
  PLAN_MIN,
  TARGET_MIN,
  activePlan,
  clock,
  newPlan,
  phaseOf,
  setActivePlan,
  suggest,
  weakAreaFrom,
  type ActivePlan,
  type Phase,
  type Suggestion,
  type WeakArea,
} from '../plan';
import { MODES, loadPrompts, type Mode, type Prompt } from '../prompts';
import { countDue, mistakeSentences, similarity, type ReviewItem } from '../srs';
import { supabase, type Difficulty, type Profile } from '../supabase';
import { highlight, type Category } from '../tutor';
import { renderConversation } from './conversation';
import { renderExplain } from './explain';
import { renderFixIt, type FixItResult } from './fixit';
import { renderHome } from './home';
import { renderListenAnswer } from './listen';
import { renderRepeat } from './repeat';
import { renderTellMe } from './tellme';

const CATEGORY_LABEL: Record<Category, string> = {
  grammar: 'Grammar',
  vocabulary: 'Word choice',
  native_word: 'Native-language words',
  pronunciation: 'Pronunciation',
};

/** What each difficulty changes (the tutor rules live in tutor.ts DIFFICULTY). */
const DIFF_NOTE: Record<Difficulty, string> = {
  easy: 'Slower voice, simple words, concrete questions, a native-language hint when you are stuck.',
  normal: 'Normal speed, everyday words, open why/how questions.',
  challenge: 'Faster voice, richer topic words, more follow-ups asking for reasons and detail.',
};

const DIFFS: Difficulty[] = ['easy', 'normal', 'challenge'];

// ================================================================ main-mode dispatch

/**
 * Start the main part of a session for a prompt. The one place that maps a
 * prompt's suggested mode to a view. role_play falls back to the conversation
 * loop (the tutor prompt already says "Stay in role") until src/views/roleplay.ts
 * is merged — add its case here.
 */
export function startMode(profile: Profile, difficulty: Difficulty, prompt: Prompt): Mode {
  switch (prompt.mode) {
    case 'tell_me_about':
      renderTellMe(profile, prompt.title);
      return 'tell_me_about';
    case 'listen_answer':
      renderListenAnswer(profile, difficulty, prompt.title);
      return 'listen_answer';
    case 'explain_it':
      renderExplain(profile, difficulty);
      return 'explain_it';
    case 'repeat_after_me':
      void renderRepeat(profile, difficulty);
      return 'repeat_after_me';
    case 'role_play': // TODO(merge): renderRolePlay(profile, difficulty, prompt, ...) once roleplay.ts lands
    case 'conversation':
    case 'fix_it':
    default: {
      const mode = prompt.mode === 'role_play' ? 'role_play' : 'conversation';
      void renderConversation(profile, difficulty, prompt.body, {
        mode,
        skill: 'interaction',
        promptId: prompt.id || undefined,
      });
      return mode;
    }
  }
}

// ================================================================ start card (home)

/** The "start today's session" card shown on home. */
export function startCard(profile: Profile): HTMLElement {
  let difficulty: Difficulty = profile.settings.difficulty ?? 'normal';
  let chosen: Suggestion | null = null;
  let prompts: Prompt[] = [];
  let suggestions: Suggestion[] = [];
  let due = 0;

  // ---- difficulty
  const levels = getLevels(profile);
  const suggested = levelsEmpty(profile) ? null : suggestDifficulty(levels);
  const diffNote = h('p.small.muted', DIFF_NOTE[difficulty]);
  const diffButtons = DIFFS.map((d) =>
    h(
      'button.seg',
      {
        type: 'button',
        'aria-pressed': String(d === difficulty),
        onclick: () => {
          difficulty = d;
          diffButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(DIFFS[i] === d)));
          diffNote.textContent = DIFF_NOTE[d];
        },
      },
      d[0].toUpperCase() + d.slice(1) + (d === suggested ? ' ★' : ''),
    ),
  );

  // ---- prompts
  const cards = h('div.plan-suggestions', h('p.muted.small', 'Finding prompts for you…'));
  const saved = h('select', { 'aria-label': 'Pick a saved prompt', onchange: () => pickSaved() });
  const own = h('textarea', { rows: 2, placeholder: 'Or write your own: what should the tutor do?' });
  own.addEventListener('input', () => {
    if (own.value.trim()) choose({ prompt: ownPrompt(own.value.trim()), reason: 'Your own', weak: null });
  });
  const planLine = h('p.plan-line.small');
  const startBtn = h('button.primary', { type: 'button', onclick: () => void start() }, 'Start 15-minute session');

  void Promise.all([
    loadPrompts(profile.user_id).catch(() => [] as Prompt[]),
    loadWeakArea(profile.user_id).catch(() => null),
    countDue(profile.user_id).catch(() => 0),
  ]).then(([ps, weak, n]) => {
    prompts = ps;
    due = n;
    suggestions = suggest(ps, weak, (c) => CATEGORY_LABEL[c]);
    renderCards(weak);
    saved.replaceChildren(
      h('option', { value: '' }, 'Pick a saved prompt…'),
      ...ps.map((p) => h('option', { value: p.id }, `${p.favorite ? '★ ' : ''}${p.title} · ${MODES[p.mode]}`)),
    );
    if (suggestions[0]) choose(suggestions[0]);
    else updatePlanLine();
  });

  function renderCards(weak: WeakArea | null) {
    if (!suggestions.length) {
      cards.replaceChildren(h('p.muted.small', 'No saved prompts yet — write your own below.'));
      return;
    }
    cards.replaceChildren(
      ...suggestions.map((s) =>
        h(
          'button.plan-pick',
          { type: 'button', 'aria-pressed': 'false', onclick: () => choose(s) },
          h('span.plan-reason.small', s.reason),
          h('strong', s.prompt.title),
          h('span.small.muted', MODES[s.prompt.mode]),
        ),
      ),
      ...(weak && !suggestions.some((s) => s.weak)
        ? [h('p.small.muted', `Weak area: ${CATEGORY_LABEL[weak.category].toLowerCase()}.`)]
        : []),
    );
  }

  function choose(s: Suggestion) {
    chosen = s;
    [...cards.querySelectorAll('.plan-pick')].forEach((b, i) => b.setAttribute('aria-pressed', String(suggestions[i] === s)));
    if (!suggestions.includes(s) && s.reason !== 'Your own') own.value = '';
    if (s.reason !== 'Saved prompt') saved.value = '';
    updatePlanLine();
  }

  function pickSaved() {
    const p = prompts.find((x) => x.id === saved.value);
    if (p) choose({ prompt: p, reason: 'Saved prompt', weak: null });
  }

  function updatePlanLine() {
    const mode = chosen ? MODES[chosen.prompt.mode] : 'Conversation';
    const warm = due > 0;
    planLine.replaceChildren(
      h('strong', 'Plan: '),
      warm ? `${PLAN_MIN.warmup} min warm-up (${due} to review) → ` : '',
      `${warm ? PLAN_MIN.main : PLAN_MIN.main + PLAN_MIN.warmup} min ${mode}`,
      chosen ? h('span.muted', ` · ${chosen.prompt.title}`) : '',
      ` → ${PLAN_MIN.wrapup} min wrap-up`,
    );
  }

  async function start() {
    const s = chosen ?? { prompt: ownPrompt(own.value.trim() || 'Ask me about my day.'), reason: 'Your own', weak: null };
    if (difficulty !== profile.settings.difficulty) {
      profile.settings.difficulty = difficulty;
      void supabase.from('charla_profiles').update({ settings: profile.settings }).eq('user_id', profile.user_id);
    }
    startBtn.disabled = true;
    await runPlan(profile, difficulty, s, due > 0);
    startBtn.disabled = false;
  }

  return h(
    'section.card.plan-start',
    h('h2', 'Difficulty'),
    h('div.segmented', ...diffButtons),
    diffNote,
    suggested ? h('p.small.muted', `★ suggested from your level check`) : null,
    h('h2', 'Today’s prompt'),
    cards,
    saved,
    h('details', h('summary.small', 'Write your own'), own),
    planLine,
    startBtn,
  );
}

function ownPrompt(body: string): Prompt {
  return { id: '', user_id: '', title: body.length > 40 ? `${body.slice(0, 40)}…` : body, body, mode: 'conversation', tags: [], favorite: false, seed: null, created_at: '' };
}

async function loadWeakArea(userId: string): Promise<WeakArea | null> {
  const { data, error } = await supabase
    .from('charla_mistakes')
    .select('category,corrected')
    .eq('user_id', userId)
    .eq('resolved', false)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  return weakAreaFrom((data ?? []) as { category: Category; corrected: string }[]);
}

// ================================================================ running a plan

async function runPlan(profile: Profile, difficulty: Difficulty, s: Suggestion, warmup: boolean) {
  const plan = newPlan(difficulty, s.prompt, s.prompt.mode, s.weak, warmup);
  const { data, error } = await supabase
    .from('charla_sessions')
    .insert({ mode: s.prompt.mode, difficulty, prompt_id: s.prompt.id || null, prompt_text: s.prompt.body, plan })
    .select('id')
    .single();
  if (error || !data) {
    toast(`Could not start a session: ${error?.message ?? 'unknown error'}`);
    return;
  }
  const state: ActivePlan = { sessionId: data.id, startedAt: Date.now(), phase: 'warmup', plan, claimed: false, onReturn: null };
  setActivePlan(state);
  showPlanBar();

  if (!warmup) return main(profile, state, s.prompt);
  enter(state, 'warmup');
  const box = h('div');
  mount(h('header.hero', h('h1', 'Warm-up'), h('p.muted', `About ${PLAN_MIN.warmup} minutes on old mistakes. Skip any time.`)), box);
  void renderFixIt(profile, {
    maxMinutes: PLAN_MIN.warmup,
    sessionId: state.sessionId,
    container: box,
    onDone: (r: FixItResult) => {
      Object.assign(phaseOf(plan, 'warmup'), { reviewed: r.reviewed, right: r.right, skipped: r.reviewed === 0 });
      main(profile, state, s.prompt);
    },
  });
}

function main(profile: Profile, state: ActivePlan, prompt: Prompt) {
  if (activePlan() !== state) return;
  leave(state, 'warmup');
  enter(state, 'main');
  // Every mode returns via renderHome; while the plan runs that means the wrap-up.
  state.onReturn = () => void renderWrapUp(profile, state);
  state.plan.main_mode = startMode(profile, state.plan.difficulty, prompt);
  void savePlan(state);
}

function enter(state: ActivePlan, phase: Phase) {
  state.phase = phase;
  const p = phaseOf(state.plan, phase);
  p.started_at ??= new Date().toISOString();
  updatePlanBar();
}

function leave(state: ActivePlan, phase: Phase) {
  const p = phaseOf(state.plan, phase);
  if (p.started_at && !p.ended_at) p.ended_at = new Date().toISOString();
}

function savePlan(state: ActivePlan, extra: Record<string, unknown> = {}) {
  return supabase
    .from('charla_sessions')
    .update({ plan: state.plan, ...extra })
    .eq('id', state.sessionId)
    .then(({ error }) => error && console.warn('plan not saved', error));
}

// ================================================================ plan bar (soft timer)

let barTick: ReturnType<typeof setInterval> | undefined;
const PHASE_LABEL: Record<Phase, string> = { warmup: 'Warm-up', main: 'Main', wrapup: 'Wrap-up' };

function showPlanBar() {
  document.getElementById('planbar')?.remove();
  document.body.append(h('div.planbar', { id: 'planbar', role: 'status' }));
  document.body.classList.add('has-plan');
  clearInterval(barTick);
  barTick = setInterval(updatePlanBar, 1000);
  updatePlanBar();
}

function updatePlanBar() {
  const state = activePlan();
  const bar = document.getElementById('planbar');
  if (!state || !bar) return;
  const elapsed = Date.now() - state.startedAt;
  const over = elapsed >= SESSION_MS;
  bar.classList.toggle('over', over);
  const steps = (['warmup', 'main', 'wrapup'] as Phase[])
    .filter((p) => !(p === 'warmup' && phaseOf(state.plan, 'warmup').planned_min === 0))
    .map((p) => h(`span.plan-step${p === state.phase ? '.now' : ''}`, PHASE_LABEL[p]));
  const hint =
    state.phase === 'main'
      ? over
        ? 'Time’s up — tap End for the wrap-up, or keep going'
        : 'End early any time with End'
      : '';
  bar.replaceChildren(
    h('span.plan-steps', ...steps),
    h('span.plan-clock', `${clock(elapsed)} / ${TARGET_MIN}:00`),
    hint ? h('span.plan-hint.small', hint) : '',
  );
}

function hidePlanBar() {
  clearInterval(barTick);
  document.getElementById('planbar')?.remove();
  document.body.classList.remove('has-plan');
}

// ================================================================ wrap-up

async function renderWrapUp(profile: Profile, state: ActivePlan) {
  const plan = state.plan;
  leave(state, 'main');
  enter(state, 'wrapup');
  const mainMs = Date.now() - state.startedAt;
  plan.ended_early = mainMs < SESSION_MS - PLAN_MIN.wrapup * 60000;
  plan.kept_going = mainMs > SESSION_MS;

  const list = h('div.wrap-list', h('p.muted.small', 'Loading today’s corrections…'));
  const again = h('div');
  const finishBtn = h('button.primary', { type: 'button', onclick: () => void finish() }, 'Finish');
  mount(
    h('header.hero', h('h1', 'Wrap-up'), h('p.muted', `About ${PLAN_MIN.wrapup} minutes: look back at today’s corrections.`)),
    h('section.card', h('h2', 'Today’s corrections'), list),
    again,
    h('div.plan-finish', finishBtn),
  );
  void savePlan(state);

  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const { data, error } = await supabase
    .from('charla_mistakes')
    .select('id,original,corrected,category,explanation_native,explanation_target,created_at,repeat_score,turn:charla_turns(text)')
    .eq('user_id', profile.user_id)
    .gte('created_at', midnight.toISOString())
    .order('created_at', { ascending: false })
    .limit(30);
  if (error) {
    list.replaceChildren(h('p.muted.small', `Could not load corrections (${error.message}).`));
    return;
  }
  type Row = Pick<ReviewItem, 'id' | 'original' | 'corrected' | 'category' | 'explanation_native' | 'explanation_target' | 'created_at' | 'turn_text'> & {
    repeat_score: number | null;
  };
  const seen = new Set<string>();
  const rows: Row[] = (data ?? [])
    .map((r: Record<string, unknown>) => {
      const turn = Array.isArray(r.turn) ? r.turn[0] : r.turn;
      return { ...(r as unknown as Row), turn_text: (turn as { text?: string } | null)?.text ?? null };
    })
    .filter((r) => {
      const k = r.corrected.toLowerCase();
      return seen.has(k) ? false : (seen.add(k), true);
    });
  phaseOf(plan, 'wrapup').reviewed = rows.length;

  if (!rows.length) {
    list.replaceChildren(h('p.ok', '✓ No corrections today — nice work.'));
    return;
  }
  const preferNative = profile.explain_lang === profile.native_lang;
  const explain = (r: Row) => (preferNative ? r.explanation_native ?? r.explanation_target : r.explanation_target ?? r.explanation_native) ?? '';
  list.replaceChildren(
    h(
      'ul.mistakes',
      ...rows.slice(0, 8).map((r) => {
        const { wrong, right } = mistakeSentences(r, profile.target_lang);
        return h(
          'li',
          h(`span.tag.${r.category}`, CATEGORY_LABEL[r.category]),
          h('div', ...highlight(wrong, [{ ...r, explanation: '' }]).map((p) => (p.mark ? h(`mark.${p.mark}`, p.text) : p.text))),
          h('div', '→ ', h('strong', right)),
          explain(r) ? h('div.small.muted', explain(r)) : null,
        );
      }),
    ),
    rows.length > 8 ? h('p.small.muted', `…and ${rows.length - 8} more. They come back in your Fix-it drills.`) : '',
  );

  // Re-ask the top mistake of this session (research §8: top mistake re-asked in wrap-up).
  const sinceStart = rows.filter((r) => Date.parse(r.created_at) >= state.startedAt);
  const pool = sinceStart.length ? sinceStart : rows;
  const top = pool.find((r) => r.category !== 'pronunciation' && (r.repeat_score ?? 0) < REPEAT_PASS_SCORE) ?? pool[0];
  again.replaceChildren(sayAgain(profile, mistakeSentences(top, profile.target_lang), plan));

  async function finish() {
    finishBtn.disabled = true;
    leave(state, 'wrapup');
    plan.total_min = Math.round((Date.now() - state.startedAt) / 60000);
    const ended = { ended_at: new Date().toISOString() };
    // A conversation loop wrote its own running summary into this row; otherwise leave a short one.
    const summary = state.claimed ? {} : { summary: planSummary(plan) };
    await savePlan(state, { ...ended, ...summary });
    setActivePlan(null);
    hidePlanBar();
    toast(`Session done: ${plan.total_min} min. See you tomorrow!`);
    renderHome(profile);
  }
}

function planSummary(plan: ReturnType<typeof newPlan>): string {
  const w = phaseOf(plan, 'warmup');
  return [
    w.reviewed ? `Warm-up ${w.right ?? 0}/${w.reviewed}` : '',
    `${MODES[plan.main_mode]}: ${plan.prompt.title}`,
    `${phaseOf(plan, 'wrapup').reviewed ?? 0} corrections reviewed`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** One last try at the top mistake: say (or type) the corrected sentence. Practice only; the SRS is untouched. */
function sayAgain(profile: Profile, s: { wrong: string; right: string }, plan: ReturnType<typeof newPlan>): HTMLElement {
  const locale = profile.target_lang;
  const result = h('p.small');
  const input = h('input', { placeholder: 'Or type it…', enterkeyhint: 'send' });
  const micBtn = h('button.mic', { type: 'button', 'aria-label': 'Tap to talk', onclick: () => void mic() }, '🎤');
  const verdict = (text: string, score?: number) => {
    const ok = similarity(text, s.right) >= 0.8 && (score === undefined || score >= REPEAT_PASS_SCORE - 15);
    phaseOf(plan, 'wrapup').right = ok ? 1 : 0;
    result.replaceChildren(
      h('span', { class: ok ? 'ok' : 'miss' }, ok ? '✓ Got it' : 'Not quite — compare with the line above.'),
      typeof score === 'number' ? ` (${score}/100)` : '',
    );
  };
  async function mic() {
    if (micBtn.classList.contains('on')) return;
    try {
      micBtn.classList.add('on');
      result.textContent = 'Listening…';
      const heard = await scoreAgainst(s.right, locale);
      micBtn.classList.remove('on');
      if (heard.text) verdict(heard.text, heard.pron?.pron);
      else result.textContent = 'I did not catch that — try again or type it.';
    } catch (e) {
      micBtn.classList.remove('on');
      result.textContent = `Microphone unavailable (${(e as Error).message}). You can type instead.`;
    }
  }
  return h(
    'section.card.plan-again',
    h('h2', 'Once more: your top mistake'),
    h('p.small.muted', 'Say it correctly:'),
    h('p.target', s.wrong),
    h(
      'form.composer',
      {
        onsubmit: (e: Event) => {
          e.preventDefault();
          if (input.value.trim()) verdict(input.value.trim());
        },
      },
      micBtn,
      input,
      h('button.primary', { type: 'submit' }, 'Check'),
    ),
    result,
    h('details', h('summary.small', 'Show the answer'), h('p', h('strong', s.right))),
  );
}
