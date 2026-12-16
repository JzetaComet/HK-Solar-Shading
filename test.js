'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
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

// 2. Test Solar Position in Hong Kong (Summer, Equinox, Winter noon for 2025)
{
  const summer = solar.getSolarPosition(LAT, LON, 2025, 6, 21, 12.4, 8);
  const equinox = solar.getSolarPosition(LAT, LON, 2025, 3, 20, 12.5, 8);
  const winter = solar.getSolarPosition(LAT, LON, 2025, 12, 21, 12.35, 8);

  assert(summer.altitude > 87 && summer.altitude <= 90, `Summer noon alt: ${summer.altitude}`);
  assert(equinox.altitude > 65 && equinox.altitude < 70, `Equinox noon alt: ${equinox.altitude}`);
  assert(winter.altitude > 42 && winter.altitude < 46, `Winter noon alt: ${winter.altitude}`);
  assert(winter.azimuth > 170 && winter.azimuth < 190, `Winter noon az: ${winter.azimuth}`);
  console.log(
    `[PASS] NOAA Solar Position 2025 (Summer ${summer.altitude.toFixed(1)}°, Equinox ${equinox.altitude.toFixed(1)}°, Winter ${winter.altitude.toFixed(1)}°)`
  );
}

// 3. Test HKO Daily Total Bright Sunshine CSV Parser (Data Dictionary compliance + 2025 baseline)
{
  const csvPath = path.join(__dirname, 'data', 'daily_KP_SUN_ALL.csv');
  const csvText = fs.readFileSync(csvPath, 'utf8');
  const parsed2025 = solar.parseHkoSunshineCsv(csvText, 2025);
  const builtin2025 = solar.getDefault2025SunshineRecords();

  assert.strictEqual(parsed2025.length, 365, `Expected 365 days in 2025, got ${parsed2025.length}`);
  assert.strictEqual(builtin2025.length, 365);

  const totalHours = parsed2025.reduce((sum, r) => sum + r.hours, 0);
  assert(Math.abs(totalHours - 1992.4) < 1e-6, `Expected 1992.4 hrs in 2025, got ${totalHours}`);

  for (let i = 0; i < 365; i++) {
    assert.strictEqual(parsed2025[i].hours, builtin2025[i].hours, `Mismatch at index ${i}`);
    assert.strictEqual(parsed2025[i].completeness, 'C');
    assert.strictEqual(parsed2025[i].available, true);
  }

  // Test Data Dictionary special flags (UTF-8 BOM, Row 1-2 dataset name, Row 3 header, ***, #, C, footer legend)
  const sampleCsv = [
    '\uFEFF總日照 (小時)  - 京士柏',
    "Total Bright Sunshine (hours) - King's Park",
    '年/Year,月/Month,日/Day,數值/Value,數據完整性/data Completeness',
    '2025,1,1,8.5,C',
    '2025,1,2,3.2,#',
    '2025,1,3,***,',
    '',
    '*** 沒有數據/unavailable',
    '# 數據不完整/data incomplete',
    'C 數據完整/data Complete',
  ].join('\r\n');

  const sampleParsed = solar.parseHkoSunshineCsv(sampleCsv, 2025);
  assert.strictEqual(sampleParsed.length, 3);
  assert.strictEqual(sampleParsed[0].hours, 8.5);
  assert.strictEqual(sampleParsed[0].completeness, 'C');
  assert.strictEqual(sampleParsed[1].hours, 3.2);
  assert.strictEqual(sampleParsed[1].completeness, '#');
  assert.strictEqual(sampleParsed[2].hours, null);
  assert.strictEqual(sampleParsed[2].available, false);

  console.log(`[PASS] HKO King's Park 2025 Sunshine CSV Parser (365 days, ${totalHours.toFixed(1)} hrs)`);
}

// 4. Test 3D Building Horizon Projection & 2025 Empirical Sunshine Shading
{
  // Unshaded open roof baseline should preserve 100% of 2025 HKO bright sunshine hours (1992.4 hrs)
  const openAnnual = solar.analyzeAnnualShading(LAT, LON, new Array(360).fill(0));
  assert.strictEqual(openAnnual.year, 2025);
  assert.strictEqual(openAnnual.validDays, 365);
  assert.strictEqual(openAnnual.annualBaselineHours, 1992.4);
  assert.strictEqual(openAnnual.annualUnshadedHours, 1992.4);
  assert.strictEqual(openAnnual.annualDirectLossPct, 0);
  assert(
    Math.abs(openAnnual.annualBaselinePsh - 1211.0) <= 0.5,
    `Expected open baseline PSH ~1211.0, got ${openAnnual.annualBaselinePsh}`
  );
  assert.strictEqual(openAnnual.annualEffectivePsh, openAnnual.annualBaselinePsh);
  assert.strictEqual(openAnnual.annualPshLossPct, 0);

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

  const annual = solar.analyzeAnnualShading(LAT, LON, horizon.totalHorizon);
  const winterNoon = annual.keyDates.winterSolstice.points.find((p) => Math.abs(p.hour - 12.33) < 0.15);
  const summerNoon = annual.keyDates.summerSolstice.points.find((p) => Math.abs(p.hour - 12.33) < 0.15);

  assert.strictEqual(winterNoon.shaded, true, 'Winter noon (~44.3°) should be shaded by 45° south tower');
  assert.strictEqual(summerNoon.shaded, false, 'Summer noon (~88.9°) should be unshaded');
  assert(annual.annualUnshadedHours < annual.annualBaselineHours);
  assert(annual.annualEffectivePsh < annual.annualBaselinePsh);
  assert(annual.annualDirectLossPct > 0);
  console.log(
    `[PASS] 3D Horizon & 2025 Empirical Shading (Effective ${annual.annualUnshadedHours}h / ${annual.annualEffectivePsh} PSH, Loss ${annual.annualDirectLossPct}%)`
  );
}

