// Public values only. The publishable key is designed to ship to browsers;
// Row Level Security protects the data. The Azure and Groq keys never leave
// the Supabase edge functions.
export const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL ?? 'https://bmxpjzrlnqnecycxbmqh.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY =
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? 'sb_publishable_aFA0EQrI60WT-FWJ49uVIQ_QAfTKc7P';

/** Groq context budget: keep this many recent turns verbatim; older ones go into a running summary. */
export const RECENT_TURNS = 6;
/** Summarise once the un-summarised history grows past this many turns. */
export const SUMMARY_TRIGGER = 10;
/** Soft session length in ms (tutor wraps up after this). */
export const SESSION_MS = 15 * 60 * 1000;
/** Words scoring below this (0–100) in Azure pronunciation assessment count as pronunciation mistakes. */
export const PRON_WORD_THRESHOLD = 60;
/** Repeat-it attempt counts as right at or above this pronunciation score. */
export const REPEAT_PASS_SCORE = 75;
