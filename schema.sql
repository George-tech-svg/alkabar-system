-- Run once in the Neon SQL Editor.
create sequence if not exists job_seq start 1001;

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  name text not null,
  role text not null default 'staff' check (role in ('admin','staff')),
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  job_no text unique not null default ('AK-' || nextval('job_seq')),
  client_name text not null,
  client_phone text,
  cargo text not null,
  container_ref text,
  route text,
  stage int not null default 0 check (stage between 0 and 5),
  checks jsonb not null default '[0,0,0,0,0,0]',
  acd_ref text,
  ucr text,
  free_days_end date,
  fee_kes numeric(14,2) not null default 0,
  duty_kes numeric(14,2) not null default 0,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists jobs_container_idx on jobs (upper(container_ref));

create table if not exists payments (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  amount_kes numeric(14,2) not null check (amount_kes > 0),
  method text not null default 'M-Pesa',
  reference text,
  paid_on date not null default current_date,
  recorded_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table if not exists documents (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  kind text not null default 'other',
  public_id text not null,
  resource_type text not null default 'image',
  format text,
  bytes bigint,
  uploaded_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table if not exists quotes (
  id uuid primary key default gen_random_uuid(),
  name text not null, phone text not null,
  service text, route text, details text not null, extra text,
  status text not null default 'new',
  created_at timestamptz not null default now()
);

-- Public service catalogue. Add or edit rows here to update the homepage cards.
create table if not exists services (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text not null,
  icon text not null default '🚢',
  sort_order int not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists services_public_order_idx on services (active, sort_order, name);
insert into services(name, description, icon, sort_order)
select seed.name, seed.description, seed.icon, seed.sort_order
from (values
  ('Customs Clearance', 'Clearance coordination and customs documentation to help cargo move through the port efficiently.', '📋', 1),
  ('Freight Forwarding', 'Freight coordination for imports and exports, connecting your cargo with its next destination.', '🚢', 2),
  ('General Trade', 'Trade support for sourcing, supply and movement of goods across local and international markets.', '🌍', 3)
) as seed(name, description, icon, sort_order)
where not exists (select 1 from services);

create table if not exists audit_log (
  id bigserial primary key,
  user_id uuid, action text not null, entity text, entity_id text,
  detail jsonb, at timestamptz not null default now()
);
