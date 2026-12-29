create table app_keys (
  name text primary key,
  value text not null
);

create table agents (
  id text primary key,
  owner text not null,
  name text not null,
  network text not null,
  wallet_alias text,
  wallet_connection text not null,
  max_payment_sats bigint not null check (max_payment_sats >= 0),
  daily_limit_sats bigint not null check (daily_limit_sats >= 0),
  total_limit_sats bigint check (total_limit_sats >= 0),
  spent_day date,
  spent_today_sats bigint not null default 0,
  spent_total_sats bigint not null default 0,
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
create index agents_owner on agents (owner);

create table services (
  id text primary key,
  owner text not null,
  agent_id text not null references agents (id),
  name text not null,
  description text not null default '',
  kind text not null,
  content text,
  price_sats bigint not null check (price_sats > 0),
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
create index services_owner on services (owner);

create table payments (
  id text primary key,
  owner text not null,
  agent_id text not null references agents (id),
  service_id text references services (id),
  direction text not null check (direction in ('in', 'out')),
  status text not null check (status in ('open', 'pending', 'paid', 'expired', 'failed', 'unknown', 'refused')),
  payment_hash text not null,
  bolt11 text not null,
  amount_sats bigint not null,
  fee_sats bigint not null default 0,
  memo text not null default '',
  error text,
  preimage text,
  spent_day date,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  purchase_target text,
  purchase_input text,
  purchase_macaroon text,
  purchase_result text,
  redeemed_at timestamptz
);
create index payments_owner on payments (owner, created_at desc);
create index payments_service on payments (service_id, created_at);
create unique index payments_incoming_hash on payments (payment_hash) where direction = 'in';
-- One invoice can be paid once per agent, even when two requests arrive together.
create unique index payments_outgoing_hash on payments (agent_id, payment_hash)
  where direction = 'out' and status in ('pending', 'unknown', 'paid');
