// ═══════════════════════════════════════════════════════════
//  VELO WARS — Stage 2 Server
//  Express + Strava OAuth + Supabase + Ride Processing
// ═══════════════════════════════════════════════════════════

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const polyline = require('polyline');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── Config ───
const {
  STRAVA_CLIENT_ID,
  STRAVA_CLIENT_SECRET,
  SUPABASE_URL,
  SUPABASE_SERVICE_KEY,
  PORT = 3000,
  BASE_URL = 'http://localhost:3000',
} = process.env;

// Supabase client (service role — full access for backend operations)
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// Rider colors assigned in order
const RIDER_COLORS = ['#00e5a0', '#4d9fff', '#ff4d6a', '#ffb340', '#c06dff', '#00d4ff',
                       '#ff6b9d', '#45e8c0', '#ffd23f', '#7b68ee', '#ff8c42', '#36d1dc'];

// ═══════════════════════════════════════════════════════════
//  STRAVA OAUTH
// ═══════════════════════════════════════════════════════════

// Step 1: Redirect user to Strava's authorization page
app.get('/auth/strava', (req, res) => {
  const redirectUri = `${BASE_URL}/auth/strava/callback`;
  const scope = 'read,activity:read_all';
  const url = `https://www.strava.com/oauth/authorize?client_id=${STRAVA_CLIENT_ID}&response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${scope}&approval_prompt=auto`;
  res.redirect(url);
});

// Step 2: Handle the OAuth callback — exchange code for tokens
app.get('/auth/strava/callback', async (req, res) => {
  const { code, error } = req.query;

  if (error || !code) {
    return res.redirect('/?auth=denied');
  }

  try {
    // Exchange authorization code for tokens
    const tokenRes = await fetch('https://www.strava.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: STRAVA_CLIENT_ID,
        client_secret: STRAVA_CLIENT_SECRET,
        code: code,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      console.error('Strava token exchange failed:', tokenRes.status);
      return res.redirect('/?auth=error');
    }

    const data = await tokenRes.json();
    const { access_token, refresh_token, expires_at, athlete } = data;

    // Count existing players to assign a color
    const { count } = await supabase.from('players').select('*', { count: 'exact', head: true });
    const colorIndex = (count || 0) % RIDER_COLORS.length;

    // Upsert player into Supabase
    const { data: player, error: dbError } = await supabase
      .from('players')
      .upsert({
        strava_id: athlete.id,
        username: athlete.username,
        display_name: `${athlete.firstname} ${athlete.lastname}`.trim() || athlete.username,
        avatar_url: athlete.profile_medium,
        color: RIDER_COLORS[colorIndex],
        access_token,
        refresh_token,
        token_expires_at: expires_at,
      }, { onConflict: 'strava_id' })
      .select()
      .single();

    if (dbError) {
      console.error('DB error saving player:', dbError);
      return res.redirect('/?auth=error');
    }

    // Redirect back to the app with the player ID
    res.redirect(`/?player=${player.id}&name=${encodeURIComponent(player.display_name)}`);
  } catch (err) {
    console.error('OAuth callback error:', err);
    res.redirect('/?auth=error');
  }
});

// ═══════════════════════════════════════════════════════════
//  TOKEN REFRESH
// ═══════════════════════════════════════════════════════════

async function getValidToken(player) {
  const now = Math.floor(Date.now() / 1000);

  // If token is still valid (with 5 min buffer), use it
  if (player.token_expires_at > now + 300) {
    return player.access_token;
  }

  // Refresh the token
  const res = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: STRAVA_CLIENT_ID,
      client_secret: STRAVA_CLIENT_SECRET,
      refresh_token: player.refresh_token,
      grant_type: 'refresh_token',
    }),
  });

  if (!res.ok) throw new Error('Token refresh failed');
  const data = await res.json();

  // Update stored tokens
  await supabase
    .from('players')
    .update({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      token_expires_at: data.expires_at,
    })
    .eq('id', player.id);

  return data.access_token;
}

// ═══════════════════════════════════════════════════════════
//  RIDE SYNCING
// ═══════════════════════════════════════════════════════════

// Haversine distance in meters between two [lat,lng] points
function haversineM(a, b) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const s = Math.sin(dLat/2)**2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1-s));
}

// Check if a ride's start and end are within 200m (making it a valid loop)
function isLoop(latlngs) {
  if (!latlngs || latlngs.length < 10) return false;
  const start = latlngs[0];
  const end = latlngs[latlngs.length - 1];
  return haversineM(start, end) <= 200;
}

