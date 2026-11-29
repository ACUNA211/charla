-- Weekly test (issue #13). One row per learner per week; week_start is the
-- Monday of the week that ends on the test's Sunday (learner's local date).
-- Additive and idempotent.

create table if not exists public.charla_tests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  week_start date not null,
  items jsonb not null default '[]'::jsonb,  -- [{kind, category, skill, prompt, expected, answer, ok, correct, note, mistake_id}]
  score int not null check (score between 0 and 100),
  created_at timestamptz not null default now(),
  unique (user_id, week_start)
);
create index if not exists charla_tests_user_idx on public.charla_tests (user_id, week_start desc);

alter table public.charla_tests enable row level security;

-- owner writes, owner + viewers read
drop policy if exists charla_tests_select on public.charla_tests;
create policy charla_tests_select on public.charla_tests
  for select to authenticated using ((select public.charla_can_read(user_id)));
drop policy if exists charla_tests_insert on public.charla_tests;
create policy charla_tests_insert on public.charla_tests
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists charla_tests_update on public.charla_tests;
create policy charla_tests_update on public.charla_tests
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
