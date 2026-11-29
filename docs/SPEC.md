# Charla — Spec

Charla is a daily 15-minute speaking practice app. A learner talks with an AI tutor, gets corrected after each turn, and builds up a record of what needs work. The first learner is a Spanish speaker learning English for work in **psychology, focused on special-needs education**. The app is language-neutral, so a second account can learn a different language later.

Everything must run on **free tiers**.

## Stack

| Piece | Service | Why |
|---|---|---|
| App (static) | **GitHub Pages**, built with Vite + TypeScript, deployed by GitHub Actions | Free, works on phone and computer |
| Database, auth, secret-holding functions | **Supabase** — the existing project `bmxpjzrlnqnecycxbmqh` (free plan, shared with other personal apps) | Free; daily use keeps it from pausing |
| Listening, pronunciation scoring, spoken voice | **Azure Speech, free tier (F0)** | 5 audio hrs/month speech-to-text, 0.5M chars/month neural voice, Pronunciation Assessment |
| Conversation + corrections | **Groq API, free tier** | Free, fast; over a limit it returns HTTP 429, never a charge |

### Rules
- **No API keys in the repo or the browser.** The Groq key and Azure key live as Supabase Edge Function secrets.
- Edge function `azure-token`: checks the Supabase JWT, exchanges the Azure key for a 10-minute token (`issueToken`), returns `{token, region}`. The browser uses the Azure Speech JS SDK with that token for speech-to-text, pronunciation assessment and text-to-speech.
- Edge function `llm`: checks the JWT, forwards a chat request to Groq. Allows only whitelisted models. Returns 429s to the client untouched.
- **Groq limits are tight** (sample free limits: ~30 req/min, ~1,000 req/day, ~8K tokens/min, ~200K tokens/day per model, per organisation). So: keep system prompts short; send only the recent turns plus a running summary; use one model for conversation and a *different* model for corrections/grading (limits are per model). On 429, show "Take a breather — back in a moment" and retry after the `retry-after` header. Check the console limits page for exact numbers before picking models.
- All tables use the `charla_` prefix (the Supabase project holds other apps' tables). Row Level Security on every table.

## Accounts
- Supabase email magic-link sign-in. Turn **off** new sign-ups in Supabase Auth; the two users (Sergio and the learner) are invited from the dashboard.
- Each profile sets `native_lang`, `target_lang`, `explain_lang` (corrections explained in the native language by default, toggle to the target language), level estimates, and settings (voice speed, mute).
- A `charla_viewers` row lets one user read another's progress (Sergio can see the learner's streak, test scores and weak areas). Read-only.

## A session (≈15 min)
1. **Pick difficulty**: Easy / Normal / Challenge. Easy = slower voice, simpler vocabulary, more native-language help. Challenge = faster, richer vocabulary, more follow-ups.
2. **Pick a prompt**: the app suggests 3 (at least one aimed at a weak area from the mistake log), or she picks from her saved prompts.
3. **Plan**: ~2 min warm-up (Fix-it drill on old mistakes) → ~10 min main mode → ~3 min wrap-up review.
4. **Soft timer**: at 15:00 the tutor naturally wraps up; she can end early or keep going.

## The conversation loop (every mode builds on this)
- The tutor **asks questions and keeps its own turns to 1–2 sentences plus a follow-up**, so the learner does most of the talking. She can ask things too.
- Tutor turns are shown as text **and** spoken (Azure neural voice, speed slider 0.7×–1.5×, mute).
- Her turn: tap to talk → Azure speech-to-text with **unscripted pronunciation assessment** → transcript + per-word pronunciation scores.
- **After each turn, corrections appear under it**: her sentence with mistakes highlighted → corrected sentence → one-line explanation in `explain_lang`. Categories: grammar, vocabulary/wrong word, native-language word, pronunciation (from Azure scores). Correct-but-unnatural phrasing shown separately as "sounds more natural as…".
- **Repeat-it step**: for the single most important mistake of the turn, she says the corrected sentence herself; Azure scores it (scripted assessment against the corrected text). She can tap Skip. (Research: prompting the learner to self-correct beats only showing the fix.)
- Every mistake is saved to `charla_mistakes` with category, skill, and a spaced-repetition schedule.
- Typing is always available as a fallback when the mic is unavailable.

## Modes
| Mode | What happens | Main skill |
|---|---|---|
| Conversation | Free back-and-forth on a prompt | Interaction |
| Role-play | Tutor plays a role in a scenario (IEP meeting, parent call, job interview, doctor…) | Interaction |
| Tell me about | She talks ~2 min on a subject, then retells it in ~1 min | Fluency (production) |
| Listen & answer | Tutor tells a short story aloud, asks comprehension questions | Listening (reception) |
| Explain it | She gets a situation in her native language and explains it in the target language | Mediation |
| Repeat after me | She reads sentences aloud; Azure scores each word and sound | Pronunciation |
| Fix-it drill | Her own past mistakes come back on a spaced schedule until she gets them right | Accuracy |

## Prompts (topics and scenarios are one thing)
A prompt reads like an instruction to the tutor, e.g. *"You are the mother of a 7-year-old with autism at an IEP meeting. You are worried about speech therapy hours. I am the school psychologist."* Fields: title, body, suggested mode, tags, favorite. Add / edit / delete / favorite. Seeded with ~15 starters: special-ed and psychology work (IEP meeting, parent phone call, explaining an assessment result, team meeting, job interview, calming a student) plus everyday (doctor, bank, small talk, ordering food, weekend plans).

## Level check (first session)
A relaxed 5–7 minute conversation that gets gradually harder. Output: a CEFR-style level (A1–C2) per skill — speaking accuracy, fluency, vocabulary range, pronunciation, listening. Sets difficulty from then on. Re-estimated every 4 weeks from weekly test results; "Redo level check" button.

## Weekly test (Sundays)
~10 items from that week's sessions and mistakes: fix-this-sentence, answer-out-loud, and vocabulary from the week. Score saved, shown as a weekly trend. Missed items go back into the weak areas.

## Progress page
Streak, weak areas (top recurring mistake types with examples), weekly test trend, per-skill level. Readable by a viewer.

## Data (sketch — refine in the foundation issue)
- `charla_profiles(user_id, display_name, native_lang, target_lang, explain_lang, levels jsonb, settings jsonb)`
- `charla_viewers(owner_id, viewer_id)`
- `charla_prompts(id, user_id, title, body, mode, tags, favorite, created_at)`
- `charla_sessions(id, user_id, started_at, ended_at, mode, prompt_id, difficulty, plan jsonb, summary)`
- `charla_turns(id, session_id, idx, role, text, pron jsonb, created_at)`
- `charla_mistakes(id, user_id, session_id, turn_id, original, corrected, category, skill, explanation_native, explanation_target, due_at, interval_days, times_seen, times_right, resolved)`
- `charla_tests(id, user_id, week_start, items jsonb, score)`

## Keep-alive
A GitHub Actions workflow pings a tiny Supabase query every 3 days so the free project never pauses even if nobody practices for a week.

## Not in scope (for now)
Native mobile app, paid models, more than two users, offline mode.
