"use strict";

/**
 * dashboard.js: Historical Monthly Runs Dashboard
 *  - Cards show a static, decorative sparkline (no parquet reads).
 *  - Parquet files are read ONLY when the user opens a card or starts a comparison.
 *  - "Compare runs" mode: pick two cards, then open the Compare view (compare.js).
 *
 * data/runs/catalog.json entries:
 *   { "month": "2026-07", "file": "data/runs/2026-07.parquet", "available": true, "traces": 32 }
 * Optional fields (needed when a month has TWO ESP runs):
 *   "id"      unique run id, e.g. "2026-07a" (used in ?compare=... URLs)
 *   "label"   display name, e.g. "Jul 2026 - ESP B"
 *   "created" ISO timestamp; decides which same-month run is "older" (the
 *             default comparison baseline). Without it, catalog order decides.
 */

let _catalog = [];
const MABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MFULL = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];

let histSearchText = "";
let compareMode = false;
let compareSel = [];          // up to two run keys
let currentRunKey = null;     // run open in the viewer (for the header Compare button)

/* ---------------------------- run identity helpers ---------------------------- */
function indexCatalog() {
  const counts = new Map();
  _catalog.forEach(m => {
    const n = (counts.get(m.month) || 0) + 1;
    counts.set(m.month, n);
    m._ord = n;
  });
  _catalog.forEach(m => {
    m._dups = counts.get(m.month);
    m._key = m.id || (m._dups > 1 ? m.month + "#" + m._ord : m.month);
  });
}

function findRunByKey(key) { return _catalog.find(m => m._key === key) || null; }
function availableRuns() { return _catalog.filter(m => m.available); }

function runOrderCompare(a, b) {
  if (a.month !== b.month) return a.month < b.month ? -1 : 1;
  const ca = a.created || "", cb = b.created || "";
  if (ca !== cb) return ca < cb ? -1 : 1;
  return a._ord - b._ord;
}

function sortedRuns() { return availableRuns().slice().sort(runOrderCompare); }

function runLabel(m, full) {
  if (m.label) return m.label;
  const parts = m.month.split("-");
  const yr = parseInt(parts[0], 10), mo = parseInt(parts[1], 10);
  let s = (full ? MFULL : MABBR)[mo - 1] + " " + yr;
  if (m._dups > 1) s += " (" + (m.id || "run " + m._ord) + ")";
  return s;
}

/* Static decorative sparkline: a deterministic wave seeded by the month, so a
 * given month always looks the same across sessions. This is NOT data — no
 * parquet file is opened to draw it. */
function sparkSVG(seed) {
  const w = 120, h = 26;
  const vals = [];
  let v = 40 + (seed % 17);
  for (let i = 0; i < 12; i++) {
    v += Math.sin(seed * 3.7 + i * 1.9) * 9;
    v = Math.max(12, Math.min(78, v));
    vals.push(v);
  }
  const step = w / (vals.length - 1);
  const pts = vals.map((val, i) =>
    (i * step).toFixed(1) + "," + (h - 2 - (val / 100) * (h - 6)).toFixed(1)).join(" ");
  return '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
    '<polyline points="' + pts + '" fill="none" stroke="#167c80" stroke-width="1.6" ' +
    'stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>';
}

function tileHTML(m) {
  const abbr = runLabel(m);
  const seed = parseInt(m.month.replace("-", ""), 10) + (m._ord - 1) * 7;
  const idx = _catalog.indexOf(m);

  if (!m.available) {
    return '<div class="month-tile empty" title="No run data for this month">' +
      '<span class="mt-month">' + abbr + '</span>' +
      '<span class="mt-meta">no data</span></div>';
  }

  const selected = compareMode && compareSel.indexOf(m._key) >= 0;
  const action = compareMode ? (selected ? "&#10003; Selected" : "Select") : "Open &rarr;";
  const hint = compareMode ? "Click to select for comparison." : "Click to open.";
  return '<a class="month-tile' + (selected ? " selected" : "") + '" href="javascript:void(0)" onclick="tileClick(' + idx + ')" ' +
    'title="Model run ' + abbr + ' \u2014 ' + (m.traces || 32) + ' ensemble traces. ' + hint + '">' +
    '<span class="mt-month">' + abbr + '</span>' +
    '<span class="mt-meta">' + (m.traces || 32) + ' traces &middot; ESP CRMMS</span>' +
    '<span class="mt-spark">' + sparkSVG(seed) + '</span>' +
    '<span class="mt-open">' + action + '</span>' +
    '</a>';
}

