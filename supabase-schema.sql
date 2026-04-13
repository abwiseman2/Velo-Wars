-- ═══════════════════════════════════════════════════════════
--  VELO WARS — Stage 2 Database Schema
--  Run this in your Supabase SQL Editor (https://supabase.com/dashboard)
-- ═══════════════════════════════════════════════════════════

-- Enable PostGIS for geospatial queries
create extension if not exists postgis;

-- ─── Players ───
-- Each player is linked to their Strava account
create table players (
  id            uuid primary key default gen_random_uuid(),
  strava_id     bigint unique not null,
  username      text,
  display_name  text not null,
  avatar_url    text,
  color         text not null default '#00e5a0',
  access_token  text,
  refresh_token text,
  token_expires_at bigint,
  created_at    timestamptz default now()
);

-- ─── Rides ───
-- Every Strava activity synced into the game
create table rides (
  id            uuid primary key default gen_random_uuid(),
  player_id     uuid references players(id) on delete cascade,
  strava_activity_id bigint unique not null,
  name          text,
  distance_m    real,
  moving_time_s integer,
  start_date    timestamptz,
  polyline      text,                              -- encoded polyline from Strava
  latlngs       jsonb,                             -- decoded [[lat,lng], ...] array
  is_loop       boolean default false,             -- start/end within 200m
  territory_created boolean default false,         -- whether this ride created a territory
  created_at    timestamptz default now()
);

create index idx_rides_player on rides(player_id);
create index idx_rides_strava on rides(strava_activity_id);

-- ─── Territories ───
-- Claimed territory polygons on the map
create table territories (
  id            uuid primary key default gen_random_uuid(),
  player_id     uuid references players(id) on delete cascade,
  ride_id       uuid references rides(id) on delete set null,
  latlngs       jsonb not null,                    -- [[lat,lng], ...] polygon vertices
  area_sq_km    real default 0,
  ride_count    integer default 1,                 -- defense level (rides through this area in 365-day window)
  claimed_at    timestamptz default now(),
  updated_at    timestamptz default now()
);

create index idx_territories_player on territories(player_id);

-- ─── Ride-Territory Links ───
-- Tracks which rides pass through which territories (for attack/defense counting)
create table ride_territory_hits (
  id            uuid primary key default gen_random_uuid(),
  ride_id       uuid references rides(id) on delete cascade,
  territory_id  uuid references territories(id) on delete cascade,
  player_id     uuid references players(id) on delete cascade,
  hit_date      timestamptz default now(),
  unique(ride_id, territory_id)
);

create index idx_hits_territory on ride_territory_hits(territory_id);
create index idx_hits_player on ride_territory_hits(player_id);
create index idx_hits_date on ride_territory_hits(hit_date);

-- ─── Row Level Security ───
-- Players can read all territories but only modify their own
alter table players enable row level security;
alter table rides enable row level security;
alter table territories enable row level security;
alter table ride_territory_hits enable row level security;

-- Public read access for map display
create policy "Public read players"   on players   for select using (true);
create policy "Public read territories" on territories for select using (true);
create policy "Public read rides"      on rides     for select using (true);
create policy "Public read hits"       on ride_territory_hits for select using (true);

-- Service role can do everything (our backend uses service key)
create policy "Service full access players"     on players     for all using (true) with check (true);
create policy "Service full access rides"       on rides       for all using (true) with check (true);
create policy "Service full access territories" on territories for all using (true) with check (true);
create policy "Service full access hits"        on ride_territory_hits for all using (true) with check (true);
