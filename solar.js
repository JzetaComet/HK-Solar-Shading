/**
 * HK 3D Solar & Sun-Path Shading Engine
 * Works in both Node.js (CommonJS) and Browser (window.HKSolar).
 *
 * Implements:
 *  - High-accuracy NOAA solar position equations (HKT = UTC+8)
 *  - HK1980 Grid (EPSG:2326) -> WGS84 (EPSG:4326) coordinate conversion
 *  - 3D building polygon & terrain horizon skyline projection (360 x 1 deg)
 *  - HKO King's Park 2025 Daily Total Bright Sunshine Hours CSV parser & empirical shading engine
 *  - Dual-input PV capacity (panel power x panel count) & 2022-04-27 HK Feed-in Tariff (FiT) billing
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HKSolar = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;
  const EARTH_R = 6371000; // meters

  // ---------------------------------------------------------------------------
  // 1. Coordinate Utilities (WGS84 <-> Local ENU, HK1980 Grid -> WGS84)
  // ---------------------------------------------------------------------------

  /**
   * Convert WGS84 (lat, lon) to local East-North meters relative to (lat0, lon0).
   */
  function wgs84ToLocalMeters(lat, lon, lat0, lon0) {
    const dLat = (lat - lat0) * DEG2RAD;
    const dLon = (lon - lon0) * DEG2RAD;
    const cosLat0 = Math.cos(lat0 * DEG2RAD);
    const x = dLon * cosLat0 * EARTH_R; // East (+E)
    const y = dLat * EARTH_R;           // North (+N)
    return { x, y };
  }

  /**
   * Convert HK1980 Grid (Northing N, Easting E) to WGS84 (lat, lon).
   * Based on Lands Department Explanatory Notes on Geodetic Datums in Hong Kong
   * (International 1924 ellipsoid + Helmert datum shift to WGS84).
   */
  function hk1980ToWgs84(N, E) {
    // HK80 Transverse Mercator parameters (International 1924 / Hayford)
    const a = 6378388.0;
    const f = 1 / 297.0;
    const e2 = 2 * f - f * f;
    const e4 = e2 * e2;
    const e6 = e4 * e2;
    const m0 = 1.0;

    const N0 = 819069.80;
    const E0 = 836694.05;
    const phi0 = (22 + 18 / 60 + 43.68 / 3600) * DEG2RAD;
    const lam0 = (114 + 10 / 60 + 42.80 / 3600) * DEG2RAD;

    const A0 = 1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256;
    const A2 = (3 / 8) * (e2 + e4 / 4 + (15 * e6) / 128);
    const A4 = (15 / 256) * (e4 + (3 * e6) / 4);
    const A6 = (35 * e6) / 3072;

    const M0 =
      a *
      (A0 * phi0 -
        A2 * Math.sin(2 * phi0) +
        A4 * Math.sin(4 * phi0) -
        A6 * Math.sin(6 * phi0));

    const dN = N - N0;
    const dE = E - E0;
    const M = (M0 + dN) / m0;

    // Iteratively solve footprint latitude phi_p
    let phiP = M / (a * A0);
    for (let i = 0; i < 6; i++) {
      const fVal =
        a *
          (A0 * phiP -
            A2 * Math.sin(2 * phiP) +
            A4 * Math.sin(4 * phiP) -
            A6 * Math.sin(6 * phiP)) -
        M;
      const fDer =
        a *
        (A0 -
          2 * A2 * Math.cos(2 * phiP) +
          4 * A4 * Math.cos(4 * phiP) -
          6 * A6 * Math.cos(6 * phiP));
      phiP -= fVal / fDer;
    }

    const sinP = Math.sin(phiP);
    const cosP = Math.cos(phiP);
    const tanP = Math.tan(phiP);
    const nu = a / Math.sqrt(1 - e2 * sinP * sinP);
    const rho = (a * (1 - e2)) / Math.pow(1 - e2 * sinP * sinP, 1.5);
    const psi = nu / rho;

    const t = tanP;
    const t2 = t * t;
    const x = dE / (m0 * nu);

    const latHK80 =
      phiP -
      (t / (m0 * rho)) * ((dE * x) / 2) +
      (t / (m0 * rho)) * ((dE * Math.pow(x, 3)) / 24) * (-4 * psi * psi + 9 * psi * (1 - t2) + 12 * t2);

    const lonHK80 =
      lam0 +
      x / cosP -
      (Math.pow(x, 3) / (6 * cosP)) * (psi + 2 * t2) +
      (Math.pow(x, 5) / (120 * cosP)) * (-4 * psi * psi * psi * (1 - 6 * t2) + psi * psi * (9 - 68 * t2) + 72 * psi * t2 + 24 * t2 * t2);

    // HK80 -> WGS84 approximate datum shift (LandsD official offset: dLat = -5.5", dLon = +8.8")
    const lat = latHK80 * RAD2DEG - 5.5 / 3600;
    const lon = lonHK80 * RAD2DEG + 8.8 / 3600;
    return { lat, lon };
  }

  // ---------------------------------------------------------------------------
  // 2. NOAA Solar Position Equations (UTC+8 Hong Kong Standard Time)
  // ---------------------------------------------------------------------------

  function dayOfYear(year, month, day) {
    const start = Date.UTC(year, 0, 1);
    const current = Date.UTC(year, month - 1, day);
    return Math.floor((current - start) / 86400000) + 1;
  }

  /**
   * Compute solar position (altitude & azimuth in degrees) for a given local HKT time.
   * Azimuth is clockwise from True North: 0=N, 90=E, 180=S, 270=W.
   *
   * @param {number} lat - Latitude in degrees (+N)
   * @param {number} lon - Longitude in degrees (+E)
   * @param {number} year
   * @param {number} month - 1..12
   * @param {number} day - 1..31
   * @param {number} localHour - Decimal hour in HKT (UTC+8), e.g., 13.5 = 13:30
   * @param {number} [tzOffset=8] - Timezone offset in hours
   */
  function getSolarPosition(lat, lon, year, month, day, localHour, tzOffset) {
    const tz = typeof tzOffset === 'number' ? tzOffset : 8;
    const doy = dayOfYear(year, month, day);
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInYear = isLeap ? 366 : 365;

    // Fractional year gamma (radians)
    const gamma =
      ((2 * Math.PI) / daysInYear) * (doy - 1 + (localHour - 12) / 24);

    // Equation of time (minutes)
    const eqTime =
      229.18 *
      (0.000075 +
        0.001868 * Math.cos(gamma) -
        0.032077 * Math.sin(gamma) -
        0.014615 * Math.cos(2 * gamma) -
        0.040849 * Math.sin(2 * gamma));

    // Solar declination (radians)
    const decl =
      0.006918 -
      0.399912 * Math.cos(gamma) +
      0.070257 * Math.sin(gamma) -
      0.006758 * Math.cos(2 * gamma) +
      0.000907 * Math.sin(2 * gamma) -
      0.002697 * Math.cos(3 * gamma) +
      0.00148 * Math.sin(3 * gamma);

    // True solar time (minutes)
    const timeOffset = eqTime + 4 * lon - 60 * tz;
    const tst = localHour * 60 + timeOffset;

    // Hour angle (degrees, then radians)
    const haDeg = tst / 4 - 180;
    const ha = haDeg * DEG2RAD;
    const latRad = lat * DEG2RAD;

    // Solar zenith & altitude
    const cosZenith = Math.max(
      -1,
      Math.min(
        1,
        Math.sin(latRad) * Math.sin(decl) +
          Math.cos(latRad) * Math.cos(decl) * Math.cos(ha)
      )
    );
    const zenith = Math.acos(cosZenith);
    const altitude = 90 - zenith * RAD2DEG;

    // Solar azimuth (clockwise from North)
    let azimuth = 0;
    const sinZ = Math.sin(zenith);
    if (sinZ > 1e-6) {
      const cosAz = Math.max(
        -1,
        Math.min(
          1,
          (Math.sin(decl) - Math.sin(latRad) * cosZenith) /
            (Math.cos(latRad) * sinZ)
        )
      );
      let azDeg = Math.acos(cosAz) * RAD2DEG;
      azimuth = haDeg > 0 ? (360 - azDeg) % 360 : azDeg % 360;
    }

    return {
      altitude,
      azimuth,
      declination: decl * RAD2DEG,
      eqTime,
      hour: localHour,
    };
  }

  // ---------------------------------------------------------------------------
  // 3. 2D Point-in-Polygon & 3D Horizon Skyline Engine
  // ---------------------------------------------------------------------------

  /**
   * Ray-casting point-in-polygon test in local (x, y) coordinates.
   */
  function pointInPolygon(px, py, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i].x, yi = ring[i].y;
      const xj = ring[j].x, yj = ring[j].y;
      const intersect =
        yi > py !== yj > py &&
        px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  /**
   * Build a 360-degree horizon obstruction profile (1-degree bins, 0..359)
   * from surrounding 3D building footprints and optional terrain elevation samples.
   *
   * Each building item:
   *   { id, name, polygon: [[lon, lat], ...], topHeight: mPD, baseHeight: mPD }
   * Each terrain sample:
   *   { azimuth: 0..359, distance: meters, elevation: mPD }
   *
   * @param {object} params
   * @param {number} params.lat - Observer latitude
   * @param {number} params.lon - Observer longitude
   * @param {number|null} [params.observerElevation] - Observer Z in mPD (if null, auto-detected from containing building or groundElevation)
   * @param {number} [params.roofOffset=1.5] - Mounting height above roof / ground (meters)
   * @param {number} [params.groundElevation=0] - Ground elevation in mPD at observer point
   * @param {Array} params.buildings - Surrounding building footprints
   * @param {Array} [params.terrainSamples=[]] - Terrain elevation samples
   */
  function computeHorizonProfile(params) {
    const {
      lat,
      lon,
      roofOffset = 1.5,
      groundElevation = 0,
      buildings = [],
      terrainSamples = [],
    } = params;

    // Convert all buildings to local meters and identify containing building
    const localBuildings = [];
    let containingBuilding = null;

    for (let bIdx = 0; bIdx < buildings.length; bIdx++) {
      const b = buildings[bIdx];
      if (!b.polygon || b.polygon.length < 3) continue;

      const localRing = b.polygon.map((pt) =>
        wgs84ToLocalMeters(pt[1], pt[0], lat, lon)
      );

      let cx = 0, cy = 0;
      for (const p of localRing) {
        cx += p.x;
        cy += p.y;
      }
      cx /= localRing.length;
      cy /= localRing.length;
      const centerDist = Math.hypot(cx, cy);

      const isSelf = pointInPolygon(0, 0, localRing);
      const item = {
        id: b.id || `b-${bIdx}`,
        name: b.name || 'Unnamed Building',
        topHeight: Number(b.topHeight),
        baseHeight: Number(b.baseHeight || 0),
        localRing,
        cx,
        cy,
        centerDist,
        isSelf,
      };
      if (isSelf && (!containingBuilding || item.topHeight > containingBuilding.topHeight)) {
        containingBuilding = item;
      }
      localBuildings.push(item);
    }

    // Determine observer elevation z0 (mPD)
    let observerZ;
    let elevationSource;
    if (typeof params.observerElevation === 'number' && !Number.isNaN(params.observerElevation)) {
      observerZ = params.observerElevation;
      elevationSource = 'manual';
    } else if (containingBuilding && Number.isFinite(containingBuilding.topHeight)) {
      observerZ = containingBuilding.topHeight + roofOffset;
      elevationSource = 'building_roof';
    } else {
      observerZ = groundElevation + roofOffset;
      elevationSource = 'ground';
    }

    // Initialize 360-degree bins
    const buildingHorizon = new Array(360).fill(0);
    const terrainHorizon = new Array(360).fill(0);
    const totalHorizon = new Array(360).fill(0);
    const binSource = new Array(360).fill(null);

    // Track per-building max elevation angle for top obstructions table
    const obstructionMap = new Map();

    // Project every non-self building edge onto 1-degree azimuth bins
    for (const b of localBuildings) {
      if (b.isSelf) continue;
      if (!Number.isFinite(b.topHeight)) continue;
      const dz = b.topHeight - observerZ;
      if (dz <= 0) continue;

      const ring = b.localRing;
      let maxElevForB = 0;
      let minDistForB = Infinity;
      let peakAzForB = 0;

      for (let i = 0; i < ring.length; i++) {
        const p1 = ring[i];
        const p2 = ring[(i + 1) % ring.length];
        const edgeLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const minEndpointDist = Math.max(1.0, Math.min(Math.hypot(p1.x, p1.y), Math.hypot(p2.x, p2.y)));
        // Ensure angular step <= 0.45 deg (0.008 rad) so no 1-degree azimuth bin is ever skipped
        const stepDist = Math.max(0.5, Math.min(3.0, minEndpointDist * 0.008));
        const steps = Math.min(360, Math.max(2, Math.ceil(edgeLen / stepDist)));

        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const x = p1.x + (p2.x - p1.x) * t;
          const y = p1.y + (p2.y - p1.y) * t;
          const dist = Math.hypot(x, y);
          if (dist < 1.0) continue;

          const elev = Math.atan2(dz, dist) * RAD2DEG;
          let az = Math.atan2(x, y) * RAD2DEG; // 0=N, 90=E
          if (az < 0) az += 360;
          const bin = Math.floor(az) % 360;

          if (elev > buildingHorizon[bin]) {
            buildingHorizon[bin] = elev;
            if (elev > totalHorizon[bin]) {
              totalHorizon[bin] = elev;
              binSource[bin] = {
                type: 'building',
                id: b.id,
                name: b.name,
                topHeight: b.topHeight,
                distance: dist,
              };
            }
          }
          if (elev > maxElevForB) {
            maxElevForB = elev;
            minDistForB = dist;
            peakAzForB = az;
          }
        }
      }

      if (maxElevForB > 1.0) {
        obstructionMap.set(b.id, {
          type: 'building',
          id: b.id,
          name: b.name,
          topHeight: Math.round(b.topHeight * 10) / 10,
          relativeHeight: Math.round(dz * 10) / 10,
          distance: Math.round(minDistForB),
          azimuth: Math.round(peakAzForB),
          elevationAngle: Math.round(maxElevForB * 10) / 10,
        });
      }
    }

    // Project terrain elevation samples (interpolate smoothly across azimuth bins)
    if (terrainSamples && terrainSamples.length > 0) {
      // Group by azimuth or apply angular width
      const rawTerrain = new Array(360).fill(0);
      for (const s of terrainSamples) {
        if (!Number.isFinite(s.elevation) || !Number.isFinite(s.distance) || s.distance <= 1) continue;
        const dz = s.elevation - observerZ;
        if (dz <= 0) continue;
        const elev = Math.atan2(dz, s.distance) * RAD2DEG;
        const azCenter = ((Math.round(s.azimuth) % 360) + 360) % 360;
        const halfSpread = s.halfSpreadDeg || 5;
        for (let da = -halfSpread; da <= halfSpread; da++) {
          const bin = (azCenter + da + 360) % 360;
          if (elev > rawTerrain[bin]) {
            rawTerrain[bin] = elev;
          }
        }
      }
      for (let bin = 0; bin < 360; bin++) {
        terrainHorizon[bin] = rawTerrain[bin];
        if (terrainHorizon[bin] > totalHorizon[bin]) {
          totalHorizon[bin] = terrainHorizon[bin];
          binSource[bin] = { type: 'terrain', name: 'Surrounding Hillside / Terrain' };
        }
      }
    }

    // Sky View Factor (SVF) = 1 - (1/360) * sum(sin^2(horizon_i))
    let sin2Sum = 0;
    for (let i = 0; i < 360; i++) {
      const rad = totalHorizon[i] * DEG2RAD;
      const s = Math.sin(rad);
      sin2Sum += s * s;
    }
    const svf = Math.max(0, Math.min(1, 1 - sin2Sum / 360));

    // Top obstructions sorted by elevation angle
    const topObstructions = Array.from(obstructionMap.values())
      .sort((a, b) => b.elevationAngle - a.elevationAngle)
      .slice(0, 12);

    return {
      observerZ: Math.round(observerZ * 10) / 10,
      elevationSource,
      containingBuilding: containingBuilding
        ? {
            id: containingBuilding.id,
            name: containingBuilding.name,
            topHeight: containingBuilding.topHeight,
            baseHeight: containingBuilding.baseHeight,
          }
        : null,
      buildingHorizon,
      terrainHorizon,
      totalHorizon,
      binSource,
      svf,
      topObstructions,
      localBuildings,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. HKO King's Park 2025 Daily Total Bright Sunshine Dataset & Parser
  // ---------------------------------------------------------------------------

  /**
   * Official HKO King's Park (KP) 2025 Daily Total Bright Sunshine Hours (365 days, completeness 'C').
   * Source: https://data.weather.gov.hk/weatherAPI/cis/csvfile/KP/ALL/daily_KP_SUN_ALL.csv
   * Annual total = 1,992.4 hours.
   */
  const HKO_KP_SUN_2025_MONTHLY = [
    [0.1,2.6,9.6,8.2,6.1,9.6,7.2,5.6,9.6,9.6,9.6,9.8,8.9,0.1,9.1,9.6,9.9,9.9,10,9.9,5.4,3.5,1.5,9.9,6.1,0,10.3,9.9,8.5,8.9,3.3],
    [3,0.4,1.2,8.2,7,2.2,0,4.1,10.4,9.7,4.4,0,0.3,0.7,5.2,8.6,10,8.7,0.5,1.2,2.1,0.1,0.8,5.6,0.2,0.7,8.7,9.1],
    [0.3,4.6,4.6,0.5,0,0,0,5,8.2,6,0.7,0.5,6.6,0.1,5,8.2,0.8,0.8,10.9,11,11.1,11.2,11.1,11.1,11.1,10.4,2,2,0,0,0],
    [5.5,10.5,10.9,2.6,0,2.3,10,5.9,7.5,6.9,0.6,0,2.6,11,11,11.3,5.9,0,0.7,8.1,4,5.7,8,4.4,0,0.1,0.5,3.1,9.3,7.2],
    [1.8,11.3,2.9,5,3.5,1.7,0,2.4,2.3,2.6,6.3,11.3,8,7.3,9.4,2.6,5.7,7.2,0.7,1.4,3.5,8.5,7.4,3,0.1,0.9,5.8,0.2,0.3,0.1,0],
    [7.1,3.6,1.6,0,0.8,9.4,11.1,12,11.1,11.3,2,3.5,2.3,2.1,0.8,2.6,0,4.1,4.3,2.3,5.5,5.6,10.3,9.9,12.1,1.7,0.8,2.3,4.1,0.6],
    [2.9,9,9.2,11.4,7.3,9.7,10.5,8,7.7,0,1.2,2.1,7.7,8.6,4,10.9,11.4,1.8,5.8,0,0,1.5,6.1,6.5,9.3,11.7,11,7.2,1,4.4,4],
    [7.4,0,0,0,0,0,8.5,11,9.6,9.9,6.3,9.2,11.1,0,3.2,9.9,1.6,0.2,0,5.2,5.9,10.9,10.1,4.6,7,10.4,10.6,0.2,8.6,4.2,8.4],
    [9.2,10.5,10.5,10.4,11,7.7,2.8,0.4,1.4,6.1,5.6,10.3,11.1,8.4,8.6,6.7,6.7,8.2,0,0,0,8.6,0.6,0,2.2,10,11.1,6.1,10.2,10.1],
    [10.7,10.9,10.1,6.9,1.3,5.3,10,9.7,9.9,6.1,10.1,1.7,8,9.7,10.3,8.9,8.6,9.5,7,3,0.1,0,0.2,3.8,6.9,9.1,0,0,0.5,5.6,5.4],
    [2.3,4.5,1.3,0,8,4.4,0,9.4,7.2,9.4,0,8.7,2.5,7.8,6.2,9.5,9.9,5,0.7,0,6,9.9,8.8,6.9,9.7,9.6,7.1,9.8,8.6,0.6],
    [4.3,3.6,0.8,1.4,8,8.5,4.7,9.6,9.6,0,6.1,8.8,0.6,2.3,9.5,9.5,9.5,5.7,3.8,5.2,9.4,3.8,0.7,5.5,3.9,0,7.6,5.5,7.2,6.3,4.6],
  ];

  function getDefault2025SunshineRecords() {
    const records = [];
    for (let m = 0; m < HKO_KP_SUN_2025_MONTHLY.length; m++) {
      const days = HKO_KP_SUN_2025_MONTHLY[m];
      for (let d = 0; d < days.length; d++) {
        records.push({
          year: 2025,
          month: m + 1,
          day: d + 1,
          hours: days[d],
          completeness: 'C',
          available: true,
        });
      }
    }
    return records;
  }

  /**
   * Parse HKO Daily Total Bright Sunshine CSV according to official HKO Data Dictionary:
   *  - Row 1 to 2: Dataset name (Traditional Chinese / English)
   *  - Row 3: Header (Year, Month, Day, Value, Data completeness)
   *  - Row 4 to 6th row from bottom: Daily records
   *  - Last 5 rows: Data completeness legend (*** Unavailable, # Data incomplete, C data Complete)
   *
   * @param {string} csvText - Raw CSV file content
   * @param {number|null} [targetYear=2025] - Filter year (pass null to return all years)
   */
  function parseHkoSunshineCsv(csvText, targetYear) {
    const filterYear = targetYear === undefined ? 2025 : targetYear;
    if (typeof csvText !== 'string' || !csvText.trim()) return [];

    const clean = csvText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = clean.split('\n');
    if (lines.length < 4) return [];

    const records = [];
    // Data starts at Row 4 (0-indexed line 3); footer legend rows at bottom are skipped
    for (let i = 3; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('***') || line.startsWith('#') || line.startsWith('C ')) continue;

      const parts = line.split(',');
      if (parts.length < 4) continue;

      const year = Number(parts[0].trim());
      const month = Number(parts[1].trim());
      const day = Number(parts[2].trim());
      if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) continue;
      if (month < 1 || month > 12 || day < 1 || day > 31) continue;
      if (typeof filterYear === 'number' && year !== filterYear) continue;

      const rawVal = parts[3].trim();
      const completeness = parts[4] !== undefined ? parts[4].trim() : '';
      const isUnavailable = rawVal === '***' || rawVal === '';
      const parsedHours = isUnavailable ? null : Number(rawVal);
      const available = !isUnavailable && Number.isFinite(parsedHours) && parsedHours >= 0;

      records.push({
        year,
        month,
        day,
        hours: available ? parsedHours : null,
        completeness,
        available,
      });
    }

    return records;
  }

  // ---------------------------------------------------------------------------
  // 5. Sun-Path & Empirical 2025 Sunshine Shading Analysis (PSH Integration)
  // ---------------------------------------------------------------------------

  const SOLAR_CONSTANT_WM2 = 1361;
  const WMO_BRIGHT_SUN_THRESHOLD_WM2 = 120;
  const STC_IRRADIANCE_WM2 = 1000;
  const DEFAULT_PERFORMANCE_RATIO = 0.80;

  /**
   * Compute clear-sky Direct Normal Irradiance (Meinel model) and plane-of-array
   * STC irradiance weighting factor (normalized to 1,000 W/m^2) at a solar altitude.
   */
  function computeStepStcFactor(altitudeDeg) {
    if (!Number.isFinite(altitudeDeg) || altitudeDeg <= 0) {
      return { dni: 0, stcFactor: 0, isBrightCapable: false };
    }
    const sinAlt = Math.sin(altitudeDeg * DEG2RAD);
    const am = 1 / Math.max(0.05, sinAlt);
    const dni = SOLAR_CONSTANT_WM2 * Math.pow(0.7, Math.pow(am, 0.678));
    const stcFactor = (dni * (sinAlt + 0.15)) / STC_IRRADIANCE_WM2;
    return {
      dni,
      stcFactor,
      isBrightCapable: dni >= WMO_BRIGHT_SUN_THRESHOLD_WM2,
    };
  }

  /**
   * Simulate a single day's sun path at 10-minute intervals against the 360-deg horizon,
   * scaling the day's observed HKO bright sunshine hours by the unshaded sun-path ratio
   * and integrating solar-altitude irradiance into 1,000 W/m^2 STC equivalent Peak Sun Hours (PSH).
   */
  function analyzeDay(lat, lon, year, month, day, totalHorizon, stepMinutes, dayOptions) {
    const step = stepMinutes || 10;
    const opts =
      typeof dayOptions === 'number'
        ? { observedSunshineHours: dayOptions, includePoints: true }
        : dayOptions || {};
    const includePoints = opts.includePoints !== false;
    const hasObserved =
      typeof opts.observedSunshineHours === 'number' &&
      Number.isFinite(opts.observedSunshineHours) &&
      opts.observedSunshineHours >= 0;

    const points = [];
    let astroPotentialMinutes = 0;
    let astroUnshadedMinutes = 0;
    let allDaySteps = 0;
    let allPotStcWeight = 0;
    let allUnshadedStcWeight = 0;
    let brightSteps = 0;
    let brightPotStcWeight = 0;
    let brightUnshadedStcWeight = 0;

    for (let m = 5 * 60; m <= 19 * 60 + 30; m += step) {
      const hour = m / 60;
      const pos = getSolarPosition(lat, lon, year, month, day, hour, 8);
      if (pos.altitude <= 0) continue;

      const azBin = ((Math.floor(pos.azimuth) % 360) + 360) % 360;
      const horizonElev = totalHorizon[azBin] || 0;
      const shaded = pos.altitude <= horizonElev;

      astroPotentialMinutes += step;
      if (!shaded) {
        astroUnshadedMinutes += step;
      }

      const { stcFactor, isBrightCapable } = computeStepStcFactor(pos.altitude);
      allDaySteps += 1;
      allPotStcWeight += stcFactor;
      if (!shaded) {
        allUnshadedStcWeight += stcFactor;
      }

      if (isBrightCapable) {
        brightSteps += 1;
        brightPotStcWeight += stcFactor;
        if (!shaded) {
          brightUnshadedStcWeight += stcFactor;
        }
      }

      if (includePoints) {
        points.push({
          hour,
          altitude: Math.round(pos.altitude * 100) / 100,
          azimuth: Math.round(pos.azimuth * 100) / 100,
          horizonElev: Math.round(horizonElev * 100) / 100,
          shaded,
        });
      }
    }

    const unshadedRatio =
      astroPotentialMinutes > 0 ? astroUnshadedMinutes / astroPotentialMinutes : 0;
    const directLossPct = Math.round((1 - unshadedRatio) * 1000) / 10;

    const rawPotentialHours = hasObserved
      ? opts.observedSunshineHours
      : astroPotentialMinutes / 60;
    const rawUnshadedHours = rawPotentialHours * unshadedRatio;
    const rawShadedHours = rawPotentialHours - rawUnshadedHours;

    const stepCountForPsh = brightSteps > 0 ? brightSteps : allDaySteps;
    const potWeightForPsh = brightSteps > 0 ? brightPotStcWeight : allPotStcWeight;
    const unWeightForPsh = brightSteps > 0 ? brightUnshadedStcWeight : allUnshadedStcWeight;
    const basePshFactor = stepCountForPsh > 0 ? potWeightForPsh / stepCountForPsh : 0;
    const effectivePshFactor = stepCountForPsh > 0 ? unWeightForPsh / stepCountForPsh : 0;
    const rawPotentialPsh = rawPotentialHours * basePshFactor;
    const rawEffectivePsh = rawPotentialHours * effectivePshFactor;

    return {
      year,
      month,
      day,
      completeness: opts.completeness || (hasObserved ? 'C' : null),
      potentialHours: Math.round(rawPotentialHours * 100) / 100,
      unshadedHours: Math.round(rawUnshadedHours * 100) / 100,
      shadedHours: Math.round(rawShadedHours * 100) / 100,
      rawPotentialHours,
      rawUnshadedHours,
      potentialPsh: Math.round(rawPotentialPsh * 100) / 100,
      effectivePsh: Math.round(rawEffectivePsh * 100) / 100,
      rawPotentialPsh,
      rawEffectivePsh,
      pshConversionFactor: Math.round(basePshFactor * 1000) / 1000,
      astroPotentialHours: Math.round((astroPotentialMinutes / 60) * 100) / 100,
      astroUnshadedHours: Math.round((astroUnshadedMinutes / 60) * 100) / 100,
      unshadedRatio,
      directLossPct,
      points,
    };
  }

  /**
   * Run full annual + key-date shading analysis using all 365 daily records
   * of HKO King's Park 2025 Total Bright Sunshine Hours as the baseline.
   */
  function analyzeAnnualShading(lat, lon, totalHorizon, options) {
    let yr = 2025;
    let records = null;

    if (Array.isArray(options)) {
      records = options;
      if (records.length > 0 && Number.isInteger(records[0].year)) yr = records[0].year;
    } else if (options && typeof options === 'object') {
      if (Number.isInteger(options.year)) yr = options.year;
      if (Array.isArray(options.sunshineRecords)) records = options.sunshineRecords;
    } else if (typeof options === 'number' && Number.isInteger(options)) {
      yr = options;
    }

    if (!records || records.length === 0) {
      records = getDefault2025SunshineRecords();
      yr = 2025;
    }

    const monthNames = [
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
    ];

    const monthBase = new Array(12).fill(0);
    const monthUnshaded = new Array(12).fill(0);
    const monthBasePsh = new Array(12).fill(0);
    const monthEffPsh = new Array(12).fill(0);
    const monthDays = new Array(12).fill(0);
    const dateHoursMap = new Map();

    let rawAnnualBaselineHours = 0;
    let rawAnnualUnshadedHours = 0;
    let rawAnnualBaselinePsh = 0;
    let rawAnnualEffectivePsh = 0;
    let validDays = 0;

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec || rec.available === false || !Number.isFinite(rec.hours) || rec.hours < 0) {
        continue;
      }
      const rYear = rec.year || yr;
      dateHoursMap.set(`${rec.month}-${rec.day}`, rec);

      const dayRes = analyzeDay(lat, lon, rYear, rec.month, rec.day, totalHorizon, 10, {
        observedSunshineHours: rec.hours,
        completeness: rec.completeness || 'C',
        includePoints: false,
      });

      const mIdx = rec.month - 1;
      monthBase[mIdx] += dayRes.rawPotentialHours;
      monthUnshaded[mIdx] += dayRes.rawUnshadedHours;
      monthBasePsh[mIdx] += dayRes.rawPotentialPsh;
      monthEffPsh[mIdx] += dayRes.rawEffectivePsh;
      monthDays[mIdx] += 1;

      rawAnnualBaselineHours += dayRes.rawPotentialHours;
      rawAnnualUnshadedHours += dayRes.rawUnshadedHours;
      rawAnnualBaselinePsh += dayRes.rawPotentialPsh;
      rawAnnualEffectivePsh += dayRes.rawEffectivePsh;
      validDays += 1;
    }

    const monthly = [];
    for (let m = 1; m <= 12; m++) {
      const baseH = monthBase[m - 1];
      const unshadedH = monthUnshaded[m - 1];
      const shadedH = baseH - unshadedH;
      const basePsh = monthBasePsh[m - 1];
      const effPsh = monthEffPsh[m - 1];
      const dCount = monthDays[m - 1];
      const lossPct = baseH > 0 ? Math.round((shadedH / baseH) * 1000) / 10 : 0;

      monthly.push({
        month: m,
        label: monthNames[m - 1],
        days: dCount,
        potentialHours: Math.round(baseH * 10) / 10,
        unshadedHours: Math.round(unshadedH * 10) / 10,
        shadedHours: Math.round(shadedH * 10) / 10,
        potentialPsh: Math.round(basePsh * 10) / 10,
        effectivePsh: Math.round(effPsh * 10) / 10,
        avgDailyPotentialHours: dCount > 0 ? Math.round((baseH / dCount) * 100) / 100 : 0,
        avgDailyUnshadedHours: dCount > 0 ? Math.round((unshadedH / dCount) * 100) / 100 : 0,
        directLossPct: lossPct,
      });
    }

    const getObsOpts = (m, d) => {
      const rec = dateHoursMap.get(`${m}-${d}`);
      return rec
        ? { observedSunshineHours: rec.hours, completeness: rec.completeness, includePoints: true }
        : { includePoints: true };
    };

    const summerSolstice = analyzeDay(lat, lon, yr, 6, 21, totalHorizon, 10, getObsOpts(6, 21));
    const equinox = analyzeDay(lat, lon, yr, 3, 20, totalHorizon, 10, getObsOpts(3, 20));
    const winterSolstice = analyzeDay(lat, lon, yr, 12, 21, totalHorizon, 10, getObsOpts(12, 21));

    const annualDirectLossPct =
      rawAnnualBaselineHours > 0
        ? Math.round(
            ((rawAnnualBaselineHours - rawAnnualUnshadedHours) / rawAnnualBaselineHours) * 1000
          ) / 10
        : 0;

    const annualPshLossPct =
      rawAnnualBaselinePsh > 0
        ? Math.round(
            ((rawAnnualBaselinePsh - rawAnnualEffectivePsh) / rawAnnualBaselinePsh) * 1000
          ) / 10
        : 0;

    const avgPshConversionFactor =
      rawAnnualBaselineHours > 0
        ? Math.round((rawAnnualBaselinePsh / rawAnnualBaselineHours) * 1000) / 1000
        : 0;

    return {
      year: yr,
      baselineSource: "HKO King's Park 2025 Daily Total Bright Sunshine",
      validDays,
      annualBaselineHours: Math.round(rawAnnualBaselineHours * 10) / 10,
      annualUnshadedHours: Math.round(rawAnnualUnshadedHours * 10) / 10,
      annualShadedHours: Math.round((rawAnnualBaselineHours - rawAnnualUnshadedHours) * 10) / 10,
      rawAnnualBaselineHours,
      rawAnnualUnshadedHours,
      annualBaselinePsh: Math.round(rawAnnualBaselinePsh * 10) / 10,
      annualEffectivePsh: Math.round(rawAnnualEffectivePsh * 10) / 10,
      rawAnnualBaselinePsh,
      rawAnnualEffectivePsh,
      avgPshConversionFactor,
      annualPshLossPct,
      annualDirectLossPct,
      avgDailyPotentialHours:
        validDays > 0 ? Math.round((rawAnnualBaselineHours / validDays) * 100) / 100 : 0,
      avgDailyUnshadedHours:
        validDays > 0 ? Math.round((rawAnnualUnshadedHours / validDays) * 100) / 100 : 0,
      monthly,
      keyDates: {
        summerSolstice,
        equinox,
        winterSolstice,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 6. Dual-Input PV Capacity & HK Feed-in Tariff (FiT) Billing (2022-04-27)
  // ---------------------------------------------------------------------------

  /**
   * Compute total PV system capacity (kW) from single panel wattage (W, STC) and panel count,
   * with fallback to direct capacityKw when panel inputs are omitted.
   */
  function calculateSystemCapacityKw(spec) {
    if (typeof spec === 'number') {
      const cap = Number.isFinite(spec) ? Math.max(0, spec) : 0;
      return { panelWatt: null, panelCount: null, capacityKw: cap };
    }
    const opts = spec || {};
    const hasPanelWatt =
      opts.panelWatt !== undefined && opts.panelWatt !== null && opts.panelWatt !== '';
    const hasPanelCount =
      opts.panelCount !== undefined && opts.panelCount !== null && opts.panelCount !== '';

    if (hasPanelWatt || hasPanelCount) {
      const rawWatt = hasPanelWatt ? Number(opts.panelWatt) : 500;
      const rawCount = hasPanelCount ? Number(opts.panelCount) : 20;
      const panelWatt = Number.isFinite(rawWatt) ? Math.max(0, rawWatt) : 0;
      const panelCount = Number.isFinite(rawCount) ? Math.max(0, rawCount) : 0;
      const capacityKw = Math.round(panelWatt * panelCount * 1000) / 1000000;
      return { panelWatt, panelCount, capacityKw };
    }

    if (opts.capacityKw !== undefined && opts.capacityKw !== null && opts.capacityKw !== '') {
      const rawCap = Number(opts.capacityKw);
      const capacityKw = Number.isFinite(rawCap) ? Math.max(0, rawCap) : 0;
      return { panelWatt: null, panelCount: null, capacityKw };
    }

    return { panelWatt: 500, panelCount: 20, capacityKw: 10 };
  }

  /**
   * Determine HK Feed-in Tariff (FiT) rate effective 27 April 2022:
   *   (a) <= 10 kW             : HK$4.0 / kWh
   *   (b) > 10 kW and <= 200 kW: HK$3.0 / kWh
   *   (c) > 200 kW and <= 1 MW : HK$2.5 / kWh
   * Systems > 1 MW (1,000 kW) exceed the FiT scheme cap; flagged with a warning
   * while estimating reference revenue at HK$2.5 / kWh.
   */
  function getFiTRate(capacityKw) {
    const cap = Number.isFinite(Number(capacityKw)) ? Math.max(0, Number(capacityKw)) : 0;
    if (cap <= 10) {
      return {
        fitRateHkd: 4.0,
        fitTier: 'a',
        fitTierLabel: '≤ 10 kW',
        exceedsMaxCapacity: false,
        warning: null,
      };
    }
    if (cap <= 200) {
      return {
        fitRateHkd: 3.0,
        fitTier: 'b',
        fitTierLabel: '> 10 kW – 200 kW',
        exceedsMaxCapacity: false,
        warning: null,
      };
    }
    if (cap <= 1000) {
      return {
        fitRateHkd: 2.5,
        fitTier: 'c',
        fitTierLabel: '> 200 kW – 1 MW',
        exceedsMaxCapacity: false,
        warning: null,
      };
    }
    return {
      fitRateHkd: 2.5,
      fitTier: 'over_1mw',
      fitTierLabel: '> 1 MW (Over Cap Ref.)',
      exceedsMaxCapacity: true,
      warning:
        'System capacity exceeds the 1 MW (1,000 kW) Feed-in Tariff scheme limit; revenue is estimated at HK$2.5/kWh for reference only.',
    };
  }

  /**
   * Estimate annual solar generation (kWh) and HK Feed-in Tariff (FiT) revenue
   * from 1,000 W/m^2 STC equivalent Peak Sun Hours (PSH) and system Performance Ratio (PR):
   *   kWh = capacityKw * equivalentPSH * performanceRatio
   *
   * Accepts either:
   *   estimateFiTImpact({ panelWatt, panelCount, capacityKw, performanceRatio, shading, baselineSunshineHours, effectiveSunshineHours, baselinePsh, effectivePsh })
   * or:
   *   estimateFiTImpact(capacityOrSpec, shadingOrLossPct)
   */
  function estimateFiTImpact(specOrCapacity, shadingOrLoss) {
    let sys;
    let baselineHours = 1992.4;
    let effectiveHours = 1992.4;
    let baselinePsh = null;
    let effectivePsh = null;
    let performanceRatio = DEFAULT_PERFORMANCE_RATIO;

    if (
      specOrCapacity &&
      typeof specOrCapacity === 'object' &&
      (specOrCapacity.shading ||
        specOrCapacity.baselineSunshineHours !== undefined ||
        specOrCapacity.effectiveSunshineHours !== undefined ||
        specOrCapacity.baselinePsh !== undefined ||
        specOrCapacity.effectivePsh !== undefined ||
        specOrCapacity.panelWatt !== undefined ||
        specOrCapacity.panelCount !== undefined ||
        specOrCapacity.capacityKw !== undefined) &&
      shadingOrLoss === undefined
    ) {
      sys = calculateSystemCapacityKw(specOrCapacity);
      if (
        typeof specOrCapacity.performanceRatio === 'number' &&
        Number.isFinite(specOrCapacity.performanceRatio) &&
        specOrCapacity.performanceRatio > 0 &&
        specOrCapacity.performanceRatio <= 1
      ) {
        performanceRatio = specOrCapacity.performanceRatio;
      }

      const sh = specOrCapacity.shading;
      if (typeof specOrCapacity.baselineSunshineHours === 'number') {
        baselineHours = specOrCapacity.baselineSunshineHours;
      } else if (sh && typeof sh.rawAnnualBaselineHours === 'number') {
        baselineHours = sh.rawAnnualBaselineHours;
      } else if (sh && typeof sh.annualBaselineHours === 'number') {
        baselineHours = sh.annualBaselineHours;
      }

      if (typeof specOrCapacity.effectiveSunshineHours === 'number') {
        effectiveHours = specOrCapacity.effectiveSunshineHours;
      } else if (sh && typeof sh.rawAnnualUnshadedHours === 'number') {
        effectiveHours = sh.rawAnnualUnshadedHours;
      } else if (sh && typeof sh.annualUnshadedHours === 'number') {
        effectiveHours = sh.annualUnshadedHours;
      } else {
        effectiveHours = baselineHours;
      }

      if (typeof specOrCapacity.baselinePsh === 'number') {
        baselinePsh = specOrCapacity.baselinePsh;
      } else if (sh && typeof sh.rawAnnualBaselinePsh === 'number') {
        baselinePsh = sh.rawAnnualBaselinePsh;
      } else if (sh && typeof sh.annualBaselinePsh === 'number') {
        baselinePsh = sh.annualBaselinePsh;
      }

      if (typeof specOrCapacity.effectivePsh === 'number') {
        effectivePsh = specOrCapacity.effectivePsh;
      } else if (sh && typeof sh.rawAnnualEffectivePsh === 'number') {
        effectivePsh = sh.rawAnnualEffectivePsh;
      } else if (sh && typeof sh.annualEffectivePsh === 'number') {
        effectivePsh = sh.annualEffectivePsh;
      }
    } else {
      sys = calculateSystemCapacityKw(specOrCapacity);
      if (shadingOrLoss && typeof shadingOrLoss === 'object') {
        baselineHours =
          typeof shadingOrLoss.rawAnnualBaselineHours === 'number'
            ? shadingOrLoss.rawAnnualBaselineHours
            : shadingOrLoss.annualBaselineHours || 1992.4;
        effectiveHours =
          typeof shadingOrLoss.rawAnnualUnshadedHours === 'number'
            ? shadingOrLoss.rawAnnualUnshadedHours
            : shadingOrLoss.annualUnshadedHours || 0;
        if (typeof shadingOrLoss.rawAnnualBaselinePsh === 'number') {
          baselinePsh = shadingOrLoss.rawAnnualBaselinePsh;
        } else if (typeof shadingOrLoss.annualBaselinePsh === 'number') {
          baselinePsh = shadingOrLoss.annualBaselinePsh;
        }
        if (typeof shadingOrLoss.rawAnnualEffectivePsh === 'number') {
          effectivePsh = shadingOrLoss.rawAnnualEffectivePsh;
        } else if (typeof shadingOrLoss.annualEffectivePsh === 'number') {
          effectivePsh = shadingOrLoss.annualEffectivePsh;
        }
      } else if (typeof shadingOrLoss === 'number' && Number.isFinite(shadingOrLoss)) {
        const lossRatio = Math.max(0, Math.min(1, shadingOrLoss / 100));
        effectiveHours = baselineHours * (1 - lossRatio);
      }
    }

    if (baselinePsh === null) {
      baselinePsh = baselineHours * 0.6078;
    }
    if (effectivePsh === null) {
      effectivePsh =
        baselineHours > 0 ? baselinePsh * (effectiveHours / baselineHours) : 0;
    }

    const cap = sys.capacityKw;
    const fitInfo = getFiTRate(cap);

    const totalYieldLossPct =
      baselinePsh > 0
        ? Math.round(((baselinePsh - effectivePsh) / baselinePsh) * 1000) / 10
        : 0;

    const unshadedKwh = Math.round(cap * baselinePsh * performanceRatio * 10) / 10;
    const shadedKwh = Math.round(cap * effectivePsh * performanceRatio * 10) / 10;

    return {
      panelWatt: sys.panelWatt,
      panelCount: sys.panelCount,
      capacityKw: cap,
      performanceRatio,
      fitRateHkd: fitInfo.fitRateHkd,
      fitTier: fitInfo.fitTier,
      fitTierLabel: fitInfo.fitTierLabel,
      fitEffectiveDate: '2022-04-27',
      exceedsMaxCapacity: fitInfo.exceedsMaxCapacity,
      warning: fitInfo.warning,
      baselineSunshineHours: Math.round(baselineHours * 10) / 10,
      effectiveSunshineHours: Math.round(effectiveHours * 10) / 10,
      baselinePsh: Math.round(baselinePsh * 10) / 10,
      effectivePsh: Math.round(effectivePsh * 10) / 10,
      totalYieldLossPct,
      unshadedKwh,
      shadedKwh,
      unshadedRevenueHkd: Math.round(unshadedKwh * fitInfo.fitRateHkd),
      shadedRevenueHkd: Math.round(shadedKwh * fitInfo.fitRateHkd),
    };
  }

  return {
    wgs84ToLocalMeters,
    hk1980ToWgs84,
    getSolarPosition,
    pointInPolygon,
    computeHorizonProfile,
    getDefault2025SunshineRecords,
    parseHkoSunshineCsv,
    DEFAULT_PERFORMANCE_RATIO,
    computeStepStcFactor,
    analyzeDay,
    analyzeAnnualShading,
    calculateSystemCapacityKw,
    getFiTRate,
    estimateFiTImpact,
  };
});