// 5. Test Dual-Input PV Capacity & 2022-04-27 HK Feed-in Tariff Billing Rules (with PSH & PR = 0.80)
{
  // (a) <= 10 kW -> HK$4.0 / kWh (exact boundary 500W x 20 = 10 kW)
  const openShading = solar.analyzeAnnualShading(LAT, LON, new Array(360).fill(0));
  const expectedUnshadedKwh = Math.round(10 * openShading.rawAnnualBaselinePsh * 0.80 * 10) / 10;
  const expectedRevenueHkd = Math.round(expectedUnshadedKwh * 4.0);

  const fit10 = solar.estimateFiTImpact({
    panelWatt: 500,
    panelCount: 20,
    shading: openShading,
  });
  assert.strictEqual(fit10.capacityKw, 10);
  assert.strictEqual(fit10.performanceRatio, 0.80);
  assert.strictEqual(fit10.fitRateHkd, 4.0);
  assert.strictEqual(fit10.exceedsMaxCapacity, false);
  assert.strictEqual(fit10.unshadedKwh, expectedUnshadedKwh);
  assert.strictEqual(fit10.shadedKwh, expectedUnshadedKwh);
  assert.strictEqual(fit10.shadedRevenueHkd, expectedRevenueHkd);

  // (b) > 10 kW and <= 200 kW -> HK$3.0 / kWh (550W x 20 = 11 kW, and boundary 500W x 400 = 200 kW)
  const fit11 = solar.estimateFiTImpact({ panelWatt: 550, panelCount: 20, shading: openShading });
  const fit200 = solar.estimateFiTImpact({ panelWatt: 500, panelCount: 400, shading: openShading });
  assert.strictEqual(fit11.capacityKw, 11);
  assert.strictEqual(fit11.fitRateHkd, 3.0);
  assert.strictEqual(fit200.capacityKw, 200);
  assert.strictEqual(fit200.fitRateHkd, 3.0);
  assert.strictEqual(fit200.exceedsMaxCapacity, false);

  // (c) > 200 kW and <= 1 MW (1,000 kW) -> HK$2.5 / kWh (500W x 401 = 200.5 kW, boundary 500W x 2000 = 1000 kW)
  const fit200_5 = solar.estimateFiTImpact({ panelWatt: 500, panelCount: 401, shading: openShading });
  const fit1000 = solar.estimateFiTImpact({ panelWatt: 500, panelCount: 2000, shading: openShading });
  assert.strictEqual(fit200_5.capacityKw, 200.5);
  assert.strictEqual(fit200_5.fitRateHkd, 2.5);
  assert.strictEqual(fit1000.capacityKw, 1000);
  assert.strictEqual(fit1000.fitRateHkd, 2.5);
  assert.strictEqual(fit1000.exceedsMaxCapacity, false);
  assert.strictEqual(fit1000.warning, null);

  // Over 1 MW (> 1,000 kW) -> warning flagged + HK$2.5 / kWh reference estimate
  const fit1100 = solar.estimateFiTImpact({ panelWatt: 550, panelCount: 2000, shading: openShading });
  assert.strictEqual(fit1100.capacityKw, 1100);
  assert.strictEqual(fit1100.fitRateHkd, 2.5);
  assert.strictEqual(fit1100.exceedsMaxCapacity, true);
  assert(fit1100.warning && fit1100.warning.includes('1 MW'));
  assert(!/[\u4e00-\u9fff]/.test(fit1100.warning), 'FiT warning should be in English');

  // Zero panels edge case (should not fallback to 10 kW)
  const fitZero = solar.estimateFiTImpact({ panelWatt: 500, panelCount: 0, shading: openShading });
  assert.strictEqual(fitZero.capacityKw, 0);
  assert.strictEqual(fitZero.shadedKwh, 0);
  assert.strictEqual(fitZero.shadedRevenueHkd, 0);

  console.log(
    `[PASS] Dual-Panel Capacity & 2022 FiT Rules (10kW: ${fit10.shadedKwh} kWh @ $${fit10.fitRateHkd}, 11kW@$${fit11.fitRateHkd}, 200kW@$${fit200.fitRateHkd}, 1MW@$${fit1000.fitRateHkd}, >1MW warning)`
  );
}

// 6. Verify English-only UI and STC Note in public/index.html
{
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert(!/[\u4e00-\u9fff]/.test(html), 'public/index.html should contain no Chinese characters');
  assert(html.includes('STC'), 'public/index.html should include STC annotation on panel power input');
  assert(html.includes('id="panelStcNote"'), 'public/index.html should include #panelStcNote');
  console.log('[PASS] English-only UI & STC annotation verified in public/index.html');
}

console.log('\nAll unit tests passed!');
