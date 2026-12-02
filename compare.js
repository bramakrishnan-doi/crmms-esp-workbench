"use strict";

/* =========================================================================
 * compare.js — side-by-side comparison of two CRMMS ESP runs
 *
 * Each run is parsed independently with loadParquetModel() and is NEVER
 * passed through loadData()/mergeFiles() (those merge files into ONE run and
 * would flag every duplicate trace/timestep as a "conflict").
 *
 * The top of the page shows three cards: Baseline run, Comparison run and
 * "Add / Remove Plots" (the slot picker, an object -> slot menu plus named
 * slot sets).
 *
 * Per selected slot a collapsible card offers:
 *   View    Bands (min-max, P10-P90, median + delta chart/table) | Box | Bar
 *   Values  Monthly values | totals (flows) or end-of-year values (levels/storage)
 *   Year    (Bar view) one bar pair per trace for the chosen year
 * The delta chart + table can be hidden per slot and carry a "How to read this" note.
 * Scatter plots (X slot vs Y slot, points coloured by run) live in their own
 * section; each axis picks its own value type, and slots are chosen with an
 * object -> slot chooser.
 * Every plot accepts reference lines (same text format as the single-run
 * viewer): "value | label | color | dash | width | axis", one per line;
 * axis y (default) = horizontal, x = vertical.
 *
 * Totals (WY/CY sums) are only offered for flow-like slots. Levels and stocks
 * (Pool Elevation, Storage, ...) get end-of-year values instead.
 * Totals use COMPLETE years only (12 monthly values) unless "partial years"
 * is ticked; end-of-year values need the actual Dec (or Sep) timestep.
 *
 * Parquet files are read only when the user starts a comparison (or changes
 * one of the two runs). Parsed runs are cached in memory.
 * ========================================================================= */

/* ---------------------------- configuration ---------------------------- */
const COMPARE_DEFAULT_SLOTS = ["Powell.Pool Elevation", "Mead.Pool Elevation"];

/* Named slot sets — EDIT/EXTEND. Names must match slot names in your parquet
 * files ("Object.Slot"). Slots missing from either run are skipped. */
const COMPARE_SLOT_SETS = [
  { id: "elevations", name: "Powell + Mead elevations",
    slots: ["Powell.Pool Elevation", "Mead.Pool Elevation"] },
  { id: "powell-flows", name: "Powell inflow / outflow / storage",
    slots: ["Powell.Inflow", "Powell.Outflow", "Powell.Storage"] },
  { id: "mead-flows", name: "Mead inflow / outflow / storage",
    slots: ["Mead.Inflow", "Mead.Outflow", "Mead.Storage"] },
  { id: "upper-basin", name: "Upper basin elevations",
    slots: ["FlamingGorge.Pool Elevation", "BlueMesa.Pool Elevation", "Navajo.Pool Elevation"] },
];

const COMPARE_VIEWS = [["bands", "Bands"], ["box", "Box plot"], ["bar", "Bar (by trace)"]];
const COMPARE_WY_START_MONTH = 10;          // water year starts Oct 1
const COMPARE_MAX_SLOTS = 12;
const COMPARE_MAX_SCATTERS = 6;
const COMPARE_BASELINE_COLOR = "#ad6a20";   // baseline run (amber, --warn)
const COMPARE_RUN_COLOR = "#167c80";        // comparison run (teal, --accent)
const COMPARE_DELTA_COLOR = "#334957";      // delta line (--ink-soft)
const COMPARE_TABLE_DATES = ["09-30", "12-31"];  // key-date rows (monthly values), as MM-DD
const COMPARE_CACHE_MAX = 4;                // parsed runs kept in memory
const COMPARE_MAIN_HEIGHT = 400;
const COMPARE_DELTA_HEIGHT = 250;
const COMPARE_SLOTS_KEY = "crmmsCompareSlots.v1";
const COMPARE_CFG_KEY = "crmmsCompareSlotCfg.v1";
const COMPARE_SCATTER_KEY = "crmmsCompareScatter.v2";
const COMPARE_REF_HINT = "value | label | color | dash | width | axis   (one per line; axis x = vertical line)";

/* slots whose values are levels/stocks, so adding months together is meaningless */
const COMPARE_NO_TOTAL_NAME = /elev|storage|stage|level|contents|capacity|fraction|percent|ratio|head\b|temperature|salinity|concentration/i;

const compareCache = new Map();             // file -> Promise<run>
let compareState = { baseKey: null, cmpKey: null };
let compareToken = 0;                       // guards against stale async renders
let compareAvailable = [];                  // slots present in BOTH loaded runs
let compareRenderTimer = null;
let compareCtx = null;                      // { base, cmp, baseName, cmpName } once loaded
let compareSlots = initialCompareSlots();   // selected slots, in display order
let compareSlotCfg = loadCompareJson(COMPARE_CFG_KEY, {});      // slot -> {view, agg, year, partial, refs, refsDelta, showDelta, ctlOpen, refsOpen}
let compareScatters = loadCompareJson(COMPARE_SCATTER_KEY, []); // [{x, y, xAgg, yAgg, year, partial, refs, ctlOpen, refsOpen}]
const cmpExpanded = new Set();              // Slots-picker objects the user has opened
const cmpChooserOpen = new Set();           // scatter slot-chooser objects the user has opened

/* ------------------------------- helpers ------------------------------- */
function cmpEsc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function cmpRgba(hex, a) {
  const h = hex.replace("#", "");
  const n = parseInt(h, 16);
  return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")";
}

function cmpQuantile(sorted, p) {
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function cmpDateKey(ts, timestepType) {
  if (ts == null) return null;
  if (ts instanceof Date) return isNaN(ts) ? null : ts.toISOString().slice(0, 10);
  if (typeof ts === "number") return new Date(ts).toISOString().slice(0, 10);
  if (typeof parsePeriodParts === "function") return parsePeriodParts(ts, timestepType).periodDate;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ts));
  return m ? m[0] : null;
}

function cmpFmtDate(d) {
  const p = d.split("-");
  return MABBR[parseInt(p[1], 10) - 1] + " " + parseInt(p[2], 10) + ", " + p[0];
}

function cmpFmt(v) { return Number.isFinite(v) ? v.toFixed(2) : "\u2014"; }
function cmpFmtDelta(v) { return Number.isFinite(v) ? (v > 0 ? "+" : "") + v.toFixed(2) : "\u2014"; }
function cmpSameList(a, b) { return a.length === b.length && a.every((v, i) => v === b[i]); }

/* value types: raw | wy_sum | cy_sum | wy_end | cy_end */
function cmpAggLabel(agg) {
  return { raw: "Monthly values", wy_sum: "Water-year total", cy_sum: "Calendar-year total",
    wy_end: "End of water year", cy_end: "End of calendar year" }[agg] || agg;
}
function cmpIsSumMode(agg) { return agg === "wy_sum" || agg === "cy_sum"; }

function cmpIsFeet(unit) { return /^\s*(ft|feet|foot)\s*$/i.test(String(unit || "")); }

/* totals only make sense for flow-like slots, not levels or stocks such as
 * Pool Elevation or Storage */
function cmpAllowsTotals(slot, unit) {
  const name = String(slot || "").split(".").slice(1).join(".") || String(slot || "");
  if (cmpIsFeet(unit)) return false;
  if (/^\s*%\s*$/.test(String(unit || ""))) return false;
  return !COMPARE_NO_TOTAL_NAME.test(name);
}

/* Values choices for a slot card */
function cmpAggOptionsForSlot(slot, unit) {
  return cmpAllowsTotals(slot, unit)
    ? [["raw", "Monthly values"], ["wy_sum", "Water-year total"], ["cy_sum", "Calendar-year total"]]
    : [["raw", "Monthly values"], ["wy_end", "End of water year (Sep 30)"], ["cy_end", "End of calendar year (Dec 31)"]];
}

/* Values choices for one scatter axis */
function cmpAxisOptions(slot, unit) {
  return cmpAllowsTotals(slot, unit)
    ? [["cy_sum", "Calendar-year total (sum)"], ["wy_sum", "Water-year total (sum)"]]
    : [["cy_end", "End of calendar year (Dec 31)"], ["wy_end", "End of water year (Sep 30)"]];
}

/* short description of one axis for titles, e.g. "end of CY 2027 (Dec 31)" */
function cmpModeDesc(agg, y) {
  return { wy_sum: "WY " + y + " total", cy_sum: "CY " + y + " total",
    wy_end: "end of WY " + y + " (Sep 30)", cy_end: "end of CY " + y + " (Dec 31)" }[agg] || String(y);
}

function loadCompareJson(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "null");
    if (v && typeof v === typeof fallback) return v;
  } catch (err) {}
  return fallback;
}

function saveCompareCfg() {
  try {
    localStorage.setItem(COMPARE_CFG_KEY, JSON.stringify(compareSlotCfg));
    localStorage.setItem(COMPARE_SCATTER_KEY, JSON.stringify(compareScatters));
  } catch (err) {}
}

/* ----------------------------- reference lines ----------------------------- */
/* Same text format as the single-run viewer:  value | label | color | dash | width | axis */
function cmpRefsFromText(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split("|").map(s => s.trim());
    const axis = (parts[5] || "").toLowerCase() === "x" ? "x" : "y";
    let value;
    if (axis === "x") {
      if (!parts[0]) continue;
      value = Number.isFinite(Number(parts[0])) ? Number(parts[0]) : parts[0];
    } else {
      value = Number(parts[0]);
      if (!parts[0] || !Number.isFinite(value)) continue;
    }
    const dashes = ["solid", "dot", "dash", "longdash", "dashdot", "longdashdot"];
    out.push({
      value: value,
      label: parts.length > 1 ? parts[1] : String(value),     // empty field = no label
      color: /^#[0-9a-f]{6}$/i.test(parts[2] || "") ? parts[2] : "#c0392b",
      dash: dashes.indexOf(parts[3]) >= 0 ? parts[3] : "dash",
      width: Number(parts[4]) >= 0.5 ? Number(parts[4]) : 1.25,
      axis: axis,
    });
  }
  return out;
}

/* Translate a vertical line's value to the chart's x axis:
 *   date      raw monthly bands/delta (date axis): "2027-06-30" as typed; 2027 -> 2027-01-01
 *   period    WY/CY periods (category "WY 2027"/"CY 2027"): bare year 2027 -> "WY 2027" / "CY 2027"
 *   monthcat  box plot of monthly values (category "Jul-26"): "2027-06" or "2027-06-30" -> "Jun-27"
 *   trace     bar chart (category = trace year labels): as typed
 *   linear    scatter X axis: numeric */
function cmpRefX(value, xKind, agg) {
  const isYear = (typeof value === "number" && Number.isInteger(value) && value >= 1900 && value <= 2100) ||
    (typeof value === "string" && /^\d{4}$/.test(value));
  if (xKind === "linear") { const n = Number(value); return Number.isFinite(n) ? n : null; }
  if (xKind === "date") return isYear ? value + "-01-01" : typeof value === "number" ? null : String(value);
  if (xKind === "period") return isYear ? (/^wy/.test(agg || "") ? "WY " : "CY ") + value : String(value);
  if (xKind === "monthcat") {
    const m = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(String(value));
    return m ? MABBR[parseInt(m[2], 10) - 1] + "-" + m[1].slice(-2) : String(value);
  }
  return String(value);
}

