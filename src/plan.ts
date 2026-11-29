// Session planner state (issue #6). A planned session is ~15 minutes:
// ~2 min Fix-it warm-up → ~10 min main mode → ~3 min wrap-up review.
// One charla_sessions row holds the whole plan (charla_sessions.plan).
//
// Modes do not need to know about the planner: when a planned session is
// active, the conversation loop claims the planner's session row and its
// clock (so the soft 15:00 wrap-up counts the warm-up), and every mode's
// usual "back to home" lands on the wrap-up instead (see takePlanReturn,
// called at the top of renderHome).
import { SESSION_MS } from './config';
import type { Mode, Prompt } from './prompts';
import type { Category } from './tutor';
import type { Difficulty } from './supabase';

export type Phase = 'warmup' | 'main' | 'wrapup';

/** Planned minutes per phase (SPEC "A session"). */
export const PLAN_MIN: Record<Phase, number> = { warmup: 2, main: 10, wrapup: 3 };
export const TARGET_MIN = SESSION_MS / 60000;

/** Shape stored in charla_sessions.plan for planner sessions. */
export interface SessionPlan {
  kind: 'planned';
  target_min: number;
  difficulty: Difficulty;
  prompt: { id: string | null; title: string; mode: Mode; weak_area: Category | null };
  /** Mode actually run (role_play may fall back to conversation until its view exists). */
  main_mode: Mode;
  phases: {
    name: Phase;
    planned_min: number;
    started_at?: string;
    ended_at?: string;
    skipped?: boolean;
    reviewed?: number; // warm-up items / wrap-up corrections shown
    right?: number;
  }[];
  ended_early?: boolean; // finished the main part before the 15:00 mark
  kept_going?: boolean; // carried on past 15:00
  total_min?: number;
}

export interface ActivePlan {
  sessionId: string;
  startedAt: number; // ms; the soft timer's origin
  phase: Phase;
  plan: SessionPlan;
  /** True once a conversation loop has claimed the session row. */
  claimed: boolean;
  /** Where "back to home" goes while the plan runs (the wrap-up). */
  onReturn: (() => void) | null;
}

let active: ActivePlan | null = null;

export const activePlan = () => active;
export function setActivePlan(p: ActivePlan | null) {
  active = p;
}

/**
 * For the conversation loop: the planner's session row and clock, once.
 * Returns null when no plan runs (or the row was already claimed).
 */
export function claimPlanSession(): { sessionId: string; startedAt: number } | null {
  if (!active || active.claimed || active.phase !== 'main') return null;
  active.claimed = true;
  return { sessionId: active.sessionId, startedAt: active.startedAt };
}

/** Called at the top of renderHome: while a plan runs, home means "go to the wrap-up". */
export function takePlanReturn(): boolean {
  const fn = active?.onReturn;
  if (!fn) return false;
  active!.onReturn = null;
  fn();
  return true;
}

export function newPlan(difficulty: Difficulty, prompt: Prompt, mainMode: Mode, weak: Category | null, warmup: boolean): SessionPlan {
  return {
    kind: 'planned',
    target_min: TARGET_MIN,
    difficulty,
    prompt: { id: prompt.id || null, title: prompt.title, mode: prompt.mode, weak_area: weak },
    main_mode: mainMode,
    phases: [
      { name: 'warmup', planned_min: warmup ? PLAN_MIN.warmup : 0, skipped: !warmup },
      { name: 'main', planned_min: warmup ? PLAN_MIN.main : PLAN_MIN.main + PLAN_MIN.warmup },
      { name: 'wrapup', planned_min: PLAN_MIN.wrapup },
    ],
  };
}

export function phaseOf(plan: SessionPlan, name: Phase) {
  return plan.phases.find((p) => p.name === name)!;
}

// ---------------------------------------------------------------- suggestions

export interface WeakArea {
  category: Category;
  /** Corrected forms she got wrong recently, newest first. */
  examples: string[];
}

export interface Suggestion {
  prompt: Prompt; // body may carry a focus line; id still points at the saved prompt
  reason: string;
  weak: Category | null;
}

/** Modes where a tutor leads the talk, so a focus line in the prompt can steer it. */
const TUTOR_LED: Mode[] = ['conversation', 'role_play'];

/** Short instruction that makes the tutor create chances to use the weak forms. */
export function focusLine(w: WeakArea): string {
  const ex = w.examples.slice(0, 3).map((e) => `"${e}"`).join(', ');
  return w.category === 'pronunciation'
    ? `Also steer the talk so I need to say these words: ${ex}.`
    : `Also steer the talk so I need to use: ${ex}.`;
}

/**
 * Three suggestions from the saved prompts: today's pick (favourites first),
 * one aimed at the weak area (a tutor-led prompt plus a focus line), and
 * something in a different mode. Stable within a day.
 */
export function suggest(prompts: Prompt[], weak: WeakArea | null, label: (c: Category) => string, day = dayNumber()): Suggestion[] {
  if (!prompts.length) return [];
  const rot = <T>(xs: T[], k = 0) => xs[(day + k) % xs.length];
  const used = new Set<string>();
  const out: Suggestion[] = [];
  const add = (p: Prompt | undefined, reason: string, w: WeakArea | null = null) => {
    if (!p || used.has(p.id)) return;
    used.add(p.id);
    out.push({ prompt: w ? { ...p, body: `${p.body} ${focusLine(w)}` } : p, reason, weak: w?.category ?? null });
  };

  const favs = prompts.filter((p) => p.favorite);
  add(rot(favs.length ? favs : prompts), favs.length ? 'Favourite' : "Today's pick");

  if (weak?.examples.length) {
    const led = prompts.filter((p) => TUTOR_LED.includes(p.mode) && !used.has(p.id));
    add(led.length ? rot(led, 1) : undefined, `Works on your ${label(weak.category).toLowerCase()}`, weak);
  }

  const first = out[0]?.prompt.mode;
  const other = prompts.filter((p) => p.mode !== first && !used.has(p.id));
  add(other.length ? rot(other, 2) : undefined, 'Something different');

  const rest = prompts.filter((p) => !used.has(p.id));
  for (let k = 3; out.length < 3 && rest.length; k++) {
    const p = rot(rest, k);
    rest.splice(rest.indexOf(p), 1);
    add(p, 'Another idea');
  }
  return out;
}

/** The most frequent category among recent unresolved mistakes, with its examples. */
export function weakAreaFrom(rows: { category: Category; corrected: string }[]): WeakArea | null {
  if (!rows.length) return null;
  const counts = new Map<Category, number>();
  for (const r of rows) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
  const category = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const examples = [...new Set(rows.filter((r) => r.category === category).map((r) => r.corrected.trim()))]
    .filter((e) => e && e.split(/\s+/).length <= 6)
    .slice(0, 3);
  return { category, examples };
}

export function dayNumber(d = new Date()) {
  return Math.floor((d.getTime() - d.getTimezoneOffset() * 60000) / 86_400_000);
}

export const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
