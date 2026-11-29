-- Charla foundation schema. Every object is prefixed charla_ because this
-- Supabase project also holds other apps' tables.

-- Emails allowed to use Charla. Sergio adds rows here (SQL editor) when he
-- invites someone. No RLS policies: only the service role / SQL editor can read it.
create table if not exists public.charla_invites (
  email text primary key,
  created_at timestamptz not null default now()
);
alter table public.charla_invites enable row level security;

create or replace function public.charla_is_invited()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.charla_invites
    where lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;
revoke all on function public.charla_is_invited() from public, anon;
grant execute on function public.charla_is_invited() to authenticated;

create table if not exists public.charla_profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default '',
  native_lang text not null,             -- BCP-47 locale, e.g. es-MX
  target_lang text not null,             -- BCP-47 locale, e.g. en-US
  explain_lang text not null,            -- locale corrections are explained in
  levels jsonb not null default '{}'::jsonb,
  settings jsonb not null default '{"voice_speed": 1, "mute": false, "difficulty": "normal"}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.charla_viewers (
  owner_id uuid not null references auth.users (id) on delete cascade,
  viewer_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (owner_id, viewer_id)
);

-- true when the current user owns `owner` or is listed as their viewer
create or replace function public.charla_can_read(p_owner uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_owner = auth.uid() or exists (
    select 1 from public.charla_viewers v
    where v.owner_id = p_owner and v.viewer_id = auth.uid()
  );
$$;
revoke all on function public.charla_can_read(uuid) from public, anon;
grant execute on function public.charla_can_read(uuid) to authenticated;

create table if not exists public.charla_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  mode text not null default 'conversation',
  prompt_id uuid,                        -- charla_prompts comes in a later issue
  prompt_text text,
  difficulty text not null default 'normal' check (difficulty in ('easy', 'normal', 'challenge')),
  plan jsonb not null default '{}'::jsonb,
  summary text not null default ''
);
create index if not exists charla_sessions_user_idx on public.charla_sessions (user_id, started_at desc);

create table if not exists public.charla_turns (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.charla_sessions (id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  idx int not null,
  role text not null check (role in ('tutor', 'learner')),
  text text not null,
  pron jsonb,
  created_at timestamptz not null default now(),
  unique (session_id, idx)
);

create table if not exists public.charla_mistakes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  session_id uuid references public.charla_sessions (id) on delete set null,
  turn_id uuid references public.charla_turns (id) on delete set null,
  original text not null,
  corrected text not null,
  category text not null check (category in ('grammar', 'vocabulary', 'native_word', 'pronunciation')),
  skill text not null default 'interaction',
  explanation_native text,
  explanation_target text,
  repeat_score int,                      -- Repeat-it pronunciation score (0-100), null if skipped
  -- spaced review ladder 1,3,7,14,30,60 days (docs/research/language-learning.md section 3)
  due_at timestamptz not null default now() + interval '1 day',
  interval_days int not null default 1,
  times_seen int not null default 1,
  times_right int not null default 0,
  resolved boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists charla_mistakes_due_idx on public.charla_mistakes (user_id, resolved, due_at);

-- Row Level Security ------------------------------------------------------

alter table public.charla_profiles enable row level security;
alter table public.charla_viewers enable row level security;
alter table public.charla_sessions enable row level security;
alter table public.charla_turns enable row level security;
alter table public.charla_mistakes enable row level security;

-- profiles: own row (insert only when invited); viewers read
create policy charla_profiles_select on public.charla_profiles
  for select to authenticated using ((select public.charla_can_read(user_id)));
create policy charla_profiles_insert on public.charla_profiles
  for insert to authenticated
  with check (user_id = (select auth.uid()) and (select public.charla_is_invited()));
create policy charla_profiles_update on public.charla_profiles
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- viewers: the owner manages who can view; both sides can see the row
create policy charla_viewers_select on public.charla_viewers
  for select to authenticated
  using (owner_id = (select auth.uid()) or viewer_id = (select auth.uid()));
create policy charla_viewers_insert on public.charla_viewers
  for insert to authenticated with check (owner_id = (select auth.uid()));
create policy charla_viewers_delete on public.charla_viewers
  for delete to authenticated using (owner_id = (select auth.uid()));

-- sessions, turns, mistakes: owner writes, owner + viewers read
create policy charla_sessions_select on public.charla_sessions
  for select to authenticated using ((select public.charla_can_read(user_id)));
create policy charla_sessions_insert on public.charla_sessions
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy charla_sessions_update on public.charla_sessions
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy charla_turns_select on public.charla_turns
  for select to authenticated using ((select public.charla_can_read(user_id)));
create policy charla_turns_insert on public.charla_turns
  for insert to authenticated with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.charla_sessions s where s.id = session_id and s.user_id = (select auth.uid()))
  );

create policy charla_mistakes_select on public.charla_mistakes
  for select to authenticated using ((select public.charla_can_read(user_id)));
create policy charla_mistakes_insert on public.charla_mistakes
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy charla_mistakes_update on public.charla_mistakes
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
