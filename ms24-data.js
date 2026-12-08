"use strict";

/* =========================================================================
 * ms24-data.js -- data layer for the 24-Month Study viewer (no DOM access).
 *
 *   catalog.json              slots, runs, and per study month the scenarios to plot (Max carry-forward resolved)
 *   history.parquet           observed history, all slots (loaded once)
 *   months/<YYYY-MM>.parquet  every slot + scenario of one study month
 *   evolution/<YYYY>.parquet  elevation slots, Most Probable runs of the studies run in that calendar year
 *   area_capacity.json        elevation -> storage tables (storage axis), optional
 *
 * Month keys are "YYYY-MM"; every value is the END-of-month value, so charts plot each month at its last day.
 * ========================================================================= */

/* ------------------------------ months ------------------------------ */
const MS24_MON_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MS24_MON_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function ms24MonthIndex(ym) { return parseInt(ym.slice(0, 4), 10) * 12 + parseInt(ym.slice(5, 7), 10) - 1; }
function ms24AddMonths(ym, n) {
  const i = ms24MonthIndex(ym) + n, y = Math.floor(i / 12), m = i % 12;
  return y + "-" + String(m + 1).padStart(2, "0");
}
function ms24MonthEnd(ym) {                       // "2026-02" -> "2026-02-28"
  const y = parseInt(ym.slice(0, 4), 10), m = parseInt(ym.slice(5, 7), 10);
  return ym + "-" + String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0");
}
function ms24MonthLabel(ym) { return MS24_MON_ABBR[parseInt(ym.slice(5, 7), 10) - 1] + " " + ym.slice(0, 4); }
function ms24MonthLabelLong(ym) { return MS24_MON_FULL[parseInt(ym.slice(5, 7), 10) - 1] + " " + ym.slice(0, 4); }
function ms24MonthsBetween(a, b) {
  const out = [];
  for (let m = a; m <= b && out.length < 600; m = ms24AddMonths(m, 1)) out.push(m);
  return out;
}

/* "October and November 2026" / "December 2025 and January 2026" for chart subtitles */
function ms24RunMonthsText(months) {
  const ms = [...new Set(months)].sort();
  if (!ms.length) return "";
  const sameYear = ms.every(m => m.slice(0, 4) === ms[0].slice(0, 4));
  const names = ms.map(m => MS24_MON_FULL[parseInt(m.slice(5, 7), 10) - 1] + (sameYear ? "" : " " + m.slice(0, 4)));
  const joined = names.length === 1 ? names[0] : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  return joined + (sameYear ? " " + ms[0].slice(0, 4) : "");
}

/* ------------------------------ catalog ------------------------------ */
let ms24Catalog = null;
let ms24AreaCap = null;

async function ms24FetchJson(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error("HTTP " + res.status + " fetching " + url);
  return res.json();
}

/* Labels repeat inside a reservoir (e.g. three "Flow" slots); add the SDI so each is unique in menus. */
function ms24DisambiguateLabels(slots) {
  const count = new Map();
  for (const s of slots) { const k = s.group + "\u0000" + s.label; count.set(k, (count.get(k) || 0) + 1); }
  for (const s of slots) {
    s.display = count.get(s.group + "\u0000" + s.label) > 1 && s.sdi != null ? s.label + " (SDI " + s.sdi + ")" : s.label;
  }
}

function ms24IndexCatalog(cat) {
  cat._byId = new Map(cat.slots.map(s => [s.id, s]));
  cat._byName = new Map(cat.slots.map(s => [s.name, s]));
  cat._study = new Map(cat.study_months.map(s => [s.run_month, s]));
  ms24DisambiguateLabels(cat.slots);
  return cat;
}

async function ms24LoadCatalog() {
  if (ms24Catalog) return ms24Catalog;
  ms24Catalog = ms24IndexCatalog(await ms24FetchJson(MS24_CONFIG.dataDir + "catalog.json"));
  return ms24Catalog;
}

async function ms24LoadAreaCapacity() {
  if (ms24AreaCap) return ms24AreaCap;
  try { ms24AreaCap = await ms24FetchJson(MS24_CONFIG.dataDir + "area_capacity.json"); }
  catch (err) { ms24AreaCap = {}; }
  return ms24AreaCap;
}

/* linear interpolation in a sorted table; null outside the table */
function ms24Interp(xs, ys, x) {
  const n = xs.length;
  if (!n || !Number.isFinite(x) || x < xs[0] || x > xs[n - 1]) return null;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= x) lo = mid; else hi = mid; }
  const span = xs[hi] - xs[lo];
  return span === 0 ? ys[lo] : ys[lo] + (ys[hi] - ys[lo]) * (x - xs[lo]) / span;
}

