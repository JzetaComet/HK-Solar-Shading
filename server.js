#!/usr/bin/env node
/**
 * HK 3D Solar & Sun-Path Shading Server (Zero-Dependency Node.js)
 *
 * Serves the interactive web dashboard and provides API endpoints:
 *   GET /api/search?q=<address>           -> HK LandsD Location Search (with OSM fallback)
 *   GET /api/analyze?lat=..&lon=..&...    -> Full 3D building + terrain shading analysis
 *
 * Usage:
 *   node server.js [port]   (default port: 3456)
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const solar = require('./solar');

const PORT = Number(process.argv[2] || process.env.PORT || 3456);
const PUBLIC_DIR = path.join(__dirname, 'public');

const CSDI_WFS_BASE =
  'https://portal.csdi.gov.hk/server/services/common/landsd_rcd_1637211194312_35158/MapServer/WFSServer';

const HKO_SUNSHINE_CSV_URL =
  'https://data.weather.gov.hk/weatherAPI/cis/csvfile/KP/ALL/daily_KP_SUN_ALL.csv';
const LOCAL_HKO_SUNSHINE_CSV = path.join(__dirname, 'data', 'daily_KP_SUN_ALL.csv');

let cachedCsdiTypeName = null;
let cachedHkoSunshine2025 = null;

// -----------------------------------------------------------------------------
// HTTP helper (Promise-based, supports timeout & redirects)
// -----------------------------------------------------------------------------
function fetchUrl(targetUrl, options = {}) {
  const { method = 'GET', headers = {}, body = null, timeoutMs = 15000, redirects = 3 } = options;

  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const lib = parsed.protocol === 'https:' ? https : http;

    const req = lib.request(
      parsed,
      {
        method,
        headers: {
          'User-Agent': 'HK-Solar-Shading-Tool/1.0 (HKPC Technical Assessment)',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          res.resume();
          return resolve(fetchUrl(nextUrl, { ...options, redirects: redirects - 1 }));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, text, headers: res.headers });
          } else {
            reject(new Error(`HTTP ${res.statusCode} from ${parsed.hostname}: ${text.slice(0, 200)}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out (${timeoutMs}ms): ${parsed.hostname}`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// -----------------------------------------------------------------------------
// 0. HKO King's Park 2025 Daily Total Bright Sunshine Dataset
// -----------------------------------------------------------------------------
async function fetchHkoSunshine2025() {
  if (cachedHkoSunshine2025) return cachedHkoSunshine2025;

  // Primary: official HKO Open Data CSV endpoint
  try {
    const { text } = await fetchUrl(HKO_SUNSHINE_CSV_URL, { timeoutMs: 10000 });
    const records = solar.parseHkoSunshineCsv(text, 2025);
    if (records.length >= 365) {
      cachedHkoSunshine2025 = {
        records,
        source: "HKO King's Park 2025 CSV (data.weather.gov.hk)",
      };
      return cachedHkoSunshine2025;
    }
  } catch (err) {
    console.warn('[HKO Sunshine] Live CSV fetch failed, using local snapshot:', err.message);
  }

  // Fallback 1: local CSV snapshot bundled in data/daily_KP_SUN_ALL.csv
  try {
    if (fs.existsSync(LOCAL_HKO_SUNSHINE_CSV)) {
      const text = fs.readFileSync(LOCAL_HKO_SUNSHINE_CSV, 'utf8');
      const records = solar.parseHkoSunshineCsv(text, 2025);
      if (records.length > 0) {
        cachedHkoSunshine2025 = {
          records,
          source: "HKO King's Park 2025 CSV (Local Snapshot)",
        };
        return cachedHkoSunshine2025;
      }
    }
  } catch (err) {
    console.warn('[HKO Sunshine] Local snapshot read failed:', err.message);
  }

  // Fallback 2: built-in 2025 HKO dataset in solar.js
  cachedHkoSunshine2025 = {
    records: solar.getDefault2025SunshineRecords(),
    source: "HKO King's Park 2025 (Built-in)",
  };
  return cachedHkoSunshine2025;
}

// -----------------------------------------------------------------------------
// 1. Address / Location Search (HK LandsD API + Nominatim fallback)
// -----------------------------------------------------------------------------
async function searchHKLocation(query) {
  const q = String(query || '').trim();
  if (!q) return [];

  // Primary: HK Lands Department Location Search API
  try {
    const url = `https://www.map.gov.hk/gs/api/v1.0.0/locationSearch?q=${encodeURIComponent(q)}`;
    const { text } = await fetchUrl(url, { timeoutMs: 8000 });
    const data = JSON.parse(text);
    if (Array.isArray(data) && data.length > 0) {
      return data.slice(0, 10).map((item) => {
        // LandsD returns HK1980 Grid (x = Easting, y = Northing)
        const coords = solar.hk1980ToWgs84(Number(item.y), Number(item.x));
        return {
          name: item.nameEN || item.nameZH || q,
          nameZH: item.nameZH || '',
          address: item.addressEN || item.addressZH || '',
          lat: Math.round(coords.lat * 1e6) / 1e6,
          lon: Math.round(coords.lon * 1e6) / 1e6,
          source: 'LandsD',
        };
      });
    }
  } catch (err) {
    console.warn('[Search] LandsD API failed, trying Nominatim:', err.message);
  }

  // Fallback: OpenStreetMap Nominatim bounded to Hong Kong
  try {
    const url =
      `https://nominatim.openstreetmap.org/search?format=json&limit=8&countrycodes=hk&q=${encodeURIComponent(q)}`;
    const { text } = await fetchUrl(url, { timeoutMs: 8000 });
    const data = JSON.parse(text);
    if (Array.isArray(data)) {
      return data.map((item) => ({
        name: item.display_name.split(',')[0],
        nameZH: '',
        address: item.display_name,
        lat: Number(item.lat),
        lon: Number(item.lon),
        source: 'OSM Nominatim',
      }));
    }
  } catch (err) {
    console.warn('[Search] Nominatim failed:', err.message);
  }

  return [];
}

// -----------------------------------------------------------------------------
// 2. Terrain Elevation Rings (Open-Meteo 30m DEM, single batch call)
// -----------------------------------------------------------------------------
async function fetchTerrainProfile(lat, lon) {
  const rings = [150, 400, 900]; // meters
  const azCount = 24; // every 15 degrees
  const lats = [lat];
  const lons = [lon];
  const meta = [{ isCenter: true }];

  const cosLat = Math.cos((lat * Math.PI) / 180);
  for (const dist of rings) {
    for (let i = 0; i < azCount; i++) {
      const az = (i * 360) / azCount;
      const rad = (az * Math.PI) / 180;
      const dLat = (dist * Math.cos(rad)) / 111320;
      const dLon = (dist * Math.sin(rad)) / (111320 * cosLat);
      lats.push(Math.round((lat + dLat) * 1e5) / 1e5);
      lons.push(Math.round((lon + dLon) * 1e5) / 1e5);
      meta.push({ isCenter: false, azimuth: az, distance: dist, halfSpreadDeg: 8 });
    }
  }

  try {
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lons.join(',')}`;
    const { text } = await fetchUrl(url, { timeoutMs: 10000 });
    const data = JSON.parse(text);
    if (data && Array.isArray(data.elevation) && data.elevation.length === meta.length) {
      const groundElevation = Number(data.elevation[0]) || 0;
      const terrainSamples = [];
      for (let i = 1; i < meta.length; i++) {
        terrainSamples.push({
          azimuth: meta[i].azimuth,
          distance: meta[i].distance,
          halfSpreadDeg: meta[i].halfSpreadDeg,
          elevation: Number(data.elevation[i]) || 0,
        });
      }
      return { groundElevation, terrainSamples, source: 'Open-Meteo DEM (30m)' };
    }
  } catch (err) {
    console.warn('[Terrain] Open-Meteo elevation failed:', err.message);
  }

  return { groundElevation: 0, terrainSamples: [], source: 'unavailable' };
}

// -----------------------------------------------------------------------------
// 3. 3D Building Footprints (Primary: HK CSDI LandsD WFS; Fallback: OSM Overpass)
// -----------------------------------------------------------------------------
async function discoverCsdiTypeName() {
  if (cachedCsdiTypeName) return cachedCsdiTypeName;
  const url = `${CSDI_WFS_BASE}?service=WFS&request=GetCapabilities`;
  const { text } = await fetchUrl(url, { timeoutMs: 10000 });
  const match = text.match(/<(?:\w+:)?FeatureType>[\s\S]*?<(?:\w+:)?Name>([^<]+)<\/(?:\w+:)?Name>/i);
  if (match && match[1]) {
    cachedCsdiTypeName = match[1].trim();
    console.log('[CSDI] Discovered WFS layer:', cachedCsdiTypeName);
    return cachedCsdiTypeName;
  }
  return 'BUILDING';
}

function getPropCI(props, candidates) {
  if (!props) return undefined;
  const lowerMap = {};
  for (const k of Object.keys(props)) lowerMap[k.toLowerCase()] = props[k];
  for (const c of candidates) {
    const v = lowerMap[c.toLowerCase()];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function parseCsdiGeoJson(geojson) {
  const buildings = [];
  if (!geojson || !Array.isArray(geojson.features)) return buildings;

  for (let i = 0; i < geojson.features.length; i++) {
    const f = geojson.features[i];
    if (!f.geometry) continue;
    const props = f.properties || {};

    const topH = Number(
      getPropCI(props, ['TopHeight', 'TOPHEIGHT', 'top_height', 'MAX_HEIGHT', 'BUILDINGHEIGHT'])
    );
    const baseH = Number(
      getPropCI(props, ['BaseHeight', 'BASEHEIGHT', 'base_height', 'MIN_HEIGHT']) || 0
    );
    const name =
      getPropCI(props, ['BuildingNameEN', 'BUILDINGNAMEEN', 'ENGLISHBUILDINGNAME', 'BuildingNameTC', 'BUILDINGCSUID']) ||
      `Building #${i + 1}`;
    const id = String(getPropCI(props, ['BuildingCSUID', 'OBJECTID', 'ID']) || `csdi-${i}`);

    if (!Number.isFinite(topH) || topH <= 0) continue;

    const geom = f.geometry;
    if (geom.type === 'Polygon' && geom.coordinates && geom.coordinates[0]) {
      buildings.push({ id, name, topHeight: topH, baseHeight: baseH, polygon: geom.coordinates[0] });
    } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      geom.coordinates.forEach((poly, pIdx) => {
        if (poly && poly[0]) {
          buildings.push({
            id: `${id}-${pIdx}`,
            name,
            topHeight: topH,
            baseHeight: baseH,
            polygon: poly[0],
          });
        }
      });
    }
  }
  return buildings;
}

async function fetchCsdiBuildings(lat, lon, radiusMeters) {
  const dLat = radiusMeters / 111320;
  const dLon = radiusMeters / (111320 * Math.cos((lat * Math.PI) / 180));
  const south = (lat - dLat).toFixed(6);
  const north = (lat + dLat).toFixed(6);
  const west = (lon - dLon).toFixed(6);
  const east = (lon + dLon).toFixed(6);

  const typeName = await discoverCsdiTypeName();

  // Try WFS 2.0.0 axis orders (EPSG:4326 can be lat,lon or lon,lat depending on server)
  const bboxCandidates = [
    `${west},${south},${east},${north},EPSG:4326`,
    `${south},${west},${north},${east},EPSG:4326`,
  ];

  for (const bbox of bboxCandidates) {
    const url =
      `${CSDI_WFS_BASE}?service=WFS&version=2.0.0&request=GetFeature` +
      `&typeNames=${encodeURIComponent(typeName)}` +
      `&outputFormat=GeoJSON&srsName=EPSG:4326&count=800&bbox=${encodeURIComponent(bbox)}`;
    try {
      const { text } = await fetchUrl(url, { timeoutMs: 15000 });
      const geojson = JSON.parse(text);
      const buildings = parseCsdiGeoJson(geojson);
      if (buildings.length > 0) {
        return { buildings, source: `HK LandsD CSDI (${typeName})` };
      }
    } catch (err) {
      console.warn('[CSDI] Query attempt failed:', err.message);
    }
  }
  return { buildings: [], source: 'CSDI empty' };
}

async function fetchOsmBuildings(lat, lon, radiusMeters, groundElevation) {
  const dLat = radiusMeters / 111320;
  const dLon = radiusMeters / (111320 * Math.cos((lat * Math.PI) / 180));
  const south = (lat - dLat).toFixed(6);
  const north = (lat + dLat).toFixed(6);
  const west = (lon - dLon).toFixed(6);
  const east = (lon + dLon).toFixed(6);

  const query = `[out:json][timeout:15];(way["building"](${south},${west},${north},${east}););out body;>;out skel qt;`;
  const { text } = await fetchUrl('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(query)}`,
    timeoutMs: 18000,
  });

  const data = JSON.parse(text);
  const nodeMap = new Map();
  for (const el of data.elements || []) {
    if (el.type === 'node') nodeMap.set(el.id, [el.lon, el.lat]);
  }

  const buildings = [];
  for (const el of data.elements || []) {
    if (el.type !== 'way' || !Array.isArray(el.nodes)) continue;
    const polygon = el.nodes.map((nid) => nodeMap.get(nid)).filter(Boolean);
    if (polygon.length < 3) continue;

    const tags = el.tags || {};
    let heightM = parseFloat(tags.height);
    if (!Number.isFinite(heightM)) {
      const levels = parseFloat(tags['building:levels']);
      heightM = Number.isFinite(levels) ? levels * 3.2 : 18; // HK urban default
    }
    const baseH = groundElevation || 0;
    buildings.push({
      id: `osm-${el.id}`,
      name: tags['name:en'] || tags.name || tags['name:zh'] || `OSM Building #${el.id}`,
      baseHeight: baseH,
      topHeight: Math.round((baseH + heightM) * 10) / 10,
      polygon,
    });
  }

  return { buildings, source: 'OpenStreetMap Overpass (Fallback)' };
}

// -----------------------------------------------------------------------------
// 4. Full Point Analysis Orchestrator
// -----------------------------------------------------------------------------
async function analyzePoint(opts) {
  const lat = Number(opts.lat);
  const lon = Number(opts.lon);
  const radius = Math.min(1000, Math.max(100, Number(opts.radius) || 400));
  const roofOffset =
    opts.roofOffset !== undefined && opts.roofOffset !== null && opts.roofOffset !== '' && Number.isFinite(Number(opts.roofOffset))
      ? Number(opts.roofOffset)
      : 1.5;
  const observerElevation =
    opts.observerElevation !== undefined && opts.observerElevation !== '' && opts.observerElevation !== null
      ? Number(opts.observerElevation)
      : null;
  const sysSpec = solar.calculateSystemCapacityKw({
    panelWatt: opts.panelWatt,
    panelCount: opts.panelCount,
    capacityKw: opts.capacityKw,
  });
  const includeTerrain = opts.includeTerrain !== 'false' && opts.includeTerrain !== false;

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error('Valid numeric lat and lon are required.');
  }

  // Fetch terrain, CSDI buildings, and HKO 2025 sunshine dataset in parallel
  const [terrainRes, csdiRes, sunshineRes] = await Promise.all([
    includeTerrain ? fetchTerrainProfile(lat, lon) : Promise.resolve({ groundElevation: 0, terrainSamples: [], source: 'disabled' }),
    fetchCsdiBuildings(lat, lon, radius).catch((err) => {
      console.warn('[CSDI] Failed:', err.message);
      return { buildings: [], source: 'CSDI error' };
    }),
    fetchHkoSunshine2025(),
  ]);

  let buildingData = csdiRes;
  if (!buildingData.buildings || buildingData.buildings.length === 0) {
    console.log('[Analyze] Falling back to OSM Overpass...');
    try {
      buildingData = await fetchOsmBuildings(lat, lon, radius, terrainRes.groundElevation);
    } catch (err) {
      console.warn('[OSM] Fallback failed:', err.message);
      buildingData = { buildings: [], source: 'Unavailable (check internet connection)' };
    }
  }

  const horizon = solar.computeHorizonProfile({
    lat,
    lon,
    observerElevation,
    roofOffset,
    groundElevation: terrainRes.groundElevation,
    buildings: buildingData.buildings,
    terrainSamples: terrainRes.terrainSamples,
  });

  const shading = solar.analyzeAnnualShading(lat, lon, horizon.totalHorizon, {
    year: 2025,
    sunshineRecords: sunshineRes.records,
  });
  const fit = solar.estimateFiTImpact({
    panelWatt: sysSpec.panelWatt,
    panelCount: sysSpec.panelCount,
    capacityKw: sysSpec.capacityKw,
    shading,
  });

  // Send compact building list for map & 3D canvas rendering
  const buildingsForUi = horizon.localBuildings.map((b) => ({
    id: b.id,
    name: b.name,
    topHeight: b.topHeight,
    baseHeight: b.baseHeight,
    isSelf: b.isSelf,
    localRing: b.localRing.map((p) => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]),
  }));

  return {
    query: {
      lat,
      lon,
      radius,
      roofOffset,
      panelWatt: sysSpec.panelWatt,
      panelCount: sysSpec.panelCount,
      capacityKw: sysSpec.capacityKw,
      includeTerrain,
    },
    sources: {
      buildings: buildingData.source,
      buildingCount: buildingData.buildings.length,
      terrain: terrainRes.source,
      sunshine: sunshineRes.source,
    },
    groundElevation: Math.round(terrainRes.groundElevation * 10) / 10,
    observerZ: horizon.observerZ,
    elevationSource: horizon.elevationSource,
    containingBuilding: horizon.containingBuilding,
    svfPct: Math.round(horizon.svf * 1000) / 10,
    buildingHorizon: horizon.buildingHorizon.map((v) => Math.round(v * 10) / 10),
    terrainHorizon: horizon.terrainHorizon.map((v) => Math.round(v * 10) / 10),
    totalHorizon: horizon.totalHorizon.map((v) => Math.round(v * 10) / 10),
    topObstructions: horizon.topObstructions,
    shading,
    fit,
    buildings: buildingsForUi,
  };
}

// -----------------------------------------------------------------------------
// 5. HTTP Server
// -----------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url, `http://localhost:${PORT}`);
      const pathname = parsed.pathname;

      if (pathname === '/api/search') {
        const q = parsed.searchParams.get('q') || '';
        const results = await searchHKLocation(q);
        return sendJson(res, 200, { results });
      }

      if (pathname === '/api/analyze') {
        const result = await analyzePoint({
          lat: parsed.searchParams.get('lat'),
          lon: parsed.searchParams.get('lon'),
          radius: parsed.searchParams.get('radius'),
          roofOffset: parsed.searchParams.get('roofOffset'),
          observerElevation: parsed.searchParams.get('observerElevation'),
          panelWatt: parsed.searchParams.get('panelWatt'),
          panelCount: parsed.searchParams.get('panelCount'),
          capacityKw: parsed.searchParams.get('capacityKw'),
          includeTerrain: parsed.searchParams.get('includeTerrain'),
        });
        return sendJson(res, 200, result);
      }

      if (pathname === '/solar.js') {
        const filePath = path.join(__dirname, 'solar.js');
        res.writeHead(200, { 'Content-Type': MIME['.js'] });
        return fs.createReadStream(filePath).pipe(res);
      }

      // Serve static files from public/
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fullPath = path.resolve(PUBLIC_DIR, relPath);
      if (
        (fullPath !== PUBLIC_DIR && !fullPath.startsWith(PUBLIC_DIR + path.sep)) ||
        !fs.existsSync(fullPath) ||
        fs.statSync(fullPath).isDirectory()
      ) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }

      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      console.error('[Server Error]', err);
      sendJson(res, 500, { error: err.message });
    }
  });
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\n  HK 3D Solar & Sun-Path Shading Analyzer`);
    console.log(`  Open in browser: http://localhost:${PORT}\n`);
  });
}

module.exports = { analyzePoint, searchHKLocation, fetchHkoSunshine2025, createServer };
