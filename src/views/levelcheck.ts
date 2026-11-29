// Level check: a relaxed ~6 minute placement chat that gets gradually harder,
// then one listening item, then a CEFR level per skill saved to the profile.
import { h, mount, toast } from '../dom';
import { langName } from '../lang';
import {
  LEVEL_CHECK_MS,
  MIN_ANSWERS,
  PLAN,
  azureAverages,
  cleanListening,
  listeningMessages,
  questionMessages,
  ratingMessages,
  toLevels,
  type LcTurn,
  type ListeningItem,
  type Phase,
} from '../levelcheck';
import { CEFR, SKILLS, SKILL_LABEL, getLevels, levelsEmpty, saveLevels, suggestDifficulty, today, type Levels } from '../levels';
import { llm, parseJson } from '../llm';
import { listen, speak, type Heard, type Listening, type Speaking } from '../speech';
import { supabase, type Profile } from '../supabase';
import { renderHome } from './home';

const MODE = 'level_check';
const SKIP_KEY = 'charla_levelcheck_skipped';

/** On first sign-in with no levels yet: offer the check (skippable for this browser session). */
export function shouldOfferLevelCheck(profile: Profile): boolean {
  if (!levelsEmpty(profile)) return false;
  try {
    return sessionStorage.getItem(SKIP_KEY) !== profile.user_id;
  } catch {
    return true;
  }
}

export function renderLevelOffer(profile: Profile) {
  mount(
    h('header.hero', h('h1', `Welcome${profile.display_name ? `, ${profile.display_name}` : ''}`), h('p.muted', 'First, a quick level check')),
    h(
      'section.card',
      h(
        'p',
        `A relaxed 6-minute chat in ${langName(profile.target_lang)}. The questions get a little harder as you go — that is on purpose, so just do your best. ` +
          'No corrections this time. At the end you get a level (A1–C2) for each skill, and Charla picks a difficulty for you.',
      ),
      h('button.primary', { type: 'button', onclick: () => void renderLevelCheck(profile) }, 'Start level check'),
      h(
        'button.link',
        {
          type: 'button',
          onclick: () => {
            try {
              sessionStorage.setItem(SKIP_KEY, profile.user_id);
            } catch {
              /* storage blocked: skipping still works for now */
            }
            renderHome(profile);
          },
        },
        'Skip for now',
      ),
    ),
  );
}

