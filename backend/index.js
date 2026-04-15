const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const port = Number(process.env.PORT) || 3000;

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Helpers ──────────────────────────────────────────────────────────

function loadPath(name) {
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '');
  const filePath = path.join(__dirname, 'data', `${safeName}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

/** Haversine distance in metres between two [lat,lng] points */
function haversine([lat1, lon1], [lat2, lon2]) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ── REST: list available routes ──────────────────────────────────────

app.get('/api/paths', (_req, res) => {
  const dataDir = path.join(__dirname, 'data');
  const files = fs.readdirSync(dataDir).filter((f) => f.endsWith('.json'));
  const paths = files.map((f) => {
    const name = f.replace('.json', '');
    const coords = loadPath(name);
    let totalDistance = 0;
    for (let i = 1; i < coords.length; i++) {
      totalDistance += haversine(coords[i - 1], coords[i]);
    }
    return {
      name,
      points: coords.length,
      distanceKm: +(totalDistance / 1000).toFixed(2),
      start: coords[0],
      end: coords[coords.length - 1],
    };
  });
  res.json(paths);
});

// ── WebSocket: Vehicle movement simulation ───────────────────────────
//
// Client sends:  { action: "start", path: "route_name", speed: 10 }
//   speed = simulation time multiplier (1 = real-time, 10 = 10× faster)
//
// Server sends:
//   { type: "init", path: [[lat,lng],...], totalDistanceKm, estimatedTimeSec }
//   { type: "position", latitude, longitude, timestamp }   ← every 1 real second
//   { type: "end" }
//
// Client can send: { action: "stop" } to cancel.

const BASE_SPEED_KMH = 40; // assumed vehicle speed
const BASE_SPEED_MS = (BASE_SPEED_KMH * 1000) / 3600; // ~11.11 m/s

wss.on('connection', (ws) => {
  let simTimer = null;

  const clearSimTimer = () => {
    if (simTimer) {
      clearTimeout(simTimer);
      simTimer = null;
    }
  };

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.action === 'stop') {
      clearSimTimer();
      return;
    }

    if (msg.action !== 'start') return;

    // Clean up any previous simulation
    clearSimTimer();

    const { path: pathName, speed = 1 } = msg;
    const speedMultiplier = Math.max(1, Math.min(100, Number(speed) || 1));

    const coords = loadPath(pathName);
    if (!coords) {
      ws.send(JSON.stringify({ type: 'error', message: `Unknown path: ${pathName}` }));
      return;
    }

    // Pre-compute segment distances so we can emit only original route points.
    const segmentDistances = [];
    for (let i = 1; i < coords.length; i++) {
      segmentDistances.push(haversine(coords[i - 1], coords[i]));
    }
    const totalDistance = segmentDistances.reduce((sum, distance) => sum + distance, 0);
    const totalTimeSec = totalDistance / BASE_SPEED_MS;

    // Simulated journey start time
    const startTime = new Date();

    // Send init with only metadata — no full path (like real tracking)
    ws.send(JSON.stringify({
      type: 'init',
      start: coords[0],
      totalDistanceKm: +(totalDistance / 1000).toFixed(2),
      estimatedTimeSec: +totalTimeSec.toFixed(1),
      startTimestamp: startTime.toISOString(),
    }));

    if (coords.length <= 1) {
      ws.send(JSON.stringify({ type: 'end' }));
      return;
    }

    let nextPointIndex = 1;
    let simElapsedSec = 0;
    const trail = [coords[0]];
    const TRAIL_WINDOW = 20;

    const scheduleNextPoint = () => {
      if (nextPointIndex >= coords.length) {
        clearSimTimer();
        ws.send(JSON.stringify({ type: 'end' }));
        return;
      }

      const segmentDistance = segmentDistances[nextPointIndex - 1];
      const segmentTimeSec = segmentDistance / BASE_SPEED_MS;
      const realDelayMs = Math.max(50, Math.round((segmentTimeSec * 1000) / speedMultiplier));

      simTimer = setTimeout(() => {
        simElapsedSec += segmentTimeSec;

        const point = coords[nextPointIndex];
        trail.push(point);

        ws.send(JSON.stringify({
          type: 'position',
          latitude: point[0],
          longitude: point[1],
          timestamp: new Date(startTime.getTime() + simElapsedSec * 1000).toISOString(),
          durationMs: realDelayMs,
          trail: trail.slice(-TRAIL_WINDOW),
        }));

        nextPointIndex += 1;

        if (nextPointIndex >= coords.length) {
          clearSimTimer();
          ws.send(JSON.stringify({ type: 'end' }));
          return;
        }

        scheduleNextPoint();
      }, realDelayMs);
    };

    scheduleNextPoint();
  });

  ws.on('close', () => {
    clearSimTimer();
  });
});

server.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
});
