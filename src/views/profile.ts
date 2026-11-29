import { h, mount, toast } from '../dom';
import { LOCALES, langName } from '../lang';
import { DEFAULT_SETTINGS, saveProfile, supabase, type Profile } from '../supabase';
import { route } from '../main';

function localeSelect(value: string) {
  return h(
    'select',
    ...Object.keys(LOCALES).map((code) => h('option', { value: code, selected: code === value }, `${langName(code)} — ${code}`)),
  );
}

/** First-run setup (profile === null) or settings editing. */
export function renderProfile(profile: Profile | null, userId: string, email: string) {
  const isNew = !profile;
  const p: Profile = profile ?? {
    user_id: userId,
    display_name: email.split('@')[0],
    native_lang: 'es-MX',
    target_lang: 'en-US',
    explain_lang: 'es-MX',
    levels: {},
    settings: { ...DEFAULT_SETTINGS },
  };
  const name = h('input', { value: p.display_name, required: true });
  const native = localeSelect(p.native_lang);
  const target = localeSelect(p.target_lang);
  const explainNative = h('input', { type: 'checkbox', checked: p.explain_lang === p.native_lang });
  const speed = h('input', { type: 'range', min: 0.7, max: 1.5, step: 0.05, value: p.settings.voice_speed });
  const mute = h('input', { type: 'checkbox', checked: p.settings.mute });
  const save = h('button.primary', { type: 'submit' }, isNew ? 'Start practising' : 'Save');

  const form = h(
    'form.card',
    {
      onsubmit: async (e: Event) => {
        e.preventDefault();
        if (native.value === target.value) return toast('Pick a different language to practise.');
        save.disabled = true;
        const next: Profile = {
          ...p,
          display_name: name.value.trim(),
          native_lang: native.value,
          target_lang: target.value,
          explain_lang: explainNative.checked ? native.value : target.value,
          settings: { ...p.settings, voice_speed: Number(speed.value), mute: mute.checked },
        };
        try {
          await saveProfile(next, isNew);
          void route();
        } catch (err) {
          const m = (err as Error).message;
          toast(/row-level security/i.test(m) ? 'This email is not invited to Charla yet. Ask Sergio to add it.' : `Could not save: ${m}`);
          save.disabled = false;
        }
      },
    },
    h('label', 'Your name', name),
    h('label', 'I speak', native),
    h('label', 'I am practising', target),
    h('label.row', explainNative, 'Explain corrections in my language'),
    h('label', 'Voice speed', speed),
    h('label.row', mute, 'Mute the tutor voice'),
    save,
    !isNew && h('button.link', { type: 'button', onclick: () => void route() }, 'Cancel'),
    !isNew && h('button.link', { type: 'button', onclick: () => supabase.auth.signOut() }, 'Sign out'),
  );
  mount(h('header.hero', h('h1', isNew ? 'Welcome to Charla' : 'Settings')), form);
}
