-- Keep-alive: a one-row table the GitHub Actions workflow
-- (.github/workflows/keepalive.yml) reads every 3 days with the publishable
-- (anon) key, so the free Supabase project never pauses. It holds no user data;
-- anon may only SELECT it. No other charla_ table is exposed to anon.
create table if not exists public.charla_keepalive (
  id smallint primary key default 1 check (id = 1),
  note text not null default 'ok'
);
alter table public.charla_keepalive enable row level security;

insert into public.charla_keepalive (id) values (1) on conflict (id) do nothing;

revoke all on table public.charla_keepalive from anon, authenticated;
grant select on table public.charla_keepalive to anon;

drop policy if exists charla_keepalive_anon_read on public.charla_keepalive;
create policy charla_keepalive_anon_read on public.charla_keepalive
  for select to anon using (true);