// Sync recent rides from Strava for a player
app.post('/api/sync-rides/:playerId', async (req, res) => {
  try {
    // Get player from DB
    const { data: player, error: pErr } = await supabase
      .from('players')
      .select('*')
      .eq('id', req.params.playerId)
      .single();

    if (pErr || !player) return res.status(404).json({ error: 'Player not found' });

    const token = await getValidToken(player);

    // Fetch recent activities from Strava (last 30 days, cycling only)
    const after = Math.floor(Date.now() / 1000) - (30 * 86400);
    const stravaRes = await fetch(
      `https://www.strava.com/api/v3/athlete/activities?after=${after}&per_page=50`,
      { headers: { 'Authorization': `Bearer ${token}` } }
    );

    if (!stravaRes.ok) {
      return res.status(502).json({ error: 'Strava API error', status: stravaRes.status });
    }

    const activities = await stravaRes.json();

    // Filter to cycling activities with polylines
    const rides = activities.filter(a =>
      ['Ride', 'VirtualRide', 'EBikeRide', 'GravelRide', 'MountainBikeRide'].includes(a.type) &&
      a.map && a.map.summary_polyline
    );

    let synced = 0;
    let loops = 0;

    for (const activity of rides) {
      // Skip if already synced
      const { data: existing } = await supabase
        .from('rides')
        .select('id')
        .eq('strava_activity_id', activity.id)
        .single();

      if (existing) continue;

      // Decode the polyline into lat/lng coordinates
      const decoded = polyline.decode(activity.map.summary_polyline);
      // decoded is [[lat,lng], [lat,lng], ...]

      const loopStatus = isLoop(decoded);

      const { error: insertErr } = await supabase
        .from('rides')
        .insert({
          player_id: player.id,
          strava_activity_id: activity.id,
          name: activity.name,
          distance_m: activity.distance,
          moving_time_s: activity.moving_time,
          start_date: activity.start_date,
          polyline: activity.map.summary_polyline,
          latlngs: decoded,
          is_loop: loopStatus,
        });

      if (!insertErr) {
        synced++;
        if (loopStatus) loops++;
      }
    }

    res.json({
      synced,
      loops,
      total_activities: rides.length,
      message: `Synced ${synced} new rides (${loops} valid loops)`,
    });
  } catch (err) {
    console.error('Sync error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════
//  TERRITORY CREATION FROM RIDES
// ═══════════════════════════════════════════════════════════

// Shoelace formula for area in km²
function computeAreaKm2(latlngs) {
  const M_PER_DEG_LAT = 111320;
  const M_PER_DEG_LNG = (lat) => 111320 * Math.cos(lat * Math.PI / 180);
  let area = 0;
  const n = latlngs.length;
  const midLat = latlngs.reduce((s, p) => s + p[0], 0) / n;
  const mLng = M_PER_DEG_LNG(midLat);

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += (latlngs[i][1] * mLng) * (latlngs[j][0] * M_PER_DEG_LAT)
          - (latlngs[j][1] * mLng) * (latlngs[i][0] * M_PER_DEG_LAT);
  }
  return Math.abs(area / 2) / 1e6;
}

// Convert a loop ride into a territory polygon
app.post('/api/claim-ride/:rideId', async (req, res) => {
  try {
    const { data: ride, error: rErr } = await supabase
      .from('rides')
      .select('*, players(*)')
      .eq('id', req.params.rideId)
      .single();

    if (rErr || !ride) return res.status(404).json({ error: 'Ride not found' });
    if (!ride.is_loop) return res.status(400).json({ error: 'Ride is not a valid loop (start/end > 200m apart)' });
    if (ride.territory_created) return res.status(400).json({ error: 'Territory already claimed from this ride' });

    const areaSqKm = computeAreaKm2(ride.latlngs);

    // Create the territory
    const { data: territory, error: tErr } = await supabase
      .from('territories')
      .insert({
        player_id: ride.player_id,
        ride_id: ride.id,
        latlngs: ride.latlngs,
        area_sq_km: areaSqKm,
        ride_count: 1,
      })
      .select()
      .single();

    if (tErr) return res.status(500).json({ error: tErr.message });

    // Mark the ride as having created a territory
    await supabase
      .from('rides')
      .update({ territory_created: true })
      .eq('id', ride.id);

    res.json({
      territory,
      message: `Territory claimed: ${areaSqKm.toFixed(3)} km²`,
    });
  } catch (err) {
    console.error('Claim error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════
//  API — READ ENDPOINTS
// ═══════════════════════════════════════════════════════════

// Get all territories (for the map)
app.get('/api/territories', async (req, res) => {
  const { data, error } = await supabase
    .from('territories')
    .select('*, players(display_name, color, avatar_url)')
    .order('claimed_at', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Get a player's rides
app.get('/api/rides/:playerId', async (req, res) => {
  const { data, error } = await supabase
    .from('rides')
    .select('*')
    .eq('player_id', req.params.playerId)
    .order('start_date', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Get all players
app.get('/api/players', async (req, res) => {
  const { data, error } = await supabase
    .from('players')
    .select('id, strava_id, username, display_name, avatar_url, color, created_at');

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Get single player
app.get('/api/players/:id', async (req, res) => {
  const { data, error } = await supabase
    .from('players')
    .select('id, strava_id, username, display_name, avatar_url, color, created_at')
    .eq('id', req.params.id)
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ═══════════════════════════════════════════════════════════
//  HEALTH CHECK
// ═══════════════════════════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    stage: 2,
    strava_configured: !!(STRAVA_CLIENT_ID && STRAVA_CLIENT_SECRET),
    supabase_configured: !!(SUPABASE_URL && SUPABASE_SERVICE_KEY),
  });
});

// ═══════════════════════════════════════════════════════════
//  SPA FALLBACK
// ═══════════════════════════════════════════════════════════
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// ═══════════════════════════════════════════════════════════
//  START
// ═══════════════════════════════════════════════════════════
app.listen(PORT, () => {
  console.log(`\n⚔  VELO WARS — Stage 2`);
  console.log(`   Server running on ${BASE_URL}`);
  console.log(`   Strava OAuth: ${BASE_URL}/auth/strava`);
  console.log(`   Health check: ${BASE_URL}/api/health\n`);
});
