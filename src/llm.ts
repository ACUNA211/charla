import { callFunction } from './supabase';

export type ChatMsg = { role: 'system' | 'user' | 'assistant'; content: string };
export type Purpose = 'chat' | 'correct';

/** Called while waiting out a Groq rate limit (seconds left), and with 0 when done. */
let onWait: (seconds: number) => void = () => {};
export function setRateLimitListener(fn: (seconds: number) => void) {
  onWait = fn;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a chat request through the `llm` edge function. On a 429 it shows the
 * "take a breather" notice, waits `retry-after` seconds, and retries.
 */
export async function llm(purpose: Purpose, messages: ChatMsg[], json = false, attempts = 4): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const res = await callFunction('llm', { purpose, messages, json });
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      const secs = Math.min(90, Math.max(2, Number(res.headers.get('retry-after') ?? body.retry_after ?? 10)));
      for (let left = Math.ceil(secs); left > 0; left--) {
        onWait(left);
        await sleep(1000);
      }
      onWait(0);
      continue;
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `llm ${res.status}`);
    }
    const body = await res.json();
    return String(body.content ?? '');
  }
  throw new Error('Still rate limited — try again in a minute.');
}

/** Parse a JSON object out of a model reply, tolerating code fences or stray text. */
export function parseJson<T>(text: string): T | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}