function cmpRefShapes(text, xKind, agg) {
  const shapes = [], annotations = [];
  for (const ref of cmpRefsFromText(text)) {
    const style = { color: ref.color, width: ref.width, dash: ref.dash };
    if (ref.axis === "x") {
      const xv = cmpRefX(ref.value, xKind, agg);
      if (xv == null) continue;
      shapes.push({ type: "line", xref: "x", x0: xv, x1: xv, yref: "paper", y0: 0, y1: 1, line: style });
      if (ref.label) annotations.push({ text: ref.label, xref: "x", x: xv, xanchor: "left", xshift: 5,
        yref: "paper", y: 1, yanchor: "top", showarrow: false, textangle: -90,
        bgcolor: "rgba(255,255,255,0.75)", borderpad: 2, font: { size: 9, color: ref.color } });
    } else {
      shapes.push({ type: "line", xref: "paper", x0: 0, x1: 1, yref: "y", y0: ref.value, y1: ref.value, line: style });
      if (ref.label) annotations.push({ text: ref.label, xref: "paper", x: 0.995, xanchor: "right",
        yref: "y", y: ref.value, yanchor: "bottom", showarrow: false,
        bgcolor: "rgba(255,255,255,0.75)", borderpad: 2, font: { size: 9, color: ref.color } });
    }
  }
  return { shapes: shapes, annotations: annotations };
}

function cmpApplyRefs(layout, text, xKind, agg) {
  const r = cmpRefShapes(text, xKind, agg);
  if (r.shapes.length) {
    layout.shapes = (layout.shapes || []).concat(r.shapes);
    layout.annotations = (layout.annotations || []).concat(r.annotations);
  }
  return layout;
}

/* ------------------------- slot selection state ------------------------- */
function cmpSanitizeSlots(list) {
  const out = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (typeof s === "string" && s.trim() && out.indexOf(s) < 0) out.push(s);
  }
  return out.slice(0, COMPARE_MAX_SLOTS);
}

/* priority: ?slots=a|b (shared link) > localStorage > defaults */
function initialCompareSlots() {
  try {
    const raw = new URLSearchParams(location.search).get("slots");
    if (raw) { const s = cmpSanitizeSlots(raw.split("|")); if (s.length) return s; }
  } catch (err) {}
  try {
    const s = cmpSanitizeSlots(JSON.parse(localStorage.getItem(COMPARE_SLOTS_KEY) || "null"));
    if (s.length) return s;
  } catch (err) {}
  return COMPARE_DEFAULT_SLOTS.slice();
}

function saveCompareSlots() {
  try { localStorage.setItem(COMPARE_SLOTS_KEY, JSON.stringify(compareSlots)); } catch (err) {}
}

/* the named set matching the current selection exactly, or "" */
function cmpMatchSet(slots) {
  const hit = COMPARE_SLOT_SETS.find(s => cmpSameList(s.slots, slots));
  return hit ? hit.id : "";
}

/* slots of a named set; when `available` is known, only those in both runs */
function cmpApplySet(setId, available) {
  const set = COMPARE_SLOT_SETS.find(s => s.id === setId);
  if (!set) return null;
  const have = available && available.length ? new Set(available) : null;
  const slots = set.slots.filter(s => !have || have.has(s));
  return { slots: slots.slice(0, COMPARE_MAX_SLOTS), skipped: set.slots.length - slots.length };
}

function cmpCommonSlots(a, b) {
  const out = [];
  for (const k of a.model.slots.keys()) if (b.model.slots.has(k)) out.push(k);
  return out.sort();
}

function cmpSlotCfg(slot) {
  if (!compareSlotCfg[slot]) compareSlotCfg[slot] = { view: "bands", agg: "raw", year: "", partial: false, refs: "", refsDelta: "",
    showDelta: true, ctlOpen: true, refsOpen: false };
  return compareSlotCfg[slot];
}

/* --------------------------- run loading/stats -------------------------- */
function buildCompareRun(model) {
  const nums = new Set();
  for (const rec of model.slots.values()) {
    for (const tn of rec.traces.keys()) nums.add(Number(tn));
  }
  const sorted = [...nums].sort((a, b) => a - b);
  const cls = classifyTraces(sorted);               // last 30 = ESP ensemble (parser.js)
  const ensemble = new Set(sorted.filter(t => cls.roles.get(t) === "ensemble"));
  return { model: model, ensemble: ensemble, labels: cls.labels, traceCount: sorted.length,
    series: new Map(), buckets: new Map(), stats: new Map() };
}

function getCompareRun(entry) {
  let p = compareCache.get(entry.file);
  if (p) {                                          // refresh LRU position
    compareCache.delete(entry.file);
    compareCache.set(entry.file, p);
    return p;
  }
  p = loadParquetModel(entry.file, entry._key + ".parquet")
    .then(buildCompareRun)
    .catch(err => { compareCache.delete(entry.file); throw err; });
  compareCache.set(entry.file, p);
  while (compareCache.size > COMPARE_CACHE_MAX) compareCache.delete(compareCache.keys().next().value);
  return p;
}

function cmpTraceLabel(run, tn) {
  const l = run.labels && run.labels.get(tn);
  return l != null ? String(l) : "Trace " + tn;
}

/* ensemble traces of one slot as sorted points: Map tn -> [{date, year, month, value}] */
function getCompareSeries(run, slot) {
  if (run.series.has(slot)) return run.series.get(slot);
  let out = null;
  const rec = run.model.slots.get(slot);
  if (rec) {
    const traces = new Map();
    for (const [tn, tr] of rec.traces) {
      if (!run.ensemble.has(Number(tn))) continue;
      const pts = [];
      for (let i = 0; i < tr.timesteps.length; i++) {
        const raw = tr.values[i];
        if (raw == null) continue;
        const v = Number(raw);
        if (!Number.isFinite(v)) continue;
        const d = cmpDateKey(tr.timesteps[i], rec.timestepType);
        if (!d) continue;
        pts.push({ date: d, year: parseInt(d.slice(0, 4), 10), month: parseInt(d.slice(5, 7), 10), value: v });
      }
      pts.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      if (pts.length) traces.set(Number(tn), pts);
    }
    if (traces.size) out = { unit: rec.unit || "", timestepType: rec.timestepType || "", traces: traces };
  }
  run.series.set(slot, out);
  return out;
}

function cmpSlotUnit(run, slot) {
  const s = getCompareSeries(run, slot);
  return s ? s.unit : "";
}

function cmpIsMonthly(series) {
  const tt = String(series.timestepType || "").toLowerCase();
  if (/day|hour|minute|annual|year/.test(tt)) return false;
  const first = series.traces.values().next().value;
  if (!first || first.length < 2) return false;
  return new Set(first.map(p => p.year * 12 + p.month)).size === first.length;
}

/* one value per trace per period key, for a given value type:
 *   raw     key = date (monthly values as stored)
 *   wy_sum  key = "WY 2027" (Oct-Sep total)      cy_sum  key = "CY 2027"
 *   wy_end  key = "WY 2027" (Sep 30 value)       cy_end  key = "CY 2027" (Dec 31 value)
 * Totals keep only complete years (12 monthly values) unless `partial`. */
function getCompareBuckets(run, slot, agg, partial) {
  const ck = slot + "|" + agg + "|" + (partial ? 1 : 0);
  if (run.buckets.has(ck)) return run.buckets.get(ck);
  const series = getCompareSeries(run, slot);
  let out = null;
  if (series) {
    const monthly = cmpIsSumMode(agg) && cmpIsMonthly(series);
    const sortKey = new Map(), labels = new Map(), years = new Map(), perTrace = new Map();
    const addKey = (key, sk, label, year) => {
      if (!sortKey.has(key)) { sortKey.set(key, sk); labels.set(key, label); years.set(key, year); }
    };
    for (const [tn, pts] of series.traces) {
      const m = new Map();
      if (agg === "raw") {
        for (const p of pts) {
          m.set(p.date, p.value);
          addKey(p.date, p.date, MABBR[p.month - 1] + "-" + String(p.year).slice(-2), p.year);
        }
      } else if (agg === "wy_end" || agg === "cy_end") {
        const endMonth = agg === "wy_end" ? 9 : 12;
        for (const p of pts) {
          if (p.month !== endMonth) continue;
          const key = (agg === "wy_end" ? "WY " : "CY ") + p.year;
          m.set(key, p.value);
          addKey(key, String(p.year).padStart(4, "0"), key, p.year);
        }
      } else {
        const acc = new Map();
        for (const p of pts) {
          const y = agg === "wy_sum" ? p.year + (p.month >= COMPARE_WY_START_MONTH ? 1 : 0) : p.year;
          let a = acc.get(y);
          if (!a) { a = { v: 0, n: 0 }; acc.set(y, a); }
          a.v += p.value; a.n += 1;
        }
        for (const [y, a] of acc) {
          if (!partial && monthly && a.n < 12) continue;
          const key = (agg === "wy_sum" ? "WY " : "CY ") + y;
          m.set(key, a.v);
          addKey(key, String(y).padStart(4, "0"), key, y);
        }
      }
      perTrace.set(tn, m);
    }
    const keys = [...sortKey.keys()].sort((a, b) => (sortKey.get(a) < sortKey.get(b) ? -1 : 1));
    out = { unit: series.unit, kind: agg === "raw" ? "date" : "category", keys: keys,
      labels: labels, years: years, perTrace: perTrace, sortKey: sortKey };
  }
  run.buckets.set(ck, out);
  return out;
}

/* min / P10 / median / P90 / max per key across the run's ensemble traces */
function getCompareStats(run, slot, agg, partial) {
  agg = agg || "raw"; partial = !!partial;
  const ck = slot + "|" + agg + "|" + (partial ? 1 : 0);
  if (run.stats.has(ck)) return run.stats.get(ck);
  const b = getCompareBuckets(run, slot, agg, partial);
  let out = null;
  if (b && b.keys.length) {
    out = { slot: slot, unit: b.unit, kind: b.kind, dates: b.keys, labels: b.keys.map(k => b.labels.get(k)),
      min: [], p10: [], p50: [], p90: [], max: [], n: [] };
    for (const k of b.keys) {
      const vals = [];
      for (const m of b.perTrace.values()) if (m.has(k)) vals.push(m.get(k));
      vals.sort((x, y) => x - y);
      if (!vals.length) { ["min", "p10", "p50", "p90", "max"].forEach(f => out[f].push(NaN)); out.n.push(0); continue; }
      out.min.push(vals[0]);
      out.p10.push(cmpQuantile(vals, 0.10));
      out.p50.push(cmpQuantile(vals, 0.50));
      out.p90.push(cmpQuantile(vals, 0.90));
      out.max.push(vals[vals.length - 1]);
      out.n.push(vals.length);
    }
  }
  run.stats.set(ck, out);
  return out;
}

/* Map traceNumber -> value for one year: the WY/CY total or end-of-year value, or
 * (monthly values) the last value in the calendar year. */
function cmpTraceValues(run, slot, agg, partial, year) {
  const b = getCompareBuckets(run, slot, agg, partial);
  const out = new Map();
  if (!b) return out;
  const target = parseInt(year, 10);
  for (const [tn, m] of b.perTrace) {
    let best = null;
    for (const [k, v] of m) {
      if (b.years.get(k) !== target) continue;
      if (!best || b.sortKey.get(k) > best.s) best = { s: b.sortKey.get(k), v: v };
    }
    if (best) out.set(tn, best.v);
  }
  return out;
}

