// Listen & answer mode (main skill: listening / reception).
// Tutor reads a short text aloud (text hidden) → 3–5 comprehension questions
// answered by voice (or typing) → per-answer feedback, language corrections and
// Repeat-it → score, then the text is revealed with the key phrases highlighted.
import { PRON_WORD_THRESHOLD, REPEAT_PASS_SCORE } from '../config';
import { h, mount, toast } from '../dom';
import {
  LISTEN_TOPICS,
  checkMessages,
  cleanCheck,
  cleanListening,
  listeningLevel,
  markKeys,
  sizeFor,
  storyMessages,
  type AnswerCheck,
  type Listening,
  type Verdict,
} from '../listen';
import { llm, parseJson } from '../llm';
import { listen, scoreAgainst, speak, type Heard, type Listening as MicSession, type Speaking } from '../speech';
import { supabase, type Difficulty, type Profile } from '../supabase';
import { DIFFICULTY, highlight, type Category, type Correction } from '../tutor';
import { renderHome } from './home';

const MODE = 'listen_answer';
const SKILL = 'listening';
const CATEGORY_LABEL: Record<Category, string> = {
  grammar: 'Grammar',
  vocabulary: 'Word choice',
  native_word: 'Native-language word',
  pronunciation: 'Pronunciation',
};
const VERDICT_LABEL: Record<Verdict, string> = { right: '✓ Right', partial: '◐ Partly right', wrong: '✗ Missed' };

/** Entry screen: pick what the listening text is about. */
export function renderListenAnswer(profile: Profile, difficulty: Difficulty, initialTopic?: string) {
  const topic = h('textarea', { rows: 2, placeholder: 'What should the story be about?' });
  topic.value = initialTopic ?? LISTEN_TOPICS[Math.floor(Math.random() * LISTEN_TOPICS.length)];
  const { words, questions } = sizeFor(listeningLevel(profile), difficulty);
  mount(
    h('header.hero', h('h1', 'Listen & answer'), h('p.muted', `About ${words} words · ${questions} questions · ${difficulty}`)),
    h(
      'section.card',
      h('p.muted', 'The tutor reads a short story aloud. The text stays hidden until you have answered the questions.'),
      h('h2', 'Story about'),
      topic,
      h(
        'div.chips',
        ...LISTEN_TOPICS.map((t) => h('button.chip', { type: 'button', onclick: () => (topic.value = t) }, t.split(/[ ,]/).slice(0, 4).join(' ') + '…')),
      ),
      h(
        'button.primary',
        { type: 'button', onclick: () => void runListening(profile, difficulty, topic.value.trim() || LISTEN_TOPICS[0]) },
        'Start',
      ),
    ),
    h('nav.footer', h('button.link', { type: 'button', onclick: () => renderHome(profile) }, 'Back')),
  );
}

