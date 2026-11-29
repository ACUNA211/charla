// "Tell me about" support: record a timed monologue with word timings, and
// turn it into fluency numbers (words per minute, pauses) so tellings can be
// compared. Research: docs/research/language-learning.md §4 (4/3/2).
import { combine, speechConfig, type PronResult } from './speech';

/** A silence between two words at least this long counts as a pause (seconds). */
export const PAUSE_S = 0.5;

/** Round lengths in seconds: the same talk, shorter each time (4/3/2-style, research §4). */
export const ROUND_SECONDS = [120, 90, 60];

export interface Monologue {
  text: string;
  pron: PronResult | null;
  /** Word start/end times in seconds from the start of recording; null when typed. */
  timings: { start: number; end: number }[] | null;
  /** Wall-clock length of the round in seconds. */
  seconds: number;
  typed: boolean;
}

export interface FluencyStats {
  seconds: number;
  words: number;
  wpm: number;
  pauses: number | null;
  longestPause: number | null;
  /** Mean length of run: average words between pauses. */
  run: number | null;
  pron: number | null;
  accuracy: number | null;
  fluency: number | null;
  prosody: number | null;
  typed: boolean;
}

export function fluencyStats(m: Monologue): FluencyStats {
  // Azure's word list also works for languages written without spaces.
  const words = m.timings?.length || m.text.split(/\s+/).filter(Boolean).length;
  const seconds = Math.max(1, Math.round(m.seconds));
  let pauses: number | null = null;
  let longest: number | null = null;
  if (m.timings?.length) {
    pauses = 0;
    longest = 0;
    for (let i = 1; i < m.timings.length; i++) {
      const gap = m.timings[i].start - m.timings[i - 1].end;
      if (gap >= PAUSE_S) {
        pauses++;
        longest = Math.max(longest, gap);
      }
    }
    longest = Math.round(longest * 10) / 10;
  }
  return {
    seconds,
    words,
    wpm: Math.round((words / seconds) * 60),
    pauses,
    longestPause: longest,
    run: pauses === null ? null : Math.round((words / (pauses + 1)) * 10) / 10,
    pron: m.pron?.pron ?? null,
    accuracy: m.pron?.accuracy ?? null,
    fluency: m.pron?.fluency ?? null,
    prosody: m.pron?.prosody ?? null,
    typed: m.typed,
  };
}

type WordDetail = { Word: string; Offset?: number; Duration?: number; PronunciationAssessment?: { AccuracyScore: number; ErrorType: string } };
type Detail = { PronunciationAssessment?: { AccuracyScore: number; FluencyScore: number; PronScore: number }; Words?: WordDetail[] };

const TICKS = 1e7; // Azure offsets are in 100-ns ticks

export interface Recording {
  stop(): Promise<Monologue>;
  cancel(): void;
}

/**
 * Continuous recognition with unscripted pronunciation assessment, keeping
 * each word's timing so pauses can be measured. Stops when stop() is called.
 */
export async function recordMonologue(locale: string, onPartial: (text: string) => void): Promise<Recording> {
  const { s, cfg } = await speechConfig(locale);
  // Long silences should not end a segment early in a monologue.
  cfg.setProperty(s.PropertyId.Speech_SegmentationSilenceTimeoutMs, '2000');
  cfg.requestWordLevelTimestamps();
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
    try {
      const d = JSON.parse(e.result.properties.getProperty(s.PropertyId.SpeechServiceResponse_JsonResult)).NBest?.[0];
      if (d) details.push(d);
    } catch {
      /* no detail for this segment */
    }
    onPartial(finals.join(' '));
  };

  await new Promise<void>((resolve, reject) => rec.startContinuousRecognitionAsync(resolve, (err) => reject(new Error(err))));
  const startedAt = Date.now();
  const halt = () => new Promise<void>((resolve) => rec.stopContinuousRecognitionAsync(() => resolve(), () => resolve()));

  return {
    async stop() {
      const seconds = (Date.now() - startedAt) / 1000;
      await halt();
      rec.close();
      const timings = details
        .flatMap((d) => d.Words ?? [])
        .filter((w) => typeof w.Offset === 'number' && w.PronunciationAssessment?.ErrorType !== 'Omission')
        .map((w) => ({ start: w.Offset! / TICKS, end: (w.Offset! + (w.Duration ?? 0)) / TICKS }))
        .sort((a, b) => a.start - b.start);
      return { text: finals.join(' ').trim(), pron: combine(details), timings: timings.length ? timings : null, seconds, typed: false };
    },
    cancel() {
      halt().then(() => rec.close());
    },
  };
}