/* years available in EVERY run for every {slot, agg} spec, ascending */
function cmpYearsForSpecs(runs, specs, partial) {
  let acc = null;
  for (const run of runs) {
    for (const spec of specs) {
      const b = getCompareBuckets(run, spec.slot, spec.agg, partial);
      const ys = new Set();
      if (b) for (const k of b.keys) {
        for (const m of b.perTrace.values()) if (m.has(k)) { ys.add(b.years.get(k)); break; }
      }
      acc = acc === null ? ys : new Set([...acc].filter(y => ys.has(y)));
    }
  }
  return acc ? [...acc].sort((a, b) => a - b) : [];
}

function cmpYearsFor(runs, slots, agg, partial) {
  return cmpYearsForSpecs(runs, slots.map(s => ({ slot: s, agg: agg })), partial);
}

function cmpYearLabel(agg, y) {
  return agg === "wy_sum" || agg === "wy_end" ? "WY " + y : agg === "cy_sum" || agg === "cy_end" ? "CY " + y : String(y);
}

/* rows present in both runs: [{date (key), i (baseline idx), j (comparison idx)}] */
function cmpAlign(bs, cs) {
  const ci = new Map(cs.dates.map((d, j) => [d, j]));
  const rows = [];
  bs.dates.forEach((d, i) => {
    const j = ci.get(d);
    if (j !== undefined) rows.push({ date: d, i: i, j: j });
  });
  return rows;
}

function cmpDelta(bs, cs, rows) {
  const f = key => rows.map(r => cs[key][r.j] - bs[key][r.i]);
  return {
    dates: rows.map(r => r.date),
    min: f("min"), p10: f("p10"), p50: f("p50"), p90: f("p90"), max: f("max"),
  };
}

/* Monthly values: rows whose month-day is in COMPARE_TABLE_DATES (default Sep 30
 * and Dec 31 each year; falls back to the last shared date). Annual values: every year. */
function cmpTableRows(bs, cs, rows, agg) {
  let pick = rows;
  if (!agg || agg === "raw") {
    pick = rows.filter(r => COMPARE_TABLE_DATES.indexOf(r.date.slice(5)) >= 0);
    if (!pick.length && rows.length) pick = [rows[rows.length - 1]];
  }
  return pick.map(r => ({
    date: r.date,
    base: bs.p50[r.i], cmp: cs.p50[r.j],
    dMed: cs.p50[r.j] - bs.p50[r.i],
    dP10: cs.p10[r.j] - bs.p10[r.i],
    dP90: cs.p90[r.j] - bs.p90[r.i],
    dMin: cs.min[r.j] - bs.min[r.i],
    dMax: cs.max[r.j] - bs.max[r.i],
  }));
}

/* union of period keys from two runs, in chronological order */
function cmpUnionKeys(bb, cb) {
  const sk = new Map([...bb.sortKey, ...cb.sortKey]);
  const lab = new Map([...bb.labels, ...cb.labels]);
  const keys = [...sk.keys()].sort((a, b) => (sk.get(a) < sk.get(b) ? -1 : 1));
  return { keys: keys, labels: keys.map(k => lab.get(k)) };
}

/* ------------------------------ chart builders ------------------------------ */
function cmpFont() {
  return typeof PLOT_FONT !== "undefined" ? PLOT_FONT : '"Segoe UI", Tahoma, Geneva, Verdana, sans-serif';
}

function cmpCategoryOrder(a, b) {
  const num = k => parseInt(String(k).split(" ").pop(), 10) || 0;
  return [...new Set(a.concat(b))].sort((x, y) => num(x) - num(y));
}

/* opts: legend, zeroline, yPrefix, category (array => category x axis), xaxisFull */
function cmpBaseLayout(title, subtitle, unit, height, opts) {
  opts = opts || {};
  const xaxis = opts.category
    ? { type: "category", categoryorder: "array", categoryarray: opts.category, automargin: true,
        gridcolor: "#f0f3f4", tickangle: opts.category.length > 12 ? -60 : 0, tickfont: { size: 9 } }
    : { type: "date", tickformat: "%b-%y", nticks: 10, automargin: true, gridcolor: "#f0f3f4" };
  const layout = {
    title: { text: title, x: 0.012, xanchor: "left", y: 0.985, yanchor: "top", font: { size: 17, color: "#2b3b43" } },
    annotations: [{
      text: subtitle, x: 0.012, y: 1.025, xref: "paper", yref: "paper",
      xanchor: "left", yanchor: "bottom", showarrow: false, font: { size: 10, color: "#718087" },
    }],
    height: height,
    hovermode: opts.hovermode || "x unified",
    dragmode: "zoom",
    paper_bgcolor: "#fff",
    plot_bgcolor: "#fff",
    margin: { l: 72, r: 22, t: 76, b: opts.legend ? 92 : 50 },
    showlegend: !!opts.legend,
    font: { family: cmpFont(), size: 10, color: "#24343d" },
    hoverlabel: { font: { size: 10 }, namelength: 40, bgcolor: "#fff", bordercolor: "#aab5b9" },
    xaxis: opts.xaxisFull || xaxis,
    yaxis: {
      title: { text: (opts.yPrefix || "") + unit, font: { size: 11, color: "#44565f" } },
      gridcolor: "#e8ecee", zeroline: !!opts.zeroline, tickfont: { size: 10 }, automargin: true,
    },
  };
  if (opts.zeroline) { layout.yaxis.zerolinecolor = "#7d8c93"; layout.yaxis.zerolinewidth = 1.2; }
  if (opts.legend) layout.legend = { orientation: "h", x: 0.5, xanchor: "center", y: -0.2, font: { size: 10 } };
  return layout;
}

function cmpAggNote(agg, partial) {
  if (agg === "raw") return "";
  if (agg === "wy_end") return " \u00b7 value at end of water year (Sep 30)";
  if (agg === "cy_end") return " \u00b7 value at end of calendar year (Dec 31)";
  return " \u00b7 sum of monthly values, " + (partial ? "partial years included" : "complete years only");
}

/* five traces per run: max, min (fill to max), P90, P10 (fill to P90), median */
function cmpRunTraces(stats, name, color, unit) {
  const common = { type: "scatter", mode: "lines", x: stats.dates, legendgroup: name, showlegend: false, hoverinfo: "skip" };
  const edge = { width: 0.8, color: cmpRgba(color, 0.55), dash: "dot" };
  return [
    Object.assign({}, common, { name: name + " max", y: stats.max, line: { width: 0, color: color } }),
    Object.assign({}, common, { name: name + " min", y: stats.min, line: { width: 0, color: color },
      fill: "tonexty", fillcolor: cmpRgba(color, 0.12) }),
    Object.assign({}, common, { name: name + " P90", y: stats.p90, line: edge }),
    Object.assign({}, common, { name: name + " P10", y: stats.p10, line: edge,
      fill: "tonexty", fillcolor: cmpRgba(color, 0.27) }),
    {
      type: "scatter", mode: "lines" + (stats.kind === "category" ? "+markers" : ""), x: stats.dates, y: stats.p50,
      name: name, legendgroup: name, showlegend: true,
      line: { color: color, width: 2.4 }, marker: { size: 6, color: color },
      customdata: stats.dates.map((_, i) => [stats.min[i], stats.p10[i], stats.p90[i], stats.max[i]]),
      hovertemplate: "%{y:.2f} " + unit + " (median)<br>P10\u2013P90: %{customdata[1]:.2f} \u2013 %{customdata[2]:.2f}" +
        "<br>Min\u2013Max: %{customdata[0]:.2f} \u2013 %{customdata[3]:.2f}<extra>" + name + "</extra>",
    },
  ];
}

function cmpMainChart(slot, bs, cs, baseName, cmpName, agg, partial, refs) {
  agg = agg || "raw";
  const unit = bs.unit || cs.unit || "ft";
  const data = cmpRunTraces(bs, baseName, COMPARE_BASELINE_COLOR, unit)
    .concat(cmpRunTraces(cs, cmpName, COMPARE_RUN_COLOR, unit));
  const title = slot + (agg !== "raw" ? " \u00b7 " + cmpAggLabel(agg) : "");
  const sub = "Ensemble min\u2013max (light band), P10\u2013P90 (dark band), median (line)" + cmpAggNote(agg, partial);
  const layout = cmpBaseLayout(title, sub, unit, COMPARE_MAIN_HEIGHT,
    { legend: true, category: agg === "raw" ? null : cmpCategoryOrder(bs.dates, cs.dates) });
  cmpApplyRefs(layout, refs, agg === "raw" ? "date" : "period", agg);
  return { data: data, layout: layout };
}

/* Delta = Comparison - Baseline at each shared period.
 *   line  = change in the ensemble MEDIAN
 *   band  = between the change in P10 and the change in P90 (how each edge of the
 *           central 80% range moved). It is NOT the P10-P90 of per-trace differences. */
function cmpDeltaChart(slot, bs, cs, rows, agg, refs) {
  agg = agg || "raw";
  const unit = bs.unit || cs.unit || "ft";
  const d = cmpDelta(bs, cs, rows);
  const edge = { width: 0.8, color: cmpRgba(COMPARE_DELTA_COLOR, 0.5), dash: "dot" };
  const data = [
    { type: "scatter", mode: "lines", x: d.dates, y: d.p90, line: edge, hoverinfo: "skip", showlegend: false, name: "\u0394 P90" },
    { type: "scatter", mode: "lines", x: d.dates, y: d.p10, line: edge, hoverinfo: "skip", showlegend: false, name: "\u0394 P10",
      fill: "tonexty", fillcolor: cmpRgba(COMPARE_DELTA_COLOR, 0.14) },
    {
      type: "scatter", mode: "lines" + (agg === "raw" ? "" : "+markers"), x: d.dates, y: d.p50, name: "\u0394 median", showlegend: false,
      line: { color: COMPARE_DELTA_COLOR, width: 2.2 }, marker: { size: 6, color: COMPARE_DELTA_COLOR },
      customdata: d.dates.map((_, i) => [d.p10[i], d.p90[i], d.min[i], d.max[i]]),
      hovertemplate: "%{y:+.2f} " + unit + " (median)<br>\u0394P10 %{customdata[0]:+.2f}, \u0394P90 %{customdata[1]:+.2f}" +
        "<br>\u0394Min %{customdata[2]:+.2f}, \u0394Max %{customdata[3]:+.2f}<extra>\u0394</extra>",
    },
  ];
  const sub = "Comparison \u2212 Baseline \u00b7 line = \u0394 median \u00b7 band = shift of P10 to shift of P90 \u00b7 " +
    d.dates[0] + " \u2192 " + d.dates[d.dates.length - 1];
  const layout = cmpBaseLayout("\u0394 " + slot + (agg !== "raw" ? " \u00b7 " + cmpAggLabel(agg) : ""), sub, unit,
    COMPARE_DELTA_HEIGHT, { zeroline: true, yPrefix: "\u0394 ", category: agg === "raw" ? null : d.dates });
  cmpApplyRefs(layout, refs, agg === "raw" ? "date" : "period", agg);
  return { data: data, layout: layout };
}

/* expandable explanation shown under every delta chart */
function cmpDeltaHelpHTML() {
  return '<details class="cmp-howto"><summary>How to read this</summary><div class="cmp-howto-body">' +
    "<p><b>\u0394 = Comparison \u2212 Baseline</b>, calculated from each run\u2019s ensemble statistics at every shared date or period.</p>" +
    "<ul>" +
    "<li><b>Dark line</b> \u2014 change in the ensemble <i>median</i>.</li>" +
    "<li><b>Shaded band</b> \u2014 runs from the change in the 10th percentile (\u0394P10) to the change in the 90th percentile (\u0394P90). " +
    "It shows how the lower and upper edges of each run\u2019s central 80% range moved. It is <i>not</i> the P10\u2013P90 of per-trace differences.</li>" +
    "<li><b>Whole band above or below zero</b> \u2014 the entire central range shifted up or down.</li>" +
    "<li><b>Band straddling zero</b> (\u0394P10 negative, \u0394P90 positive) \u2014 the spread widened. If \u0394P90 falls below \u0394P10, the spread narrowed.</li>" +
    "<li><b>Median line outside the band</b> is normal: the three curves are changes in three different statistics.</li>" +
    "<li><b>Table</b> \u2014 the \u0394 columns are Comparison \u2212 Baseline for the median, P10, P90, min and max at each listed date or period.</li>" +
    "</ul></div></details>";
}

