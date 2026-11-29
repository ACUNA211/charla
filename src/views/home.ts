import { h, mount } from '../dom';
import { langName } from '../lang';
import { takePlanReturn } from '../plan';
import { supabase, type Difficulty, type Profile } from '../supabase';
import { renderProfile } from './profile';
import { renderExplain } from './explain';
import { renderProgress } from './progress';
import { renderRepeat } from './repeat';
import { renderListenAnswer } from './listen';
import { renderTellMe } from './tellme';
import { renderFixIt } from './fixit';
import { renderLevelCheck } from './levelcheck';
import { renderPrompts } from './prompts';
import { renderWeeklyTest } from './weeklyTest';
import { startCard } from './planner';

export function renderHome(profile: Profile) {
  // While a planned session runs, every mode's "back to home" goes to its wrap-up.
  if (takePlanReturn()) return;
  const difficulty = (): Difficulty => profile.settings.difficulty ?? 'normal';
  const mode = (label: string, go: () => unknown) => h('button.chip', { type: 'button', onclick: () => void go() }, label);

  mount(
    h(
      'header.hero',
      h('h1', `Hi ${profile.display_name || 'there'}`),
      h('p.muted', `Practising ${langName(profile.target_lang)} · 15 minutes`),
    ),
    startCard(profile),
    h(
      'details.card.single-modes',
      h('summary', 'Practise a single mode'),
      h(
        'div.chips',
        mode('Fix-it drill', () => renderFixIt(profile)),
        mode('Tell me about', () => renderTellMe(profile)),
        mode('Listen & answer', () => renderListenAnswer(profile, difficulty())),
        mode('Explain it', () => renderExplain(profile, difficulty())),
        mode('Repeat after me', () => renderRepeat(profile, difficulty())),
      ),
    ),
    h(
      'nav.footer',
      h('button.link', { type: 'button', onclick: () => renderProgress(profile) }, 'Progress'),
      h('button.link', { type: 'button', onclick: () => renderPrompts(profile) }, 'Prompts'),
      h('button.link', { type: 'button', onclick: () => void renderWeeklyTest(profile) }, new Date().getDay() === 0 ? 'Weekly test (today)' : 'Weekly test'),
      h('button.link', { type: 'button', onclick: () => renderProfile(profile, profile.user_id, '') }, 'Settings'),
      h('button.link', { type: 'button', onclick: () => void renderLevelCheck(profile) }, Object.keys(profile.levels ?? {}).length ? 'Redo level check' : 'Level check'),
      h('button.link', { type: 'button', onclick: () => supabase.auth.signOut() }, 'Sign out'),
    ),
  );
}
