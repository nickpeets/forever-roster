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