function cmpTableHTML(tbl, unit, agg) {
  if (!tbl.length) return '<div class="cmp-note">No shared periods to tabulate.</div>';
  const raw = !agg || agg === "raw";
  let h = '<div class="cmp-table-title">' + (raw ? "Key dates" : cmpAggLabel(agg)) + " \u00b7 median and change (" + cmpEsc(unit) + ")</div>" +
    '<table class="cmp-table"><thead><tr><th>' + (raw ? "Date" : "Period") + "</th><th>Baseline median</th><th>Comparison median</th>" +
    "<th>\u0394 Median</th><th>\u0394 P10</th><th>\u0394 P90</th><th>\u0394 Min</th><th>\u0394 Max</th></tr></thead><tbody>";
  for (const r of tbl) {
    h += "<tr><td>" + (raw ? cmpFmtDate(r.date) : cmpEsc(r.date)) + "</td><td>" + cmpFmt(r.base) + "</td><td>" + cmpFmt(r.cmp) + "</td>" +
      "<td><b>" + cmpFmtDelta(r.dMed) + "</b></td><td>" + cmpFmtDelta(r.dP10) + "</td><td>" + cmpFmtDelta(r.dP90) +
      "</td><td>" + cmpFmtDelta(r.dMin) + "</td><td>" + cmpFmtDelta(r.dMax) + "</td></tr>";
  }
  return h + "</tbody></table>";
}

/* box plot: per-period distribution of the ensemble, one box per run side by side */
function cmpBoxChart(slot, bb, cb, baseName, cmpName, agg, partial, refs) {
  const u = cmpUnionKeys(bb, cb);
  const lab = new Map([...bb.labels, ...cb.labels]);
  const mk = (b, name, color) => {
    const x = [], y = [];
    for (const k of u.keys) {
      for (const m of b.perTrace.values()) if (m.has(k)) { x.push(lab.get(k)); y.push(m.get(k)); }
    }
    return { type: "box", name: name, x: x, y: y, boxpoints: false, offsetgroup: name,
      marker: { color: color }, line: { color: color, width: 1 }, fillcolor: cmpRgba(color, 0.22) };
  };
  const unit = bb.unit || cb.unit || "ft";
  const data = [mk(bb, baseName, COMPARE_BASELINE_COLOR), mk(cb, cmpName, COMPARE_RUN_COLOR)];
  const title = slot + (agg !== "raw" ? " \u00b7 " + cmpAggLabel(agg) : "");
  const layout = cmpBaseLayout(title, "Distribution across ensemble traces per period (box = P25\u2013P75, whiskers = min\u2013max)" +
    cmpAggNote(agg, partial), unit, COMPARE_MAIN_HEIGHT, { legend: true, category: u.labels, hovermode: "closest" });
  layout.boxmode = "group";
  cmpApplyRefs(layout, refs, agg === "raw" ? "monthcat" : "period", agg);
  return { data: data, layout: layout };
}

/* bar plot: one bar pair (baseline | comparison) per ensemble trace for the chosen year */
function cmpBarChart(slot, base, cmp, bv, cv, baseName, cmpName, agg, year, unit, refs) {
  const tns = [...new Set([...bv.keys(), ...cv.keys()])].sort((a, b) => a - b);
  const label = tn => base.ensemble.has(tn) ? cmpTraceLabel(base, tn) : cmpTraceLabel(cmp, tn);
  const x = tns.map(label);
  const mk = (vals, name, color) => ({
    type: "bar", name: name, x: x, y: tns.map(tn => (vals.has(tn) ? vals.get(tn) : null)),
    marker: { color: cmpRgba(color, 0.85) }, customdata: tns,
    hovertemplate: "%{x} (Trace %{customdata})<br>%{y:.2f} " + unit + "<extra>" + name + "</extra>",
  });
  const data = [mk(bv, baseName, COMPARE_BASELINE_COLOR), mk(cv, cmpName, COMPARE_RUN_COLOR)];
  const yl = cmpYearLabel(agg, year);
  const layout = cmpBaseLayout(slot + " \u00b7 " + yl,
    "One bar pair per ensemble trace" + (agg === "raw" ? " \u00b7 value at end of calendar year " + year : " \u00b7 " + cmpAggLabel(agg)),
    unit, COMPARE_MAIN_HEIGHT, { legend: true, category: x, hovermode: "closest" });
  layout.barmode = "group";
  layout.xaxis.tickangle = -90;
  layout.xaxis.title = { text: "Trace (hydrologic year)", font: { size: 11, color: "#44565f" } };
  cmpApplyRefs(layout, refs, "trace", agg);
  return { data: data, layout: layout };
}

/* scatter: X slot vs Y slot, one point per ensemble trace, coloured by run.
 * xMode / yMode: wy_sum | cy_sum | wy_end | cy_end (chosen per axis).
 * Reference lines: axis y = horizontal (Y value), axis x = vertical (X value). */
function cmpScatterChart(xSlot, ySlot, base, cmp, bx, by, cx, cy, baseName, cmpName, xMode, yMode, year, xUnit, yUnit, refs) {
  const pts = (xv, yv, run) => {
    const tns = [...xv.keys()].filter(tn => yv.has(tn)).sort((a, b) => a - b);
    return { tns: tns, x: tns.map(t => xv.get(t)), y: tns.map(t => yv.get(t)), label: tns.map(t => cmpTraceLabel(run, t)) };
  };
  const B = pts(bx, by, base), C = pts(cx, cy, cmp);
  const mk = (P, name, color) => ({
    type: "scatter", mode: "markers", name: name, x: P.x, y: P.y,
    marker: { size: 9, color: cmpRgba(color, 0.85), line: { color: "#fff", width: 0.8 } },
    customdata: P.tns.map((tn, i) => [P.label[i], tn]),
    hovertemplate: "%{customdata[0]} (Trace %{customdata[1]})<br>X: %{x:.2f} " + xUnit + "<br>Y: %{y:.2f} " + yUnit + "<extra>" + name + "</extra>",
  });
  const data = [mk(B, baseName, COMPARE_BASELINE_COLOR), mk(C, cmpName, COMPARE_RUN_COLOR)];
  const xDesc = cmpModeDesc(xMode, year), yDesc = cmpModeDesc(yMode, year);
  const layout = cmpBaseLayout(ySlot + " vs " + xSlot,
    "Each point is one ensemble trace \u00b7 X: " + xDesc + " \u00b7 Y: " + yDesc,
    yUnit, COMPARE_MAIN_HEIGHT, { legend: true, hovermode: "closest",
      xaxisFull: { type: "linear", title: { text: xSlot + " \u2014 " + xDesc + (xUnit ? " (" + xUnit + ")" : ""), font: { size: 11, color: "#44565f" } },
        gridcolor: "#e8ecee", zeroline: false, automargin: true, tickfont: { size: 10 } } });
  layout.yaxis.title.text = ySlot + " \u2014 " + yDesc + (yUnit ? " (" + yUnit + ")" : "");
  cmpApplyRefs(layout, refs, "linear", "");
  return { data: data, layout: layout, n: [B.tns.length, C.tns.length] };
}

