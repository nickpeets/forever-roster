-- Forever Roster: coaches who asked to hear when team packs open. Written by the fr-teams function.
-- Row level security is on with no policies, so only the edge functions (service role) can read or write it.
create table if not exists public.team_list (
  email text primary key,
  team text,
  color text,
  source text,                    -- where the visitor came from: wax6, hotcorner
  created_at timestamptz not null default now()
);
alter table public.team_list enable row level security;