function timelineHTML(list) {
  let out = "";
  list.forEach(m => {
    const abbr = runLabel(m);
    const idx = _catalog.indexOf(m);
    const selected = compareMode && compareSel.indexOf(m._key) >= 0;
    out += '<a class="tl-row' + (selected ? " selected" : "") + '" style="text-decoration:none;color:inherit" href="javascript:void(0)" onclick="tileClick(' + idx + ')">' +
      '<span class="tl-month" style="width:auto;min-width:84px">' + abbr + '</span>' +
      '<span class="tl-bar"><span style="width:100%"></span></span>' +
      '<span class="tl-note">' + (selected ? "&#10003; selected" : (m.traces || 32) + ' traces') + '</span></a>';
  });
  return out;
}

function renderDashboard() {
  const container = document.getElementById("dashboardSection");
  if (!container) return;

  const yf = document.getElementById("histYearFilter") ? document.getElementById("histYearFilter").value : "all";
  const vm = document.getElementById("histViewMode") ? document.getElementById("histViewMode").value : "grid";
  const body = document.getElementById("histBody");
  if (!body) return;

  const allYears = Array.from(new Set(_catalog.map(m => parseInt(m.month.split("-")[0], 10)))).sort((a, b) => b - a);
  const years = yf === "all" ? allYears : [parseInt(yf, 10)];

  let html = "";
  years.forEach(y => {
    let list = _catalog.filter(m => parseInt(m.month.split("-")[0], 10) === y && m.available)
      .sort((a, b) => runOrderCompare(a, b));
    if (histSearchText) {
      list = list.filter(m => (runLabel(m, true) + " " + runLabel(m) + " " + m._key).toLowerCase().includes(histSearchText));
    }
    if (!list.length) return;

    if (vm === "grid") {
      html += '<div class="hist-year"><div class="hist-year-label">' + y + ' &mdash; ' + list.length + ' runs</div>' +
        '<div class="hist-grid">' + list.map(tileHTML).join("") + '</div></div>';
    } else {
      html += '<div class="hist-year"><div class="hist-year-label">' + y + ' &mdash; ' + list.length + ' runs</div>' +
        '<div class="timeline">' + timelineHTML(list) + '</div></div>';
    }
  });

  if (!html) {
    html = '<div style="padding: 24px; color: var(--ink-faint); text-align: center;">No model runs found for the selected year or search.</div>';
  }

  body.innerHTML = html;
}

/* --------------------------------- compare mode --------------------------------- */
function updateCompareBar() {
  const bar = document.getElementById("histCompareBar");
  const toggle = document.getElementById("histCompareToggle");
  if (toggle) {
    toggle.classList.toggle("on", compareMode);
    toggle.innerHTML = compareMode ? "&#10005; Cancel compare" : "&#8646; Compare runs";
  }
  if (!bar) return;
  bar.style.display = compareMode ? "flex" : "none";
  const msg = document.getElementById("histCompareMsg");
  const go = document.getElementById("histCompareGo");
  const labels = compareSel.map(k => { const m = findRunByKey(k); return m ? runLabel(m, true) : k; });
  if (msg) {
    if (compareSel.length === 0) msg.textContent = "Select two runs to compare (0 of 2). The older run becomes the baseline; you can change it afterwards.";
    else if (compareSel.length === 1) msg.textContent = "Selected: " + labels[0] + " \u2014 select one more run.";
    else {
      const [older, newer] = compareSel.map(findRunByKey).sort(runOrderCompare);
      msg.textContent = "Baseline " + runLabel(older, true) + "  \u2192  Comparison " + runLabel(newer, true);
    }
  }
  if (go) go.disabled = compareSel.length !== 2;
}

function setCompareMode(on) {
  compareMode = !!on;
  if (!compareMode) compareSel = [];
  renderDashboard();
  updateCompareBar();
}

function tileClick(idx) {
  const m = _catalog[idx];
  if (!m || !m.available) return;
  if (!compareMode) { loadMonthRun(m.month, m.file, m); return; }
  const at = compareSel.indexOf(m._key);
  if (at >= 0) compareSel.splice(at, 1);
  else { compareSel.push(m._key); if (compareSel.length > 2) compareSel.shift(); }
  renderDashboard();
  updateCompareBar();
}