/* ------------------------------ styles ------------------------------ */
const CMP_PICKER_CSS = `
/* top row: [Baseline card][Comparison card] + [Add / Remove Plots card] */
.cmp-top-row { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 12px; }
.cmp-top-row > #compareSummary { flex: 1 1 520px; min-width: 0; }

/* "Add / Remove Plots" card: styled like the run cards but tinted + teal outline so it reads as the action card */
.cmp-slot-picker { position: relative; flex: 0 0 auto; }
.cmp-slot-picker > summary {
  list-style: none; cursor: pointer; user-select: none; box-sizing: border-box; min-width: 300px;
  display: flex; align-items: center; gap: 12px; padding: 9px 14px;
  background: #f1f9f9; border: 1.6px solid var(--accent); border-radius: 10px;
  box-shadow: 0 2px 8px rgba(22, 124, 128, .12); transition: background .15s, box-shadow .15s;
}
.cmp-slot-picker > summary::-webkit-details-marker { display: none; }
.cmp-slot-picker > summary:hover, .cmp-slot-picker[open] > summary { background: #e6f3f3; box-shadow: 0 4px 14px rgba(22, 124, 128, .22); }
.cmp-plots-ico {
  flex: 0 0 auto; width: 24px; height: 24px; border-radius: 6px; background: var(--accent); color: #fff;
  font-size: 18px; font-weight: 700; line-height: 23px; text-align: center;
}
.cmp-plots-txt { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; line-height: 1.3; }
.cmp-plots-txt b { font-size: 13px; color: var(--ink); }
.cmp-plots-txt small { font-size: 11px; color: var(--ink-faint); }
.cmp-plots-caret { flex: 0 0 auto; color: var(--accent); font-size: 14px; transition: transform .15s; }
.cmp-slot-picker[open] .cmp-plots-caret { transform: rotate(180deg); }
.cmp-slot-pop {
  position: absolute; z-index: 40; top: calc(100% + 6px); right: 0; left: auto; width: 400px; max-width: 92vw;
  background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
  box-shadow: 0 12px 32px rgba(28, 56, 70, .18); padding: 10px;
}
.cmp-slot-top { display: flex; gap: 8px; margin-bottom: 8px; }
.cmp-slot-top select, .cmp-slot-top input {
  font-family: inherit; font-size: 12px; color: var(--ink); border: 1px solid var(--line);
  border-radius: 5px; padding: 4px 8px; background: #fff; min-width: 0;
}
.cmp-slot-top select { flex: 1 1 55%; }
.cmp-slot-top input { flex: 1 1 45%; outline: none; }
.cmp-slot-top input:focus { border-color: var(--accent); }
.cmp-slot-actions { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.cmp-slot-actions .cmp-note { flex: 1 1 100%; margin: 0; }
.cmp-slot-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 8px; }
.cmp-slot-chip {
  display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--accent);
  background: #e6f3f3; border: 1px solid #b9dcdc; border-radius: 999px; padding: 1px 4px 1px 9px;
}
.cmp-slot-chip button { border: 0; background: none; color: var(--accent); cursor: pointer; font-size: 13px; line-height: 1; padding: 0 4px; }
.cmp-slot-list { max-height: 320px; overflow: auto; border-top: 1px solid var(--line-soft); padding-top: 4px; }
.cmp-slot-gh {
  display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; cursor: pointer;
  font-family: inherit; font-size: 12px; font-weight: 700; color: var(--ink-soft);
  background: none; border: 0; border-bottom: 1px solid var(--line-soft); padding: 6px 4px;
}
.cmp-slot-gh:hover { background: #f4fafb; color: var(--accent); }
.cmp-slot-gh .cmp-caret { width: 10px; color: var(--ink-faint); font-size: 10px; }
.cmp-slot-gh .cmp-slot-cnt { margin-left: auto; font-weight: 500; font-size: 10.5px; color: var(--ink-faint); }
.cmp-slot-gh .cmp-slot-cnt b { color: var(--accent); font-weight: 700; }
.cmp-slot-gb { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 8px; padding: 4px 4px 8px 16px; }
.cmp-slot-pop label.cmp-slot-item {
  display: flex; align-items: center; gap: 6px; padding: 2px 4px; font-size: 11.5px;
  color: var(--ink-soft); cursor: pointer; border-radius: 4px; min-width: 0; overflow-wrap: anywhere;
}
.cmp-slot-item:hover { background: #f4fafb; }
.cmp-slot-item.missing { color: var(--warn); }
.cmp-grid.one { grid-template-columns: 1fr; }

/* collapsible settings cards (slot cards and scatter panels) */
details.cmp-card-ctl, details.cmp-sc-ctl {
  display: block; padding: 8px 12px; background: #fff; border: 1px solid var(--line); border-radius: 12px;
}
details.cmp-card-ctl > summary, details.cmp-sc-ctl > summary {
  cursor: pointer; font-size: 12.5px; color: var(--ink); user-select: none; line-height: 1.5;
}
details.cmp-card-ctl > summary:hover, details.cmp-sc-ctl > summary:hover { color: var(--accent); }
.cmp-sum { font-size: 11.5px; font-weight: 400; color: var(--ink-faint); }
.cmp-ctl-body { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; margin-top: 8px; }
.cmp-ctl-body label { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--ink-soft); }
.cmp-ctl-body select {
  font-family: inherit; font-size: 11.5px; color: var(--ink); border: 1px solid var(--line);
  border-radius: 5px; padding: 3px 6px; background: #fff; max-width: 230px;
}
.cmp-sc-ctl .cmp-axis { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; flex: 1 1 100%; }
.cmp-sc-ctl .cmp-axis > b { width: 14px; color: var(--accent); font-size: 12.5px; }
.cmp-lbl { font-size: 11.5px; color: var(--ink-soft); }
.cmp-sc-head { display: flex; align-items: center; gap: 12px; margin: 18px 0 10px; }
.cmp-sc-head h3 { margin: 0; font-size: 14px; color: var(--ink); }
.cmp-sc-head .cmp-note { margin: 0; }
.cmp-sc-ctl .cmp-x { margin-left: auto; }

/* object -> slot chooser (scatter X / Y) */
details.cmp-chooser { position: relative; display: inline-block; }
details.cmp-chooser > summary {
  list-style: none; cursor: pointer; font-size: 11.5px; color: var(--ink); background: #fff; user-select: none;
  border: 1px solid var(--line); border-radius: 5px; padding: 3px 22px 3px 8px; max-width: 300px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; position: relative;
}
details.cmp-chooser > summary::-webkit-details-marker { display: none; }
details.cmp-chooser > summary::after { content: "\\25BE"; position: absolute; right: 7px; color: var(--ink-faint); }
details.cmp-chooser[open] > summary, details.cmp-chooser > summary:hover { border-color: var(--accent); }
details.cmp-chooser.missing > summary { color: var(--warn); }
.cmp-chooser-pop {
  position: absolute; z-index: 50; top: calc(100% + 4px); left: 0; width: 340px; max-width: 90vw;
  background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
  box-shadow: 0 12px 32px rgba(28, 56, 70, .18); padding: 8px;
}
.cmp-chooser-search {
  width: 100%; font-family: inherit; font-size: 12px; color: var(--ink); border: 1px solid var(--line);
  border-radius: 5px; padding: 4px 8px; margin-bottom: 6px; outline: none;
}
.cmp-chooser-search:focus { border-color: var(--accent); }
.cmp-chooser-list { max-height: 300px; overflow: auto; }
.cmp-chooser-items { padding: 2px 0 6px 18px; }
.cmp-chooser-item {
  display: block; width: 100%; text-align: left; font-family: inherit; font-size: 11.5px; color: var(--ink-soft);
  background: none; border: 0; border-radius: 4px; padding: 3px 6px; cursor: pointer; overflow-wrap: anywhere;
}
.cmp-chooser-item:hover { background: #f4fafb; color: var(--accent); }
.cmp-chooser-item.sel { background: #e6f3f3; color: var(--accent); font-weight: 700; }

/* reference-line editor */
details.cmp-refs { flex: 1 1 100%; }
details.cmp-refs > summary { cursor: pointer; font-size: 11.5px; font-weight: 600; color: var(--ink-soft); user-select: none; }
details.cmp-refs > summary:hover, details.cmp-refs[open] > summary { color: var(--accent); }
.cmp-refs .cmp-ref-row { display: flex; flex-direction: column; align-items: stretch; gap: 3px; margin-top: 6px; font-size: 11.5px; color: var(--ink-soft); }
.cmp-refs textarea {
  width: 100%; min-height: 54px; resize: vertical; font-family: ui-monospace, Consolas, monospace; font-size: 11px;
  color: var(--ink); border: 1px solid var(--line); border-radius: 6px; padding: 5px 7px; background: #fff;
}
.cmp-refs textarea:focus { border-color: var(--accent); outline: none; }
.cmp-refs .cmp-note { margin: 4px 0 0; font-size: 10.5px; }

/* delta card: hide button + "how to read" note */
.cmp-delta-bar { display: flex; justify-content: flex-end; padding: 2px 6px 0; }
.cmp-link { border: 0; background: none; color: var(--ink-faint); font-family: inherit; font-size: 11px; cursor: pointer; padding: 2px 4px; }
.cmp-link:hover { color: var(--error); }
details.cmp-howto { margin: 2px 10px 8px; border-top: 1px solid var(--line-soft); padding-top: 6px; }
details.cmp-howto > summary { cursor: pointer; font-size: 11.5px; font-weight: 600; color: var(--ink-soft); user-select: none; }
details.cmp-howto > summary:hover, details.cmp-howto[open] > summary { color: var(--accent); }
.cmp-howto-body { font-size: 11.5px; line-height: 1.5; color: var(--ink-soft); padding-top: 4px; }
.cmp-howto-body p { margin: 4px 0; }
.cmp-howto-body ul { margin: 4px 0 2px; padding-left: 18px; }
.cmp-howto-body li { margin: 3px 0; }
`;

function injectCompareStyles() {
  if (document.getElementById("cmpPickerStyle")) return;
  const st = document.createElement("style");
  st.id = "cmpPickerStyle";
  st.textContent = CMP_PICKER_CSS;
  document.head.appendChild(st);
}

/* ------------------------------ slots picker ("Add / Remove Plots" card) ------------------------------ */
/* true when the click happened inside `node`, judged by the event path captured at
 * dispatch time — re-rendering the clicked button (detaching it) no longer counts as "outside" */
function cmpClickInside(e, node) {
  if (e.composedPath) { const p = e.composedPath(); if (p && p.length) return p.indexOf(node) >= 0; }
  return node.contains(e.target);
}

function buildSlotPicker() {
  if (document.getElementById("cmpSlotPicker")) return;
  const sumEl = document.getElementById("compareSummary");
  const controls = document.querySelector("#compareSection .compare-controls");
  if (!(sumEl && sumEl.parentNode) && !controls) return;
  const wrap = document.createElement("details");
  wrap.id = "cmpSlotPicker";
  wrap.className = "cmp-slot-picker";
  wrap.innerHTML =
    '<summary id="cmpSlotSummary" title="Choose which slots are plotted">' +
      '<span class="cmp-plots-ico">+</span>' +
      '<span class="cmp-plots-txt"><b>Add / Remove Plots</b><small id="cmpSlotCount">Click to choose slots</small></span>' +
      '<span class="cmp-plots-caret">\u25BE</span>' +
    "</summary>" +
    '<div class="cmp-slot-pop">' +
      '<div class="cmp-slot-top">' +
        '<select id="cmpSetSel" title="Named slot sets"></select>' +
        '<input type="search" id="cmpSlotSearch" placeholder="Search slots\u2026" aria-label="Search slots">' +
      "</div>" +
      '<div class="cmp-slot-actions">' +
        '<button type="button" class="cmp-btn" id="cmpSlotDefault">Reset to default</button>' +
        '<button type="button" class="cmp-btn" id="cmpSlotClear">Clear all</button>' +
        '<button type="button" class="cmp-btn" id="cmpSlotCollapse">Collapse all</button>' +
        '<span class="cmp-note" id="cmpSlotNote"></span>' +
      "</div>" +
      '<div class="cmp-slot-chips" id="cmpSlotChips"></div>' +
      '<div class="cmp-slot-list" id="cmpSlotList"></div>' +
    "</div>";
  if (sumEl && sumEl.parentNode) {
    // the card lives beside the Baseline / Comparison cards and is never re-rendered with them
    let row = document.getElementById("cmpTopRow");
    if (!row) {
      row = document.createElement("div");
      row.id = "cmpTopRow";
      row.className = "cmp-top-row";
      sumEl.parentNode.insertBefore(row, sumEl);
      row.appendChild(sumEl);
    }
    row.appendChild(wrap);
  } else {
    controls.appendChild(wrap);
  }

  const el = id => document.getElementById(id);
  el("cmpSetSel").innerHTML = '<option value="">Slot set\u2026</option>' +
    COMPARE_SLOT_SETS.map(s => '<option value="' + cmpEsc(s.id) + '">' + cmpEsc(s.name) + "</option>").join("");

  el("cmpSetSel").addEventListener("change", () => {
    const res = cmpApplySet(el("cmpSetSel").value, compareAvailable);
    if (!res) return;
    setCompareSlots(res.slots);
    el("cmpSlotNote").textContent = res.skipped
      ? res.skipped + " slot" + (res.skipped > 1 ? "s" : "") + " in this set are not in both runs and were skipped."
      : "";
  });
  el("cmpSlotSearch").addEventListener("input", renderSlotList);
  el("cmpSlotDefault").addEventListener("click", () => setCompareSlots(COMPARE_DEFAULT_SLOTS.slice()));
  el("cmpSlotClear").addEventListener("click", () => setCompareSlots([]));
  el("cmpSlotCollapse").addEventListener("click", () => { cmpExpanded.clear(); renderSlotList(); });
  el("cmpSlotList").addEventListener("change", e => {
    const slot = e.target && e.target.getAttribute && e.target.getAttribute("data-slot");
    if (!slot) return;
    const next = compareSlots.slice();
    const at = next.indexOf(slot);
    if (e.target.checked && at < 0) {
      if (next.length >= COMPARE_MAX_SLOTS) {
        e.target.checked = false;
        el("cmpSlotNote").textContent = "At most " + COMPARE_MAX_SLOTS + " slots at a time.";
        return;
      }
      next.push(slot);
    } else if (!e.target.checked && at >= 0) next.splice(at, 1);
    setCompareSlots(next);
  });
  el("cmpSlotList").addEventListener("click", e => {
    const gh = e.target.closest && e.target.closest("[data-group]");
    if (!gh) return;
    const g = gh.getAttribute("data-group");
    if (cmpExpanded.has(g)) cmpExpanded.delete(g); else cmpExpanded.add(g);
    renderSlotList();
  });
  el("cmpSlotChips").addEventListener("click", e => {
    const rm = e.target.closest && e.target.closest("[data-remove]");
    if (rm) setCompareSlots(compareSlots.filter(s => s !== rm.getAttribute("data-remove")));
  });
  // close on outside click / Esc (path-based, so expanding an object never closes the menu)
  document.addEventListener("click", e => { if (wrap.open && !cmpClickInside(e, wrap)) wrap.open = false; });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && wrap.open) wrap.open = false; });
  updateSlotPicker();
}