/* ------------------------------ one slot ------------------------------ */
async function ms24ReadParquetRows(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("HTTP " + res.status + " fetching " + url);
  const file = await res.arrayBuffer();
  const { parquetRead } = await import("./hyparquet.esm.js");       // same local bundle the ESP viewer uses
  let rows = [];
  await parquetRead({ file: file, rowFormat: "object", onComplete: r => { rows = r; } });
  return rows;
}

/* ------------------------------ study view ------------------------------ */
function ms24ScenarioKey(sc) { return sc.role + (sc.release_maf != null ? "-" + sc.release_maf : ""); }

/* short label for toggles/tables: "Min 6 maf", "Most 7 maf", "Max 7 maf (Oct 2026 run)" */
function ms24ScenarioShort(sc) {
  const nm = { min: "Min", most: "Most Probable", max: "Max" }[sc.role] || sc.role;
  return nm + (sc.release_maf != null ? " " + sc.release_maf + " maf" : "") +
    (sc.carried ? " (" + ms24MonthLabelLong(sc.run_month) + " run)" : "");
}

/* shaded Min-Max band: months shared by the first Min and first Max series, starting at the last observed point */
function ms24BuildBand(series, lastObs) {
  const live = series.filter(s => !s.missing).map(s => ({ s: s, map: new Map(s.points.map(p => [p.month, p.value])) }));
  if (live.length < 2) return null;
  const all = [...new Set(live.flatMap(x => x.s.points.map(p => p.month)))].sort();
  const env = (list, m) => {                          // lowest and highest value among these scenarios in month m
    let lo = Infinity, hi = -Infinity;
    for (const x of list) { const v = x.map.get(m); if (v < lo) lo = v; if (v > hi) hi = v; }
    return [lo, hi];
  };
  const months = [], low = [], up = [];
  if (lastObs) { months.push(lastObs.month); low.push(lastObs.value); up.push(lastObs.value); }
  const start = months.length;
  let prev = null, prevSet = null;
  for (const m of all) {
    const here = live.filter(x => x.map.has(m));
    if (here.length < 2) { if (months.length > start) break; continue; }   // one scenario alone has no spread to shade
    if (prev && here.length < prevSet.length && here.every(x => prevSet.indexOf(x) >= 0)) {
      const e = env(here, prev);                      // a scenario ended: step straight down/up at its last month
      months.push(prev); low.push(e[0]); up.push(e[1]);
    }
    const e = env(here, m);
    months.push(m); low.push(e[0]); up.push(e[1]);
    prev = m; prevSet = here;
  }
  return months.length > 1 ? { months: months, lo: low, hi: up } : null;
}

/* What to draw for one slot and one study month.
 *   hist      last `histMonths` observed months before the study month
 *   series    one per catalog scenario (Max may be carried forward from an earlier run; rows before the study month dropped)
 *   lastObs   last observed point; every scenario line is connected to it */
function ms24BuildStudyView(slotData, study, histMonths) {
  const S = study.run_month;
  const n = Math.max(1, Math.floor(histMonths) || 1);
  const histAll = [...slotData.hist.entries()].filter(e => e[0] < S).sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(e => ({ month: e[0], value: e[1] }));
  const lastObs = histAll.length ? histAll[histAll.length - 1] : null;
  const start = lastObs ? ms24AddMonths(lastObs.month, -(n - 1)) : null;
  const hist = lastObs ? histAll.filter(p => p.month >= start) : [];
  const series = study.scenarios.map(sc => {
    const run = slotData.runs.get(sc.mrid);
    const points = run ? run.points.filter(p => p.month >= S) : [];
    return { scenario: sc, key: ms24ScenarioKey(sc), points: points, missing: !points.length };
  });
  const notes = [];
  if (!lastObs) notes.push("No observed history before " + ms24MonthLabelLong(S) + " for this slot.");
  else if (lastObs.month < ms24AddMonths(S, -1))
    notes.push("Latest observed value is " + ms24MonthLabelLong(lastObs.month) + " (the month before the study is not yet observed).");
  const missing = series.filter(s => s.missing);
  if (missing.length === series.length) notes.push("This slot has no projections in the " + ms24MonthLabelLong(S) + " study.");
  else for (const m of missing) notes.push("No " + ms24ScenarioShort(m.scenario) + " projection for this slot.");
  return { study: study, S: S, hist: hist, lastObs: lastObs, series: series, band: ms24BuildBand(series, lastObs),
           notes: notes, histMonths: n };
}

/* all months a view touches, in order */
function ms24ViewMonths(view) {
  const set = new Set(view.hist.map(p => p.month));
  if (view.lastObs) set.add(view.lastObs.month);
  for (const s of view.series) for (const p of s.points) set.add(p.month);
  return [...set].sort();
}

