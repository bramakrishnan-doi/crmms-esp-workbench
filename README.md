# CRMMS ESP Visualization and Comparison Tool

A serverless, client-side web application for visualizing, analyzing, and **comparing** CRMMS ESP (Colorado River Mid-term Modeling System – Ensemble Streamflow Prediction) forecast runs for Lake Powell, Lake Mead, and Upper/Lower Colorado River Basin reservoirs.

Each monthly model run is stored as one **Apache Parquet** file in `data/runs/` (e.g. `2022-01.parquet`). Parquet files are read in the browser with a bundled copy of [hyparquet](https://github.com/hyparam/hyparquet), a pure-JavaScript reader with built-in Snappy decompression. No Python backend, database, or WASM is needed.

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

---

## Repository Structure

```text
crmms-esp-workbench/
├── index.html          # Viewer shell and CONFIG ZONE
├── mockup.css          # Application styling
├── bootstrap.js        # Run catalog, lifecycle, boot logic
├── dashboard.js        # Dashboard view
├── parser.js           # RDF parser, trace classification, multi-file merger
├── parquet-reader.js   # Parquet -> model loader (uses hyparquet)
├── hyparquet.esm.js    # Bundled hyparquet ESM library (Parquet reader)
├── compare.js          # Run Comparison page
├── plots.js            # Plot transforms and Plotly rendering
├── plotly.min.js       # Bundled Plotly.js (no CDN needed)
├── tables.js           # Slot analysis and Operating Condition engines
├── data-tables.js      # Global data tables and cell selection
├── reservoir.js        # Reservoir accordion pages
├── toolbar.js          # Toolbar, trace filters, run selector
├── report.js           # Printable report generator
├── README.md
└── data/
    └── runs/
        ├── catalog.json        # Run catalog (list of available runs)
        ├── 2021-04.parquet
        ├── ...
        └── 2022-06.parquet     # One Parquet file per model run month
```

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

Open `http://localhost:8000/` in Chrome, Edge, or Firefox. Opening `index.html` directly from disk shows an error asking you to serve the folder over HTTP.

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

## License & Attribution

Developed for U.S. Department of the Interior / Bureau of Reclamation CRMMS workflows.
Built with [Plotly.js](https://plotly.com/javascript/) and [hyparquet](https://github.com/hyparam/hyparquet), both bundled in this repository.
