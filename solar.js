/**
 * HK 3D Solar & Sun-Path Shading Engine
 * Works in both Node.js (CommonJS) and Browser (window.HKSolar).
 *
 * Implements:
 *  - High-accuracy NOAA solar position equations (HKT = UTC+8)
 *  - HK1980 Grid (EPSG:2326) -> WGS84 (EPSG:4326) coordinate conversion
 *  - 3D building polygon & terrain horizon skyline projection (360 x 1 deg)
 *  - Annual, monthly, and solstice/equinox direct-sun shading loss & Sky View Factor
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
  // 4. Sun-Path & Annual Direct-Irradiance Shading Analysis
  // ---------------------------------------------------------------------------

  /**
   * Simulate a single day's sun path at 10-minute intervals and compare against horizon.
   */
  function analyzeDay(lat, lon, year, month, day, totalHorizon, stepMinutes) {
    const step = stepMinutes || 10;
    const points = [];
    let potentialMinutes = 0;
    let unshadedMinutes = 0;
    let potentialEnergyWeight = 0;
    let unshadedEnergyWeight = 0;

    for (let m = 5 * 60; m <= 19 * 60 + 30; m += step) {
      const hour = m / 60;
      const pos = getSolarPosition(lat, lon, year, month, day, hour, 8);
      if (pos.altitude <= 0) continue;

      const azBin = ((Math.floor(pos.azimuth) % 360) + 360) % 360;
      const horizonElev = totalHorizon[azBin] || 0;
      const shaded = pos.altitude <= horizonElev;

      // Clear-sky direct beam irradiance proxy ~ sin(alt) * 0.7^(AM^0.678)
      const sinAlt = Math.sin(pos.altitude * DEG2RAD);
      const am = 1 / Math.max(0.05, sinAlt);
      const directWeight = sinAlt * Math.pow(0.7, Math.pow(am, 0.678));

      potentialMinutes += step;
      potentialEnergyWeight += directWeight;
      if (!shaded) {
        unshadedMinutes += step;
        unshadedEnergyWeight += directWeight;
      }

      points.push({
        hour,
        altitude: Math.round(pos.altitude * 100) / 100,
        azimuth: Math.round(pos.azimuth * 100) / 100,
        horizonElev: Math.round(horizonElev * 100) / 100,
        shaded,
      });
    }

    const shadedMinutes = potentialMinutes - unshadedMinutes;
    const directLossPct =
      potentialEnergyWeight > 0
        ? ((potentialEnergyWeight - unshadedEnergyWeight) / potentialEnergyWeight) * 100
        : 0;

    return {
      month,
      day,
      potentialHours: Math.round((potentialMinutes / 60) * 100) / 100,
      unshadedHours: Math.round((unshadedMinutes / 60) * 100) / 100,
      shadedHours: Math.round((shadedMinutes / 60) * 100) / 100,
      directLossPct: Math.round(directLossPct * 10) / 10,
      potentialEnergyWeight,
      unshadedEnergyWeight,
      points,
    };
  }

  /**
   * Run full annual + key-date shading analysis for Hong Kong.
   */
  function analyzeAnnualShading(lat, lon, totalHorizon, year) {
    const yr = year || 2026;
    const monthNames = [
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
    ];

    const monthly = [];
    let totalPotWeight = 0;
    let totalUnshadedWeight = 0;
    let totalPotHours = 0;
    let totalUnshadedHours = 0;

    for (let m = 1; m <= 12; m++) {
      const res = analyzeDay(lat, lon, yr, m, 15, totalHorizon, 10);
      totalPotWeight += res.potentialEnergyWeight;
      totalUnshadedWeight += res.unshadedEnergyWeight;
      totalPotHours += res.potentialHours;
      totalUnshadedHours += res.unshadedHours;
      monthly.push({
        month: m,
        label: monthNames[m - 1],
        potentialHours: res.potentialHours,
        unshadedHours: res.unshadedHours,
        shadedHours: res.shadedHours,
        directLossPct: res.directLossPct,
      });
    }

    const summerSolstice = analyzeDay(lat, lon, yr, 6, 21, totalHorizon, 10);
    const equinox = analyzeDay(lat, lon, yr, 3, 20, totalHorizon, 10);
    const winterSolstice = analyzeDay(lat, lon, yr, 12, 21, totalHorizon, 10);

    const annualDirectLossPct =
      totalPotWeight > 0
        ? Math.round(((totalPotWeight - totalUnshadedWeight) / totalPotWeight) * 1000) / 10
        : 0;

    // In Hong Kong, diffuse irradiance is roughly 45% of total global horizontal irradiance (GHI),
    // and direct beam is ~55%. Total PV yield loss blends direct shading loss and diffuse SVF loss.
    return {
      year: yr,
      annualDirectLossPct,
      avgDailyPotentialHours: Math.round((totalPotHours / 12) * 100) / 100,
      avgDailyUnshadedHours: Math.round((totalUnshadedHours / 12) * 100) / 100,
      monthly,
      keyDates: {
        summerSolstice,
        equinox,
        winterSolstice,
      },
    };
  }

  /**
   * Estimate Hong Kong CLP FiT solar yield impact.
   * HK typical unshaded specific yield ~ 1,100 kWh / kWp / year.
   */
  function estimateFiTImpact(capacityKw, annualDirectLossPct, svf) {
    const cap = Math.max(0, Number(capacityKw) || 10);
    const baseSpecificYield = 1100; // kWh/kWp/yr for HK unshaded rooftop
    const directFrac = 0.55;
    const diffuseFrac = 0.45;
    const effectiveFactor = Math.max(
      0,
      Math.min(1, directFrac * (1 - annualDirectLossPct / 100) + diffuseFrac * svf)
    );
    const totalYieldLossPct = Math.round((1 - effectiveFactor) * 1000) / 10;

    const unshadedKwh = Math.round(cap * baseSpecificYield);
    const shadedKwh = Math.round(unshadedKwh * effectiveFactor);

    // CLP FiT tier rate (current standard: <=10kW: HK$4/kWh, >10kW..200kW: HK$3/kWh, >200kW..1MW: HK$2.5/kWh)
    let fitRate = 4.0;
    if (cap > 200) fitRate = 2.5;
    else if (cap > 10) fitRate = 3.0;

    return {
      capacityKw: cap,
      fitRateHkd: fitRate,
      baseSpecificYield,
      totalYieldLossPct,
      unshadedKwh,
      shadedKwh,
      unshadedRevenueHkd: Math.round(unshadedKwh * fitRate),
      shadedRevenueHkd: Math.round(shadedKwh * fitRate),
    };
  }

  return {
    wgs84ToLocalMeters,
    hk1980ToWgs84,
    getSolarPosition,
    pointInPolygon,
    computeHorizonProfile,
    analyzeDay,
    analyzeAnnualShading,
    estimateFiTImpact,
  };
});
