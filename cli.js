#!/usr/bin/env node
/**
 * Command-Line Interface for HK 3D Solar & Sun-Path Shading Analyzer.
 *
 * Examples:
 *   node cli.js --address "Hong Kong Red Cross Princess Alexandra School"
 *   node cli.js --lat 22.3064 --lon 114.2345 --radius 450 --kw 10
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
    console.log('  node cli.js --address "Princess Alexandra School" [--radius 400] [--kw 10]');
    console.log('  node cli.js --lat 22.3064 --lon 114.2345 [--radius 400] [--roof-offset 1.5] [--kw 10]');
    process.exit(0);
  }

  console.log(`Running 3D building + terrain shading analysis at (${lat}, ${lon})...`);
  const res = await analyzePoint({
    lat,
    lon,
    radius: args.radius || 400,
    roofOffset: args['roof-offset'] || 1.5,
    observerElevation: args.elevation || null,
    capacityKw: args.kw || 10,
  });

  if (args.json === 'true') {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log('\n==============================================================');
  console.log('  HK 3D SUN-PATH & SHADING REPORT');
  console.log('==============================================================');
  if (label) console.log(`  Location         : ${label}`);
  console.log(`  Coordinates      : ${res.query.lat}, ${res.query.lon}`);
  console.log(`  Data Sources     : ${res.sources.buildings} (${res.sources.buildingCount} buildings) + ${res.sources.terrain}`);
  console.log(`  Observer Elev.   : ${res.observerZ} mPD (${res.elevationSource}${res.containingBuilding ? ` - ${res.containingBuilding.name}` : ''})`);
  console.log(`  Sky View Factor  : ${res.svfPct}%`);
  console.log(`  Annual Dir. Loss : ${res.shading.annualDirectLossPct}%`);
  console.log(`  Avg Unshaded Sun : ${res.shading.avgDailyUnshadedHours} hrs/day (of ${res.shading.avgDailyPotentialHours} hrs)`);
  console.log('--------------------------------------------------------------');
  console.log(`  Summer Solstice  : ${res.shading.keyDates.summerSolstice.unshadedHours}h unshaded (${res.shading.keyDates.summerSolstice.directLossPct}% loss)`);
  console.log(`  Equinox          : ${res.shading.keyDates.equinox.unshadedHours}h unshaded (${res.shading.keyDates.equinox.directLossPct}% loss)`);
  console.log(`  Winter Solstice  : ${res.shading.keyDates.winterSolstice.unshadedHours}h unshaded (${res.shading.keyDates.winterSolstice.directLossPct}% loss)`);
  console.log('--------------------------------------------------------------');
  console.log(`  CLP FiT Estimate (${res.fit.capacityKw} kWp @ HK$${res.fit.fitRateHkd}/kWh):`);
  console.log(`    Total Yield Loss : ${res.fit.totalYieldLossPct}% (direct + diffuse)`);
  console.log(`    Est. Annual kWh  : ${res.fit.shadedKwh.toLocaleString()} kWh (unshaded: ${res.fit.unshadedKwh.toLocaleString()} kWh)`);
  console.log(`    Est. Annual FiT  : HK$${res.fit.shadedRevenueHkd.toLocaleString()}/yr`);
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
