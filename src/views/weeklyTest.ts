// Weekly test view (issue #13). Unlocks on Sundays; one test per week.
import { h, mount, toast } from '../dom';
import { listen, speak, type Listening } from '../speech';
import type { Profile } from '../supabase';
import {
  buildTest,
  gradeTest,
  isTestDay,
  loadTest,
  saveTest,
  weekStart,
  weeklyScores,
  type ItemKind,
  type TestItem,
  type WeeklyScore,
} from '../weeklyTest';
import { renderHome } from './home';

const KIND_LABEL: Record<ItemKind, string> = {
  fix: 'Say it correctly',
  vocab: 'Fill the gap',
  answer: 'Answer out loud',
};

function backLink(profile: Profile) {
  return h('nav.footer', h('button.link', { type: 'button', onclick: () => renderHome(profile) }, '← Home'));
}

/** Bar chart of weekly scores, oldest left. Exported so the progress page can reuse it. */
export function scoreTrend(scores: WeeklyScore[]): HTMLElement {
  if (!scores.length) return h('p.muted.small', 'No weekly tests yet.');
  return h(
    'div.trend',
    { role: 'img', 'aria-label': `Weekly test scores: ${scores.map((s) => s.score).join(', ')}` },
    ...scores.slice(-12).map((s) =>
      h(
        'div.trend-col',
        { title: `${s.week_start}: ${s.score}%` },
        h('span.small', String(s.score)),
        h('div.trend-bar', { style: `height:${Math.max(4, s.score)}%` }),
        h('span.small.muted', s.week_start.slice(5)),
      ),
    ),
  );
}

export async function renderWeeklyTest(profile: Profile) {
  mount(h('header.hero', h('h1', 'Weekly test')), h('p.muted', 'Loading…'));
  let scores: WeeklyScore[] = [];
  try {
    const [done, history] = await Promise.all([loadTest(profile.user_id), weeklyScores(profile.user_id)]);
    scores = history;
    if (done) return showResults(profile, done.items, done.score, scores);
  } catch (e) {
    toast(`Could not load tests: ${(e as Error).message}`);
  }

  const trend = h('section.card', h('h2', 'Your weekly scores'), scoreTrend(scores));
  if (!isTestDay()) {
    return mount(
      h('header.hero', h('h1', 'Weekly test'), h('p.muted', 'Unlocks on Sunday: about 10 items from this week’s practice.')),
      trend,
      backLink(profile),
    );
  }

  const start = h('button.primary', { type: 'button' }, 'Start the test');
  const msg = h('p.muted.small');
  start.onclick = async () => {
    start.disabled = true;
    msg.textContent = 'Picking this week’s items…';
    try {
      const items = await buildTest(profile);
      if (!items.length) {
        msg.textContent = 'Nothing to test yet: practise this week first, then come back.';
        return;
      }
      runTest(profile, items);
    } catch (e) {
      msg.textContent = `Could not build the test (${(e as Error).message}).`;
      start.disabled = false;
    }
  };
  mount(
    h('header.hero', h('h1', 'Weekly test'), h('p.muted', 'About 10 items from this week: fix a sentence, find the word, answer out loud.')),
    h('section.card', h('p', 'Speak each answer (or type it). You get your score at the end; misses go back into your review list.'), start, msg),
    trend,
    backLink(profile),
  );
}

function runTest(profile: Profile, items: TestItem[]) {
  const locale = profile.target_lang;
  let i = 0;
  let listening: Listening | null = null;

  const counter = h('p.muted.small');
  const label = h('h2');
  const prompt = h('p.test-prompt');
  const hint = h('p.muted.small');
  const play = h('button.icon.small', { type: 'button', 'aria-label': 'Read aloud' }, '▶');
  const answer = h('textarea', { rows: 2, placeholder: 'Tap the mic and speak, or type…' });
  const mic = h('button.mic', { type: 'button', 'aria-label': 'Tap to talk' }, '🎤');
  const next = h('button.primary', { type: 'button' }, 'Next');
  const skip = h('button.link', { type: 'button' }, 'I don’t know');

  play.onclick = async () => {
    try {
      const s = await speak(items[i].prompt.replace(/_+/g, '…'), locale, profile.settings.voice_speed);
      await s.done;
    } catch (e) {
      toast(`Could not play (${(e as Error).message}).`);
    }
  };

  mic.onclick = async () => {
    if (listening) {
      const l = listening;
      listening = null;
      mic.classList.remove('on');
      const heard = await l.stop().catch(() => ({ text: '' }));
      if (heard.text) answer.value = heard.text;
      else toast('I did not catch that — try again or type it.');
      return;
    }
    try {
      listening = await listen(locale, (t) => (answer.value = t));
      mic.classList.add('on');
    } catch (e) {
      toast(`Microphone unavailable (${(e as Error).message}). You can type instead.`);
    }
  };

  const advance = async (value: string) => {
    if (listening) {
      const heard = await listening.stop().catch(() => ({ text: '' }));
      listening = null;
      mic.classList.remove('on');
      if (heard.text && !value) value = heard.text;
    }
    items[i].answer = value.trim();
    i++;
    if (i < items.length) show();
    else void finish(profile, items);
  };
  next.onclick = () => void advance(answer.value);
  skip.onclick = () => void advance('');

  function show() {
    const it = items[i];
    counter.textContent = `${i + 1} / ${items.length}`;
    label.textContent = KIND_LABEL[it.kind];
    prompt.textContent = it.prompt;
    hint.textContent = it.hint ?? '';
    answer.value = '';
    next.textContent = i === items.length - 1 ? 'Finish' : 'Next';
  }

  mount(
    h('header.hero', h('h1', 'Weekly test'), counter),
    h('section.card', label, h('div.row', prompt, play), hint, h('div.composer', mic, answer), h('div.row', next, skip)),
  );
  show();
}

async function finish(profile: Profile, items: TestItem[]) {
  mount(h('header.hero', h('h1', 'Weekly test')), h('p.muted', 'Checking your answers…'));
  await gradeTest(profile, items);
  let score = Math.round((100 * items.filter((it) => it.ok).length) / items.length);
  try {
    score = await saveTest(profile, items);
  } catch (e) {
    toast(`Score not saved: ${(e as Error).message}`);
  }
  const scores = await weeklyScores(profile.user_id).catch(() => [] as WeeklyScore[]);
  if (!scores.some((s) => s.week_start === weekStart())) scores.push({ week_start: weekStart(), score, created_at: '' });
  showResults(profile, items, score, scores);
}

function showResults(profile: Profile, items: TestItem[], score: number, scores: WeeklyScore[]) {
  const right = items.filter((it) => it.ok).length;
  mount(
    h('header.hero', h('h1', `Weekly test: ${score}%`), h('p.muted', `${right} of ${items.length} right. Misses are back in your review list.`)),
    h(
      'section.card',
      h('h2', 'Your answers'),
      h(
        'ul.test-results',
        ...items.map((it) =>
          h(
            `li.${it.ok ? 'ok' : 'miss'}`,
            h('div.small.muted', `${it.ok ? '✓' : '✗'} ${KIND_LABEL[it.kind]}`),
            h('div', it.prompt),
            h('div', h('span.small.muted', 'You: '), it.answer || '—'),
            !it.ok && it.expected ? h('div', h('span.small.muted', 'Answer: '), h('strong', it.expected)) : null,
            it.note ? h('div.small.muted', it.note) : null,
          ),
        ),
      ),
    ),
    h('section.card', h('h2', 'Weekly trend'), scoreTrend(scores)),
    backLink(profile),
  );
}
