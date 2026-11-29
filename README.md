# Charla

Daily speaking practice with an AI tutor: talk, get corrected after each turn, repeat it right, and track what needs work. See [docs/SPEC.md](docs/SPEC.md) for every decision and [docs/research/language-learning.md](docs/research/language-learning.md) for the teaching rules the tutor follows.

Live app: https://acuna211.github.io/charla/

## How it fits together

| Piece | Where |
|---|---|
| App (Vite + TypeScript, no framework) | `src/`, deployed to GitHub Pages by `.github/workflows/deploy.yml` on every push to `main` |
| Database (`charla_` tables, Row Level Security) | `supabase/migrations/` on Supabase project `bmxpjzrlnqnecycxbmqh` |
| `azure-token` edge function | checks the user's JWT and Charla profile, returns a 10-minute Azure Speech token |
| `llm` edge function | checks the JWT and profile, forwards to Groq; the client picks a *purpose* (`chat` or `correct`), never a model; passes 429s through |

No secret key is in the repo or the browser. `src/config.ts` holds only the Supabase URL and *publishable* key, which are meant to be public; RLS protects the data.

## One-time setup (Sergio)

### 1. Free API keys
- **Azure Speech (F0, free):** Azure portal → *Create a resource* → **Speech** → pricing tier **Free F0**. Under *Keys and Endpoint* copy **Key 1** and the **Location/Region** (e.g. `eastus`). Pick a region that supports pronunciation assessment and neural voices (`eastus`, `westus2`, `westeurope` all do).
- **Groq (free):** https://console.groq.com → *API Keys* → *Create API Key*. Check *Settings → Limits* for the current free model list and limits.

### 2. Supabase function secrets
Supabase dashboard → project → *Edge Functions* → *Secrets* (or `supabase secrets set NAME=value`):

| Secret | Value |
|---|---|
| `AZURE_SPEECH_KEY` | Azure Key 1 |
| `AZURE_SPEECH_REGION` | Azure region, e.g. `eastus` |
| `GROQ_API_KEY` | Groq API key |
| `GROQ_CHAT_MODEL` *(optional)* | conversation model, default `llama-3.3-70b-versatile` |
| `GROQ_CORRECT_MODEL` *(optional)* | correction/summary model, default `openai/gpt-oss-120b` — must differ from the chat model (Groq limits are per model) |

If Groq retires a default model, set the optional secret instead of changing code.

### 3. Auth settings
Supabase dashboard → *Authentication*:
- *URL Configuration*: add `https://acuna211.github.io/charla/` to **Redirect URLs** (and `http://localhost:5173/charla/` for local dev).
- *Sign In / Providers → Email*: email enabled (magic link).
- *Sign In / Providers*: turn **off** "Allow new users to sign up". ⚠️ This project is shared with other apps — check none of them relies on open sign-up first. The app itself only sends links to existing users (`shouldCreateUser: false`), so Charla works either way.

### 4. Invite a user (do this for each of the two users)
1. Supabase → *Authentication → Users* → **Invite user** → their email. They get an email; opening it creates their account.
2. Allow them into Charla (the project has other apps' users too, so an account alone is not enough). In the SQL editor:
   ```sql
   insert into charla_invites (email) values ('learner@example.com');
   ```
3. They open the app, type their email, open the magic link, and pick their languages on first sign-in.

To let Sergio read the learner's progress, the learner's account adds a viewer (SQL editor, using the two user ids from *Authentication → Users*):
```sql
insert into charla_viewers (owner_id, viewer_id) values ('<learner uuid>', '<sergio uuid>');
```
Sergio then opens **Progress** on the home screen and picks the learner from the list (read-only).

### 5. GitHub Pages
Repo *Settings → Pages → Source*: **GitHub Actions**. The workflow then deploys every push to `main`.

## Database

Apply migrations with the Supabase CLI (`supabase db push`) or paste `supabase/migrations/*.sql` into the SQL editor. Every table starts with `charla_` and has RLS: users write only their own rows; a `charla_viewers` row grants read-only access to another user.

## Edge functions

```bash
supabase functions deploy azure-token --project-ref bmxpjzrlnqnecycxbmqh
supabase functions deploy llm --project-ref bmxpjzrlnqnecycxbmqh
```

## Local development

```bash
npm install
npm run dev
```

Open http://localhost:5173/charla/. Microphone access needs `localhost` or HTTPS.

## Keep-alive

`.github/workflows/keepalive.yml` reads the one-row `charla_keepalive` table every 3 days (and on demand from *Actions → Supabase keep-alive → Run workflow*) so the free Supabase project never pauses. That table holds no user data and is the only `charla_` table the anon role can read.

One-time setup: repo *Settings → Secrets and variables → Actions → New repository secret*:

| Secret | Value |
|---|---|
| `SUPABASE_PUBLISHABLE_KEY` | the project's publishable (anon) key, *Supabase → Project Settings → API Keys* (same value as in `src/config.ts`) |
## Weekly test

On Sundays the home page links to a ~10-item test built from that week's mistakes and sessions (fix a sentence, fill the gap, answer out loud). One Groq call grades it; the 0-100 score goes to `charla_tests`, and missed mistakes become due again. `weeklyScores(userId)` in `src/weeklyTest.ts` returns the score history.
