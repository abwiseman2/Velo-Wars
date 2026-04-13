# ⚔ Velo Wars — Stage 2: Strava Connected

Real cycling rides → real territory on the map.

## Architecture

```
┌──────────────────────────────────────────────────┐
│  Browser (Leaflet map + UI)                      │
│  ↕ fetch /api/*                                  │
├──────────────────────────────────────────────────┤
│  Express Server (server/index.js)                │
│  • Strava OAuth (login + token refresh)          │
│  • Ride sync (fetch activities → decode → store) │
│  • Territory creation (loop detection → polygon) │
│  ↕                                               │
├──────────────────────────────────────────────────┤
│  Supabase (PostgreSQL + PostGIS)                 │
│  • players, rides, territories, ride_hits tables │
│  • Row-level security                            │
└──────────────────────────────────────────────────┘
         ↕
   Strava API (OAuth2 + activity data)
```

## Setup (15 minutes)

### 1. Create a Strava API App

1. Go to https://www.strava.com/settings/api
2. Create an app (any name/website)
3. Set **Authorization Callback Domain** to: `localhost`
4. Note your **Client ID** and **Client Secret**

### 2. Create a Supabase Project

1. Go to https://supabase.com and create a free project
2. Once created, go to **SQL Editor** and paste the contents of `supabase-schema.sql`, then click **Run**
3. Go to **Settings → API** and note:
   - **Project URL** (e.g. `https://abc123.supabase.co`)
   - **anon public** key
   - **service_role** key (click to reveal)

### 3. Configure Environment

```bash
cp .env.example .env
```

Edit `.env` with your actual values:

```
STRAVA_CLIENT_ID=12345
STRAVA_CLIENT_SECRET=abc123...
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_KEY=eyJ...
PORT=3000
BASE_URL=http://localhost:3000
```

### 4. Install & Run

```bash
npm install
npm start
```

Open http://localhost:3000

### 5. Connect Strava

1. Click **"Connect with Strava"** in the sidebar
2. Authorize the app on Strava's page
3. You'll be redirected back with your account linked
4. Click **"Sync from Strava"** to pull your recent rides
5. Any ride that forms a loop (start/end within 200m) shows a **"Claim"** button
6. Click Claim → your ride's GPS trace becomes a territory polygon on the map

## How It Works

### Ride → Territory Pipeline

```
Strava Activity
  → summary_polyline (Google encoded polyline)
  → polyline.decode() → [[lat,lng], [lat,lng], ...]
  → isLoop() check (haversine distance start↔end ≤ 200m)
  → if loop: "Claim" button enabled
  → on claim: latlngs stored as territory polygon
  → rendered on Leaflet map with owner's color
```

### Loop Detection

Per the design doc, a valid territory requires the rider to complete a loop
where start and end points are within 200 meters. The server computes
haversine distance between the first and last points of the decoded
polyline. Rides that don't close within 200m are marked as "OPEN" and
can't be claimed as territory.

### What's Next (Stage 3)

The attack/defense system from the Stage 3 prototype is ready to be
integrated once multiple players are creating territories. The Turf.js
polygon carving engine slots directly into the `/api/claim-ride` endpoint
to handle overlapping territories.

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/auth/strava` | Initiate Strava OAuth |
| GET | `/auth/strava/callback` | OAuth callback (automatic) |
| GET | `/api/health` | Server status check |
| GET | `/api/players` | List all players |
| GET | `/api/players/:id` | Get player details |
| POST | `/api/sync-rides/:playerId` | Sync rides from Strava |
| GET | `/api/rides/:playerId` | Get player's rides |
| POST | `/api/claim-ride/:rideId` | Claim a loop ride as territory |
| GET | `/api/territories` | Get all territories (map data) |
