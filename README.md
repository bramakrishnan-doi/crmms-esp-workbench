# CRMMS ESP Visualization and Comparison Tool

A serverless, client-side web application for visualizing, analyzing, and **comparing** CRMMS ESP (Colorado River Mid-term Modeling System – Ensemble Streamflow Prediction) forecast runs for Lake Powell, Lake Mead, and Upper/Lower Colorado River Basin reservoirs.

The tool has two parts: the **ESP viewer and comparison pages** (`index.html`), and the **24-Month Study (24MS) viewer** (`24ms.html`), which plots the monthly 24-Month Study Min / Most Probable / Max projections against observed history and can overlay them on ESP plots. See [24-Month Study (24MS) Viewer](#24-month-study-24ms-viewer).

Each monthly ESP model run is stored as one **Apache Parquet** file in `data/runs/` (e.g. `2022-01.parquet`). Parquet files are read in the browser with a bundled copy of [hyparquet](https://github.com/hyparam/hyparquet), a pure-JavaScript reader with built-in Snappy decompression. No Python backend, database, or WASM is needed.

---

## Key Features

- **Parquet run library**
  - One `YYYY-MM.parquet` file per model run month (roughly 1–2 MB each).
  - Runs are listed in `data/runs/catalog.json` and parsed on demand.
  - Files are read only when you open a run or start/change a comparison.
- **Run Comparison page**
  - Compare any **Baseline** run against any **Comparison** run, with Swap and "Baseline = older run" shortcuts.
  - Each run is parsed independently and never merged, so duplicate traces and timesteps are not flagged as conflicts.
  - Up to 12 slots at a time, chosen from slots present in **both** runs.
  - Named slot sets (Powell/Mead elevations, Powell flows, Mead flows, Upper basin elevations) plus a searchable object → slot picker.
  - Per-slot views:
    - **Bands:** min–max, P10–P90, and median for each run, plus a **Δ (Comparison − Baseline)** chart and table.
    - **Box:** per-period ensemble distribution, one box per run.
    - **Bar by trace:** one bar pair per ensemble trace for a chosen year.
  - **Value types:** monthly values, water-year total (Oct–Sep), calendar-year total, end of water year (Sep 30), or end of calendar year (Dec 31).
  - Totals are offered only for flow-like slots. Levels and stocks (Pool Elevation, Storage, etc.) get end-of-year values instead.
  - Totals use **complete years only** (12 monthly values) unless **partial years** is ticked.
  - **Scatter plots:** any slot X vs. any slot Y, one point per ensemble trace, colored by run. Up to 6 scatter plots, each axis with its own value type.
  - **Reference lines** on every plot (see below).
  - Settings persist in `localStorage`; selections can be shared via URL.
- **Interactive visualizations (Plotly.js)**
  - Line, Scatter, Bar, Stacked Bar, and Box plots.
  - Ensemble cloud with P10/P50/P90 bands. Deterministic traces (Min, Most, Max) are excluded from statistics; only the ensemble traces are used.
  - Stacked bar sorting by trace, value, or component slot, and automatic annual-timestep detection.
- **Table engines**
  - Slot Analysis Tables: Monthly / WY / CY rows with Sum, Average, Min, Max, End of period.
  - Operating Condition Probability Tables with formula rows, a Formula Assistant, row editing/reordering, and TSV/CSV export.
- **Cross-highlighting & data tables:** click a trace to highlight it everywhere; Excel-style selection with live statistics and `Ctrl+C` copy.
- **Reservoir pages and printable report builder.**
- **24-Month Study viewer and overlay:** study-month tiles, scenario plots, Year Evolution, and an optional 24MS overlay on ESP line plots (details below).

---

## Repository Structure

```text
crmms-esp-workbench/
├── index.html            # ESP viewer shell, main menu, and CONFIG ZONE
├── 24ms.html             # 24-Month Study viewer
├── mockup.css            # Application styling
├── bootstrap.js          # Run catalog, lifecycle, boot logic
├── dashboard.js          # Dashboard view
├── parser.js             # RDF parser, trace classification, multi-file merger
├── parquet-reader.js     # Parquet -> model loader (uses hyparquet)
├── hyparquet.esm.js      # Bundled hyparquet ESM library (Parquet reader)
├── compare.js            # Run Comparison page
├── plots.js              # Plot transforms and Plotly rendering
├── plotly.min.js         # Bundled Plotly.js (no CDN needed)
├── tables.js             # Slot analysis and Operating Condition engines
├── data-tables.js        # Global data tables and cell selection
├── reservoir.js          # Reservoir accordion pages
├── toolbar.js            # Toolbar, trace filters, run selector
├── report.js             # Printable report generator
├── ms24-config.js        # 24MS settings (data folder, default slots, colors, thresholds, quick sets)
├── ms24-data.js          # 24MS data layer (catalog, history, monthly and evolution files)
├── ms24-plots.js         # 24MS figures and PNG export
├── ms24-dashboard.js     # 24MS plots page
├── ms24-landing.js       # 24MS study-month tiles
├── ms24-evolution.js     # 24MS Year Evolution view
├── ms24-overlay.js       # 24MS overlay on ESP line plots
├── scripts/              # Python data scripts (see "Python scripts")
├── .github/workflows/
│   └── update-24ms.yml   # Optional monthly update workflow
├── README.md
└── data/
    ├── home.json         # Main-menu preview data (written by make_home_ms24.py)
    ├── model-run-ids.csv # 24MS model run IDs to download
    ├── runs/             # ESP runs
    │   ├── catalog.json      # Run catalog (list of available runs)
    │   ├── 2021-04.parquet
    │   ├── ...
    │   └── 2022-06.parquet   # One Parquet file per model run month
    └── 24ms/             # Generated 24MS site files (do not edit by hand)
        ├── catalog.json          # Slots, study months, scenarios per study month
        ├── coverage.json         # Slots available per run
        ├── area_capacity.json    # Elevation -> storage tables (optional)
        ├── slot_report.csv       # Slot review file
        ├── history.parquet       # Observed history, all slots
        ├── months/YYYY-MM.parquet     # One file per study month, all slots and scenarios
        └── evolution/YYYY.parquet     # One file per run year: elevation slots, Most Probable runs
```

The master 24MS data file, `data/model_runs.parquet`, is large and is **not** committed to the repo. Keep it locally, or on a GitHub release if you use the workflow.

All dependencies (Plotly.js, hyparquet) are bundled in the repo, so no CDN or `npm install` is needed. The only requirement is serving the folder over HTTP.

---

## Data Format

Each Parquet file holds **one model run**, with one row per slot, trace, and timestep.

| Column            | Required | Description                                                         |
|-------------------|----------|---------------------------------------------------------------------|
| `object_slot`     | Yes      | Slot key in `Object.Slot` form, e.g. `Powell.Pool Elevation`        |
| `trace_number`    | Yes      | Trace number (1-33)                                                 |
| `period_date`     | Yes      | Timestep date                                                       |
| `value`           | Yes      | Slot value                                                          |
| `timestep_type`   | No       | Timestep type (e.g. month, year)                                    |
| `unit`            | No       | Unit of measure (e.g. `ft`, `acre-ft`)                              |
| `model_run_month` | No       | Run month as `YYYY-MM`; used for the "Model run: Month YYYY" label  |

If a required column is missing, or the file has no rows, the loader stops with an error that lists the columns it found.

### Trace Conventions

- **Traces 1-3:** deterministic scenarios (Min, Most, Max). Opt-in in the viewer and excluded from comparison statistics.
- **Last 30 traces (4-33):** ensemble ESP hydrology for water years 1991-2020.

### Adding a New Month

1. Export the new run to `data/runs/YYYY-MM.parquet` using the columns above.
2. Add the run to `data/runs/catalog.json`.
3. Reload the page. The run appears in the run selectors.

---

## Quick Start

Parquet files are loaded with `fetch()`, which browsers block on `file://` URLs. **Serve the folder over HTTP:**

```bash
git clone https://github.com/bramakrishnan-doi/crmms-esp-workbench.git
cd crmms-esp-workbench

# Python 3
python -m http.server 8000

# or Node.js
npx serve .
```

Open `http://localhost:8000/` in Chrome, Edge, or Firefox. The 24-Month Study viewer is at `http://localhost:8000/24ms.html`. Opening `index.html` directly from disk shows an error asking you to serve the folder over HTTP.

---

## How to Use

### Comparing Two Runs

1. Open the **Compare** page, or use **Compare with previous** from the viewer to compare the open run with the prior run in the catalog.
2. Pick the **Baseline** and **Comparison** runs. Use **Swap** to reverse them.
3. Click **Add / Remove Plots** to choose slots or a named slot set. Slots missing from either run are skipped.
4. For each slot card, choose a **View** (Bands / Box / Bar by trace) and a **Value type** (monthly, WY/CY total, end of WY/CY).
5. Read the **Δ chart and table**. The table lists median, P10, P90, min, and max changes at key dates (Sep 30 and Dec 31) or for each year.
6. Add **Scatter plots** to compare one slot against another, with points colored by run.

### Reading the Delta Chart

Delta = **Comparison − Baseline**, calculated from each run's ensemble statistics at every shared date or period.

- **Dark line:** change in the ensemble median.
- **Shaded band:** from the change in P10 (ΔP10) to the change in P90 (ΔP90). It shows how the edges of each run's central 80% range moved. It is **not** the P10-P90 of per-trace differences.
- **Band entirely above or below zero:** the whole central range shifted.
- **Band straddling zero:** the spread widened. If ΔP90 falls below ΔP10, the spread narrowed.

### Shareable Links

```text
index.html?compare=2022-01,2022-02&slots=Powell.Pool Elevation,Mead.Pool Elevation
```

`compare` takes two run IDs from the catalog (baseline, then comparison). `slots` is an optional comma-separated list of `Object.Slot` names.

### Reference Lines

Every plot accepts reference lines, one per line, in the form:

```text
value, label, color, dash, width, axis
```

Example: `3525, Min power pool, c0392b, dash, 1.25` draws a horizontal line. Add `x` as the last field for a vertical line, e.g. `2027-06-30, Jun 30, 334957, dot, 1.25, x`. Dash options are `solid`, `dot`, `dash`, `longdash`, `dashdot`, and `longdashdot`.

### Plots and Tables

- **Plot settings:** plot type, aggregation, unit scale/offset, axis limits, reference lines, percentile bands.
- **Slot tables:** use **Filter & aggregate** for row basis, statistic, and filters.
- **Operating Conditions:** **+ Add row** (Section Header, Slot Flag, Formula), edit, reorder, export TSV/CSV.

---

## Configuration (`compare.js`)

| Constant                  | Default                      | Purpose                                          |
|---------------------------|------------------------------|--------------------------------------------------|
| `COMPARE_DEFAULT_SLOTS`   | Powell & Mead Pool Elevation | Slots shown on first load                        |
| `COMPARE_SLOT_SETS`       | 4 sets                       | Named slot sets (names must match parquet slots) |
| `COMPARE_WY_START_MONTH`  | `10`                         | Water year starts Oct 1                          |
| `COMPARE_MAX_SLOTS`       | `12`                         | Max slots per comparison                         |
| `COMPARE_MAX_SCATTERS`    | `6`                          | Max scatter plots                                |
| `COMPARE_TABLE_DATES`     | `09-30`, `12-31`             | Key-date rows in monthly tables                  |
| `COMPARE_CACHE_MAX`       | `4`                          | Parsed runs kept in memory                       |

---

## Data Model & Conventions

- **State slots** (Pool Elevation, Storage, Surface Area, etc.) use end-of-period statistics instead of sums.
- **Period boundaries:** CY end-of-period requires December data; WY requires September.
- **Browser storage:** comparison slot selections and card settings are saved in `localStorage` (`crmmsCompareSlots.v1`, `crmmsCompareSlotCfg.v1`, `crmmsCompareScatter.v2`). Viewer card customizations use `sessionStorage` (`crmmsPlotterUI.session.v1`).
- If the two runs have different ensemble sizes, the page warns you. Percentile comparisons remain valid but are not trace-for-trace.

---

## 24-Month Study (24MS) Viewer

`24ms.html` shows the 24-Month Study projections. It opens on tiles, one per study month (grouped by year), each showing which scenarios that study has. Click a tile to open the plots for that study.

### What it shows

- **Study plots:** for each chosen slot, observed history, then the Min, Most Probable (6 and/or 7 maf) and Max projections, with an optional shaded Min–Max band, December lines and a last-observed line. Click a scenario chip to hide or show it in every plot.
- **Max carry-forward:** if a study has no Max run, the Max from the latest earlier study is used and marked with `*` (and "carried forward" in the chip).
- **Add / Remove Plots:** pick any slot, or a quick set (Powell + Mead, Upper Basin elevations, Lower Basin elevations, all pool elevations, Powell and Mead flows). Up to 12 plots at a time.
- **Per-plot settings:** threshold lines, axis limits, titles, units, storage axis (for elevation slots with an area-capacity table), PNG export with logo, CSV export and a data table.
- **Year Evolution:** the Most Probable projection from every study in a **calendar year** or **water year** (36-month window), one line per study, with the observed history line. Choose the 6 or 7 maf release where both exist. Currently available for **elevation slots** only.
- **ESP overlay:** on ESP line plots, a checkbox overlays a 24MS study. The slot must have the same name (or an entry in `MS24_OVERLAY_MAP` in `ms24-overlay.js`) and the same unit in both.
- **Main menu card:** `index.html` shows a preview of the latest study from `data/home.json`.

Page settings (study month, history months, slots, columns, plot settings) are kept in the URL and in `localStorage`.

### Data files read by the viewer (`data/24ms/`)

| File | Contents | Loaded when |
|------|----------|-------------|
| `catalog.json` | Slots, study months and the scenarios to plot for each | Page opens |
| `history.parquet` | Observed history for all slots (`slot`, `month`, `value`) | First plot is drawn |
| `months/YYYY-MM.parquet` | All slots and scenarios for one study month (`slot`, `month`, `trace`, `mrid`, `run_month`, `value`) | That study month is opened |
| `evolution/YYYY.parquet` | Elevation slots, Most Probable runs of the studies run in that calendar year (same columns) | Year Evolution is opened (a water year loads two files) |
| `area_capacity.json` | Elevation -> storage tables | Page opens (optional) |

Month keys are `YYYY-MM`, and every value is the end-of-month value. Month files are written once and then left alone, and only the newest evolution file changes each month, which keeps monthly commits small.

### Configuration (`ms24-config.js`)

| Setting | Purpose |
|---------|---------|
| `dataDir` | Folder the viewer reads (default `./data/24ms/`) |
| `defaultSlotNames` | Slots plotted when the page opens |
| `defaultHistMonths` | Months of observed history shown before the study month |
| `defaultThresholds` | Threshold lines pre-loaded per slot |
| `quickSets` | Slot groups in the Add / Remove Plots menu |
| `colors`, `groupTitles`, `maxSlots` | Scenario colors, chart titles per reservoir, plot limit |

Year Evolution defaults are at the top of `ms24-evolution.js` (`EVO_DEFAULT_SLOTS`, `EVO_COLORS`, `EVO_FADE`).

---

## Python Scripts (`scripts/`)

| Script | Purpose |
|--------|---------|
| `download_runs_to_parquet.py` | Downloads 24MS runs from HDB into long-format rows (`slot`, `Date`, `Trace`, `mrid`, `run_month`, `value`, `is_historical`) |
| `update_24ms.py` | Finds new model run IDs in `data/model-run-ids.csv`, runs the downloader, and merges new rows into `data/model_runs.parquet` |
| `prepare_24ms.py` | Reads `model_runs.parquet` and writes `catalog.json`, `coverage.json`, `area_capacity.json` and `slot_report.csv`. Use `--no-slot-files` (the current layout does not use per-slot files) |
| `build_monthly_files.py` | Writes `history.parquet`, `months/` and `evolution/`. Existing month files are skipped unless `--rebuild` or `--rebuild-months YYYY-MM ...` is given |
| `make_home_ms24.py` | Updates the `ms24` section of `data/home.json` for the main-menu card |
| `list_esp_slots.py` | Lists the slots in an ESP month file or folder; with `--catalog` it flags slots that also exist in 24MS |
| `convert_to_parquet.py` | Converts ESP RiverWare `.rdf` output to a monthly Parquet file in `data/runs/` |

Install the Python packages with `pip install -r scripts/requirements.txt` (at least `pandas` and `pyarrow`).

### Monthly 24MS update

After a new study is completed:

1. Add its model run IDs to `data/model-run-ids.csv`.
2. Download and merge the new runs:
   ```bash
   python scripts/update_24ms.py --csv data/model-run-ids.csv --parquet data/model_runs.parquet --downloader scripts/download_runs_to_parquet.py --skip-prepare
   ```
3. Build the site files:
   ```bash
   python scripts/prepare_24ms.py --src data/model_runs.parquet --out data/24ms --no-slot-files
   python scripts/build_monthly_files.py --src data/model_runs.parquet --site-data data/24ms
   python scripts/make_home_ms24.py --site-data data/24ms --home data/home.json
   ```
4. Serve the folder (`python -m http.server 8000`), check `24ms.html`, then commit `data/24ms` and `data/home.json`.

To fix an older study, update the master file and run `build_monthly_files.py --rebuild-months YYYY-MM` for that month. Full local instructions, including backups and troubleshooting, are in `MONTHLY_UPDATE_LOCAL.md`.

### Automated update (GitHub Actions, optional)

`.github/workflows/update-24ms.yml` can run the same steps from the **Actions** tab. It downloads `model_runs.parquet` from a release named `data-latest`, adds new runs, rebuilds the site files, uploads the updated parquet (keeping a dated copy of the previous one), and commits `data/24ms` and `data/home.json`. Inputs: `since`, `until`, `stitch`, `rebuild_months` and `dry_run`. Before the first run, create the `data-latest` release with `model_runs.parquet` attached, and run once with `dry_run` ticked. The local procedure above does the same job if the workflow has problems.

---

## License & Attribution

Developed for U.S. Department of the Interior / Bureau of Reclamation CRMMS workflows.
Built with [Plotly.js](https://plotly.com/javascript/) and [hyparquet](https://github.com/hyparam/hyparquet), both bundled in this repository.
