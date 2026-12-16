#!/usr/bin/env node
/**
 * Command-Line Interface for HK 3D Solar & Sun-Path Shading Analyzer.
 *
 * Examples:
 *   node cli.js --address "Hong Kong Red Cross Princess Alexandra School"
 *   node cli.js --lat 22.3064 --lon 114.2345 --radius 450 --panel-watt 500 --panel-count 20
 */
'use strict';

const { analyzePoint, searchHKLocation } = require('./server');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[key] = val;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);

  let lat = args.lat ? Number(args.lat) : null;
  let lon = args.lon ? Number(args.lon) : null;
  let label = args.address || '';

  if (args.address && (lat === null || lon === null)) {
    console.log(`Searching HK location: "${args.address}"...`);
    const matches = await searchHKLocation(args.address);
    if (!matches.length) {
      console.error('No matching Hong Kong location found.');
      process.exit(1);
    }
    lat = matches[0].lat;
    lon = matches[0].lon;
    label = `${matches[0].name} (${matches[0].address})`;
    console.log(`Matched: ${label} -> [${lat}, ${lon}]\n`);
  }

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    console.log('Usage:');
    console.log('  node cli.js --address "Princess Alexandra School" [--radius 400] [--panel-watt 500] [--panel-count 20]');
    console.log('  node cli.js --lat 22.3064 --lon 114.2345 [--radius 400] [--roof-offset 1.5] [--panel-watt 500] [--panel-count 20]');
    process.exit(0);
  }

  const hasPanelInputs = args['panel-watt'] !== undefined || args['panel-count'] !== undefined;

  console.log(`Running 3D building + terrain shading analysis at (${lat}, ${lon})...`);
  const res = await analyzePoint({
    lat,
    lon,
    radius: args.radius || 400,
    roofOffset: args['roof-offset'] !== undefined ? args['roof-offset'] : 1.5,
    observerElevation: args.elevation !== undefined ? args.elevation : null,
    panelWatt: hasPanelInputs ? (args['panel-watt'] !== undefined ? args['panel-watt'] : 500) : (args.kw === undefined ? 500 : undefined),
    panelCount: hasPanelInputs ? (args['panel-count'] !== undefined ? args['panel-count'] : 20) : (args.kw === undefined ? 20 : undefined),
    capacityKw: !hasPanelInputs && args.kw !== undefined ? args.kw : undefined,
  });

  if (args.json === 'true') {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const panelSpecStr =
    res.fit.panelWatt !== null && res.fit.panelCount !== null
      ? `${res.fit.panelWatt}W × ${res.fit.panelCount} panels = ${res.fit.capacityKw} kW`
      : `${res.fit.capacityKw} kW`;

  console.log('\n==============================================================');
  console.log('  HK 3D SUN-PATH & SHADING REPORT (2025 HKO SUNSHINE BASELINE)');
  console.log('==============================================================');
  if (label) console.log(`  Location         : ${label}`);
  console.log(`  Coordinates      : ${res.query.lat}, ${res.query.lon}`);
  console.log(`  Building/DEM     : ${res.sources.buildings} (${res.sources.buildingCount} buildings) + ${res.sources.terrain}`);
  console.log(`  Sunshine Dataset : ${res.sources.sunshine} (${res.shading.validDays} days)`);
  console.log(`  Observer Elev.   : ${res.observerZ} mPD (${res.elevationSource}${res.containingBuilding ? ` - ${res.containingBuilding.name}` : ''})`);
  console.log(`  Sky View Factor  : ${res.svfPct}%`);
  console.log(`  2025 Sunshine    : ${res.shading.annualUnshadedHours} / ${res.shading.annualBaselineHours} hrs (${res.shading.annualDirectLossPct}% shading loss)`);
  console.log(`  Eq. STC PSH      : ${res.shading.annualEffectivePsh} / ${res.shading.annualBaselinePsh} hrs @ 1,000 W/m² (${res.shading.annualPshLossPct}% irradiance loss)`);
  console.log(`  Avg Daily Sun    : ${res.shading.avgDailyUnshadedHours} / ${res.shading.avgDailyPotentialHours} hrs/day`);
  console.log('--------------------------------------------------------------');
  console.log(`  Summer Solstice  : ${res.shading.keyDates.summerSolstice.unshadedHours}h / ${res.shading.keyDates.summerSolstice.potentialHours}h HKO 2025 (${res.shading.keyDates.summerSolstice.directLossPct}% loss)`);
  console.log(`  Equinox          : ${res.shading.keyDates.equinox.unshadedHours}h / ${res.shading.keyDates.equinox.potentialHours}h HKO 2025 (${res.shading.keyDates.equinox.directLossPct}% loss)`);
  console.log(`  Winter Solstice  : ${res.shading.keyDates.winterSolstice.unshadedHours}h / ${res.shading.keyDates.winterSolstice.potentialHours}h HKO 2025 (${res.shading.keyDates.winterSolstice.directLossPct}% loss)`);
  console.log('--------------------------------------------------------------');
  console.log(`  HK Feed-in Tariff Estimate (${panelSpecStr}):`);
  console.log(`    Tariff Rate      : HK$${res.fit.fitRateHkd}/kWh (${res.fit.fitTierLabel}, eff. ${res.fit.fitEffectiveDate})`);
  console.log(`    System PR        : ${Math.round((res.fit.performanceRatio || 0.8) * 100)}% (temp/inverter/wiring losses)`);
  if (res.fit.warning) {
    console.log(`    WARNING          : ${res.fit.warning}`);
  }
  console.log(`    Shading Loss     : ${res.fit.totalYieldLossPct}%`);
  console.log(`    Est. Annual kWh  : ${res.fit.shadedKwh.toLocaleString()} kWh (unshaded: ${res.fit.unshadedKwh.toLocaleString()} kWh)`);
  console.log(`    Est. Annual FiT  : HK$${res.fit.shadedRevenueHkd.toLocaleString()}/yr (unshaded: HK$${res.fit.unshadedRevenueHkd.toLocaleString()}/yr)`);
  console.log('--------------------------------------------------------------');
  console.log('  Top Shading Obstructions:');
  if (!res.topObstructions.length) {
    console.log('    None (> 1 deg above observer roof)');
  } else {
    for (const o of res.topObstructions.slice(0, 6)) {
      console.log(`    - ${o.name} | Az ${o.azimuth}° | Dist ${o.distance}m | Top ${o.topHeight}mPD | Elev Angle ${o.elevationAngle}°`);
    }
  }
  console.log('==============================================================\n');
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
