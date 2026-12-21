-- SMZ trade platform · Supabase schema. Run once in the SQL editor of the project.
-- Every user writes only their own rows; members of a league read each other's trades and accounts.

create extension if not exists pgcrypto;

create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null default '',
  created_at timestamptz default now()
);

create table if not exists leagues (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner uuid not null references auth.users(id),
  invite_code text unique not null default encode(gen_random_bytes(6), 'hex'),
  settings jsonb not null default '{"capital":100000,"riskPct":1,"plan":[50,25,25],"beAfterT1":true,"maxOpen":10,"mode":"book","allowB":false}',
  created_at timestamptz default now()
);

create table if not exists memberships (
  league_id uuid references leagues(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  cash numeric not null,
  start_cash numeric not null,
  joined_at timestamptz default now(),
  primary key (league_id, user_id)
);

create table if not exists trades (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references leagues(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null,
  state text not null default 'open',
  data jsonb not null,            -- the trade object of trade-engine.js
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index if not exists trades_league on trades(league_id, state);
create index if not exists trades_user on trades(user_id);

create table if not exists snapshots (
  league_id uuid references leagues(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  day date not null,
  equity numeric not null,
  primary key (league_id, user_id, day)
);

create table if not exists feed (
  id bigint generated always as identity primary key,
  league_id uuid references leagues(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  kind text not null,             -- buy / sell / stop / target / join
  text text not null,
  created_at timestamptz default now()
);
create index if not exists feed_league on feed(league_id, created_at desc);

-- a new user gets a profile row
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin insert into public.profiles (id, name) values (new.id, coalesce(new.raw_user_meta_data->>'name', split_part(new.email, '@', 1))) on conflict do nothing; return new; end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute procedure public.handle_new_user();

-- join a league by invite code (creates the account with the league's capital)
create or replace function public.join_league(code text) returns uuid language plpgsql security definer set search_path = public as $$
declare l leagues; begin
  select * into l from leagues where invite_code = code; if l.id is null then raise exception 'invalid code'; end if;
  insert into memberships (league_id, user_id, cash, start_cash) values (l.id, auth.uid(), (l.settings->>'capital')::numeric, (l.settings->>'capital')::numeric) on conflict do nothing;
  insert into feed (league_id, user_id, kind, text) values (l.id, auth.uid(), 'join', 'הצטרף לליגה');
  return l.id; end $$;

create or replace function public.is_member(l uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from memberships where league_id = l and user_id = auth.uid()) $$;

alter table profiles enable row level security;
alter table leagues enable row level security;
alter table memberships enable row level security;
alter table trades enable row level security;
alter table snapshots enable row level security;
alter table feed enable row level security;

drop policy if exists p_profiles_read on profiles; create policy p_profiles_read on profiles for select using (true);
drop policy if exists p_profiles_write on profiles; create policy p_profiles_write on profiles for update using (id = auth.uid());
drop policy if exists p_profiles_insert on profiles; create policy p_profiles_insert on profiles for insert with check (id = auth.uid());

drop policy if exists p_leagues_read on leagues; create policy p_leagues_read on leagues for select using (is_member(id) or owner = auth.uid());
drop policy if exists p_leagues_insert on leagues; create policy p_leagues_insert on leagues for insert with check (owner = auth.uid());
drop policy if exists p_leagues_update on leagues; create policy p_leagues_update on leagues for update using (owner = auth.uid());

drop policy if exists p_members_read on memberships; create policy p_members_read on memberships for select using (is_member(league_id));
drop policy if exists p_members_insert on memberships; create policy p_members_insert on memberships for insert with check (user_id = auth.uid());
drop policy if exists p_members_update on memberships; create policy p_members_update on memberships for update using (user_id = auth.uid());

drop policy if exists p_trades_read on trades; create policy p_trades_read on trades for select using (is_member(league_id));
drop policy if exists p_trades_insert on trades; create policy p_trades_insert on trades for insert with check (user_id = auth.uid() and is_member(league_id));
drop policy if exists p_trades_update on trades; create policy p_trades_update on trades for update using (user_id = auth.uid());

drop policy if exists p_snap_read on snapshots; create policy p_snap_read on snapshots for select using (is_member(league_id));
drop policy if exists p_snap_write on snapshots; create policy p_snap_write on snapshots for insert with check (user_id = auth.uid());

drop policy if exists p_feed_read on feed; create policy p_feed_read on feed for select using (is_member(league_id));
drop policy if exists p_feed_insert on feed; create policy p_feed_insert on feed for insert with check (user_id = auth.uid() and is_member(league_id));

-- API access for signed-in users (needed when the project was created without "grant API access to new tables automatically");
-- row security above still limits every user to their own rows and leagues
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on all functions in schema public to authenticated;
alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public grant execute on functions to authenticated;
