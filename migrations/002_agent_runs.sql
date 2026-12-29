alter table agents add column if not exists instructions text not null default '';

create table if not exists agent_runs (
  id text primary key,
  owner text not null,
  agent_id text not null references agents (id),
  task text not null,
  status text not null check (status in ('running', 'done', 'failed')),
  provider text not null,
  model text not null,
  summary text,
  steps jsonb not null default '[]'::jsonb,
  error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists agent_runs_owner on agent_runs (owner, created_at desc);
