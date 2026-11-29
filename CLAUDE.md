# Charla

Daily 15-minute speaking practice app. Read `docs/SPEC.md` first: it holds every decision made so far.

- Work is tracked as GitHub Issues in this repo. Each issue says what blocks it. Do one issue per agent; close it with a commit that references it.
- Free tiers only: GitHub Pages, Supabase (existing project `bmxpjzrlnqnecycxbmqh`), Azure Speech F0, Groq free. Never put a key in the repo or the browser.
- Database tables use the `charla_` prefix; that Supabase project also holds other apps' tables — never touch tables without the prefix.
- Prompts sent to Groq must stay short (tight free token limits).
- Tutor prompt design follows `docs/research/language-learning.md` once the research issue has written it.