export async function renderLevelCheck(profile: Profile) {
  const locale = profile.target_lang;
  const turns: LcTurn[] = [];
  let speaking: Speaking | null = null;
  let listening: Listening | null = null;
  let busy = false;
  let finished = false;
  let stage: 'chat' | 'listening' = 'chat';
  let listenItem: { item: ListeningItem; level: string } | null = null;
  const startedAt = Date.now();

  const log = h('main.log', { 'aria-live': 'polite' });
  const timer = h('span.timer', '0:00');
  const progress = h('span.small.muted', 'Level check');
  const finishBtn = h('button.chip', { type: 'button', onclick: () => void finishEarly() }, 'Finish');
  const quitBtn = h('button.chip', { type: 'button', onclick: () => quit() }, 'Cancel');
  const micBtn = h('button.mic', { type: 'button', onclick: () => void toggleMic(), 'aria-label': 'Tap to talk' }, '🎤');
  const live = h('p.live.muted');
  const input = h('input', { placeholder: 'Or type your answer…', enterkeyhint: 'send' });
  const sendBtn = h('button.primary', { type: 'submit' }, 'Send');
  const composer = h(
    'form.composer',
    {
      onsubmit: (e: Event) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text || busy) return;
        input.value = '';
        void answer({ text, pron: null }, true);
      },
    },
    micBtn,
    input,
    sendBtn,
  );

  mount(h('header.bar', timer, progress, finishBtn, quitBtn), log, h('footer.dock', live, composer));

  const tick = setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    timer.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);

  const { data: sessionRow } = await supabase.from('charla_sessions').insert({ mode: MODE, difficulty: 'normal' }).select('id').single();
  const sessionId: string | undefined = sessionRow?.id;
  let turnIdx = 0;

  await ask();

  // ---------------------------------------------------------------- helpers

  function setBusy(b: boolean) {
    busy = b;
    sendBtn.disabled = b;
    micBtn.disabled = b && !listening;
  }
  function scrollDown() {
    requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }));
  }
  function stopAll() {
    clearInterval(tick);
    speaking?.stop();
    listening?.cancel();
    listening = null;
  }
  function quit() {
    finished = true;
    stopAll();
    if (sessionId) void supabase.from('charla_sessions').update({ ended_at: new Date().toISOString(), summary: 'Level check cancelled' }).eq('id', sessionId);
    renderHome(profile);
  }
  function save(t: LcTurn) {
    if (!sessionId) return;
    void supabase
      .from('charla_turns')
      .insert({ session_id: sessionId, idx: turnIdx++, role: t.role, text: t.text, pron: t.pron ?? null })
      .then(({ error }) => error && console.warn('turn not saved', error));
  }
  async function sayAloud(text: string, rate = profile.settings.voice_speed) {
    if (profile.settings.mute) return;
    speaking?.stop();
    try {
      speaking = await speak(text, locale, Math.min(1.5, Math.max(0.7, rate)));
      await speaking.done;
    } catch (e) {
      console.warn('speech failed', e);
    } finally {
      speaking = null;
    }
  }
  const answers = () => turns.filter((t) => t.role === 'learner').length;

  function nextPhase(): Phase | null {
    const n = answers();
    if (n >= PLAN.length) return null;
    const asked = turns.filter((t) => t.role === 'tutor').map((t) => t.phase);
    if (Date.now() - startedAt >= LEVEL_CHECK_MS && n >= MIN_ANSWERS) return asked.includes('winddown') ? null : 'winddown';
    return PLAN[n];
  }

  function tutorBubble(text: string, replay = true) {
    const bubble = h(
      'div.bubble.tutor',
      h('p', text),
      replay ? h('button.icon.small', { type: 'button', 'aria-label': 'Play again', onclick: () => void sayAloud(text) }, '▶') : null,
    );
    log.append(bubble);
    scrollDown();
    return bubble;
  }

  // ---------------------------------------------------------------- chat

  async function ask() {
    if (finished) return;
    const phase = nextPhase();
    if (!phase) return startListening();
    setBusy(true);
    progress.textContent = `Question ${answers() + 1} of ~${PLAN.length}`;
    const bubble = h('div.bubble.tutor', h('span.typing', '…'));
    log.append(bubble);
    scrollDown();
    let text: string;
    try {
      text = (await llm('chat', questionMessages(profile, phase, turns))).trim();
    } catch (e) {
      bubble.replaceChildren(
        h('span.muted', `The tutor could not answer (${(e as Error).message}). `),
        h('button.link', { type: 'button', onclick: () => (bubble.remove(), void ask()) }, 'Try again'),
      );
      setBusy(false);
      return;
    }
    bubble.remove();
    const turn: LcTurn = { role: 'tutor', text, phase };
    turns.push(turn);
    save(turn);
    tutorBubble(text);
    setBusy(false);
    void sayAloud(text);
  }

  async function answer(heard: Heard, typed: boolean) {
    if (finished) return;
    setBusy(true);
    if (stage === 'listening') return rate(heard.text);
    const turn: LcTurn = { role: 'learner', text: heard.text, pron: heard.pron, typed };
    turns.push(turn);
    save(turn);
    log.append(h('div.bubble.learner', h('p', heard.text)));
    scrollDown();
    await ask();
  }

  async function toggleMic() {
    if (listening) {
      const l = listening;
      listening = null;
      micBtn.classList.remove('on');
      micBtn.setAttribute('aria-label', 'Tap to talk');
      live.textContent = 'Processing…';
      const heard = await l.stop().catch((e) => {
        toast(`Speech failed: ${(e as Error).message}`);
        return { text: '', pron: null } as Heard;
      });
      live.textContent = '';
      if (heard.text) void answer(heard, false);
      else {
        toast('I did not catch that — try again or type it.');
        setBusy(false);
      }
      return;
    }
    if (busy) return;
    speaking?.stop();
    setBusy(true);
    try {
      listening = await listen(locale, (t) => (live.textContent = t));
      micBtn.classList.add('on');
      micBtn.disabled = false;
      micBtn.setAttribute('aria-label', 'Tap to stop');
      live.textContent = 'Listening… tap again when you finish.';
    } catch (e) {
      listening = null;
      setBusy(false);
      toast(`Microphone unavailable (${(e as Error).message}). You can type instead.`);
    }
  }

  async function finishEarly() {
    if (busy && !listening) return;
    if (answers() < MIN_ANSWERS) {
      toast(`Answer at least ${MIN_ANSWERS} questions so there is something to rate.`);
      return;
    }
    listening?.cancel();
    listening = null;
    micBtn.classList.remove('on');
    if (stage === 'listening') return rate('');
    return startListening();
  }

  // ---------------------------------------------------------------- listening item

  async function startListening() {
    if (finished) return;
    stage = 'listening';
    setBusy(true);
    progress.textContent = 'Listening';
    const phases = turns.filter((t) => t.role === 'tutor').map((t) => t.phase);
    const level = phases.includes('probe') || phases.includes('c1') ? 'B2' : phases.includes('check') ? 'B1' : 'A2';
    let item: ListeningItem | null = null;
    try {
      item = cleanListening(parseJson(await llm('correct', listeningMessages(profile, level), true)));
    } catch (e) {
      console.warn('listening item failed', e);
    }
    if (!item) return rate('');
    listenItem = { item, level };

    if (item.intro) tutorBubble(item.intro, false);
    const storyBox = h('div.bubble.tutor', h('p.muted', '🔊 Listen…'));
    const replayBtn = h(
      'button.icon.small',
      { type: 'button', 'aria-label': 'Play again', onclick: () => void sayAloud(item.story, 1) },
      '▶',
    );
    log.append(storyBox);
    scrollDown();
    if (item.intro) await sayAloud(item.intro);
    // The story is heard, not read: its text appears only after the answer.
    if (profile.settings.mute) storyBox.replaceChildren(h('p', item.story), h('p.small.muted', 'Sound is muted, so the story is shown as text.'));
    else {
      await sayAloud(item.story, 1);
      storyBox.replaceChildren(h('p.muted', '🔊 Story played. Tap ▶ to hear it again.'), replayBtn);
    }
    tutorBubble(item.question);
    setBusy(false);
    void sayAloud(item.question, 1);
  }

  // ---------------------------------------------------------------- rating

  async function rate(listeningReply: string) {
    if (finished) return;
    finished = true;
    stopAll();
    if (listeningReply) {
      log.append(h('div.bubble.learner', h('p', listeningReply)));
      if (listenItem) log.append(h('div.bubble.tutor', h('p.small.muted', 'The story was:'), h('p', listenItem.item.story)));
    }
    progress.textContent = 'Rating…';
    const waiting = h('p.muted', 'Working out your levels…');
    log.append(waiting);
    scrollDown();

    const azure = azureAverages(turns);
    const previous = getLevels(profile);
    let raw: Record<string, unknown> | null = null;
    try {
      raw = parseJson(
        await llm(
          'correct',
          ratingMessages({
            profile,
            turns,
            listening: listenItem ? { ...listenItem, reply: listeningReply } : null,
            azureFluency: azure?.fluency ?? null,
          }),
          true,
        ),
      );
    } catch (e) {
      waiting.textContent = `Could not rate this time (${(e as Error).message}).`;
      log.append(h('button.primary', { type: 'button', onclick: () => renderHome(profile) }, 'Back home'));
      return;
    }

    const levels: Levels = { ...toLevels(raw, azure, previous), checked_at: today(), source: 'check' };
    let saved: Levels;
    try {
      saved = await saveLevels(profile, levels);
    } catch (e) {
      waiting.textContent = `Could not save your levels (${(e as Error).message}).`;
      log.append(h('button.primary', { type: 'button', onclick: () => renderHome(profile) }, 'Back home'));
      return;
    }
    const difficulty = suggestDifficulty(saved);
    profile.settings.difficulty = difficulty;
    void supabase.from('charla_profiles').update({ settings: profile.settings }).eq('user_id', profile.user_id);
    if (sessionId) {
      void supabase
        .from('charla_sessions')
        .update({ ended_at: new Date().toISOString(), summary: saved.note ?? '', plan: { levels: saved } })
        .eq('id', sessionId);
    }
    renderResult(profile, saved, difficulty, !azure);
  }
}

