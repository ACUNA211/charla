// Conversation mode: the core loop every other mode builds on.
// tutor speaks → learner talks (or types) → corrections + Repeat-it → next tutor turn.
import { PRON_WORD_THRESHOLD, RECENT_TURNS, REPEAT_PASS_SCORE, SESSION_MS, SUMMARY_TRIGGER } from '../config';
import { h, mount, toast } from '../dom';
import { llm, parseJson } from '../llm';
import { listen, scoreAgainst, speak, type Heard, type Listening, type PronResult, type Speaking } from '../speech';
import { claimPlanSession } from '../plan';
import { supabase, type Difficulty, type Profile } from '../supabase';
import {
  DIFFICULTY,
  cleanCorrection,
  correctionMessages,
  highlight,
  summaryMessages,
  tutorMessages,
  type Category,
  type Correction,
  type Turn,
} from '../tutor';
import { renderHome } from './home';

const CATEGORY_LABEL: Record<Category, string> = {
  grammar: 'Grammar',
  vocabulary: 'Word choice',
  native_word: 'Native-language word',
  pronunciation: 'Pronunciation',
};
/** Lets other modes reuse this loop: saved mode/skill, plus an optional card pinned above the log. */
export interface ModeOptions {
  mode: string;
  skill: string;
  intro?: Node;
  promptId?: string;
  /** Extra line for the tutor's system prompt (e.g. role-play instructions). */
  rule?: string;
}

