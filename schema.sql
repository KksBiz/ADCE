-- ADCE backend schema (Postgres / Supabase). TEST MODE: no payment provider connected.
-- Rule enforced in the database: rewards can never exceed verified client revenue.

create extension if not exists pgcrypto;

-- ── USERS + REFERRAL TREE ──────────────────────────────────────────────
create table users (
  id           uuid primary key default gen_random_uuid(),
  email        text unique not null,
  name         text not null,
  ref_code     text unique not null default upper(substr(md5(random()::text), 1, 7)),
  referred_by  uuid references users(id),          -- one parent only; tree is built from this
  auto_bot     boolean not null default false,     -- optional $25 Auto Decision Bot
  created_at   timestamptz not null default now(),
  check (referred_by is distinct from id)
);
create index on users(referred_by);

-- Upline/downline up to 10 levels (recursive CTE, cycle-safe)
create or replace view referral_tree as
with recursive t as (
  select id as ancestor, id as descendant, 0 as level from users
  union all
  select t.ancestor, u.id, t.level + 1
  from t join users u on u.referred_by = t.descendant
  where t.level < 10
)
select ancestor, descendant, level from t where level > 0;

-- ── CAPACITY TIERS (deposit raises daily decision capacity) ─────────────
create table capacity_tiers (
  min_deposit numeric primary key,
  daily_decisions int not null,
  name text                                   -- the member's rank: Starter, Basic, Growth, Pro, Elite
);
insert into capacity_tiers values (5,5,'Starter'),(50,10,'Basic'),(250,20,'Growth'),(1000,40,'Pro'),(3000,60,'Elite');

-- ── CLIENTS + REVENUE (the only source of rewards) ──────────────────────
create table clients (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  contract_ref text not null,                      -- signed contract id / document link
  created_at timestamptz default now()
);
create table client_payments (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id),
  amount numeric(18,6) not null check (amount > 0),
  bank_ref text not null,                          -- proof of money actually received
  verified boolean not null default false,         -- set by admin after bank check
  received_at timestamptz default now()
);

-- ── DECISION TASKS + ANSWERS ────────────────────────────────────────────
create table decision_tasks (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id),
  question text not null,
  options jsonb not null,
  value_per_decision numeric(18,6) not null check (value_per_decision > 0),  -- paid by client
  opens_at timestamptz default now(),
  closes_at timestamptz
);
create table decisions (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references decision_tasks(id),
  user_id uuid not null references users(id),
  answer int not null,
  confidence int not null check (confidence between 0 and 100),
  by_bot boolean not null default false,
  submitted_at timestamptz default now(),
  unique (task_id, user_id)
);
create table decision_scores (
  decision_id uuid primary key references decisions(id),
  accuracy int check (accuracy between 0 and 100),
  participation int check (participation between 0 and 100),
  reward numeric(18,6) not null default 0
);

-- ── LEDGER (append-only; balances are derived) ─────────────────────────
create type ledger_kind as enum
  ('deposit','deposit_withdrawal','decision_reward','referral_bonus',
   'earnings_withdrawal','bot_fee');

create table ledger (
  id         bigserial primary key,
  user_id    uuid not null references users(id),
  kind       ledger_kind not null,
  amount     numeric(18,6) not null,               -- signed: credits +, debits -
  ref_id     uuid,                                 -- decision / payment id
  created_at timestamptz not null default now()
);
create index on ledger(user_id, kind);

create view balances as
select user_id,
  coalesce(sum(amount) filter (where kind in ('deposit','deposit_withdrawal','bot_fee')),0) as deposit_balance,
  coalesce(sum(amount) filter (where kind in ('decision_reward','referral_bonus','earnings_withdrawal')),0) as earnings_balance
from ledger group by user_id;

create or replace function daily_limit(p_user uuid) returns int language sql stable as $$
  select coalesce(max(daily_decisions),0) from capacity_tiers
  where min_deposit <= (select coalesce(deposit_balance,0) from balances where user_id = p_user);
$$;

-- ── RULES ENFORCED BY THE DATABASE ─────────────────────────────────────
-- 1) Rewards/bonuses must be funded by verified client revenue.
create or replace function enforce_revenue_funding() returns trigger language plpgsql as $$
declare revenue numeric; paid numeric;
begin
  if new.kind in ('decision_reward','referral_bonus') then
    select coalesce(sum(amount),0) into revenue from client_payments where verified;
    select coalesce(sum(amount),0) into paid from ledger where kind in ('decision_reward','referral_bonus');
    if paid + new.amount > revenue then
      raise exception 'Reward blocked: not funded by verified client revenue (revenue %, already paid %)', revenue, paid;
    end if;
  end if;
  return new;
end $$;
create trigger t_funding before insert on ledger
  for each row execute function enforce_revenue_funding();

-- 2) No wallet can go negative; withdrawals only from their own wallet.
create or replace function enforce_no_overdraft() returns trigger language plpgsql as $$
declare dep numeric; earn numeric;
begin
  select deposit_balance, earnings_balance into dep, earn from balances where user_id = new.user_id;
  dep := coalesce(dep,0); earn := coalesce(earn,0);
  if new.kind in ('deposit_withdrawal','bot_fee') and dep + new.amount < 0 then
    raise exception 'Insufficient deposit balance'; end if;
  if new.kind = 'earnings_withdrawal' and earn + new.amount < 0 then
    raise exception 'Insufficient earnings balance'; end if;
  return new;
