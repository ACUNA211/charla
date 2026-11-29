// Azure Speech in the browser, authorised by a short-lived token from the
// `azure-token` edge function. The SDK is large, so it is loaded on demand.
import { callFunction } from './supabase';
import { voiceFor } from './lang';

type SDK = typeof import('microsoft-cognitiveservices-speech-sdk');
let sdkPromise: Promise<SDK> | null = null;
const sdk = () => (sdkPromise ??= import('microsoft-cognitiveservices-speech-sdk'));

let cached: { token: string; region: string; at: number } | null = null;

export async function speechConfig(locale: string) {
  const s = await sdk();
  if (!cached || Date.now() - cached.at > 9 * 60 * 1000) {
    const res = await callFunction('azure-token', {});
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `azure-token ${res.status}`);
    const { token, region } = await res.json();
    cached = { token, region, at: Date.now() };
  }
  const cfg = s.SpeechConfig.fromAuthorizationToken(cached.token, cached.region);
  cfg.speechRecognitionLanguage = locale;
  return { s, cfg };
}

// ---------------------------------------------------------------- speaking

export interface Speaking {
  done: Promise<void>;
  stop(): void;
}

const escapeXml = (t: string) =>
  t.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);

/** Speak `text` with the locale's neural voice. rate: 0.7–1.5. */
export async function speak(text: string, locale: string, rate: number): Promise<Speaking> {
  const { s, cfg } = await speechConfig(locale);
  const player = new s.SpeakerAudioDestination();
  const synth = new s.SpeechSynthesizer(cfg, s.AudioConfig.fromSpeakerOutput(player));
  const pct = Math.round((rate - 1) * 100);
  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}">` +
    `<voice name="${voiceFor(locale)}"><prosody rate="${pct >= 0 ? '+' : ''}${pct}%">${escapeXml(text)}</prosody></voice></speak>`;

  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  player.onAudioEnd = () => finish();
  synth.speakSsmlAsync(
    ssml,
    (r) => {
      synth.close();
      if (r.reason !== s.ResultReason.SynthesizingAudioCompleted) finish();
    },
    () => {
      synth.close();
      finish();
    },
  );
  return {
    done,
    stop() {
      try {
        player.pause();
        player.close();
      } catch {
        /* already closed */
      }
      finish();
    },
  };
}

// ---------------------------------------------------------------- listening

export interface WordScore {
  word: string;
  score: number;
  error: string; // None | Mispronunciation | Omission | Insertion | ...
}

export interface PronResult {
  accuracy: number;
  fluency: number;
  completeness?: number;
  prosody?: number;
  pron: number;
  words: WordScore[];
}

export interface Heard {
  text: string;
  pron: PronResult | null;
}

type Detail = {
  PronunciationAssessment?: {
    AccuracyScore: number;
    FluencyScore: number;
    CompletenessScore?: number;
    ProsodyScore?: number;
    PronScore: number;
  };
  Words?: { Word: string; PronunciationAssessment?: { AccuracyScore: number; ErrorType: string } }[];
};

function detailOf(json: string | undefined): Detail | null {
  if (!json) return null;
  try {
    return JSON.parse(json).NBest?.[0] ?? null;
  } catch {
    return null;
  }
}

/** Average several recognised segments into one result, weighted by word count. */
export function combine(details: Detail[]): PronResult | null {
  const scored = details.filter((d) => d.PronunciationAssessment);
  if (!scored.length) return null;
  const words: WordScore[] = scored.flatMap((d) =>
    (d.Words ?? []).map((w) => ({
      word: w.Word,
      score: Math.round(w.PronunciationAssessment?.AccuracyScore ?? 0),
      error: w.PronunciationAssessment?.ErrorType ?? 'None',
    })),
  );
  const weight = (d: Detail) => Math.max(1, d.Words?.length ?? 1);
  const avg = (k: keyof NonNullable<Detail['PronunciationAssessment']>) => {
    const have = scored.filter((d) => typeof d.PronunciationAssessment![k] === 'number');
    if (!have.length) return undefined;
    const t = have.reduce((n, d) => n + weight(d), 0);
    return Math.round(have.reduce((n, d) => n + (d.PronunciationAssessment![k] as number) * weight(d), 0) / t);
  };
  return {
    accuracy: avg('AccuracyScore') ?? 0,
    fluency: avg('FluencyScore') ?? 0,
    completeness: avg('CompletenessScore'),
    prosody: avg('ProsodyScore'),
    pron: avg('PronScore') ?? 0,
    words,
  };
}

export interface Listening {
  /** Stop listening and return what was heard. */
  stop(): Promise<Heard>;
  cancel(): void;
}

/**
 * Tap-to-talk: continuous recognition with *unscripted* pronunciation
 * assessment until stop() is called. onPartial receives live text.
 */
export async function listen(locale: string, onPartial: (text: string) => void): Promise<Listening> {
  const { s, cfg } = await speechConfig(locale);
  cfg.setProperty(s.PropertyId.Speech_SegmentationSilenceTimeoutMs, '1500');
  const rec = new s.SpeechRecognizer(cfg, s.AudioConfig.fromDefaultMicrophoneInput());

  const pa = new s.PronunciationAssessmentConfig('', s.PronunciationAssessmentGradingSystem.HundredMark, s.PronunciationAssessmentGranularity.Word, false);
  try {
    pa.enableProsodyAssessment = true;
  } catch {
    /* not supported for every locale */
  }
  pa.applyTo(rec);

  const finals: string[] = [];
  const details: Detail[] = [];
  rec.recognizing = (_r, e) => onPartial([...finals, e.result.text].join(' '));
  rec.recognized = (_r, e) => {
    if (e.result.reason !== s.ResultReason.RecognizedSpeech || !e.result.text) return;
    finals.push(e.result.text);
    const d = detailOf(e.result.properties.getProperty(s.PropertyId.SpeechServiceResponse_JsonResult));
    if (d) details.push(d);
    onPartial(finals.join(' '));
  };

  await new Promise<void>((resolve, reject) => rec.startContinuousRecognitionAsync(resolve, (err) => reject(new Error(err))));

  const halt = () =>
    new Promise<void>((resolve) =>
      rec.stopContinuousRecognitionAsync(
        () => resolve(),
        () => resolve(),
      ),
    );

  return {
    async stop() {
      await halt();
      rec.close();
      return { text: finals.join(' ').trim(), pron: combine(details) };
    },
    cancel() {
      halt().then(() => rec.close());
    },
  };
}

/**
 * Repeat-it: one utterance scored with *scripted* assessment against the
 * corrected sentence. Ends automatically when the learner pauses.
 */
export async function scoreAgainst(reference: string, locale: string): Promise<Heard> {
  const { s, cfg } = await speechConfig(locale);
  const rec = new s.SpeechRecognizer(cfg, s.AudioConfig.fromDefaultMicrophoneInput());
  const pa = new s.PronunciationAssessmentConfig(reference, s.PronunciationAssessmentGradingSystem.HundredMark, s.PronunciationAssessmentGranularity.Word, true);
  pa.applyTo(rec);
  return new Promise<Heard>((resolve, reject) =>
    rec.recognizeOnceAsync(
      (r) => {
        rec.close();
        const d = detailOf(r.properties?.getProperty(s.PropertyId.SpeechServiceResponse_JsonResult));
        resolve({ text: r.text ?? '', pron: d ? combine([d]) : null });
      },
      (err) => {
        rec.close();
        reject(new Error(err));
      },
    ),
  );
}