async function initDashboardCatalog() {
  try {
    const res = await fetch("data/runs/catalog.json");
    if (res.ok) {
      _catalog = await res.json();
    }
  } catch (err) {
    console.warn("Could not load catalog.json", err);
  }

  if (!_catalog || !_catalog.length) {
    // Default fallback if catalog.json is missing
    _catalog = [
      { month: "2026-07", file: "data/runs/2026-07.parquet", available: true, traces: 32 }
    ];
  }
  indexCatalog();

  const yearSelect = document.getElementById("histYearFilter");
  if (yearSelect) {
    const years = Array.from(new Set(_catalog.map(m => m.month.split("-")[0]))).sort((a, b) => b - a);
    yearSelect.innerHTML = '<option value="all">All years</option>' +
      years.map(y => '<option value="' + y + '">' + y + '</option>').join("");
    yearSelect.addEventListener("change", renderDashboard);
  }
  const viewSelect = document.getElementById("histViewMode");
  if (viewSelect) {
    viewSelect.addEventListener("change", renderDashboard);
  }

  const search = document.getElementById("histSearch");
  if (search) {
    search.addEventListener("input", () => {
      histSearchText = search.value.trim().toLowerCase();
      renderDashboard();
    });
  }

  const toggle = document.getElementById("histCompareToggle");
  if (toggle) toggle.addEventListener("click", () => setCompareMode(!compareMode));
  const clear = document.getElementById("histCompareClear");
  if (clear) clear.addEventListener("click", () => { compareSel = []; renderDashboard(); updateCompareBar(); });
  const go = document.getElementById("histCompareGo");
  if (go) go.addEventListener("click", () => {
    if (compareSel.length !== 2) return;
    const [a, b] = compareSel;
    setCompareMode(false);
    openCompareOrdered(a, b);
  });

  renderDashboard();
  updateCompareBar();
}

/* ---------------------------------- views ---------------------------------- */
function showDashboardView() {
  if (typeof hideCompareView === "function") hideCompareView();
  document.getElementById("dashboardSection").style.display = "block";
  document.getElementById("plotGrid").style.display = "none";
  if (typeof hideResCardsPanel === "function") hideResCardsPanel();
  const dt = document.getElementById("dataTableSection");
  if (dt) dt.style.display = "none";
  const tb = document.getElementById("chartToolbar");
  if (tb) tb.style.display = "none";
  const tableBar = document.getElementById("tablePresetBar");
  if (tableBar) tableBar.style.display = "none";

  const topHistBtn = document.getElementById("topHistBtn");
  if (topHistBtn) topHistBtn.style.display = "none";
  const compareBtn = document.getElementById("compareBtn");
  if (compareBtn) compareBtn.style.display = "none";

  // The run badge and the file/trace summary card belong to the viewer, not
  // the dashboard — hide both until the user opens a run card.
  const badge = document.getElementById("runDateBadge");
  if (badge) badge.style.display = "none";
  if (typeof setStatus === "function") setStatus("");

  const presetBar = document.getElementById("presetBar");
  if (presetBar) {
    presetBar.style.display = "none";
  }
}

function hideDashboardView() {
  if (typeof hideCompareView === "function") hideCompareView();
  document.getElementById("dashboardSection").style.display = "none";
  document.getElementById("plotGrid").style.display = "grid";
  const tb = document.getElementById("chartToolbar");
  if (tb) tb.style.display = "flex";
  const tableBar = document.getElementById("tablePresetBar");
  if (tableBar) tableBar.style.display = "flex";

  const topHistBtn = document.getElementById("topHistBtn");
  if (topHistBtn) topHistBtn.style.display = "inline-flex";
  const compareBtn = document.getElementById("compareBtn");
  if (compareBtn) compareBtn.style.display = "inline-flex";

  const presetBar = document.getElementById("presetBar");
  if (presetBar) {
    presetBar.style.display = "flex";
    const btns = presetBar.querySelectorAll("button");
    btns.forEach(b => {
      b.style.display = "inline-block";
    });
    const desc = presetBar.querySelector(".preset-desc");
    if (desc) desc.style.display = "block";
  }
}

/* The ONLY code path (besides the Compare view) that reads a run's parquet
 * file. Nothing is prefetched or cached between clicks. */
async function loadMonthRun(monthStr, filePath, entry) {
  entry = entry || _catalog.find(m => m.file === filePath) || null;
  currentRunKey = entry ? entry._key : monthStr;
  const label = entry ? runLabel(entry, true) : monthStr;
  hideDashboardView();
  setStatus("Loading model run " + label + " from Parquet...", "loading");
  try {
    const parquetModel = await loadParquetModel(filePath, monthStr + ".parquet");
    loadData([parquetModel], { replace: true, preserveView: false });
    // Badge shows the card the user clicked, not the parquet's embedded date.
    const badge = document.getElementById("runDateBadge");
    if (badge) {
      badge.textContent = "Model run: " + label;
      badge.style.display = "inline-flex";
    }
  } catch (err) {
    setStatus("Error loading " + monthStr + ": " + err.message, "error");
    showDashboardView();
  }
}