function renderResult(profile: Profile, levels: Levels, difficulty: string, noAudio: boolean) {
  mount(
    h('header.hero', h('h1', 'Your levels'), h('p.muted', `${langName(profile.target_lang)} · checked ${levels.checked_at}`)),
    h(
      'section.card',
      h(
        'ul.levels',
        ...SKILLS.map((s) =>
          h('li', h('span', SKILL_LABEL[s]), h('strong.cefr', levels[s] ?? '—'), h('span.meter', h('i', { style: `width:${levelWidth(levels[s])}%` }))),
        ),
      ),
      levels.overall ? h('p', 'Overall: ', h('strong', levels.overall)) : null,
      levels.note ? h('p.small', levels.note) : null,
      noAudio ? h('p.small.muted', 'You typed your answers, so pronunciation was not measured.') : null,
      h('p.small.muted', `Difficulty set to ${difficulty[0].toUpperCase()}${difficulty.slice(1)}. This is a first estimate from a short chat; it is updated every 4 weeks from your weekly tests.`),
      h('button.primary', { type: 'button', onclick: () => renderHome(profile) }, 'Start practising'),
    ),
  );
}

function levelWidth(l?: string): number {
  const i = CEFR.indexOf((l ?? '') as (typeof CEFR)[number]);
  return i < 0 ? 0 : Math.round(((i + 1) / CEFR.length) * 100);
}