end $$;
create trigger t_overdraft before insert on ledger
  for each row execute function enforce_no_overdraft();

-- 3) Daily decision count cannot exceed deposit-based capacity.
create or replace function enforce_daily_limit() returns trigger language plpgsql as $$
begin
  if (select count(*) from decisions where user_id = new.user_id
        and submitted_at::date = current_date) >= daily_limit(new.user_id) then
    raise exception 'Daily decision capacity reached (deposit more to raise capacity)';
  end if;
  return new;
end $$;
create trigger t_daily before insert on decisions
  for each row execute function enforce_daily_limit();

-- ── REFERRAL BONUS CONFIG (10 levels ON; paid only from verified client revenue) ─
create table referral_levels (
  level int primary key check (level between 1 and 10),
  pct   numeric not null check (pct >= 0 and pct <= 100),
  enabled boolean not null default true
);
insert into referral_levels values (1,10,true),(2,6,true),(3,4,true),(4,3,true),(5,2,true),
  (6,1,true),(7,1,true),(8,1,true),(9,1,true),(10,1,true);

-- ── PUBLIC AUDIT VIEW: proves payouts <= client revenue ─────────────────
create view revenue_audit as
select
  (select coalesce(sum(amount),0) from client_payments where verified)                         as client_revenue_verified,
  (select coalesce(sum(amount),0) from ledger where kind in ('decision_reward','referral_bonus')) as rewards_paid,
  (select coalesce(sum(deposit_balance),0) from balances)                                       as user_deposits_held;

-- ── ROW LEVEL SECURITY (Supabase): users see only their own rows ────────
alter table users enable row level security;
alter table decisions enable row level security;
alter table ledger enable row level security;
create policy own_user   on users     for select using (id = auth.uid());
create policy own_dec    on decisions for select using (user_id = auth.uid());
create policy own_ledger on ledger    for select using (user_id = auth.uid());
-- Writes (deposits, rewards, withdrawals, payments) go only through server-side
-- functions using the service key, never directly from the browser.

-- ── CYCLES, 2x CAP AND OPTIONAL LOCK (lock is the user's own choice) ────
create table cycles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id),
  principal numeric(18,6) not null check (principal between 5 and 5000),
  cap numeric(18,6) generated always as (principal * 2) stored,
  earned numeric(18,6) not null default 0,
  lock_days int check (lock_days in (7,15,30,60,120,240,365)),          -- null = no lock
  lock_bonus_pct numeric not null default 0,
  lock_until timestamptz,
  status text not null default 'active' check (status in ('active','complete')),
  created_at timestamptz default now()
);
create index on cycles(user_id, status);

create or replace function lock_bonus(d int) returns numeric language sql immutable as $$
  select case d when 7 then 5 when 15 then 12.5 when 30 then 20 when 60 then 27.5 when 120 then 35 when 240 then 42.5 when 365 then 50 else 0 end $$;

alter table ledger add column cycle_id uuid references cycles(id);

-- Each cycle stops earning at 2x its principal.
create or replace function enforce_cycle_cap() returns trigger language plpgsql as $$
declare c cycles%rowtype;
begin
  if new.kind = 'decision_reward' then
    select * into c from cycles where id = new.cycle_id for update;
    if c.id is null or c.status <> 'active' then raise exception 'No active cycle'; end if;
    if c.earned + new.amount > c.cap then raise exception '2x cap reached for this cycle'; end if;
    update cycles set earned = earned + new.amount,
      status = case when earned + new.amount >= cap then 'complete' else status end
    where id = c.id;
  end if;
  return new;
end $$;
create trigger t_cap before insert on ledger for each row execute function enforce_cycle_cap();

-- Principal of a cycle the user chose to lock stays until its unlock date; profit is always free.
create or replace function enforce_lock() returns trigger language plpgsql as $$
declare locked numeric; dep numeric;
begin
  if new.kind = 'deposit_withdrawal' then
    select coalesce(sum(principal),0) into locked from cycles where user_id = new.user_id and lock_until > now();
    select coalesce(deposit_balance,0) into dep from balances where user_id = new.user_id;
    if dep + new.amount < locked then raise exception 'Principal is locked until the unlock date you chose'; end if;
  end if;
  return new;
end $$;
create trigger t_lock before insert on ledger for each row execute function enforce_lock();
alter table ledger add column note text;   -- e.g. USDT tx hash for admin deposits

-- Days with at least one decision per member (streak)
create or replace function decision_days(p_users uuid[], p_since timestamptz) returns table(user_id uuid, day date) language sql stable set search_path = public as $$
  select distinct d.user_id, (d.submitted_at at time zone 'UTC')::date from decisions d where d.user_id = any(p_users) and d.submitted_at >= p_since $$;
revoke all on function decision_days(uuid[], timestamptz) from public, anon, authenticated;

-- Consent record (Terms / Risk disclosure / Privacy accepted at registration)
alter table users add column if not exists terms_version text;
alter table users add column if not exists terms_accepted_at timestamptz;
