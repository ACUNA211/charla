import { h, mount } from '../dom';
import { langName } from '../lang';
import { supabase, type Difficulty, type Profile } from '../supabase';
import { renderProfile } from './profile';
import { renderConversation } from './conversation';
import { renderExplain } from './explain';
import { renderProgress } from './progress';
import { renderRepeat } from './repeat';
import { renderListenAnswer } from './listen';
import { renderTellMe } from './tellme';
import { renderFixIt } from './fixit';
import { renderLevelCheck } from './levelcheck';

// Starter prompts until the prompts library lands. They are instructions to the
// tutor, so the tutor can follow them in any target language.
const STARTERS = [
  'You are the parent of a 7-year-old with autism at an IEP meeting. You are worried about speech therapy hours. I am the school psychologist.',
  'You are a colleague at school. Ask me about my week and my students.',
  'You are interviewing me for a school psychologist job.',
  'Chat with me about my weekend plans.',
];

export function renderHome(profile: Profile) {
  let difficulty: Difficulty = profile.settings.difficulty ?? 'normal';
  const topic = h('textarea', { rows: 3, placeholder: 'What should the tutor do? e.g. “Ask me about my day.”' });
  topic.value = STARTERS[new Date().getDate() % STARTERS.length];

  const diffButtons = (['easy', 'normal', 'challenge'] as Difficulty[]).map((d) =>
    h(
      'button.seg',
      {
        type: 'button',
        'aria-pressed': String(d === difficulty),
        onclick: () => {
          difficulty = d;
          diffButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(['easy', 'normal', 'challenge'][i] === d)));
        },
      },
      d[0].toUpperCase() + d.slice(1),
    ),
  );

  mount(
    h(
      'header.hero',
      h('h1', `Hi ${profile.display_name || 'there'}`),
      h('p.muted', `Practising ${langName(profile.target_lang)} · 15 minutes`),
    ),
    h(
      'section.card',
      h('h2', 'Difficulty'),
      h('div.segmented', ...diffButtons),
      h('h2', 'Conversation'),
      topic,
      h('div.chips', ...STARTERS.map((s) => h('button.chip', { type: 'button', onclick: () => (topic.value = s) }, s.split('.')[0]))),
      h(
        'button.primary',
        {
          type: 'button',
          onclick: async () => {
            const text = topic.value.trim() || STARTERS[1];
            if (difficulty !== profile.settings.difficulty) {
              profile.settings.difficulty = difficulty;
              void supabase.from('charla_profiles').update({ settings: profile.settings }).eq('user_id', profile.user_id);
            }
            renderConversation(profile, difficulty, text);
          },
        },
        'Start',
      ),
    ),
    h(
      'nav.footer',
      h('button.link', { type: 'button', onclick: () => renderExplain(profile, difficulty) }, 'Explain it'),
      h('button.link', { type: 'button', onclick: () => renderProgress(profile) }, 'Progress'),
      h('button.link', { type: 'button', onclick: () => void renderRepeat(profile, difficulty) }, 'Repeat after me'),
      h('button.link', { type: 'button', onclick: () => renderListenAnswer(profile, difficulty) }, 'Listen & answer'),
      h('button.link', { type: 'button', onclick: () => renderTellMe(profile) }, 'Tell me about'),
      h('button.link', { type: 'button', onclick: () => void renderFixIt(profile) }, 'Fix-it drill'),
      h('button.link', { type: 'button', onclick: () => renderProfile(profile, profile.user_id, '') }, 'Settings'),
      h('button.link', { type: 'button', onclick: () => void renderLevelCheck(profile) }, Object.keys(profile.levels ?? {}).length ? 'Redo level check' : 'Level check'),
      h('button.link', { type: 'button', onclick: () => supabase.auth.signOut() }, 'Sign out'),
    ),
  );
}
