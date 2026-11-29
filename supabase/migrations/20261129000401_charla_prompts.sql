-- Prompts library (issue #4). A prompt is an instruction to the tutor
-- (topics and scenarios are one thing). Additive and idempotent.

create table if not exists public.charla_prompts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null,
  body text not null,
  mode text not null default 'conversation',
  tags text[] not null default '{}',
  favorite boolean not null default false,
  seed text,                              -- starter key when seeded, null for the user's own
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists charla_prompts_user_idx on public.charla_prompts (user_id, favorite desc, created_at);
-- one copy of each starter per user, so seeding twice (two tabs) is harmless
create unique index if not exists charla_prompts_seed_uidx on public.charla_prompts (user_id, seed); -- nulls (own prompts) never clash

alter table public.charla_prompts enable row level security;

drop policy if exists charla_prompts_select on public.charla_prompts;
create policy charla_prompts_select on public.charla_prompts
  for select to authenticated using ((select public.charla_can_read(user_id)));
drop policy if exists charla_prompts_insert on public.charla_prompts;
create policy charla_prompts_insert on public.charla_prompts
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists charla_prompts_update on public.charla_prompts;
create policy charla_prompts_update on public.charla_prompts
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists charla_prompts_delete on public.charla_prompts;
create policy charla_prompts_delete on public.charla_prompts
  for delete to authenticated using (user_id = (select auth.uid()));

-- sessions.prompt_id was left without a foreign key until this table existed
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'charla_sessions_prompt_id_fkey') then
    alter table public.charla_sessions
      add constraint charla_sessions_prompt_id_fkey
      foreign key (prompt_id) references public.charla_prompts (id) on delete set null;
  end if;
end $$;
