-- Forever Roster: one row per paid order. Written by the Stripe webhook (fr-stripe), read by the ShipStation feed (fr-orders).
-- Row level security is on with no policies, so only the edge functions (service role) can read or write it.
create table if not exists public.orders (
  id text primary key,            -- FR-YYMMDD-XXXXX, also the storage folder holding deck.pdf and order.json
  product text not null,          -- trade18 or trade36
  qty integer not null,
  total_cents integer,
  shipping_cents integer,
  email text,
  ship jsonb not null,            -- { name, line1, line2, city, state, postal_code, country }
  stripe_session text,
  status text not null default 'paid',   -- paid, shipped
  paid_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  carrier text, service text, tracking text, shipped_at timestamptz
);
alter table public.orders enable row level security;