export async function renderConversation(
  profile: Profile,
  difficulty: Difficulty,
  topic: string,
  { mode: MODE, skill: SKILL, intro, promptId, rule }: ModeOptions = { mode: 'conversation', skill: 'interaction' },
) {
  const settings = profile.settings;
  const locale = profile.target_lang;
  const turns: Turn[] = [];
  let summary = '';
  let summarisedUpTo = 0; // turns before this index are folded into `summary`
  let wrapUpSent = false;
  let speaking: Speaking | null = null;
  let listening: Listening | null = null;
  let busy = false;
  // In a planned session (src/plan.ts) reuse its session row and clock, so the 15:00 wrap-up counts the warm-up.
  const planned = claimPlanSession();
  const startedAt = planned?.startedAt ?? Date.now();

  // ---------------------------------------------------------------- layout
  const log = h('main.log', { 'aria-live': 'polite' });
  const timer = h('span.timer', '0:00');
  const speed = h('input', {
    type: 'range',
    min: 0.7,
    max: 1.5,
    step: 0.05,
    value: settings.voice_speed,
    'aria-label': 'Voice speed',
    onchange: () => {
      settings.voice_speed = Number(speed.value);
      void saveSettings();
    },
  });
  const muteBtn = h('button.icon', { type: 'button', onclick: toggleMute }, settings.mute ? '🔇' : '🔊');
  const explainBtn = h('button.chip', { type: 'button', onclick: toggleExplain }, explainLabel());
  const endBtn = h('button.chip', { type: 'button', onclick: () => void end() }, planned ? 'End early' : 'End');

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
        void learnerTurn({ text, pron: null });
      },
    },
    micBtn,
    input,
    sendBtn,
  );

  mount(
    h('header.bar', timer, h('label.speed', '🐢', speed, '🐇'), muteBtn, explainBtn, endBtn),
    ...(intro ? [intro] : []),
    log,
    h('footer.dock', live, composer),
  );

  const tick = setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    timer.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    timer.classList.toggle('over', Date.now() - startedAt >= SESSION_MS);
    if (planned && Date.now() - startedAt >= SESSION_MS) endBtn.textContent = 'Wrap up';
  }, 1000);

  // ---------------------------------------------------------------- session row + context
  const row = { mode: MODE, difficulty, prompt_text: topic, prompt_id: promptId ?? null };
  const { data: sessionRow, error } = planned
    ? await supabase.from('charla_sessions').update(row).eq('id', planned.sessionId).select('id').single()
    : await supabase.from('charla_sessions').insert(row).select('id').single();
  if (error || !sessionRow) {
    clearInterval(tick);
    toast(`Could not start a session: ${error?.message ?? 'unknown error'}`);
    return renderHome(profile);
  }
  const sessionId: string = sessionRow.id;
  const frequent = await frequentCategories();

  await tutorTurn();

  // ---------------------------------------------------------------- helpers

  function explainLabel() {
    return profile.explain_lang === profile.native_lang ? 'Explain: native' : 'Explain: target';
  }
  async function saveSettings() {
    await supabase.from('charla_profiles').update({ settings, explain_lang: profile.explain_lang }).eq('user_id', profile.user_id);
  }
  function toggleMute() {
    settings.mute = !settings.mute;
    muteBtn.textContent = settings.mute ? '🔇' : '🔊';
    if (settings.mute) speaking?.stop();
    void saveSettings();
  }
  function toggleExplain() {
    profile.explain_lang = profile.explain_lang === profile.native_lang ? profile.target_lang : profile.native_lang;
    explainBtn.textContent = explainLabel();
    void saveSettings();
  }
  function voiceRate() {
    return Math.min(1.5, Math.max(0.7, settings.voice_speed * DIFFICULTY[difficulty].speed));
  }
  function setBusy(b: boolean) {
    busy = b;
    sendBtn.disabled = b;
    micBtn.disabled = b && !listening;
  }
  function scrollDown() {
    requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }));
  }

  async function frequentCategories(): Promise<string[]> {
    const { data } = await supabase
      .from('charla_mistakes')
      .select('category')
      .eq('user_id', profile.user_id)
      .eq('resolved', false)
      .order('created_at', { ascending: false })
      .limit(50);
    const counts = new Map<string, number>();
    for (const r of data ?? []) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([c]) => c);
  }

  async function saveTurn(turn: Turn, pron: PronResult | null): Promise<void> {
    const { data, error } = await supabase
      .from('charla_turns')
      .insert({ session_id: sessionId, idx: turns.indexOf(turn), role: turn.role, text: turn.text, pron })
      .select('id')
      .single();
    if (error) console.warn('turn not saved', error);
    turn.id = data?.id;
  }

  async function sayAloud(text: string) {
    if (settings.mute) return;
    speaking?.stop();
    try {
      speaking = await speak(text, locale, voiceRate());
      await speaking.done;
    } catch (e) {
      console.warn('speech failed', e);
    } finally {
      speaking = null;
    }
  }

  // ---------------------------------------------------------------- tutor

  async function fetchTutorReply(): Promise<string> {
    const wrapUp = !wrapUpSent && Date.now() - startedAt >= SESSION_MS;
    if (wrapUp) wrapUpSent = true;
    return llm('chat', tutorMessages({ profile, difficulty, topic, rule, summary, turns: turns.slice(summarisedUpTo), wrapUp }));
  }

  async function tutorTurn(pending?: Promise<string>) {
    setBusy(true);
    const bubble = h('div.bubble.tutor', h('span.typing', '…'));
    log.append(bubble);
    scrollDown();
    let text: string;
    try {
      text = (await (pending ?? fetchTutorReply())).trim();
    } catch (e) {
      bubble.replaceChildren(
        h('span.muted', `The tutor could not answer (${(e as Error).message}). `),
        h('button.link', { type: 'button', onclick: () => (bubble.remove(), void tutorTurn()) }, 'Try again'),
      );
      setBusy(false);
      return;
    }
    const turn: Turn = { role: 'tutor', text };
    turns.push(turn);
    bubble.replaceChildren(
      h('p', text),
      h('button.icon.small', { type: 'button', 'aria-label': 'Play again', onclick: () => void sayAloud(text) }, '▶'),
    );
    scrollDown();
    void saveTurn(turn, null);
    setBusy(false);
    void sayAloud(text);
  }

  // ---------------------------------------------------------------- learner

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
      if (heard.text) void learnerTurn(heard);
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

  async function learnerTurn(heard: Heard) {
    setBusy(true);
    const turn: Turn = { role: 'learner', text: heard.text };
    const lastTutor = [...turns].reverse().find((t) => t.role === 'tutor')?.text ?? '';
    turns.push(turn);

    const textEl = h('p', heard.text);
    const fixes = h('div.fixes', h('span.muted.small', 'Checking…'));
    const bubble = h('div.bubble.learner', textEl, heard.pron ? pronLine(heard.pron) : null);
    log.append(bubble, fixes);
    scrollDown();
    const saved = saveTurn(turn, heard.pron);

    // Corrections and the next tutor turn run in parallel (different Groq models).
    const nextReply = fetchTutorReply();
    nextReply.catch(() => {}); // handled in tutorTurn
    const lowWords = (heard.pron?.words ?? [])
      .filter((w) => w.error === 'Mispronunciation' || w.score < PRON_WORD_THRESHOLD)
      .slice(0, 4)
      .map((w) => ({ word: w.word, score: w.score }));

    let correction: Correction | null = null;
    try {
      const raw = await llm(
        'correct',
        correctionMessages({ profile, difficulty, tutorText: lastTutor, learnerText: heard.text, lowWords, frequent }),
        true,
      );
      correction = cleanCorrection(parseJson(raw), heard.text, DIFFICULTY[difficulty].maxCorrections);
    } catch (e) {
      fixes.replaceChildren(h('span.muted.small', `Corrections unavailable (${(e as Error).message}).`));
    }

    if (correction) {
      textEl.replaceChildren(
        ...highlight(heard.text, correction.mistakes).map((p) => (p.mark ? h(`mark.${p.mark}`, p.text) : p.text)),
      );
      fixes.replaceChildren(...correctionView(correction));
      await saved;
      const ids = await saveMistakes(correction, turn.id);
      scrollDown();
      if (correction.top >= 0) await repeatIt(correction, ids[correction.top], fixes);
    }

    void maybeSummarise();
    await tutorTurn(nextReply);
  }

  function pronLine(p: PronResult) {
    const parts = [`Pronunciation ${p.pron}`, `accuracy ${p.accuracy}`, `fluency ${p.fluency}`];
    if (typeof p.prosody === 'number') parts.push(`rhythm ${p.prosody}`);
    return h('p.small.muted', parts.join(' · '));
  }

  function correctionView(c: Correction): Node[] {
    if (!c.mistakes.length && !c.natural) return [h('p.ok.small', '✓ Nice — no corrections.')];
    const nodes: Node[] = [];
    if (c.mistakes.length) {
      nodes.push(
        h('p.corrected', h('span.small.muted', 'Corrected: '), c.corrected),
        h(
          'ul.mistakes',
          ...c.mistakes.map((m) =>
            h(
              'li',
              h(`span.tag.${m.category}`, CATEGORY_LABEL[m.category]),
              h('s', m.original),
              ' → ',
              h('strong', m.corrected),
              m.explanation ? h('div.small.muted', m.explanation) : null,
            ),
          ),
        ),
      );
    }
    if (c.natural) nodes.push(h('p.natural', h('span.small.muted', 'Sounds more natural as: '), c.natural));
    return nodes;
  }

  async function saveMistakes(c: Correction, turnId?: string): Promise<(string | undefined)[]> {
    if (!c.mistakes.length) return [];
    const explainsNative = profile.explain_lang === profile.native_lang;
    const rows = c.mistakes.map((m) => ({
      session_id: sessionId,
      turn_id: turnId ?? null,
      original: m.original,
      corrected: m.corrected,
      category: m.category,
      skill: m.category === 'pronunciation' ? 'pronunciation' : SKILL,
      explanation_native: explainsNative ? m.explanation : null,
      explanation_target: explainsNative ? null : m.explanation,
    }));
    const { data, error } = await supabase.from('charla_mistakes').insert(rows).select('id');
    if (error) console.warn('mistakes not saved', error);
    return (data ?? []).map((r) => r.id as string);
  }

  /** Repeat-it: the learner says the corrected sentence; Azure scores it against the text. */
  function repeatIt(c: Correction, mistakeId: string | undefined, container: HTMLElement): Promise<void> {
    const top = c.mistakes[c.top];
    // Short enough to say in one breath: the whole corrected sentence, or just the fixed phrase.
    const target = c.corrected.split(/\s+/).length <= 20 ? c.corrected : top.corrected;
    return new Promise((resolve) => {
      const result = h('div.small');
      const sayBtn = h('button.primary', { type: 'button' }, '🎤 Say it');
      const skipBtn = h('button.link', { type: 'button' }, 'Skip');
      const card = h('div.repeat', h('p.small.muted', 'Your turn — say it right:'), h('p.target', target), h('div.row', sayBtn, skipBtn), result);
      container.append(card);
      scrollDown();

      const finish = () => {
        sayBtn.disabled = true;
        skipBtn.textContent = 'Continue';
        skipBtn.onclick = () => {
          card.querySelector('.row')?.remove();
          resolve();
        };
      };
      skipBtn.onclick = () => {
        card.remove();
        resolve();
      };
      sayBtn.onclick = async () => {
        speaking?.stop();
        sayBtn.disabled = true;
        result.textContent = 'Listening…';
        try {
          const heard = await scoreAgainst(target, locale);
          const score = heard.pron?.pron ?? 0;
          const pass = !!heard.text && score >= REPEAT_PASS_SCORE;
          result.replaceChildren(
            h('p', pass ? `✓ ${score}/100 — well done!` : `${score}/100 — try once more or continue.`),
            ...(heard.pron?.words.length
              ? [h('p.words', ...heard.pron.words.map((w) => h(`span.w.${w.score >= 80 ? 'good' : w.score >= 60 ? 'fair' : 'poor'}`, `${w.word} `)))]
              : []),
          );
          if (mistakeId) {
            // Repeat-it is part of the correction, not a spaced review (research §3): store the score only.
            const { error } = await supabase.from('charla_mistakes').update({ repeat_score: score }).eq('id', mistakeId);
            if (error) console.warn('repeat score not saved', error);
          }
          if (pass) finish();
          else {
            sayBtn.disabled = false;
            skipBtn.textContent = 'Continue';
          }
        } catch (e) {
          result.textContent = `Could not score (${(e as Error).message}).`;
          sayBtn.disabled = false;
        }
        scrollDown();
      };
    });
  }

  /** Fold older turns into a running summary so Groq only sees recent turns + summary. */
  async function maybeSummarise() {
    const unsummarised = turns.length - summarisedUpTo;
    if (unsummarised <= SUMMARY_TRIGGER) return;
    const upTo = turns.length - RECENT_TURNS;
    try {
      summary = (await llm('correct', summaryMessages(profile, summary, turns.slice(summarisedUpTo, upTo)))).trim().slice(0, 600);
      summarisedUpTo = upTo;
      await supabase.from('charla_sessions').update({ summary }).eq('id', sessionId);
    } catch (e) {
      console.warn('summary failed', e);
    }
  }

  async function end() {
    clearInterval(tick);
    speaking?.stop();
    listening?.cancel();
    await supabase.from('charla_sessions').update({ ended_at: new Date().toISOString(), summary }).eq('id', sessionId);
    const { count } = await supabase.from('charla_mistakes').select('id', { count: 'exact', head: true }).eq('session_id', sessionId);
    const mins = Math.round((Date.now() - startedAt) / 60000);
    toast(`Session saved: ${mins} min, ${turns.filter((t) => t.role === 'learner').length} turns, ${count ?? 0} things to review.`);
    renderHome(profile);
  }
}
