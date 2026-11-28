-- Run once in the Neon SQL Editor.
create sequence if not exists job_seq start 1001;

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  name text not null,
  role text not null default 'clearing_agent' check (role in ('admin','manager','clerk','accountant','clearing_agent','accounts')),
  password_hash text not null,
  phone text,
  active boolean not null default true,
  password_reset_required boolean not null default false,
  last_seen_at timestamptz,
  created_at timestamptz not null default now()
);
alter table users add column if not exists phone text;
alter table users add column if not exists active boolean not null default true;
alter table users add column if not exists password_reset_required boolean not null default false;
alter table users add column if not exists last_seen_at timestamptz;
alter table users drop constraint if exists users_role_check;
update users set role='clearing_agent' where role='staff';
alter table users alter column role set default 'clearing_agent';
alter table users add constraint users_role_check check (role in ('admin','manager','clerk','accountant','clearing_agent','accounts'));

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
  consignee text,
  shipper text,
  container_numbers jsonb,
  bl_number text,
  vessel text,
  port_of_loading text,
  port_of_discharge text,
  goods_description text,
  gross_weight text,
  invoice_value text,
  currency text,
  free_days_end date,
  fee_kes numeric(14,2) not null default 0,
  duty_kes numeric(14,2) not null default 0,
  payment_status text not null default 'unpaid' check (payment_status in ('unpaid','partially_paid','paid')),
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table jobs add column if not exists consignee text;
alter table jobs add column if not exists shipper text;
alter table jobs add column if not exists container_numbers jsonb;
alter table jobs add column if not exists bl_number text;
alter table jobs add column if not exists vessel text;
alter table jobs add column if not exists port_of_loading text;
alter table jobs add column if not exists port_of_discharge text;
alter table jobs add column if not exists goods_description text;
alter table jobs add column if not exists gross_weight text;
alter table jobs add column if not exists invoice_value text;
alter table jobs add column if not exists currency text;
alter table jobs add column if not exists payment_status text not null default 'unpaid';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'jobs_payment_status_check' and conrelid = 'jobs'::regclass) then
    alter table jobs add constraint jobs_payment_status_check check (payment_status in ('unpaid','partially_paid','paid'));
  end if;
end $$;
create index if not exists jobs_container_idx on jobs (upper(container_ref));

create table if not exists job_stage_history (
  id bigserial primary key,
  job_id uuid not null references jobs(id) on delete cascade,
  stage int not null check (stage between 0 and 5),
  changed_by uuid references users(id),
  changed_at timestamptz not null default now(),
  reason text
);
create index if not exists job_stage_history_lookup_idx on job_stage_history(job_id, stage, changed_at desc);
insert into job_stage_history(job_id,stage,changed_by,changed_at)
select j.id,j.stage,j.created_by,coalesce(j.updated_at,j.created_at)
from jobs j where not exists (select 1 from job_stage_history h where h.job_id=j.id and h.stage=j.stage);

create table if not exists payments (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  amount_kes numeric(14,2) not null check (amount_kes > 0),
  method text not null default 'M-Pesa',
  reference text,
  mpesa_checkout_request_id text,
  paid_on date not null default current_date,
  recorded_by uuid references users(id),
  created_at timestamptz not null default now()
);
alter table payments add column if not exists mpesa_checkout_request_id text;
create unique index if not exists payments_mpesa_checkout_idx on payments (mpesa_checkout_request_id);
update jobs j
set payment_status = case
  when p.paid_kes > 0 and p.paid_kes >= (j.fee_kes + j.duty_kes) then 'paid'
  when p.paid_kes > 0 then 'partially_paid'
  else 'unpaid'
end
from (select j0.id, coalesce(sum(p0.amount_kes), 0) as paid_kes from jobs j0 left join payments p0 on p0.job_id=j0.id group by j0.id) p
where p.id = j.id;

create table if not exists mpesa_requests (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  amount_kes numeric(14,2) not null check (amount_kes > 0),
  phone_number text not null,
  merchant_request_id text,
  checkout_request_id text unique not null,
  status text not null default 'pending' check (status in ('pending','paid','failed','needs_review')),
  result_code text,
  result_description text,
  receipt_number text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mpesa_requests_job_idx on mpesa_requests(job_id, created_at desc);

create table if not exists documents (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs(id) on delete cascade,
  kind text not null default 'other',
  original_name text,
  public_id text not null,
  resource_type text not null default 'image',
  format text,
  bytes bigint,
  uploaded_by uuid references users(id),
  created_at timestamptz not null default now()
);
alter table documents add column if not exists original_name text;

create table if not exists quotes (
  id uuid primary key default gen_random_uuid(),
  name text not null, phone text not null,
  email text, company_name text,
  service text, route text, weight_or_size text, incoterm text, cargo_ready_date date,
  details text not null, extra text,
  quoted_fee_kes numeric(14,2), assigned_to uuid references users(id),
  contacted_at timestamptz, quoted_at timestamptz, lost_reason text,
  converted_job_id uuid references jobs(id),
  status text not null default 'new',
  created_at timestamptz not null default now()
);
alter table quotes add column if not exists email text;
alter table quotes add column if not exists company_name text;
alter table quotes add column if not exists weight_or_size text;
alter table quotes add column if not exists incoterm text;
alter table quotes add column if not exists cargo_ready_date date;
alter table quotes add column if not exists quoted_fee_kes numeric(14,2);
alter table quotes add column if not exists assigned_to uuid references users(id);
alter table quotes add column if not exists contacted_at timestamptz;
alter table quotes add column if not exists quoted_at timestamptz;
alter table quotes add column if not exists lost_reason text;
alter table quotes add column if not exists converted_job_id uuid references jobs(id);

-- Public service catalogue. Add or edit rows here to update the homepage cards.
create table if not exists services (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text not null,
  icon text not null default '🚢',
  base_fee_kes numeric(14,2) not null default 0 check (base_fee_kes >= 0),
  sort_order int not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table services add column if not exists base_fee_kes numeric(14,2) not null default 0;
create index if not exists services_public_order_idx on services (active, sort_order, name);
insert into services(name, description, icon, sort_order)
select seed.name, seed.description, seed.icon, seed.sort_order
from (values
  ('Customs Clearance', 'Clearance coordination and customs documentation to help cargo move through the port efficiently.', '📋', 1),
  ('Freight Forwarding', 'Freight coordination for imports and exports, connecting your cargo with its next destination.', '🚢', 2),
  ('General Trade', 'Trade support for sourcing, supply and movement of goods across local and international markets.', '🌍', 3)
) as seed(name, description, icon, sort_order)
where not exists (select 1 from services);
insert into services(name,description,icon,sort_order)
select 'Transport Brokerage','Road freight coordination from port to destination.','🚚',4
where not exists (select 1 from services where lower(name)='transport brokerage');
insert into services(name,description,icon,sort_order)
select 'Port Agency','Port call coordination and local vessel support.','⚓',5
where not exists (select 1 from services where lower(name)='port agency');

-- Public company profile, edited from the admin Settings screen.
create table if not exists site_settings (
  id boolean primary key default true check (id = true),
  content jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into site_settings(id, content) values (true, '{}'::jsonb) on conflict (id) do nothing;

create table if not exists audit_log (
  id bigserial primary key,
  user_id uuid, action text not null, entity text, entity_id text,
  detail jsonb, at timestamptz not null default now()
);
