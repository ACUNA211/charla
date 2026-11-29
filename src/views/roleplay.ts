// Role-play mode (issue #7): the tutor plays a character from a prompt and stays
// in role; the learner plays herself. Reuses the conversation loop, so the
// per-turn corrections and Repeat-it step are the same as Conversation.
import { h } from '../dom';
import type { Prompt } from '../prompts';
import type { Difficulty, Profile } from '../supabase';
import { renderConversation } from './conversation';

/** Kept short: it goes into every tutor request (Groq free-tier limits). */
const ROLE_PLAY_RULE =
  'Role-play: you play the character in the scenario; the learner plays herself. In your first turn only, state the setup and your role in 1 short sentence, then start in character. After that stay in character; never mention being a tutor or AI.';

export function renderRolePlay(profile: Profile, difficulty: Difficulty, prompt: Pick<Prompt, 'id' | 'title' | 'body'>) {
  const intro = h('details.situation', { open: true }, h('summary', `Role-play: ${prompt.title}`), h('p', prompt.body));
  return renderConversation(profile, difficulty, prompt.body, {
    mode: 'role_play',
    skill: 'interaction',
    intro,
    promptId: prompt.id || undefined,
    rule: ROLE_PLAY_RULE,
  });
}
