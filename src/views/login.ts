import { h, mount } from '../dom';
import { supabase } from '../supabase';

export function renderLogin() {
  const email = h('input', { type: 'email', required: true, placeholder: 'you@example.com', autocomplete: 'email' });
  const msg = h('p.muted');
  const btn = h('button.primary', { type: 'submit' }, 'Email me a sign-in link');
  const form = h(
    'form.card',
    {
      onsubmit: async (e: Event) => {
        e.preventDefault();
        btn.disabled = true;
        msg.textContent = 'Sending…';
        const { error } = await supabase.auth.signInWithOtp({
          email: email.value.trim(),
          // Sign-ups are off: only invited users get a link.
          options: { shouldCreateUser: false, emailRedirectTo: location.origin + import.meta.env.BASE_URL },
        });
        btn.disabled = false;
        msg.textContent = error
          ? `Could not send the link: ${error.message}. Is this email invited?`
          : 'Check your email and open the link on this device.';
      },
    },
    h('label', 'Email', email),
    btn,
    msg,
  );
  mount(h('header.hero', h('h1', 'Charla'), h('p.muted', '15 minutes of speaking practice a day.')), form);
}
