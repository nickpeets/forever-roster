-- Forever Roster: Etsy order sync. Run once in the Supabase SQL editor.
-- Etsy orders land in the same orders table as site orders, so the ShipStation feed sends them to SuperiorPOD the same way.
alter table public.orders add column if not exists source text not null default 'site';   -- site or etsy
alter table public.orders add column if not exists etsy_receipt bigint;                    -- Etsy receipt the order came from
alter table public.orders add column if not exists etsy_tracked boolean not null default false; -- tracking sent back to Etsy

-- One row: the shop's Etsy connection (OAuth tokens) plus the one-time values used while connecting.
create table if not exists public.etsy_auth (
  id integer primary key default 1 check (id = 1),
  shop_id bigint,
  access_token text,
  refresh_token text,
  expires_at timestamptz,
  pkce_verifier text,
  pkce_state text,
  updated_at timestamptz not null default now()
);
alter table public.etsy_auth enable row level security;

-- One row per Etsy transaction already turned into a print order, so nothing is printed twice.
create table if not exists public.etsy_imports (
  transaction_id bigint primary key,
  receipt_id bigint not null,
  order_id text not null references public.orders(id),
  imported_at timestamptz not null default now()
);
alter table public.etsy_imports enable row level security;

-- The cards a buyer checks at foreverrostercards.com/etsy/. Nothing prints until approved_at is set (see fr-etsy).
create table if not exists public.etsy_drafts (
  transaction_id bigint primary key,
  receipt_id bigint not null,
  pets jsonb not null default '[]',
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.etsy_drafts enable row level security;

-- How many times an order number, or one visitor, was tried today on that page, so nobody can guess a ZIP.
create table if not exists public.etsy_tries (k text primary key, day date not null default current_date, n integer not null default 1);
alter table public.etsy_tries enable row level security;
create or replace function public.etsy_try(key text) returns integer language sql set search_path = '' as $$
  insert into public.etsy_tries as t (k) values (key)
  on conflict (k) do update set n = case when t.day = current_date then t.n + 1 else 1 end, day = current_date
  returning n;
$$;
revoke execute on function public.etsy_try(text) from public, anon, authenticated;
grant execute on function public.etsy_try(text) to service_role;
