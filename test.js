'use strict';

const assert = require('assert');
const solar = require('./solar');

const LAT = 22.3064;
const LON = 114.2345;

// 1. Test HK1980 Grid -> WGS84 conversion at origin (N0=819069.80, E0=836694.05)
{
  const pt = solar.hk1980ToWgs84(819069.80, 836694.05);
  assert(Math.abs(pt.lat - 22.310606) < 0.001, `Unexpected lat: ${pt.lat}`);
  assert(Math.abs(pt.lon - 114.181000) < 0.001, `Unexpected lon: ${pt.lon}`);
  console.log('[PASS] HK1980 Grid -> WGS84 conversion');
}

// 2. Test Solar Position in Hong Kong (Summer, Equinox, Winter noon)
{
  const summer = solar.getSolarPosition(LAT, LON, 2026, 6, 21, 12.4, 8);
  const equinox = solar.getSolarPosition(LAT, LON, 2026, 3, 20, 12.5, 8);
  const winter = solar.getSolarPosition(LAT, LON, 2026, 12, 21, 12.35, 8);

  assert(summer.altitude > 87 && summer.altitude <= 90, `Summer noon alt: ${summer.altitude}`);
  assert(equinox.altitude > 65 && equinox.altitude < 70, `Equinox noon alt: ${equinox.altitude}`);
  assert(winter.altitude > 42 && winter.altitude < 46, `Winter noon alt: ${winter.altitude}`);
  assert(winter.azimuth > 170 && winter.azimuth < 190, `Winter noon az: ${winter.azimuth}`);
  console.log(
    `[PASS] NOAA Solar Position (Summer ${summer.altitude.toFixed(1)}°, Equinox ${equinox.altitude.toFixed(1)}°, Winter ${winter.altitude.toFixed(1)}°)`
  );
}

// 3. Test 3D Building Horizon Projection & Self-Building Exclusion
{
  const cosLat = Math.cos((LAT * Math.PI) / 180);
  const mToLat = (dy) => LAT + dy / 111320;
  const mToLon = (dx) => LON + dx / (111320 * cosLat);

  // Target building (self) centered on observer, roof = 50 mPD
  const selfBldg = {
    id: 'self-school',
    name: 'Princess Alexandra School',
    topHeight: 50,
    baseHeight: 20,
    polygon: [
      [mToLon(-15), mToLat(-10)],
      [mToLon(15), mToLat(-10)],
      [mToLon(15), mToLat(10)],
      [mToLon(-15), mToLat(10)],
    ],
  };

  // Tall southern tower: 50m south, top = 101.5 mPD -> dz = 50m above observer (51.5 mPD) -> atan(50/50) = 45 deg
  const southTower = {
    id: 'south-tower',
    name: 'South Test Tower',
    topHeight: 101.5,
    baseHeight: 20,
    polygon: [
      [mToLon(-20), mToLat(-60)],
      [mToLon(20), mToLat(-60)],
      [mToLon(20), mToLat(-50)],
      [mToLon(-20), mToLat(-50)],
    ],
  };

  const horizon = solar.computeHorizonProfile({
    lat: LAT,
    lon: LON,
    roofOffset: 1.5,
    groundElevation: 20,
    buildings: [selfBldg, southTower],
    terrainSamples: [],
  });

  assert.strictEqual(horizon.observerZ, 51.5, `Observer Z should be 51.5, got ${horizon.observerZ}`);
  assert.strictEqual(horizon.elevationSource, 'building_roof');
  assert(horizon.totalHorizon[180] > 44 && horizon.totalHorizon[180] < 46, `South horizon should be ~45°, got ${horizon.totalHorizon[180]}`);
  assert.strictEqual(horizon.totalHorizon[0], 0, 'North horizon should be 0° (self building excluded)');

  const annual = solar.analyzeAnnualShading(LAT, LON, horizon.totalHorizon, 2026);
  const winterNoon = annual.keyDates.winterSolstice.points.find((p) => Math.abs(p.hour - 12.33) < 0.15);
  const summerNoon = annual.keyDates.summerSolstice.points.find((p) => Math.abs(p.hour - 12.33) < 0.15);

  assert.strictEqual(winterNoon.shaded, true, 'Winter noon (~44.3°) should be shaded by 45° south tower');
  assert.strictEqual(summerNoon.shaded, false, 'Summer noon (~88.9°) should be unshaded');
  console.log(
    `[PASS] 3D Horizon & Shading (South elev ${horizon.totalHorizon[180].toFixed(1)}°, SVF ${(horizon.svf * 100).toFixed(1)}%, Annual dir loss ${annual.annualDirectLossPct}%)`
  );
}

// 4. Test CLP FiT Tier & Yield Calculation
{
  const fit10 = solar.estimateFiTImpact(10, 15, 0.85);
  const fit50 = solar.estimateFiTImpact(50, 15, 0.85);
  assert.strictEqual(fit10.fitRateHkd, 4.0);
  assert.strictEqual(fit50.fitRateHkd, 3.0);
  assert(fit10.shadedKwh < fit10.unshadedKwh);
  console.log(
    `[PASS] CLP FiT Estimator (10kWp: ${fit10.shadedKwh} kWh = HK$${fit10.shadedRevenueHkd}/yr @ $${fit10.fitRateHkd})`
  );
}

console.log('\nAll unit tests passed!');