/* ------------------------------ export helpers ------------------------------ */
function ms24CsvCell(v) {
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/* values are multiplied by `scale` (display unit); header names the unit */
function ms24ViewCsv(view, slotMeta, scale, unitLabel) {
  const sc = Number.isFinite(scale) ? scale : 1;
  const months = ms24ViewMonths(view);
  const histMap = new Map(view.hist.map(p => [p.month, p.value]));
  const maps = view.series.map(s => new Map(s.points.map(p => [p.month, p.value])));
  const head = ["Month (end of month)", "Historical"].concat(view.series.map(s => s.scenario.label));
  const lines = ["# " + slotMeta.group + " - " + (slotMeta.display || slotMeta.label) + " (" + (unitLabel || slotMeta.unit || "") +
                 ") - 24-Month Study " + ms24MonthLabelLong(view.S), head.map(ms24CsvCell).join(",")];
  for (const m of months) {
    const row = [m, histMap.has(m) ? histMap.get(m) * sc : ""];
    for (const mp of maps) row.push(mp.has(m) ? mp.get(m) * sc : "");
    lines.push(row.join(","));
  }
  return lines.join("\r\n");
}

/* ------------------------------ monthly-file data layer ------------------------------
 * Loaders return { hist: Map(month -> value), runs: Map(mrid -> {mrid, trace, run_month, points:[{month,value}]}) }
 * ------------------------------------------------------------------------------------- */
let ms24HistoryPromise = null;
const ms24StudyCache = new Map();
const ms24EvoCache = new Map();

function ms24HistoryBySlot(rows) {
  const by = new Map();
  for (const r of rows) {
    const v = Number(r.value);
    if (r.value == null || !Number.isFinite(v)) continue;
    let m = by.get(r.slot);
    if (!m) { m = new Map(); by.set(r.slot, m); }
    m.set(r.month, v);
  }
  return by;
}

function ms24RunsBySlot(rows) {
  const by = new Map();
  for (const r of rows) {
    const v = Number(r.value);
    if (r.value == null || !Number.isFinite(v) || r.mrid == null) continue;
    const mrid = Number(r.mrid);
    let runs = by.get(r.slot);
    if (!runs) { runs = new Map(); by.set(r.slot, runs); }
    let run = runs.get(mrid);
    if (!run) { run = { mrid: mrid, trace: r.trace, run_month: r.run_month, points: [] }; runs.set(mrid, run); }
    run.points.push({ month: r.month, value: v });
  }
  for (const runs of by.values()) for (const run of runs.values()) run.points.sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
  return by;
}

function ms24LoadHistory() {
  if (!ms24HistoryPromise) {
    ms24HistoryPromise = ms24ReadParquetRows(MS24_CONFIG.dataDir + "history.parquet").then(ms24HistoryBySlot)
      .catch(err => { ms24HistoryPromise = null; throw err; });
  }
  return ms24HistoryPromise;
}

function ms24LoadStudyRuns(studyMonth) {
  let p = ms24StudyCache.get(studyMonth);
  if (!p) {
    p = ms24ReadParquetRows(MS24_CONFIG.dataDir + "months/" + studyMonth + ".parquet").then(ms24RunsBySlot)
      .catch(err => { ms24StudyCache.delete(studyMonth); throw err; });
    ms24StudyCache.set(studyMonth, p);
  }
  return p;
}

/* a calendar year with no evolution file (no studies yet) is simply empty */
function ms24LoadEvoYear(year) {
  let p = ms24EvoCache.get(year);
  if (!p) {
    p = ms24ReadParquetRows(MS24_CONFIG.dataDir + "evolution/" + year + ".parquet").then(ms24RunsBySlot)
      .catch(err => { if (/HTTP 404/.test(err.message)) return new Map(); ms24EvoCache.delete(year); throw err; });
    ms24EvoCache.set(year, p);
  }
  return p;
}

/* study view and overlay: observed history + the runs of ONE study month, for one slot */
async function ms24LoadSlotForStudy(id, studyMonth) {
  const slot = ms24Catalog._byId.get(id);
  if (!slot) throw new Error("Unknown slot id " + id);
  const both = await Promise.all([ms24LoadHistory(), ms24LoadStudyRuns(studyMonth)]);
  return { hist: both[0].get(slot.name) || new Map(), runs: both[1].get(slot.name) || new Map() };
}

/* year evolution: observed history + Most Probable runs of every study in the year
 * (calendar year Y = file Y;  water year Y = Oct-Dec of Y-1 + Jan-Sep of Y = files Y-1 and Y) */
async function ms24LoadSlotForEvo(id, basis, year) {
  const slot = ms24Catalog._byId.get(id);
  if (!slot) throw new Error("Unknown slot id " + id);
  const years = basis === "wy" ? [year - 1, year] : [year];
  const got = await Promise.all([ms24LoadHistory()].concat(years.map(ms24LoadEvoYear)));
  const runs = new Map();
  for (let i = 1; i < got.length; i++) {
    const r = got[i].get(slot.name);
    if (r) for (const [mrid, run] of r) runs.set(mrid, run);
  }
  return { hist: got[0].get(slot.name) || new Map(), runs: runs };
}