function setCompareSlots(slots) {
  compareSlots = cmpSanitizeSlots(slots);
  saveCompareSlots();
  updateSlotPicker();
  scheduleCompareRender();
}

function updateSlotPicker() {
  const count = document.getElementById("cmpSlotCount");
  if (!count) return;
  const n = compareSlots.length;
  count.textContent = n ? n + (n === 1 ? " slot" : " slots") + " selected \u00b7 click to change" : "No slots selected \u00b7 click to add";
  const sel = document.getElementById("cmpSetSel");
  if (sel) sel.value = cmpMatchSet(compareSlots);
  renderSlotList();
}

/* objects (Powell, Mead, ...) start collapsed; click an object to reveal its slots */
function renderSlotList() {
  const list = document.getElementById("cmpSlotList");
  if (!list) return;
  const chipsEl = document.getElementById("cmpSlotChips");
  if (chipsEl) {
    chipsEl.innerHTML = compareSlots.map(s =>
      '<span class="cmp-slot-chip">' + cmpEsc(s) + '<button type="button" data-remove="' + cmpEsc(s) + '" title="Remove">&times;</button></span>').join("");
  }
  const searchEl = document.getElementById("cmpSlotSearch");
  const q = ((searchEl && searchEl.value) || "").trim().toLowerCase();
  const chosen = new Set(compareSlots);
  const avail = new Set(compareAvailable);
  const all = [...new Set(compareAvailable.concat(compareSlots))].sort();
  if (!all.length) {
    list.innerHTML = '<div class="cmp-note">Slots appear here once a comparison has loaded.</div>';
    return;
  }
  const groups = new Map();
  for (const s of all) {
    const dot = s.indexOf(".");
    const g = dot > 0 ? s.slice(0, dot) : "Other";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  let html = "", shown = 0;
  for (const [g, slots] of groups) {
    const match = q ? slots.filter(s => s.toLowerCase().includes(q)) : slots;
    if (!match.length) continue;
    shown++;
    const open = q ? true : cmpExpanded.has(g);
    const nsel = slots.filter(s => chosen.has(s)).length;
    html += '<button type="button" class="cmp-slot-gh" data-group="' + cmpEsc(g) + '" aria-expanded="' + open + '">' +
      '<span class="cmp-caret">' + (open ? "\u25BE" : "\u25B8") + "</span>" + cmpEsc(g) +
      '<span class="cmp-slot-cnt">' + (nsel ? "<b>" + nsel + " selected</b> \u00b7 " : "") + slots.length + " slots</span></button>";
    if (open) {
      html += '<div class="cmp-slot-gb">';
      for (const s of match) {
        const missing = compareAvailable.length && !avail.has(s);
        html += '<label class="cmp-slot-item' + (missing ? " missing" : "") + '" title="' + cmpEsc(s) + '"><input type="checkbox" data-slot="' + cmpEsc(s) + '"' +
          (chosen.has(s) ? " checked" : "") + "> " + cmpEsc(s.indexOf(".") > 0 ? s.slice(s.indexOf(".") + 1) : s) +
          (missing ? " (not in both runs)" : "") + "</label>";
      }
      html += "</div>";
    }
  }
  list.innerHTML = shown ? html : '<div class="cmp-note">No slots match \u201c' + cmpEsc(q) + "\u201d.</div>";
}

function scheduleCompareRender() {
  clearTimeout(compareRenderTimer);
  compareRenderTimer = setTimeout(() => {
    const sec = document.getElementById("compareSection");
    if (sec && sec.style.display !== "none") renderCompare();
  }, 350);
}

/* ------------------------------ view handling ------------------------------ */
function showCompareView() {
  ["dashboardSection", "plotGrid", "chartToolbar", "tablePresetBar", "presetBar",
   "dataTableSection", "dropZone", "runDateBadge", "compareBtn"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  });
  if (typeof hideResCardsPanel === "function") hideResCardsPanel();
  if (typeof setStatus === "function") setStatus("");
  document.getElementById("compareSection").style.display = "block";
  const top = document.getElementById("topHistBtn");
  if (top) top.style.display = "inline-flex";
}

function cmpPurgeIn(root) {
  if (typeof Plotly === "undefined" || !root) return;
  root.querySelectorAll(".js-plotly-plot").forEach(el => { try { Plotly.purge(el); } catch (e) {} });
}

function purgeComparePlots() { cmpPurgeIn(document.getElementById("compareBody")); }

function hideCompareView() {
  const sec = document.getElementById("compareSection");
  if (!sec || sec.style.display === "none") return;
  sec.style.display = "none";
  clearTimeout(compareRenderTimer);
  purgeComparePlots();
  const body = document.getElementById("compareBody");
  if (body) body.innerHTML = "";
  compareCtx = null;
  compareToken++;                                    // cancel any in-flight render
  setCompareUrl(false);
}

function setCompareUrl(on) {
  try {
    const u = new URL(location.href);
    if (on) {
      u.searchParams.set("compare", compareState.baseKey + "," + compareState.cmpKey);
      u.searchParams.delete("run");
      if (cmpSameList(compareSlots, COMPARE_DEFAULT_SLOTS)) u.searchParams.delete("slots");
      else u.searchParams.set("slots", compareSlots.join("|"));
    } else { u.searchParams.delete("compare"); u.searchParams.delete("slots"); }
    history.replaceState(null, "", u.toString());
  } catch (err) { /* e.g. file:// — URL sync is optional */ }
}

function compareOptionsHTML(selected) {
  return sortedRuns().slice().reverse().map(m =>
    '<option value="' + cmpEsc(m._key) + '"' + (m._key === selected ? " selected" : "") + ">" + cmpEsc(runLabel(m, true)) + "</option>").join("");
}

function syncCompareSelects() {
  document.getElementById("cmpBaseSel").innerHTML = compareOptionsHTML(compareState.baseKey);
  document.getElementById("cmpRunSel").innerHTML = compareOptionsHTML(compareState.cmpKey);
}

/* --------------------------- per-slot cards & scatter --------------------------- */
function cmpPlotlyCfg() {
  return typeof PLOTLY_CONFIG !== "undefined" ? PLOTLY_CONFIG : { responsive: true, displaylogo: false };
}

function cmpSelectHTML(field, options, value) {
  return '<select data-f="' + field + '">' + options.map(o =>
    '<option value="' + cmpEsc(o[0]) + '"' + (String(o[0]) === String(value) ? " selected" : "") + ">" + cmpEsc(o[1]) + "</option>").join("") + "</select>";
}

function cmpYearOptions(agg, years) { return years.map(y => [String(y), cmpYearLabel(agg, y)]); }

function cmpWarn(msg) { return '<div class="plot-card"><div class="plot-slot-warning">' + msg + "</div></div>"; }

/* collapsible reference-line editor: rows = [{field, label, text}] */
function cmpRefsDetailsHTML(rows, open) {
  const n = rows.reduce((s, r) => s + cmpRefsFromText(r.text).length, 0);
  return '<details class="cmp-refs" data-open-key="refsOpen"' + (open ? " open" : "") + "><summary>Reference lines" + (n ? " (" + n + ")" : "") + "</summary>" +
    rows.map(r => '<div class="cmp-ref-row"><span>' + cmpEsc(r.label) + '</span><textarea data-f="' + r.field +
      '" rows="3" spellcheck="false" placeholder="' + cmpEsc(COMPARE_REF_HINT) + '">' + cmpEsc(r.text || "") + "</textarea></div>").join("") +
    '<div class="cmp-note">One per line, e.g. <code>3525 | Min power pool | #c0392b | dash | 1.25</code> (horizontal) or ' +
    "<code>2027-06-30 | Jun 30 | #334957 | dot | 1.25 | x</code> (vertical). Applied when you click away.</div></details>";
}

function cmpSlotControlsHTML(i, slot, cfg, years, aggOpts) {
  const sums = cmpIsSumMode(cfg.agg);
  const viewLbl = (COMPARE_VIEWS.find(v => v[0] === cfg.view) || [0, cfg.view])[1];
  const refRows = [{ field: "refs", label: cfg.view === "bands" ? "Main chart (horizontal lines in slot units)" : "This chart", text: cfg.refs }];
  if (cfg.view === "bands") refRows.push({ field: "refsDelta", label: "Delta chart (horizontal lines in \u0394 units)", text: cfg.refsDelta });
  return '<details class="cmp-card-ctl" data-slot-i="' + i + '" data-open-key="ctlOpen"' + (cfg.ctlOpen !== false ? " open" : "") + ">" +
    "<summary><b>" + cmpEsc(slot) + '</b> <span class="cmp-sum">\u00b7 ' + cmpEsc(viewLbl) + " \u00b7 " + cmpEsc(cmpAggLabel(cfg.agg)) + "</span></summary>" +
    '<div class="cmp-ctl-body">' +
    "<label>View " + cmpSelectHTML("view", COMPARE_VIEWS, cfg.view) + "</label>" +
    "<label>Values " + cmpSelectHTML("agg", aggOpts, cfg.agg) + "</label>" +
    (cfg.view === "bar" ? "<label>Year " + (years.length ? cmpSelectHTML("year", cmpYearOptions(cfg.agg, years), cfg.year) : "<i>none</i>") + "</label>" : "") +
    (sums ? '<label><input type="checkbox" data-f="partial"' + (cfg.partial ? " checked" : "") + "> partial years</label>" : "") +
    (cfg.view === "bands" ? '<label><input type="checkbox" data-f="showDelta"' + (cfg.showDelta !== false ? " checked" : "") + "> delta chart + table</label>" : "") +
    cmpRefsDetailsHTML(refRows, cfg.refsOpen) + "</div></details>";
}

