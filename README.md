# HK 3D Solar & Sun-Path Shading Analyzer

A zero-dependency Node.js web dashboard and CLI tool for evaluating **3D building and hillside sun-path shading** and **CLP Feed-in Tariff (FiT) yield impact** for any point location in Hong Kong on demand.

Built for rapid rooftop solar PV pre-feasibility screening in Hong Kong.

---

## Features

- **Official Hong Kong 3D Building Data:** Queries the Hong Kong Lands Department **CSDI OGC WFS Building dataset** (`TopHeight` and `BaseHeight` in mPD), with automatic fallback to **OpenStreetMap Overpass API**.
- **Surrounding Hillside / Terrain Horizon:** Samples 30m DEM elevation rings via the **Open-Meteo Elevation API** to capture Hong Kong's hilly topography (slopes, ridges, and restored landfills).
- **Hong Kong Address Search:** Uses the **Lands Department Location Search API** (English & Traditional/Simplified Chinese, with built-in HK1980 Grid → WGS84 conversion) plus Nominatim fallback.
- **360° Sun-Path & Horizon Diagram:** Plots Summer Solstice, Equinox, and Winter Solstice sun paths (HKT / UTC+8) against the 360° building + terrain skyline, highlighting shaded vs. unshaded segments.
- **HKO 2025 Observed Sunshine & Equivalent PSH Integration:** Uses the Hong Kong Observatory **King's Park 2025 Daily Total Bright Sunshine Hours** dataset (`daily_KP_SUN_ALL.csv`, 365 days, `1,992.4` hours) and integrates solar-altitude / air-mass irradiance to convert observed sunshine hours into **1,000 W/m² STC equivalent Peak Sun Hours (PSH)** (~`1,211` unshaded PSH).
- **Interactive 3D Building Extrusion & Live Shadow Viewer:** Inspect surrounding buildings in 3D with date, time-of-day, and camera yaw sliders.
- **Dual-Input PV Sizing (STC) & HK Feed-in Tariff (FiT) Estimator:** Configure **single panel rated power (`W`, STC)** and **panel count** to compute total capacity, annual generation (`kW × eq. PSH × 80% PR`), and annual FiT revenue under the 27 April 2022 Hong Kong Feed-in Tariff rules (`HK$4/kWh` for `≤10 kW`, `HK$3/kWh` for `>10–200 kW`, `HK$2.5/kWh` for `>200 kW–1 MW`, with an automatic cap warning if `>1 MW`).
- **Zero External Packages:** Runs directly on Node.js 18+ using only built-in modules (`http`, `https`, `fs`, `path`, `url`).

---

## Requirements

- **Node.js** v18 or higher (no `npm install` needed)
- Internet connection (to query HK CSDI, LandsD Location Search, HKO Open Data CSV, Open-Meteo DEM, and OpenStreetMap tiles; local `data/daily_KP_SUN_ALL.csv` snapshot included for offline resilience)

---

## Quick Start

### 1. Interactive Web Dashboard

```bash
node server.js
```

Open **`http://localhost:3456`** in your browser.
*(Optionally pass a custom port: `node server.js 8080`)*

From the dashboard you can:
1. Search any Hong Kong school, building, or address (or pick a quick preset).
2. Click anywhere on the map to move the target pin and re-run the analysis.
3. Enter **single panel power (`W`, STC)** and **panel count** (replaces single kWp input), plus search radius (`100–1000 m`), PV mounting height above roof (`+m`), and manual elevation override (`mPD`).
4. Scrub the date/time sliders in the 3D Shadow Viewer to check sunlit vs. shaded status at any hour.

### 2. Command-Line Interface (CLI)

Search by Hong Kong address or building name:

```bash
node cli.js --address "Hong Kong Red Cross Princess Alexandra School" --panel-watt 500 --panel-count 20
```

Or query directly by WGS84 coordinates:

```bash
node cli.js --lat 22.3064 --lon 114.2345 --radius 400 --roof-offset 1.5 --panel-watt 550 --panel-count 30
```

Add `--json` to output the full analysis object as JSON for scripting or batch screening:

```bash
node cli.js --lat 22.3064 --lon 114.2345 --panel-watt 500 --panel-count 20 --json
```

### 3. Run Unit Tests

Verify solar position math, HK1980 Grid → WGS84 conversion, HKO 2025 sunshine CSV parsing, 3D horizon geometry, and 2022 FiT calculations offline:

```bash
node test.js
```

---

## Project Structure

```text
hk-solar-shading/
├── solar.js                   # Solar position, HK1980->WGS84, HKO 2025 sunshine & 2022 FiT engine
├── server.js                  # Zero-dependency HTTP server & API proxy (CSDI, LandsD, HKO, DEM, OSM)
├── cli.js                     # Command-line runner for on-demand & batch point checks
├── test.js                    # Offline unit tests
├── data/
│   └── daily_KP_SUN_ALL.csv   # HKO King's Park Daily Total Bright Sunshine Hours snapshot
├── public/
│   └── index.html             # Interactive Leaflet map, sun-path chart & 3D shadow dashboard
└── README.md
```

---

## Data Sources & Attribution

- **Daily Total Bright Sunshine Hours (2025 Baseline):** Hong Kong Observatory — [King's Park Daily Total Bright Sunshine (`daily_KP_SUN_ALL.csv`)](https://data.weather.gov.hk/weatherAPI/cis/csvfile/KP/ALL/daily_KP_SUN_ALL.csv) & [Data Dictionary](https://data.weather.gov.hk/weatherAPI/doc/data_dictionary_daily_total_bright_sunshine_hours.pdf).
- **3D Building Footprints & Heights:** Lands Department, HKSAR Government via [CSDI Portal](https://portal.csdi.gov.hk) (`landsd_rcd_1637211194312_35158`).
- **Location Search:** Lands Department Location Search API (`map.gov.hk`).
- **Fallback Building Data & Base Map:** [OpenStreetMap](https://www.openstreetmap.org/) contributors & Overpass API.
- **Terrain Elevation (30m DEM):** [Open-Meteo Elevation API](https://open-meteo.com/).

---

## Notes & Limitations

- **Self-building detection:** When the target point falls inside a building footprint, the tool automatically uses that building's `TopHeight + roofOffset` as the observer elevation and excludes its own perimeter wall from shading itself. If your target is on a lower podium or stepped roof, use the **Manual Elev (mPD)** override.
- **Screening-level accuracy:** This tool is designed for rapid pre-feasibility screening. Detailed engineering design should still include on-site shading measurements (e.g., Solmetric SunEye / drone photogrammetry), structural load checks, and utility grid-connection assessment.
