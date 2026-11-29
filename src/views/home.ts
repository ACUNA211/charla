import { h, mount } from '../dom';
import { langName } from '../lang';
import { supabase, type Difficulty, type Profile } from '../supabase';
import { renderProfile } from './profile';
import { renderConversation } from './conversation';
import { loadPrompts, type Prompt } from '../prompts';
import { renderPrompts } from './prompts';

const FALLBACK_TOPIC = 'Ask me about my day.';

export function renderHome(profile: Profile) {
  let difficulty: Difficulty = profile.settings.difficulty ?? 'normal';
  const topic = h('textarea', { rows: 3, placeholder: 'What should the tutor do? e.g. “Ask me about my day.”' });
  // The user's saved prompts (favourites first) fill the chips; picking one links the session to it.
  let picked: Prompt | null = null;
  const pick = (p: Prompt) => ((picked = p), (topic.value = p.body));
  const chips = h('div.chips');
  void loadPrompts(profile.user_id)
    .then((prompts) => {
      const favs = prompts.filter((p) => p.favorite);
      const pool = favs.length ? favs : prompts;
      if (pool.length && !topic.value) pick(pool[new Date().getDate() % pool.length]);
      chips.replaceChildren(...prompts.slice(0, 6).map((p) => h('button.chip', { type: 'button', onclick: () => pick(p) }, p.title)));
    })
    .catch(() => {});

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
      chips,
      h(
        'button.primary',
        {
          type: 'button',
          onclick: async () => {
            const text = topic.value.trim() || FALLBACK_TOPIC;
            if (difficulty !== profile.settings.difficulty) {
              profile.settings.difficulty = difficulty;
              void supabase.from('charla_profiles').update({ settings: profile.settings }).eq('user_id', profile.user_id);
            }
            renderConversation(profile, difficulty, text, picked && picked.body === text ? picked.id : undefined);
          },
        },
        'Start',
      ),
    ),
    h(
      'nav.footer',
      h('button.link', { type: 'button', onclick: () => renderPrompts(profile) }, 'Prompts'),
      h('button.link', { type: 'button', onclick: () => renderProfile(profile, profile.user_id, '') }, 'Settings'),
      h('button.link', { type: 'button', onclick: () => supabase.auth.signOut() }, 'Sign out'),
    ),
  );
}