async function runListening(profile: Profile, difficulty: Difficulty, topic: string) {
  const settings = profile.settings;
  const locale = profile.target_lang;
  const startedAt = Date.now();
  let speaking: Speaking | null = null;
  let mic: MicSession | null = null;
  let ended = false;
  let turnIdx = 0;
  let plays = 0;
  let sessionId = '';
  const results: { verdict: Verdict }[] = [];

  // ---------------------------------------------------------------- layout
  const log = h('main.log.listen', { 'aria-live': 'polite' });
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
  const endBtn = h('button.chip', { type: 'button', onclick: () => void end(true) }, 'End');
  mount(h('header.bar', h('label.speed', '🐢', speed, '🐇'), muteBtn, explainBtn, endBtn), log);

  // ---------------------------------------------------------------- story
  const status = h('div.bubble.tutor', h('span.typing', '…'), ' ', h('span.small.muted', 'Writing a story…'));
  log.append(status);
  const max = sizeFor(listeningLevel(profile), difficulty).questions;
  let story: Listening | null = null;
  try {
    story = cleanListening(parseJson(await llm('correct', storyMessages(profile, difficulty, topic), true)), max);
    if (!story) throw new Error('the story came back empty');
  } catch (e) {
    if (ended) return;
    toast(`Could not write a story: ${(e as Error).message}`);
    return renderListenAnswer(profile, difficulty);
  }
  if (ended) return; // learner left while the story was being written
  const text = story.text;

  const { data: row, error } = await supabase
    .from('charla_sessions')
    .insert({ mode: MODE, difficulty, prompt_text: topic, plan: { title: story.title, text, questions: story.questions } })
    .select('id')
    .single();
  if (error || !row) {
    toast(`Could not start a session: ${error?.message ?? 'unknown error'}`);
    return renderListenAnswer(profile, difficulty);
  }
  sessionId = row.id;
  void saveTurn('tutor', text, null);

  const playBtn = h('button.primary', { type: 'button', onclick: () => void playStory() }, '▶ Play the story');
  const readyBtn = h('button.link', { type: 'button' }, 'Ready for the questions');
  const playsEl = h('span.small.muted');
  status.replaceChildren(
    h('p', h('strong', story.title || 'Listen'), ' — ', h('span.muted', 'the text stays hidden until the end.')),
    h('div.row', playBtn, playsEl),
    readyBtn,
  );
  if (settings.mute) toast('Sound is muted — tap 🔊 to hear the story.');

  await new Promise<void>((resolve) => (readyBtn.onclick = () => resolve()));
  readyBtn.remove();
  playBtn.textContent = '▶ Hear it again';
  playBtn.className = 'link';

  // ---------------------------------------------------------------- questions
  for (let i = 0; i < story.questions.length && !ended; i++) {
    const q = story.questions[i];
    log.append(h('div.bubble.tutor', h('p.small.muted', `Question ${i + 1} of ${story.questions.length}`), h('p', q.q), playBtnFor(q.q)));
    scrollDown();
    void saveTurn('tutor', q.q, null);
    void sayAloud(q.q);
    const heard = await answer();
    if (ended) return;
    const check = await checkAnswer(i, heard);
    results[i] = { verdict: check?.verdict ?? 'wrong' };
  }
  if (!ended) await reveal();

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
    // Research §4: listening audio at about 0.8–1.0×; the learner's slider still applies.
    return Math.min(1.5, Math.max(0.7, settings.voice_speed * DIFFICULTY[difficulty].speed));
  }
  function scrollDown() {
    requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }));
  }
  function playBtnFor(t: string) {
    return h('button.icon.small', { type: 'button', 'aria-label': 'Play again', onclick: () => void sayAloud(t) }, '▶');
  }

  async function sayAloud(t: string) {
    if (settings.mute) return;
    speaking?.stop();
    try {
      speaking = await speak(t, locale, voiceRate());
      await speaking.done;
    } catch (e) {
      console.warn('speech failed', e);
    } finally {
      speaking = null;
    }
  }

  async function playStory() {
    plays++;
    playsEl.textContent = `Played ${plays}×`;
    if (settings.mute) {
      toast('Sound is muted — tap 🔊 first.');
      return;
    }
    await sayAloud(text);
  }

  async function saveTurn(role: 'tutor' | 'learner', t: string, pron: Heard['pron']): Promise<string | undefined> {
    const { data, error } = await supabase
      .from('charla_turns')
      .insert({ session_id: sessionId, idx: turnIdx++, role, text: t, pron })
      .select('id')
      .single();
    if (error) console.warn('turn not saved', error);
    return data?.id;
  }

  /** One answer, spoken (tap to talk) or typed. */
  function answer(): Promise<Heard> {
    return new Promise((resolve) => {
      const live = h('p.live.muted');
      const micBtn = h('button.mic', { type: 'button', 'aria-label': 'Tap to talk' }, '🎤');
      const input = h('input', { placeholder: 'Or type your answer…', enterkeyhint: 'send' });
      const sendBtn = h('button.primary', { type: 'submit' }, 'Send');
      const done = (heard: Heard) => {
        box.remove();
        resolve(heard);
      };
      const box = h(
        'div.answer',
        live,
        h(
          'form.composer',
          {
            onsubmit: (e: Event) => {
              e.preventDefault();
              const t = input.value.trim();
              if (t) done({ text: t, pron: null });
            },
          },
          micBtn,
          input,
          sendBtn,
        ),
      );
      micBtn.onclick = async () => {
        if (mic) {
          const m = mic;
          mic = null;
          micBtn.classList.remove('on');
          live.textContent = 'Processing…';
          const heard = await m.stop().catch((e) => {
            toast(`Speech failed: ${(e as Error).message}`);
            return { text: '', pron: null } as Heard;
          });
          live.textContent = '';
          micBtn.disabled = false;
          if (heard.text) done(heard);
          else toast('I did not catch that — try again or type it.');
          return;
        }
        speaking?.stop();
        micBtn.disabled = true;
        try {
          mic = await listen(locale, (t) => (live.textContent = t));
          micBtn.classList.add('on');
          micBtn.setAttribute('aria-label', 'Tap to stop');
          live.textContent = 'Listening… tap again when you finish.';
        } catch (e) {
          mic = null;
          toast(`Microphone unavailable (${(e as Error).message}). You can type instead.`);
        }
        micBtn.disabled = false;
      };
      log.append(box);
      scrollDown();
    });
  }

  async function checkAnswer(i: number, heard: Heard): Promise<AnswerCheck | null> {
    const q = story!.questions[i];
    const textEl = h('p', heard.text);
    const bubble = h('div.bubble.learner', textEl);
    const fixes = h('div.fixes', h('span.muted.small', 'Checking…'));
    log.append(bubble, fixes);
    scrollDown();
    const saved = saveTurn('learner', heard.text, heard.pron);
    const lowWords = (heard.pron?.words ?? [])
      .filter((w) => w.error === 'Mispronunciation' || w.score < PRON_WORD_THRESHOLD)
      .slice(0, 4)
      .map((w) => ({ word: w.word, score: w.score }));
    const maxFix = Math.min(2, DIFFICULTY[difficulty].maxCorrections);
    let check: AnswerCheck;
    try {
      const raw = await llm('correct', checkMessages({ profile, difficulty, question: q, learnerText: heard.text, lowWords }), true);
      check = cleanCheck(parseJson(raw), heard.text, maxFix);
    } catch (e) {
      fixes.replaceChildren(h('span.muted.small', `Could not check this answer (${(e as Error).message}).`));
      return null;
    }
    const c = check.correction;
    textEl.replaceChildren(...highlight(heard.text, c.mistakes).map((p) => (p.mark ? h(`mark.${p.mark}`, p.text) : p.text)));
    fixes.replaceChildren(
      ...[
        h(`p.verdict.${check.verdict}`, VERDICT_LABEL[check.verdict]),
        check.missed ? h('p.small', check.missed) : null,
        check.verdict !== 'right' ? h('p.small', h('span.muted', 'Answer: '), q.answer) : null,
        ...correctionView(c),
      ].filter((n): n is HTMLElement => !!n),
    );
    scrollDown();
    const turnId = await saved;
    const ids = await saveMistakes(c, turnId);
    if (c.top >= 0) await repeatIt(c, ids[c.top], fixes);
    return check;
  }

  function correctionView(c: Correction): Node[] {
    if (!c.mistakes.length) return [];
    return [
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
    ];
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

  /** Repeat-it: say the corrected answer; Azure scores it against the text. */
  function repeatIt(c: Correction, mistakeId: string | undefined, container: HTMLElement): Promise<void> {
    const target = c.corrected.split(/\s+/).length <= 20 ? c.corrected : c.mistakes[c.top].corrected;
    return new Promise((resolve) => {
      const result = h('div.small');
      const sayBtn = h('button.primary', { type: 'button' }, '🎤 Say it');
      const skipBtn = h('button.link', { type: 'button' }, 'Skip');
      const card = h('div.repeat', h('p.small.muted', 'Your turn — say it right:'), h('p.target', target), h('div.row', sayBtn, skipBtn), result);
      container.append(card);
      scrollDown();
      skipBtn.onclick = () => {
        card.querySelector('.row')?.remove();
        if (!result.textContent) card.remove();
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
            const { error } = await supabase.from('charla_mistakes').update({ repeat_score: score }).eq('id', mistakeId);
            if (error) console.warn('repeat score not saved', error);
          }
          sayBtn.disabled = pass;
          skipBtn.textContent = 'Continue';
        } catch (e) {
          result.textContent = `Could not score (${(e as Error).message}).`;
          sayBtn.disabled = false;
        }
        scrollDown();
      };
    });
  }

  async function reveal() {
    const right = results.filter((r) => r.verdict === 'right').length;
    const partial = results.filter((r) => r.verdict === 'partial').length;
    const pieces = markKeys(
      text,
      story!.questions.map((q, i) => ({ key: q.key, verdict: results[i]?.verdict })),
    );
    log.append(
      h(
        'section.card.reveal',
        h('h2', `${right} of ${results.length} right${partial ? `, ${partial} partly` : ''}`),
        h('p.small.muted', `Played ${plays}× · the key phrases: green = understood, amber = partly, red = missed.`),
        h('p.story', ...pieces.map((p) => (p.verdict ? h(`mark.key.${p.verdict}`, p.text) : p.text))),
        h('div.row', playBtnFor(text), h('span.small.muted', 'Listen again while you read.')),
        h(
          'ol.small',
          ...story!.questions.map((q, i) => h('li', `${q.q} → `, h('strong', q.answer), ` ${results[i] ? VERDICT_LABEL[results[i].verdict] : ''}`)),
        ),
        h(
          'div.row',
          h('button.primary', { type: 'button', onclick: () => void end(false).then(() => renderListenAnswer(profile, difficulty)) }, 'Another story'),
          h('button.link', { type: 'button', onclick: () => void end(true) }, 'Done'),
        ),
      ),
    );
    scrollDown();
    await supabase
      .from('charla_sessions')
      .update({ summary: `Listening "${story!.title || topic}": ${right}/${results.length} right, ${partial} partly; played ${plays}×.` })
      .eq('id', sessionId);
  }

  async function end(goHome: boolean) {
    if (ended) return;
    ended = true;
    speaking?.stop();
    mic?.cancel();
    if (sessionId) {
      await supabase.from('charla_sessions').update({ ended_at: new Date().toISOString() }).eq('id', sessionId);
      const { count } = await supabase.from('charla_mistakes').select('id', { count: 'exact', head: true }).eq('session_id', sessionId);
      const mins = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
      toast(`Session saved: ${mins} min, ${results.length} answers, ${count ?? 0} things to review.`);
    }
    if (goHome) renderHome(profile);
  }
}
