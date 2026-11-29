import './style.css';
import { showBreather, toast } from './dom';
import { setRateLimitListener } from './llm';
import { loadProfile, supabase } from './supabase';
import { renderLogin } from './views/login';
import { renderProfile } from './views/profile';
import { renderHome } from './views/home';
import { renderLevelOffer, shouldOfferLevelCheck } from './views/levelcheck';
import { maybeReestimateFromTests } from './levels';

setRateLimitListener(showBreather);

export async function route() {
  const { data } = await supabase.auth.getSession();
  const user = data.session?.user;
  if (!user) return renderLogin();
  try {
    const profile = await loadProfile(user.id);
    if (!profile) return renderProfile(null, user.id, user.email ?? '');
    if (shouldOfferLevelCheck(profile)) return renderLevelOffer(profile);
    void maybeReestimateFromTests(profile).catch(() => {});
    renderHome(profile);
  } catch (e) {
    toast(`Could not load your profile: ${(e as Error).message}`);
    renderLogin();
  }
}

supabase.auth.onAuthStateChange((event) => {
  if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') void route();
});
void route();