function renderSlotColumn(i) {
  const ctx = compareCtx, col = document.getElementById("cmp-col-" + i);
  if (!ctx || !col) return;
  const slot = compareSlots[i], cfg = cmpSlotCfg(slot);
  if (!COMPARE_VIEWS.some(v => v[0] === cfg.view)) cfg.view = "bands";
  cmpPurgeIn(col);
  const { base, cmp, baseName, cmpName } = ctx;
  // totals only for flow-like slots; levels/storage get end-of-year values instead
  const aggOpts = cmpAggOptionsForSlot(slot, cmpSlotUnit(base, slot) || cmpSlotUnit(cmp, slot));
  if (!aggOpts.some(o => o[0] === cfg.agg)) { cfg.agg = "raw"; cfg.year = ""; }
  const partial = !!cfg.partial && cmpIsSumMode(cfg.agg);

  let years = [];
  if (cfg.view === "bar") {
    years = cmpYearsFor([base, cmp], [slot], cfg.agg, partial);
    if (years.indexOf(parseInt(cfg.year, 10)) < 0) cfg.year = years.length ? String(years[0]) : "";
  }
  let html = cmpSlotControlsHTML(i, slot, cfg, years, aggOpts);
  let job = null;

  const bb = getCompareBuckets(base, slot, cfg.agg, partial), cb = getCompareBuckets(cmp, slot, cfg.agg, partial);
  const lacking = [(!bb || !bb.keys.length) ? baseName : null, (!cb || !cb.keys.length) ? cmpName : null].filter(Boolean).map(cmpEsc);
  if (lacking.length) {
    const what = cfg.agg === "raw" ? "ensemble data"
      : cmpIsSumMode(cfg.agg) ? "complete " + (cfg.agg === "wy_sum" ? "water" : "calendar") + " years (tick \u201cpartial years\u201d to include partial ones)"
      : "end-of-" + (cfg.agg === "wy_end" ? "water" : "calendar") + "-year values";
    html += cmpWarn("Slot <b>" + cmpEsc(slot) + "</b> has no " + what + " in " + lacking.join(" and ") + ".");
  } else if (cfg.view === "bands") {
    const bs = getCompareStats(base, slot, cfg.agg, partial), cs = getCompareStats(cmp, slot, cfg.agg, partial);
    const rows = cmpAlign(bs, cs);
    const showDelta = cfg.showDelta !== false;
    html += '<div class="plot-card"><div id="cmp-main-' + i + '"></div></div>';
    if (showDelta) {
      if (rows.length) {
        html += '<div class="plot-card"><div class="cmp-delta-bar"><button type="button" class="cmp-link" data-act="hide-delta" data-i="' + i +
          '" title="Remove the delta chart and table (tick \u201cdelta chart + table\u201d in the settings to bring them back)">\u2715 Hide delta chart &amp; table</button></div>' +
          '<div id="cmp-delta-' + i + '"></div>' + cmpDeltaHelpHTML() + "</div>" +
          '<div class="plot-card cmp-table-card">' + cmpTableHTML(cmpTableRows(bs, cs, rows, cfg.agg), bs.unit || cs.unit || "ft", cfg.agg) + "</div>";
      } else {
        html += cmpWarn("The two runs share no periods for " + cmpEsc(slot) + ", so no delta can be drawn.");
      }
    }
    job = () => {
      const main = cmpMainChart(slot, bs, cs, baseName, cmpName, cfg.agg, partial, cfg.refs);
      Plotly.newPlot("cmp-main-" + i, main.data, main.layout, cmpPlotlyCfg());
      if (showDelta && rows.length) {
        const dl = cmpDeltaChart(slot, bs, cs, rows, cfg.agg, cfg.refsDelta);
        Plotly.newPlot("cmp-delta-" + i, dl.data, dl.layout, cmpPlotlyCfg());
      }
    };
  } else if (cfg.view === "box") {
    html += '<div class="plot-card"><div id="cmp-main-' + i + '"></div></div>';
    job = () => {
      const bx = cmpBoxChart(slot, bb, cb, baseName, cmpName, cfg.agg, partial, cfg.refs);
      Plotly.newPlot("cmp-main-" + i, bx.data, bx.layout, cmpPlotlyCfg());
    };
  } else {  // bar
    if (!years.length) {
      html += cmpWarn("No year is available in both runs for " + cmpEsc(slot) + " with these settings.");
    } else {
      const bv = cmpTraceValues(base, slot, cfg.agg, partial, cfg.year), cv = cmpTraceValues(cmp, slot, cfg.agg, partial, cfg.year);
      html += '<div class="plot-card"><div id="cmp-main-' + i + '"></div></div>';
      job = () => {
        const bar = cmpBarChart(slot, base, cmp, bv, cv, baseName, cmpName, cfg.agg, parseInt(cfg.year, 10), bb.unit || cb.unit || "ft", cfg.refs);
        Plotly.newPlot("cmp-main-" + i, bar.data, bar.layout, cmpPlotlyCfg());
      };
    }
  }
  col.innerHTML = html;
  if (job) job();
}

/* ---- object -> slot chooser for scatter X / Y: objects collapsed, slots on click ---- */
function cmpChooserHTML(field, selected) {
  const missing = selected && compareAvailable.length && compareAvailable.indexOf(selected) < 0;
  return '<details class="cmp-chooser' + (missing ? " missing" : "") + '" data-chooser="' + field + '">' +
    '<summary title="' + cmpEsc(selected || "") + '">' + (selected ? cmpEsc(selected) : "Choose slot\u2026") + "</summary>" +
    '<div class="cmp-chooser-pop"><input type="search" class="cmp-chooser-search" placeholder="Search slots\u2026" aria-label="Search slots">' +
    '<div class="cmp-chooser-list"></div></div></details>';
}

