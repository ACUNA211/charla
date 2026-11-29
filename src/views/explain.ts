// Explain it (mediation): the learner reads a short situation in her native
// language and explains it in the target language to the tutor, who plays the
// listener and asks clarifying questions. The talk itself reuses the
// conversation loop (corrections, Repeat-it, saving) with mode 'explain_it'.
import { h, mount, toast } from '../dom';
import { shortLangName } from '../lang';
import { llm, parseJson } from '../llm';
import type { Difficulty, Profile } from '../supabase';
import { renderConversation } from './conversation';
import { renderHome } from './home';

// Kinds of situation to generate. They are instructions to the model, which
// writes the situation itself in the learner's native language.
const KINDS: { label: string; brief: string }[] = [
  { label: 'Test result', brief: 'a psychological or school test result that must be explained to a parent' },
  { label: 'Teacher note', brief: "a teacher's note about a child's behaviour or progress, to pass on to a parent" },
  { label: 'School letter', brief: 'a school letter about a meeting, a rule change or an event, to explain to a family' },
  { label: 'Doctor', brief: "a doctor's instructions about medicine or care, to explain to a relative" },
  { label: 'Work email', brief: 'a work email with a decision and next steps, to summarise for a colleague' },
  { label: 'Everyday', brief: 'an everyday notice (rental, bank, appointment change) to explain to a friend' },
];

const LENGTH: Record<Difficulty, string> = {
  easy: '40-60 words, simple facts',
  normal: '60-90 words',
  challenge: '90-120 words, with some technical detail',
};

interface Situation {
  situation: string;
  listener: string; // in the native language, shown to the learner
  role: string; // in English, for the tutor prompt
}

export function renderExplain(profile: Profile, difficulty: Difficulty) {
  const native = shortLangName(profile.native_lang);
  const target = shortLangName(profile.target_lang);
  let kind = KINDS[new Date().getDate() % KINDS.length];
  let current: Situation | null = null;

  const text = h('textarea', { rows: 6, placeholder: `Generate a situation, or paste your own text (e.g. a real note) here.` });
  const listener = h('input', { placeholder: 'Who are you explaining it to? e.g. a parent' });
  const genBtn = h('button', { type: 'button', onclick: () => void generate() }, 'New situation');
  const startBtn = h('button.primary', { type: 'button', onclick: start }, 'Start explaining');

  const kindChips = KINDS.map((k) =>
    h(
      'button.chip',
      {
        type: 'button',
        'aria-pressed': String(k === kind),
        onclick: () => {
          kind = k;
          kindChips.forEach((c, i) => c.setAttribute('aria-pressed', String(KINDS[i] === k)));
          void generate();
        },
      },
      k.label,
    ),
  );

  mount(
    h(
      'header.hero',
      h('h1', 'Explain it'),
      h('p.muted', `Read a situation in ${native}, then explain it in ${target}. The tutor listens and asks questions.`),
    ),
    h(
      'section.card',
      h('h2', 'Kind of situation'),
      h('div.chips', ...kindChips),
      h('h2', `Situation (${native})`),
      text,
      listener,
      h('div.row', genBtn, startBtn),
    ),
    h('nav.footer', h('button.link', { type: 'button', onclick: () => renderHome(profile) }, 'Back')),
  );

  void generate();

  async function generate() {
    genBtn.disabled = startBtn.disabled = true;
    text.value = '';
    text.placeholder = 'Writing a situation…';
    try {
      const raw = await llm(
        'chat',
        [
          {
            role: 'system',
            content: [
              `Write a realistic situation for mediation practice: a ${native} speaker will explain it in ${target}.`,
              'Return JSON only: {"situation":"","listener":"","role":""}',
              `situation: the text or facts to explain, in ${native}, ${LENGTH[difficulty]}. Concrete names, numbers, dates.`,
              `listener: who she explains it to, in ${native}, max 6 words. role: that listener in English, max 12 words.`,
            ].join('\n'),
          },
          { role: 'user', content: `Kind: ${kind.brief}` },
        ],
        true,
      );
      const s = parseJson<Partial<Situation>>(raw);
      if (!s?.situation) throw new Error('empty reply');
      current = { situation: String(s.situation).trim(), listener: String(s.listener ?? '').trim(), role: String(s.role ?? '').trim() };
      text.value = current.situation;
      listener.value = current.listener;
    } catch (e) {
      toast(`Could not write a situation (${(e as Error).message}). You can paste your own.`);
    } finally {
      text.placeholder = 'Generate a situation, or paste your own text (e.g. a real note) here.';
      genBtn.disabled = startBtn.disabled = false;
    }
  }

  function start() {
    const situation = text.value.trim();
    if (!situation) return toast('Add a situation first.');
    const who = listener.value.trim();
    // Use the model's English role only if the learner kept the generated situation and listener.
    const role =
      current && current.situation === situation && current.listener === who && current.role ? current.role : who || 'someone who has not read the text';
    const topic = [
      `You are ${role}. The learner read a text you have not seen and will explain it to you in ${target}.`,
      'First invite her to explain. Then react as this person would and ask short clarifying questions about unclear or missing points.',
      'Never explain or summarise the text yourself.',
      `The text: ${situation}`,
    ].join(' ');
    const intro = h(
      'details.situation',
      { open: true },
      h('summary', who ? `Explain to: ${who}` : 'Your situation'),
      h('p', situation),
    );
    void renderConversation(profile, difficulty, topic, { mode: 'explain_it', skill: 'mediation', intro });
  }
}
