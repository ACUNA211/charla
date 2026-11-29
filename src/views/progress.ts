import { h, mount, toast } from '../dom';
import { langName } from '../lang';
import { supabase, type Profile } from '../supabase';
import { renderHome } from './home';

// Progress page: streak, per-skill level, weak areas, weekly test trend and
// recent sessions. Read-only, so a viewer (charla_viewers) can open the
// owner's page too; RLS (charla_can_read) decides what they may read.

interface SessionRow {
  started_at: string;
  ended_at: string | null;
  mode: string;
  difficulty: string;
  prompt_text: string | null;
}
interface MistakeRow {
  category: string;
  original: string;
  corrected: string;
  resolved: boolean;
  times_seen: number;
}
interface TestRow {
  week_start: string;
  score: number | null;
}
interface Owner {
  user_id: string;
  name: string;
}

const CATEGORY_LABEL: Record<string, string> = {
  grammar: 'Grammar',
  vocabulary: 'Vocabulary / wrong word',
  native_word: 'Native-language word',
  pronunciation: 'Pronunciation',
};
const SKILL_LABEL: Record<string, string> = {
  speaking: 'Speaking accuracy',
  accuracy: 'Speaking accuracy',
  fluency: 'Fluency',
  vocabulary: 'Vocabulary range',
  pronunciation: 'Pronunciation',
  listening: 'Listening',
  overall: 'Overall',
};

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Consecutive local days with a session, ending today (or yesterday if not practised yet today). */
export function streak(dates: Date[]): number {
  const days = new Set(dates.map(dayKey));
  const d = new Date();
  if (!days.has(dayKey(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (days.has(dayKey(d))) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

/** Owners whose progress this user may view: themselves plus charla_viewers rows. */
async function loadOwners(me: Profile): Promise<Owner[]> {
  const owners: Owner[] = [{ user_id: me.user_id, name: 'Me' }];
  const { data, error } = await supabase.from('charla_viewers').select('owner_id').eq('viewer_id', me.user_id);
  if (error || !data?.length) return owners;
  const ids = data.map((r) => r.owner_id as string).filter((id) => id !== me.user_id);
  if (!ids.length) return owners;
  const { data: profs } = await supabase.from('charla_profiles').select('user_id, display_name').in('user_id', ids);
  for (const id of ids) {
    const p = profs?.find((x) => x.user_id === id);
    owners.push({ user_id: id, name: (p?.display_name as string) || 'Learner' });
  }
  return owners;
}

/** charla_tests is created by the weekly-test issue; treat a missing table as "no tests yet". */
async function loadTests(userId: string): Promise<TestRow[]> {
  try {
    const { data, error } = await supabase
      .from('charla_tests')
      .select('week_start, score')
      .eq('user_id', userId)
      .order('week_start', { ascending: true })
      .limit(26);
    if (error) return [];
    return (data ?? []).filter((t) => t.score !== null && t.score !== undefined) as TestRow[];
  } catch {
    return [];
  }
}

export async function renderProgress(me: Profile, ownerId = me.user_id) {
  mount(h('p.muted', 'Loading progress…'));
  const owners = await loadOwners(me);
  if (!owners.some((o) => o.user_id === ownerId)) ownerId = me.user_id;

  const [profRes, sessRes, mistRes, tests] = await Promise.all([
    ownerId === me.user_id
      ? Promise.resolve({ data: me, error: null })
      : supabase.from('charla_profiles').select('*').eq('user_id', ownerId).maybeSingle(),
    supabase
      .from('charla_sessions')
      .select('started_at, ended_at, mode, difficulty, prompt_text')
      .eq('user_id', ownerId)
      .order('started_at', { ascending: false })
      .limit(400),
    supabase
      .from('charla_mistakes')
      .select('category, original, corrected, resolved, times_seen')
      .eq('user_id', ownerId)
      .order('created_at', { ascending: false })
      .limit(1000),
    loadTests(ownerId),
  ]);
  const err = profRes.error || sessRes.error || mistRes.error;
  if (err) toast(`Could not load progress: ${err.message}`);

  const profile = profRes.data as Profile | null;
  const sessions = (sessRes.data ?? []) as SessionRow[];
  const mistakes = (mistRes.data ?? []) as MistakeRow[];
  const viewing = ownerId !== me.user_id;
  const name = owners.find((o) => o.user_id === ownerId)?.name ?? '';

  const picker =
    owners.length > 1
      ? h(
          'label',
          'Showing progress for',
          (() => {
            const sel = h('select', { onchange: () => renderProgress(me, sel.value) });
            for (const o of owners) sel.append(h('option', { value: o.user_id, selected: o.user_id === ownerId }, o.name));
            return sel;
          })(),
        )
      : null;

  mount(
    h(
      'header.hero',
      h('h1', viewing ? `${name}'s progress` : 'Your progress'),
      profile ? h('p.muted', `Practising ${langName(profile.target_lang)}${viewing ? ' · read-only' : ''}`) : null,
      picker,
    ),
    summaryCard(sessions),
    levelsCard(profile),
    weakAreasCard(mistakes),
    testsCard(tests),
    recentCard(sessions),
    h('nav.footer', h('button.link', { type: 'button', onclick: () => renderHome(me) }, 'Back')),
  );
}

function minutes(s: SessionRow): number {
  if (!s.ended_at) return 0;
  return Math.max(0, Math.round((new Date(s.ended_at).getTime() - new Date(s.started_at).getTime()) / 60000));
}

function summaryCard(sessions: SessionRow[]) {
  const n = streak(sessions.map((s) => new Date(s.started_at)));
  const weekAgo = Date.now() - 7 * 864e5;
  const thisWeek = sessions.filter((s) => new Date(s.started_at).getTime() >= weekAgo);
  const stat = (value: string | number, label: string) => h('div.stat', h('strong', String(value)), h('span.muted.small', label));
  return h(
    'section.card',
    h(
      'div.stats',
      stat(n, 'day streak'),
      stat(thisWeek.length, 'sessions this week'),
      stat(thisWeek.reduce((a, s) => a + minutes(s), 0), 'minutes this week'),
    ),
  );
}

function levelsCard(profile: Profile | null) {
  const levels = Object.entries(profile?.levels ?? {}).filter(([, v]) => typeof v === 'string' && v);
  return h(
    'section.card',
    h('h2', 'Level by skill'),
    levels.length
      ? h(
          'ul.levels',
          ...levels.map(([k, v]) => h('li', h('span', SKILL_LABEL[k] ?? k), h('strong', v))),
        )
      : h('p.muted', 'No level check yet.'),
  );
}

function weakAreasCard(mistakes: MistakeRow[]) {
  const open = mistakes.filter((m) => !m.resolved);
  const fixed = mistakes.length - open.length;
  const groups = new Map<string, MistakeRow[]>();
  for (const m of open) groups.set(m.category, [...(groups.get(m.category) ?? []), m]);
  const ranked = [...groups.entries()]
    .map(([cat, rows]) => ({ cat, rows, weight: rows.reduce((a, r) => a + (r.times_seen || 1), 0) }))
    .sort((a, b) => b.weight - a.weight);
  return h(
    'section.card',
    h('h2', 'Weak areas'),
    h('p.muted.small', `${open.length} to practise · ${fixed} fixed`),
    ranked.length
      ? h(
          'div.weak',
          ...ranked.map(({ cat, rows }) =>
            h(
              'div.weak-area',
              h('p', h(`span.tag.${cat}`, CATEGORY_LABEL[cat] ?? cat), ` ${rows.length}`),
              h(
                'ul.mistakes',
                ...[...rows]
                  .sort((a, b) => (b.times_seen || 1) - (a.times_seen || 1))
                  .slice(0, 3)
                  .map((r) => h('li', h('s', r.original), ' → ', r.corrected)),
              ),
            ),
          ),
        )
      : h('p.muted', 'No open mistakes. Nice!'),
  );
}

function testsCard(tests: TestRow[]) {
  if (!tests.length) return h('section.card', h('h2', 'Weekly tests'), h('p.muted', 'No tests yet.'));
  // Scores are stored as 0–100; a 0–1 fraction is scaled up just in case.
  const pct = (s: number) => Math.round(s <= 1 ? s * 100 : Math.min(100, s));
  const last = pct(tests[tests.length - 1].score ?? 0);
  const prev = tests.length > 1 ? pct(tests[tests.length - 2].score ?? 0) : null;
  const delta = prev === null ? '' : ` (${last - prev >= 0 ? '+' : ''}${last - prev} vs last week)`;
  return h(
    'section.card',
    h('h2', 'Weekly tests'),
    h('p.muted.small', `Latest: ${last}%${delta}`),
    h(
      'div.trend',
      { role: 'img', 'aria-label': `Weekly test scores: ${tests.map((t) => pct(t.score ?? 0) + '%').join(', ')}` },
      ...tests.map((t) => {
        const p = pct(t.score ?? 0);
        const d = new Date(t.week_start + 'T00:00:00');
        return h(
          'div.trend-col',
          { title: `${t.week_start}: ${p}%` },
          h('span.small', `${p}`),
          h('div.trend-track', h('div.trend-bar', { style: `height:${Math.max(4, p)}%` })),
          h('span.small.muted', `${d.getMonth() + 1}/${d.getDate()}`),
        );
      }),
    ),
  );
}

function recentCard(sessions: SessionRow[]) {
  const recent = sessions.slice(0, 10);
  return h(
    'section.card',
    h('h2', 'Recent sessions'),
    recent.length
      ? h(
          'ul.sessions',
          ...recent.map((s) => {
            const d = new Date(s.started_at);
            const m = minutes(s);
            const topic = (s.prompt_text ?? '').trim();
            return h(
              'li',
              h(
                'div',
                h('strong', d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })),
                h('span.muted.small', ` · ${s.mode} · ${s.difficulty}${m ? ` · ${m} min` : ''}`),
              ),
              topic ? h('p.muted.small', topic.length > 90 ? topic.slice(0, 90) + '…' : topic) : null,
            );
          }),
        )
      : h('p.muted', 'No sessions yet.'),
  );
}