function cmpChooserListHTML(selected, q) {
  q = String(q || "").trim().toLowerCase();
  const groups = new Map();
  for (const s of compareAvailable) {
    const dot = s.indexOf("."), g = dot > 0 ? s.slice(0, dot) : "Other";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  let html = "", shown = 0;
  for (const [g, slots] of groups) {
    const match = q ? slots.filter(s => s.toLowerCase().includes(q)) : slots;
    if (!match.length) continue;
    shown++;
    const open = q ? true : cmpChooserOpen.has(g);
    html += '<button type="button" class="cmp-slot-gh" data-cgroup="' + cmpEsc(g) + '" aria-expanded="' + open + '">' +
      '<span class="cmp-caret">' + (open ? "\u25BE" : "\u25B8") + "</span>" + cmpEsc(g) +
      '<span class="cmp-slot-cnt">' + slots.length + " slots</span></button>";
    if (open) {
      html += '<div class="cmp-chooser-items">' + match.map(s =>
        '<button type="button" class="cmp-chooser-item' + (s === selected ? " sel" : "") + '" data-cslot="' + cmpEsc(s) + '" title="' + cmpEsc(s) + '">' +
        cmpEsc(s.indexOf(".") > 0 ? s.slice(s.indexOf(".") + 1) : s) + "</button>").join("") + "</div>";
    }
  }
  if (!compareAvailable.length) return '<div class="cmp-note">No slots loaded.</div>';
  return shown ? html : '<div class="cmp-note">No slots match \u201c' + cmpEsc(q) + "\u201d.</div>";
}

function fillChooserList(det) {
  if (!det || !det.querySelector) return;
  const list = det.querySelector(".cmp-chooser-list"), search = det.querySelector(".cmp-chooser-search");
  const host = det.closest("[data-sc-k]");
  const sc = host ? compareScatters[parseInt(host.getAttribute("data-sc-k"), 10)] : null;
  if (list) list.innerHTML = cmpChooserListHTML(sc ? sc[det.getAttribute("data-chooser")] : "", search ? search.value : "");
}

/* Each axis has its own value type: flow-like slots -> calendar/water-year total;
 * levels and stocks (feet, storage, ...) -> end of calendar/water year. One Year
 * dropdown (years valid for both axes in both runs) applies to the whole plot. */
function renderScatterPanel(k) {
  const ctx = compareCtx, host = document.getElementById("cmp-sc-" + k), sc = compareScatters[k];
  if (!ctx || !host || !sc) return;
  cmpPurgeIn(host);
  const { base, cmp, baseName, cmpName } = ctx;
  const xOpts = cmpAxisOptions(sc.x, sc.x ? cmpSlotUnit(base, sc.x) : "");
  const yOpts = cmpAxisOptions(sc.y, sc.y ? cmpSlotUnit(base, sc.y) : "");
  if (!xOpts.some(o => o[0] === sc.xAgg)) sc.xAgg = xOpts[0][0];
  if (!yOpts.some(o => o[0] === sc.yAgg)) sc.yAgg = yOpts[0][0];
  const partial = !!sc.partial;
  const anySum = cmpIsSumMode(sc.xAgg) || cmpIsSumMode(sc.yAgg);
  const ready = !!(sc.x && sc.y);
  const years = ready ? cmpYearsForSpecs([base, cmp], [{ slot: sc.x, agg: sc.xAgg }, { slot: sc.y, agg: sc.yAgg }], partial) : [];
  if (years.indexOf(parseInt(sc.year, 10)) < 0) sc.year = years.length ? String(years[0]) : "";

  // collapsed summary always shows the FULL slot names, value types and year
  const summary = "<summary><b>X</b> " + cmpEsc(sc.x || "\u2014") + ' <span class="cmp-sum">\u00b7 ' + cmpEsc(cmpAggLabel(sc.xAgg)) + "</span>" +
    " &nbsp;\u2502&nbsp; <b>Y</b> " + cmpEsc(sc.y || "\u2014") + ' <span class="cmp-sum">\u00b7 ' + cmpEsc(cmpAggLabel(sc.yAgg)) + "</span>" +
    ' &nbsp;<span class="cmp-sum">\u00b7 Year ' + cmpEsc(sc.year || "\u2014") + "</span></summary>";
  let html = '<details class="cmp-sc-ctl" data-sc-k="' + k + '" data-open-key="ctlOpen"' + (sc.ctlOpen !== false ? " open" : "") + ">" + summary +
    '<div class="cmp-ctl-body">' +
    '<div class="cmp-axis"><b>X</b><span class="cmp-lbl">Slot</span>' + cmpChooserHTML("x", sc.x) +
      "<label>Value " + cmpSelectHTML("xAgg", xOpts, sc.xAgg) + "</label></div>" +
    '<div class="cmp-axis"><b>Y</b><span class="cmp-lbl">Slot</span>' + cmpChooserHTML("y", sc.y) +
      "<label>Value " + cmpSelectHTML("yAgg", yOpts, sc.yAgg) + "</label></div>" +
    '<label title="Water year 2027 = Oct 2026 \u2013 Sep 2027">Year ' +
      (years.length ? cmpSelectHTML("year", years.map(y => [String(y), String(y)]), sc.year) : "<i>none</i>") + "</label>" +
    (anySum ? '<label><input type="checkbox" data-f="partial"' + (partial ? " checked" : "") + "> partial years</label>" : "") +
    '<button type="button" class="cmp-btn cmp-x" data-act="remove-scatter" data-k="' + k + '">Remove</button>' +
    cmpRefsDetailsHTML([{ field: "refs", label: "Horizontal lines are Y values; add x as the last field for a vertical line at an X value", text: sc.refs }], sc.refsOpen) +
    "</div></details>";
  let job = null;
  if (!ready) html += cmpWarn("Choose an X slot and a Y slot.");
  else if (!years.length) html += cmpWarn("No year is available in both runs for these slots and value types" +
    (anySum && !partial ? " (totals use complete years only)" : "") + ".");
  else {
    const year = parseInt(sc.year, 10);
    const bx = cmpTraceValues(base, sc.x, sc.xAgg, partial, year), by = cmpTraceValues(base, sc.y, sc.yAgg, partial, year);
    const cx = cmpTraceValues(cmp, sc.x, sc.xAgg, partial, year), cy = cmpTraceValues(cmp, sc.y, sc.yAgg, partial, year);
    const xu = cmpSlotUnit(base, sc.x), yu = cmpSlotUnit(base, sc.y);
    html += '<div class="plot-card"><div id="cmp-scplot-' + k + '"></div></div>';
    job = () => {
      const ch = cmpScatterChart(sc.x, sc.y, base, cmp, bx, by, cx, cy, baseName, cmpName, sc.xAgg, sc.yAgg, year, xu, yu, sc.refs);
      Plotly.newPlot("cmp-scplot-" + k, ch.data, ch.layout, cmpPlotlyCfg());
    };
  }
  host.innerHTML = html;
  if (job) job();
}

function renderScatterSection() {
  const host = document.getElementById("cmpScatterGrid");
  if (!host) return;
  cmpPurgeIn(host);
  host.innerHTML = compareScatters.map((_, k) => '<div class="cmp-col" id="cmp-sc-' + k + '"></div>').join("");
  compareScatters.forEach((_, k) => renderScatterPanel(k));
}

/* ------------------------------ event handlers ------------------------------ */
function onCompareBodyChange(e) {
  const t = e.target, f = t.getAttribute && t.getAttribute("data-f");
  if (!f) return;
  const val = t.type === "checkbox" ? t.checked : t.value;
  const slotHost = t.closest("[data-slot-i]"), scHost = t.closest("[data-sc-k]");
  if (slotHost) {
    const i = parseInt(slotHost.getAttribute("data-slot-i"), 10);
    const cfg = cmpSlotCfg(compareSlots[i]);
    cfg[f] = val;
    if (f === "agg" || f === "partial") cfg.year = "";
    saveCompareCfg();
    renderSlotColumn(i);
  } else if (scHost) {
    const k = parseInt(scHost.getAttribute("data-sc-k"), 10);
    const sc = compareScatters[k];
    if (!sc) return;
    sc[f] = val;
    if (f === "xAgg" || f === "yAgg" || f === "partial") sc.year = "";
    saveCompareCfg();
    renderScatterPanel(k);
  }
}

function onCompareBodyClick(e) {
  const t = e.target;
  if (!t || !t.closest) return;
  const grp = t.closest("[data-cgroup]");
  if (grp) {                                         // expand/collapse an object inside a chooser
    const g = grp.getAttribute("data-cgroup");
    if (cmpChooserOpen.has(g)) cmpChooserOpen.delete(g); else cmpChooserOpen.add(g);
    fillChooserList(grp.closest(".cmp-chooser"));
    return;
  }
  const pick = t.closest("[data-cslot]");
  if (pick) {                                        // choose a slot for scatter X or Y
    const det = pick.closest(".cmp-chooser"), host = pick.closest("[data-sc-k]");
    const sc = host ? compareScatters[parseInt(host.getAttribute("data-sc-k"), 10)] : null;
    if (sc && det) {
      sc[det.getAttribute("data-chooser")] = pick.getAttribute("data-cslot");
      sc.year = "";
      saveCompareCfg();
      renderScatterPanel(parseInt(host.getAttribute("data-sc-k"), 10));
    }
    return;
  }
  const b = t.closest("[data-act]");
  if (!b) return;
  const act = b.getAttribute("data-act");
  if (act === "hide-delta") {
    const i = parseInt(b.getAttribute("data-i"), 10);
    cmpSlotCfg(compareSlots[i]).showDelta = false;
    saveCompareCfg();
    renderSlotColumn(i);
    return;
  }
  if (act === "add-scatter") {
    if (compareScatters.length >= COMPARE_MAX_SCATTERS) return;
    const has = s => s && compareAvailable.indexOf(s) >= 0;
    compareScatters.push({ x: has(compareSlots[0]) ? compareSlots[0] : "", y: has(compareSlots[1]) ? compareSlots[1] : "",
      xAgg: "", yAgg: "", year: "", partial: false, refs: "", ctlOpen: true, refsOpen: false });
  } else if (act === "remove-scatter") {
    compareScatters.splice(parseInt(b.getAttribute("data-k"), 10), 1);
  } else return;
  saveCompareCfg();
  renderScatterSection();
  const add = document.querySelector('#compareBody [data-act="add-scatter"]');
  if (add) add.disabled = compareScatters.length >= COMPARE_MAX_SCATTERS;
}

/* "toggle" does not bubble, so it is captured: remembers which settings/reference-line
 * panels are open, and fills a slot chooser's list when it is opened */
function onCompareBodyToggle(e) {
  const d = e.target;
  if (!d || !d.getAttribute || !d.classList) return;
  if (d.classList.contains("cmp-chooser")) {
    if (d.open) { fillChooserList(d); const s = d.querySelector(".cmp-chooser-search"); if (s && s.focus) s.focus(); }
    return;
  }
  const key = d.getAttribute("data-open-key");
  if (!key) return;
  const slotHost = d.closest("[data-slot-i]"), scHost = d.closest("[data-sc-k]");
  let target = null;
  if (slotHost) target = cmpSlotCfg(compareSlots[parseInt(slotHost.getAttribute("data-slot-i"), 10)]);
  else if (scHost) target = compareScatters[parseInt(scHost.getAttribute("data-sc-k"), 10)];
  if (target) { target[key] = !!d.open; saveCompareCfg(); }
}

function setupCompareUI() {
  const el = id => document.getElementById(id);
  if (!el("compareSection")) return;
  injectCompareStyles();
  buildSlotPicker();
  const onSelect = which => {
    let b = el("cmpBaseSel").value, c = el("cmpRunSel").value;
    if (b === c) { if (which === "base") c = compareState.baseKey; else b = compareState.cmpKey; }
    compareState = { baseKey: b, cmpKey: c };
    renderCompare();
  };
  el("cmpBaseSel").addEventListener("change", () => onSelect("base"));
  el("cmpRunSel").addEventListener("change", () => onSelect("cmp"));
  el("cmpSwapBtn").addEventListener("click", () => {
    compareState = { baseKey: compareState.cmpKey, cmpKey: compareState.baseKey };
    renderCompare();
  });
  el("cmpOlderBtn").addEventListener("click", () => {
    const a = findRunByKey(compareState.baseKey), b = findRunByKey(compareState.cmpKey);
    if (!a || !b) return;
    const [older, newer] = [a, b].sort(runOrderCompare);
    compareState = { baseKey: older._key, cmpKey: newer._key };
    renderCompare();
  });
  const body = el("compareBody");
  body.addEventListener("change", onCompareBodyChange);
  body.addEventListener("click", onCompareBodyClick);
  body.addEventListener("toggle", onCompareBodyToggle, true);
  body.addEventListener("input", e => {
    if (e.target && e.target.classList && e.target.classList.contains("cmp-chooser-search")) fillChooserList(e.target.closest(".cmp-chooser"));
  });
  // close slot choosers on outside click / Esc (path-based: expanding an object never closes it)
  document.addEventListener("click", e => {
    document.querySelectorAll("details.cmp-chooser[open]").forEach(d => { if (!cmpClickInside(e, d)) d.open = false; });
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") document.querySelectorAll("details.cmp-chooser[open]").forEach(d => { d.open = false; });
  });
}

/* --------------------------------- entry points --------------------------------- */
function openCompare(baseKey, cmpKey) {
  if (!findRunByKey(baseKey) || !findRunByKey(cmpKey) || baseKey === cmpKey) return false;
  compareState = { baseKey: baseKey, cmpKey: cmpKey };
  showCompareView();
  renderCompare();
  return true;
}

/* baseline = the older run (month, then optional "created", then catalog order) */
function openCompareOrdered(keyA, keyB) {
  const a = findRunByKey(keyA), b = findRunByKey(keyB);
  if (!a || !b || a === b) return false;
  const [older, newer] = [a, b].sort(runOrderCompare);
  return openCompare(older._key, newer._key);
}

/* viewer header button: compare the open run with the previous run in the catalog */
function compareWithPrevious() {
  const runs = sortedRuns();
  const cur = findRunByKey(currentRunKey);
  if (!cur || runs.length < 2) {
    setStatus("At least two available runs in data/runs/catalog.json are required to compare.", "error");
    return;
  }
  const i = runs.indexOf(cur);
  const other = i > 0 ? runs[i - 1] : runs[i + 1];
  openCompareOrdered(other._key, cur._key);
}

/* ?compare=<baselineKey>,<comparisonKey>[&slots=a|b]  (called from boot() after the catalog loads) */
async function openCompareFromUrl() {
  const raw = new URLSearchParams(location.search).get("compare") || "";
  const parts = raw.split(",").map(s => s.trim()).filter(Boolean);
  if (parts.length === 2 && openCompare(parts[0], parts[1])) return true;
  showDashboardView();
  setStatus("Could not open comparison \u201c" + cmpEsc(raw) + "\u201d \u2014 expected two different run ids from catalog.json.", "error");
  return true;
}

/* ------------------------------------ render ------------------------------------ */
async function renderCompare() {
  clearTimeout(compareRenderTimer);
  const token = ++compareToken;
  const body = document.getElementById("compareBody");
  const summary = document.getElementById("compareSummary");
  const baseEntry = findRunByKey(compareState.baseKey);
  const cmpEntry = findRunByKey(compareState.cmpKey);
  syncCompareSelects();
  purgeComparePlots();
  summary.innerHTML = "";
  if (!baseEntry || !cmpEntry) {
    body.innerHTML = '<div class="status-card error">One of the selected runs is not in the catalog.</div>';
    return;
  }
  setCompareUrl(true);
  const baseName = runLabel(baseEntry, true), cmpName = runLabel(cmpEntry, true);
  body.innerHTML = '<div class="status-card loading">Loading <b>' + cmpEsc(baseName) + "</b> and <b>" + cmpEsc(cmpName) + "</b> from Parquet\u2026</div>";

  let base, cmp;
  try {
    [base, cmp] = await Promise.all([getCompareRun(baseEntry), getCompareRun(cmpEntry)]);
  } catch (err) {
    if (token !== compareToken) return;
    body.innerHTML = '<div class="status-card error">Error loading comparison: ' + cmpEsc(err && err.message ? err.message : err) +
      (location.protocol === "file:" ? "<br><span class='warn-line'>This page was opened from disk (file://), where browsers block fetching data files. Serve the folder over HTTP.</span>" : "") +
      "</div>";
    return;
  }
  if (token !== compareToken) return;
  if (typeof Plotly === "undefined") {
    body.innerHTML = '<div class="status-card error">plotly.min.js is not loaded.</div>';
    return;
  }

  compareAvailable = cmpCommonSlots(base, cmp);
  compareCtx = { base: base, cmp: cmp, baseName: baseName, cmpName: cmpName };
  const searchEl = document.getElementById("cmpSlotSearch");
  if (!(searchEl && document.activeElement === searchEl)) updateSlotPicker();

  const slots = compareSlots.slice();
  const periodOf = run => {
    for (const s of slots) {
      const st = getCompareStats(run, s);
      if (st) return st.dates[0] + " \u2192 " + st.dates[st.dates.length - 1];
    }
    return "no period";
  };
  const chip = (role, name, color, run) =>
    '<div class="cmp-chip"><span class="cmp-swatch" style="background:' + color + '"></span><div><b>' + role + ": " + cmpEsc(name) +
    "</b><small>" + run.ensemble.size + " ensemble traces \u00b7 " + periodOf(run) + "</small></div></div>";
  let sumHtml = '<div class="cmp-chips">' + chip("Baseline", baseName, COMPARE_BASELINE_COLOR, base) +
    chip("Comparison", cmpName, COMPARE_RUN_COLOR, cmp) +
    '<div class="cmp-note">\u0394 = Comparison \u2212 Baseline. Ensemble traces only (deterministic Max/Min/Most excluded).</div></div>';
  if (base.ensemble.size !== cmp.ensemble.size) {
    sumHtml += '<div class="status-card summary"><span class="warn-line">The runs have different ensemble sizes (' +
      base.ensemble.size + " vs " + cmp.ensemble.size + "); percentile comparisons are still valid but not trace-for-trace.</span></div>";
  }
  summary.innerHTML = sumHtml;

  let html = "";
  if (!slots.length) {
    html += '<div class="status-card summary">No slots selected \u2014 click <b>Add / Remove Plots</b> to pick slots or a slot set.</div>';
  } else {
    html += '<div class="cmp-grid' + (slots.length === 1 ? " one" : "") + '">' +
      slots.map((_, i) => '<div class="cmp-col" id="cmp-col-' + i + '"></div>').join("") + "</div>";
  }
  html += '<div class="cmp-sc-head"><h3>Scatter plots</h3>' +
    '<button type="button" class="cmp-btn" data-act="add-scatter"' + (compareScatters.length >= COMPARE_MAX_SCATTERS ? " disabled" : "") + ">+ Add scatter plot</button>" +
    '<span class="cmp-note">Plot one slot against another; points are coloured by run.</span></div>' +
    '<div class="cmp-grid" id="cmpScatterGrid"></div>';
  body.innerHTML = html;
  slots.forEach((_, i) => renderSlotColumn(i));
  renderScatterSection();
}

if (typeof document !== "undefined") setupCompareUI();
