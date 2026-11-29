// Prompts library view (issue #4): list, filter, add, edit, delete, favourite,
// and start a session from a prompt.
import { h, mount, toast } from '../dom';
import {
  MODES,
  addPrompt,
  deletePrompt,
  loadPrompts,
  normalizeTags,
  setFavorite,
  updatePrompt,
  type Mode,
  type Prompt,
} from '../prompts';
import type { Profile } from '../supabase';
import { renderConversation } from './conversation';
import { renderHome } from './home';
import { renderRolePlay } from './roleplay';

export async function renderPrompts(profile: Profile) {
  let prompts: Prompt[] = [];
  let filter = ''; // '' = all, '*' = favourites, else a tag
  const list = h('div.prompt-list', h('p.muted', 'Loading…'));
  const filters = h('div.chips');
  const editorSlot = h('div');

  mount(
    h(
      'header.hero',
      h('h1', 'Prompts'),
      h('p.muted', 'Instructions for the tutor: a topic to chat about or a role to play.'),
    ),
    h(
      'div.prompt-actions',
      h('button.primary', { type: 'button', onclick: () => openEditor(null) }, '+ New prompt'),
    ),
    editorSlot,
    filters,
    list,
    h('nav.footer', h('button.link', { type: 'button', onclick: () => renderHome(profile) }, 'Back')),
  );

  try {
    prompts = await loadPrompts(profile.user_id);
  } catch (e) {
    toast(`Could not load prompts: ${(e as Error).message}`);
  }
  draw();

  function sorted() {
    return [...prompts].sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.created_at.localeCompare(b.created_at));
  }

  function draw() {
    const tags = [...new Set(prompts.flatMap((p) => p.tags))].sort();
    if (filter && filter !== '*' && !tags.includes(filter)) filter = '';
    const chip = (value: string, label: string) =>
      h('button.chip', { type: 'button', 'aria-pressed': String(filter === value), onclick: () => ((filter = value), draw()) }, label);
    filters.replaceChildren(chip('', 'All'), chip('*', '★ Favourites'), ...tags.map((t) => chip(t, `#${t}`)));

    const shown = sorted().filter((p) => !filter || (filter === '*' ? p.favorite : p.tags.includes(filter)));
    list.replaceChildren(...(shown.length ? shown.map(card) : [h('p.muted', 'No prompts here yet.')]));
  }

  function card(p: Prompt) {
    const star = h(
      'button.icon.star',
      {
        type: 'button',
        title: p.favorite ? 'Remove from favourites' : 'Add to favourites',
        'aria-pressed': String(p.favorite),
        onclick: async () => {
          p.favorite = !p.favorite;
          draw();
          try {
            await setFavorite(p.id, p.favorite);
          } catch (e) {
            p.favorite = !p.favorite;
            draw();
            toast(`Could not save: ${(e as Error).message}`);
          }
        },
      },
      p.favorite ? '★' : '☆',
    );
    return h(
      'article.card.prompt',
      h('div.prompt-head', star, h('h3', p.title), h('span.prompt-mode', MODES[p.mode] ?? p.mode)),
      h('p', p.body),
      p.tags.length ? h('p.muted.prompt-tags', p.tags.map((t) => `#${t}`).join(' ')) : null,
      h(
        'div.prompt-buttons',
        h(
          'button.primary',
          {
            type: 'button',
            onclick: () => {
              const difficulty = profile.settings.difficulty ?? 'normal';
              if (p.mode === 'role_play') return renderRolePlay(profile, difficulty, p);
              return renderConversation(profile, difficulty, p.body, { mode: 'conversation', skill: 'interaction', promptId: p.id });
            },
          },
          'Start',
        ),
        h('button.link', { type: 'button', onclick: () => openEditor(p) }, 'Edit'),
        h(
          'button.link',
          {
            type: 'button',
            onclick: async () => {
              if (!confirm(`Delete “${p.title}”?`)) return;
              try {
                await deletePrompt(p.id);
                prompts = prompts.filter((x) => x.id !== p.id);
                draw();
              } catch (e) {
                toast(`Could not delete: ${(e as Error).message}`);
              }
            },
          },
          'Delete',
        ),
      ),
    );
  }

  function openEditor(p: Prompt | null) {
    const title = h('input', { value: p?.title ?? '', required: true, maxLength: 80 });
    const body = h('textarea', {
      rows: 4,
      required: true,
      maxLength: 600, // the body goes into every tutor request; keep it short
      placeholder: 'e.g. “You are a parent at an IEP meeting. I am the school psychologist.”',
    });
    body.value = p?.body ?? '';
    const mode = h(
      'select',
      ...(Object.keys(MODES) as Mode[]).map((m) => h('option', { value: m, selected: m === (p?.mode ?? 'conversation') }, MODES[m])),
    );
    const tags = h('input', { value: (p?.tags ?? []).join(', '), placeholder: 'work, everyday' });
    const fav = h('input', { type: 'checkbox', checked: p?.favorite ?? false });
    const save = h('button.primary', { type: 'submit' }, p ? 'Save' : 'Add prompt');
    const close = () => editorSlot.replaceChildren();

    const form = h(
      'form.card',
      {
        onsubmit: async (e: Event) => {
          e.preventDefault();
          if (!title.value.trim() || !body.value.trim()) return toast('A prompt needs a title and an instruction.');
          save.disabled = true;
          const input = {
            title: title.value,
            body: body.value,
            mode: mode.value as Mode,
            tags: tags.value.split(','),
            favorite: fav.checked,
          };
          try {
            if (p) {
              await updatePrompt(p.id, input);
              Object.assign(p, input, { title: input.title.trim(), body: input.body.trim(), tags: normalizeTags(input.tags) });
            } else {
              prompts.push(await addPrompt(profile.user_id, input));
            }
            close();
            draw();
          } catch (err) {
            toast(`Could not save: ${(err as Error).message}`);
            save.disabled = false;
          }
        },
      },
      h('h2', p ? 'Edit prompt' : 'New prompt'),
      h('label', 'Title', title),
      h('label', 'Instruction for the tutor', body),
      h('label', 'Suggested mode', mode),
      h('label', 'Tags (comma-separated)', tags),
      h('label.row', fav, 'Favourite'),
      save,
      h('button.link', { type: 'button', onclick: close }, 'Cancel'),
    );
    editorSlot.replaceChildren(form);
    title.focus();
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}
