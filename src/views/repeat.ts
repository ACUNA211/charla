// Repeat after me: the tutor says a sentence, she reads it aloud, Azure scores
// every word and sound. She can retry; weak words go into the mistake log.
import { h, mount, toast } from '../dom';
import { speak, type Speaking } from '../speech';
import { supabase, type Difficulty, type Profile } from '../supabase';
import { DIFFICULTY } from '../tutor';
import { assess, band, loadSentences, weakSounds, weakWords, type Assessment, type Sentence, type WordResult } from '../repeat';
import { renderHome } from './home';

const MODE = 'repeat_after_me';

export async function renderRepeat(profile: Profile, difficulty: Difficulty) {
  const settings = profile.settings;
  const locale = profile.target_lang;
  const startedAt = Date.now();
  let speaking: Speaking | null = null;
  let turnIdx = 0;
  let sentences: Sentence[] = [];
  let pos = 0;
  const done: { text: string; best: number }[] = [];
  const savedWords: string[] = [];
  let sessionId = '';

  const progress = h('span.timer', '…');
  const muteBtn = h('button.icon', { type: 'button', onclick: toggleMute }, settings.mute ? '🔇' : '🔊');
  const endBtn = h('button.chip', { type: 'button', onclick: () => void end() }, 'End');
  const main = h('main.rpt', h('p.muted', 'Preparing sentences…'));
  mount(h('header.bar', progress, h('span.speed', 'Repeat after me'), muteBtn, endBtn), main);

  // ---------------------------------------------------------------- session + data
  const { data: sessionRow, error } = await supabase
    .from('charla_sessions')
    .insert({ mode: MODE, difficulty, prompt_text: 'Repeat after me' })
    .select('id')
    .single();
  if (error || !sessionRow) {
    toast(`Could not start a session: ${error?.message ?? 'unknown error'}`);
    return renderHome(profile);
  }
  sessionId = sessionRow.id;

  // Words already in the log as pronunciation mistakes, so they are not added twice.
  const known = new Set<string>();
  {
    const { data } = await supabase
      .from('charla_mistakes')
      .select('corrected')
      .eq('user_id', profile.user_id)
      .eq('category', 'pronunciation')
      .eq('resolved', false)
      .limit(200);
    for (const r of data ?? []) known.add(String(r.corrected).toLowerCase());
  }

  await nextBatch();

  // ---------------------------------------------------------------- helpers

  function toggleMute() {
    settings.mute = !settings.mute;
    muteBtn.textContent = settings.mute ? '🔇' : '🔊';
    if (settings.mute) speaking?.stop();
    void supabase.from('charla_profiles').update({ settings }).eq('user_id', profile.user_id);
  }

  /** Shadowing works best at 0.8–1.0× (research §4); "slow" goes down to 0.7×. */
  function rate(slow: boolean) {
    if (slow) return 0.7;
    return Math.min(1, Math.max(0.8, settings.voice_speed * DIFFICULTY[difficulty].speed));
  }

  async function sayAloud(text: string, slow = false) {
    speaking?.stop();
    try {
      speaking = await speak(text, locale, rate(slow));
      await speaking.done;
    } catch (e) {
      console.warn('speech failed', e);
    } finally {
      speaking = null;
    }
  }

  async function saveTurn(role: 'tutor' | 'learner', text: string, pron: Assessment | null): Promise<string | undefined> {
    const { data, error } = await supabase
      .from('charla_turns')
      .insert({ session_id: sessionId, idx: turnIdx++, role, text, pron })
      .select('id')
      .single();
    if (error) console.warn('turn not saved', error);
    return data?.id;
  }

  async function nextBatch() {
    main.replaceChildren(h('p.muted', 'Preparing sentences…'));
    sentences = await loadSentences(
      profile,
      difficulty,
      done.map((d) => d.text),
    );
    pos = 0;
    if (!sentences.length) {
      main.replaceChildren(
        h('p', 'Could not prepare sentences right now.'),
        h('div.row', h('button.primary', { type: 'button', onclick: () => void nextBatch() }, 'Try again'), h('button.link', { type: 'button', onclick: () => void end() }, 'Home')),
      );
      return;
    }
    showSentence();
  }

  // ---------------------------------------------------------------- one sentence

  function showSentence() {
    const sentence = sentences[pos];
    progress.textContent = `${pos + 1}/${sentences.length}`;
    let best: { a: Assessment; turnId?: string } | null = null;

    const result = h('div.rpt-result');
    const readBtn = h('button.primary', { type: 'button' }, '🎤 Read it');
    const nextBtn = h('button.chip', { type: 'button' }, pos + 1 < sentences.length ? 'Next →' : 'Finish');
    const meaning = sentence.meaning ? h('p.small.muted', sentence.meaning) : null;

    main.replaceChildren(
      h(
        'section.card',
        h('p.small.muted', 'Listen, then read it aloud:'),
        h('p.rpt-target', sentence.text),
        meaning,
        sentence.focus ? h('p.small', h('span.tag.pronunciation', 'Your fix'), sentence.focus) : null,
        h(
          'div.row',
          h('button.chip', { type: 'button', onclick: () => void sayAloud(sentence.text) }, '▶ Listen'),
          h('button.chip', { type: 'button', onclick: () => void sayAloud(sentence.text, true) }, '🐢 Slower'),
        ),
        h('div.row', readBtn, nextBtn),
        result,
      ),
    );

    void saveTurn('tutor', sentence.text, null);
    if (!settings.mute) void sayAloud(sentence.text);

    readBtn.onclick = async () => {
      speaking?.stop();
      readBtn.disabled = true;
      nextBtn.disabled = true;
      result.replaceChildren(h('p.muted', 'Listening… read the sentence, then pause.'));
      try {
        const a = await assess(sentence.text, locale);
        const turnId = await saveTurn('learner', a.text || '(nothing heard)', a);
        if (!a.text) result.replaceChildren(h('p', 'I did not catch that — try again.'));
        else {
          if (!best || a.pron > best.a.pron) best = { a, turnId };
          result.replaceChildren(...resultView(a, best.a.pron));
        }
        readBtn.textContent = '🎤 Try again';
      } catch (e) {
        result.replaceChildren(h('p', `Microphone or scoring failed (${(e as Error).message}). You can skip this one.`));
      }
      readBtn.disabled = false;
      nextBtn.disabled = false;
    };

    nextBtn.onclick = async () => {
      speaking?.stop();
      nextBtn.disabled = true;
      readBtn.disabled = true;
      done.push({ text: sentence.text, best: best?.a.pron ?? -1 });
      if (best) await saveWeakWords(best.a, best.turnId);
      pos++;
      if (pos < sentences.length) showSentence();
      else showBatchEnd();
    };
  }

  function resultView(a: Assessment, bestScore: number): Node[] {
    const parts = [`accuracy ${a.accuracy}`, `fluency ${a.fluency}`, `complete ${a.completeness}`];
    if (typeof a.prosody === 'number') parts.push(`rhythm ${a.prosody}`);
    const weak = weakWords(a);
    return [
      h('p', h(`strong.w.${band(a.pron)}`, `${a.pron}/100`), bestScore > a.pron ? h('span.small.muted', ` · best ${bestScore}`) : null),
      h('p.small.muted', parts.join(' · ')),
      h('div.rpt-words', ...a.words.filter((w) => w.error !== 'Insertion').map(wordView)),
      weak.length
        ? h('p.small', 'Work on: ', ...weak.map((w, i) => [i ? ', ' : '', h('strong', w.word), weakSounds(w) ? ` (${weakSounds(w)})` : '']).flat())
        : h('p.ok.small', '✓ Every word was clear.'),
    ];
  }

  function wordView(w: WordResult) {
    const omitted = w.error === 'Omission';
    return h(
      `span.rpt-word${omitted ? '.omitted' : ''}`,
      { title: omitted ? 'Missed' : `${w.score}` },
      h(`span.w.${omitted ? 'poor' : band(w.score)}`, w.word),
      w.phonemes.length && !omitted
        ? h('span.rpt-phones', ...w.phonemes.map((p) => h(`span.w.${band(p.score)}`, { title: `${p.score}` }, p.phoneme)))
        : null,
    );
  }

  /** Weak words of her best attempt go into the mistake log as pronunciation (skill pronunciation). */
  async function saveWeakWords(a: Assessment, turnId?: string) {
    const rows = weakWords(a)
      .filter((w) => !known.has(w.word.toLowerCase()))
      .map((w) => {
        known.add(w.word.toLowerCase());
        savedWords.push(w.word);
        const sounds = weakSounds(w) || `${w.score}/100`;
        return {
          session_id: sessionId,
          turn_id: turnId ?? null,
          original: w.word,
          corrected: w.word,
          category: 'pronunciation',
          skill: 'pronunciation',
          // Phoneme scores read the same in any language.
          explanation_native: sounds,
          explanation_target: sounds,
          repeat_score: w.score,
        };
      });
    if (!rows.length) return;
    const { error } = await supabase.from('charla_mistakes').insert(rows);
    if (error) console.warn('pronunciation mistakes not saved', error);
  }

  function showBatchEnd() {
    progress.textContent = `${done.length} done`;
    main.replaceChildren(
      h(
        'section.card',
        h('h2', 'Nice work'),
        h('p', summaryText()),
        h('div.row', h('button.primary', { type: 'button', onclick: () => void nextBatch() }, 'More sentences'), h('button.link', { type: 'button', onclick: () => void end() }, 'Finish')),
      ),
    );
  }

  function summaryText() {
    const scored = done.filter((d) => d.best >= 0);
    const avg = scored.length ? Math.round(scored.reduce((n, d) => n + d.best, 0) / scored.length) : 0;
    return [
      `${done.length} sentences`,
      scored.length ? `average ${avg}/100` : '',
      savedWords.length ? `words to review: ${savedWords.slice(0, 8).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  async function end() {
    speaking?.stop();
    if (!sessionId) return renderHome(profile);
    await supabase
      .from('charla_sessions')
      .update({ ended_at: new Date().toISOString(), summary: `Repeat after me: ${summaryText()}` })
      .eq('id', sessionId);
    const mins = Math.round((Date.now() - startedAt) / 60000);
    toast(`Session saved: ${mins} min · ${summaryText()}.`);
    renderHome(profile);
  }
}
