"use strict";

/* =========================================================================
 * ms24-evolution.js -- "Year Evolution" view for 24ms.html.
 *
 * For one calendar year (Jan-Dec) or water year (Oct-Sep), draws the Most Probable projection of EVERY
 * monthly study of that year as its own line, each line running the study's full 24 months.
 * Window = first study month .. + 35 months (36 months: Jan Y - Dec Y+2, or Oct Y-1 - Sep Y+2).
 *
 * Where a study ran both a 6 maf and a 7 maf Most Probable (Aug 2026 onward) the "release" selector picks one;
 * a study that only has the other release is drawn anyway and marked with an asterisk (*).
 *
 * Load AFTER ms24-landing.js. Needs ms24-config.js, ms24-data.js, ms24-plots.js, ms24-dashboard.js (same page).
 * Adds: header button #msEvoBtn, section #msEvoView (both in 24ms.html). Nothing else in the viewer changes.
 * ========================================================================= */

const EVO_KEY = "ms24.evo.v1";
const EVO_WINDOW = 36; 
/* charts shown first on the Year Evolution page, in this order (full slot names) */
const EVO_DEFAULT_SLOTS = ["Mead.Pool Elevation", "Powell.Pool Elevation"];                                    // months shown
// const EVO_VIRIDIS = ["#440154", "#482878", "#3e4989", "#31688e", "#26828e", "#1f9e89", "#35b779", "#6ece58", "#b5de2b"];
/* one distinct color per study month (Jan..Dec); edit freely */
const EVO_COLORS = ["#1f9bf0", "#ff7f0e", "#2ca02c", "#d62728", "#6a3d9a", "#8c564b",
                    "#f781bf", "#17becf", "#8a8a00", "#08306b", "#e6ab02", "#c2185b"];
/* how the lines are drawn: earlier studies faded and thin, latest study and Observed bold */
const EVO_FADE = { opacity: 0.45, width: 1.5, latestWidth: 3.8, observedWidth: 3.8 };
/* The evolution files (data/24ms/evolution/YYYY.parquet) hold pool-elevation slots only, so only those can be added. */
function evoIsPlottable(s) { return !!s && s.kind === "elevation"; }
const EVO = { basis: "cal", year: null, rel: 6, role: "most", slots: [], height: 0, cols: 1, token: 0, last: new Map(), cards: null,
              pickOpen: false, pickQ: "", pickScroll: 0, groupsOpen: new Set() };

/* ------------------------------ pure data logic (no DOM) ------------------------------ */
function evoYears(cat, basis) {
  const ys = new Set();
  for (const s of cat.study_months) {
    const y = parseInt(s.run_month.slice(0, 4), 10), m = parseInt(s.run_month.slice(5, 7), 10);
    ys.add(basis === "wy" && m >= 10 ? y + 1 : y);
  }
  return [...ys].sort((a, b) => b - a);
}

function evoWindow(cat, basis, year) {
  const first = basis === "wy" ? (year - 1) + "-10" : year + "-01";
  const studyMonths = ms24MonthsBetween(first, ms24AddMonths(first, 11)).filter(m => cat._study.has(m));
  return { first: first, end: ms24AddMonths(first, EVO_WINDOW - 1), studies: studyMonths,
           months: ms24MonthsBetween(first, ms24AddMonths(first, EVO_WINDOW - 1)) };
}

/* the run to draw for one study: exact release match, else the only/first one (fallback = true -> asterisk) */
function evoPick(study, role, rel) {
  const list = study.scenarios.filter(s => s.role === role);
  if (!list.length) return null;
  if (list.length === 1) {
    const sc = list[0];
    return { sc: sc, fallback: role === "most" && sc.release_maf != null && Number(sc.release_maf) !== Number(rel) };
  }
  const exact = list.find(s => Number(s.release_maf) === Number(rel));
  return { sc: exact || list[0], fallback: !exact };
}

// function evoColor(pos) {                                    // pos 0..11 (month within the year) -> viridis, stopping short of yellow
//   const t = Math.max(0, Math.min(1, pos / 11)) * 0.9 * (EVO_VIRIDIS.length - 1);
//   const i = Math.min(EVO_VIRIDIS.length - 2, Math.floor(t)), f = t - i;
//   const a = EVO_VIRIDIS[i], b = EVO_VIRIDIS[i + 1];
//   const ch = (h, k) => parseInt(h.slice(1 + 2 * k, 3 + 2 * k), 16);
//   const mix = k => Math.round(ch(a, k) + (ch(b, k) - ch(a, k)) * f);
//   return "#" + [0, 1, 2].map(k => mix(k).toString(16).padStart(2, "0")).join("");
// }

function evoColor(pos) {                                    // pos 0..11 = month within the year
  return EVO_COLORS[((pos % 12) + 12) % 12];
}

/* data: one slot as returned by ms24LoadSlotForEvo.  Returns everything the figure / table / csv need. */
function ms24EvoBuild(data, cat, opts) {
  const win = evoWindow(cat, opts.basis, opts.year);
  const role = opts.role || "most";
  const lines = [], notes = [];
  const fallbackMonths = [], missingRun = [], noScenario = [];
  let anyBoth = false, anyReleaseLabel = false;
  win.studies.forEach(S => {
    const study = cat._study.get(S);
    const same = study.scenarios.filter(s => s.role === role);
    if (same.length > 1) anyBoth = true;
    if (same.some(s => s.release_maf != null)) anyReleaseLabel = true;
    const pick = evoPick(study, role, opts.rel);
    if (!pick) { noScenario.push(S); return; }
    const run = data.runs.get(pick.sc.mrid);
    let pts = run ? run.points.filter(p => p.month >= S && p.month <= win.end) : [];
    if (!pts.length) { missingRun.push(S); return; }
    const he = study.history_end;
    if (he && he >= win.first && data.hist.has(he)) pts = [{ month: he, value: data.hist.get(he) }].concat(pts);   // join the line to the last observed point
    const pos = (ms24MonthIndex(S) - ms24MonthIndex(win.first)) % 12;
    const rel = pick.sc.release_maf != null ? " \u00b7 " + pick.sc.release_maf + " maf" + (pick.fallback ? "*" : "") : "";
    if (pick.fallback) fallbackMonths.push(S);
    lines.push({ study: S, pos: pos, color: evoColor(pos), name: ms24MonthLabel(S) + " study" + rel, points: pts,
                 scenario: pick.sc, fallback: pick.fallback, last: false });
  });
  if (lines.length) lines[lines.length - 1].last = true;
  const observed = [];
  for (const m of win.months) if (data.hist.has(m)) observed.push({ month: m, value: data.hist.get(m) });
  const lastObs = observed.length ? observed[observed.length - 1] : null;

  if (fallbackMonths.length) notes.push("* No " + opts.rel + " maf Most Probable run was modeled for " + fallbackMonths.map(ms24MonthLabel).join(", ") +
                                        "; the " + (opts.rel === 6 ? 7 : 6) + " maf run is shown instead.");
  if (missingRun.length) notes.push("This slot has no projections in the " + missingRun.map(ms24MonthLabel).join(", ") + " stud" + (missingRun.length > 1 ? "ies" : "y") + ".");
  if (noScenario.length) notes.push("No Most Probable run in the " + noScenario.map(ms24MonthLabel).join(", ") + " stud" + (noScenario.length > 1 ? "ies" : "y") + ".");
  if (win.studies.length < 12) {
    const missing = ms24MonthsBetween(win.first, ms24AddMonths(win.first, 11)).filter(m => !cat._study.has(m));
    if (missing.length) notes.push("No study for " + (missing.length > 3 ? missing.length + " months (" + ms24MonthLabel(missing[0]) + " to " + ms24MonthLabel(missing[missing.length - 1]) + ")" : missing.map(ms24MonthLabel).join(", ")) + ".");
  }
  return { win: win, lines: lines, observed: observed, lastObs: lastObs, notes: notes, anyBoth: anyBoth, anyReleaseLabel: anyReleaseLabel, role: role, rel: opts.rel };
}

function evoParseThresholds(text, slot) {
  const out = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const t = raw.trim();
    if (!t) continue;
    const p = t.split("|").map(x => x.trim());
    const axis = (p[5] || "").toLowerCase() === "x" ? "x" : "y";
    let value = axis === "x" ? p[0] : Number(p[0]);
    if (axis === "y" && !Number.isFinite(value)) continue;
    if (axis === "x" && !/^\d{4}-\d{2}$/.test(value)) continue;
    const fmt = axis === "y" ? value.toLocaleString("en-US", { maximumFractionDigits: 2 }) : ms24MonthLabel(value);
    const label = p.length > 1 ? p[1] : (slot.kind === "elevation" && axis === "y" ? "Elevation " + fmt + " ft" : fmt);
    out.push({ axis: axis, value: value, label: label, color: p[2] || "#222222", dash: ["solid", "dot", "dash", "longdash", "dashdot"].indexOf(p[3]) >= 0 ? p[3] : "dash",
               width: Number(p[4]) > 0 ? Number(p[4]) : 1.2 });
  }
  return out;
}

function evoBasisText(basis, year) { return basis === "wy" ? "water year " + year + " (Oct " + (year - 1) + " \u2013 Sep " + year + ")" : "calendar year " + year + " (Jan \u2013 Dec)"; }

/* Plotly figure for one slot.  mode "screen" | "export" */
function ms24EvoFigure(build, slot, card, mode, height) {
  const scale = typeof ms24DisplayScale === "function" ? ms24DisplayScale(slot, card) : 1;
  const unit = typeof ms24UnitLabel === "function" ? ms24UnitLabel(slot, Number(card.unitScale) || 1) : (slot.unit || "");
  const sc = v => v * scale;
  const win = build.win, data = [];
  const exp = mode === "export";
  const hover = nm => nm + "<br>%{x|%b %Y}<br>%{y:,.2f} " + unit + "<extra></extra>";

  const F = EVO_FADE, k = exp ? 1.4 : 1;                 // exported PNGs are drawn a little thicker
  for (const L of build.lines) {
    data.push({ type: "scatter", mode: "lines", x: L.points.map(p => ms24MonthEnd(p.month)), y: L.points.map(p => sc(p.value)),
                name: L.name, opacity: L.last ? 1 : F.opacity,
                line: { color: L.color, width: (L.last ? F.latestWidth : F.width) * k },
                hovertemplate: hover(L.name.replace(/[<>]/g, "")) });
  }
  if (build.observed.length) {
    data.push({ type: "scatter", mode: "lines", x: build.observed.map(p => ms24MonthEnd(p.month)), y: build.observed.map(p => sc(p.value)),
                name: "Observed", line: { color: MS24_CONFIG.colors.historical, width: F.observedWidth * k }, hovertemplate: hover("Observed") });
  }

  const shapes = [], annotations = [];
  if (card.last !== false && build.lastObs) {
    const x = ms24MonthEnd(build.lastObs.month);
    shapes.push({ type: "line", xref: "x", yref: "paper", x0: x, x1: x, y0: 0, y1: 1, line: { color: MS24_CONFIG.colors.lastObserved, width: 1.3 } });
  }
  for (const t of evoParseThresholds(typeof ms24ThresholdText === "function" ? ms24ThresholdText(slot, card) : card.thr, slot)) {
    if (t.axis === "y") {
      shapes.push({ type: "line", xref: "paper", yref: "y", x0: 0, x1: 1, y0: t.value, y1: t.value, line: { color: t.color, width: t.width, dash: t.dash } });
      if (t.label) annotations.push({ xref: "paper", yref: "y", x: 0.995, xanchor: "right", y: t.value, yanchor: "bottom", text: t.label, showarrow: false, font: { size: 10, color: t.color }, bgcolor: "rgba(255,255,255,0.75)" });
    } else {
      const x = ms24MonthEnd(t.value);
      shapes.push({ type: "line", xref: "x", yref: "paper", x0: x, x1: x, y0: 0, y1: 1, line: { color: t.color, width: t.width, dash: t.dash } });
      if (t.label) annotations.push({ xref: "x", yref: "paper", x: x, xanchor: "left", y: 1, yanchor: "top", text: t.label, showarrow: false, textangle: -90, font: { size: 10, color: t.color }, bgcolor: "rgba(255,255,255,0.75)" });
    }
  }

  const relTxt = build.anyReleaseLabel ? " (" + build.rel + " maf)" : "";
  const title = card.etitle || ((typeof ms24GroupTitle === "function" ? ms24GroupTitle(slot) : slot.group) + " \u00b7 " + (slot.display || slot.label));
  const sub = card.esub || ("Most Probable" + relTxt + " projection from each study of " + evoBasisText(build.win.first.slice(5, 7) === "10" ? "wy" : "cal",
                            build.win.first.slice(5, 7) === "10" ? parseInt(build.win.first.slice(0, 4), 10) + 1 : parseInt(build.win.first.slice(0, 4), 10)));
  annotations.push({ xref: "paper", yref: "paper", x: 0.012, xanchor: "left", y: 1.035, yanchor: "bottom", showarrow: false, text: sub, font: { size: 11, color: "#718087" } });

  const ticks = win.months.filter((m, i) => i % 3 === 0);
  const yr = card.emin !== "" && card.emin != null && Number.isFinite(Number(card.emin)) ? Number(card.emin) : null;
  const yx = card.emax !== "" && card.emax != null && Number.isFinite(Number(card.emax)) ? Number(card.emax) : null;
  const layout = {
    title: { text: title, x: 0.012, xanchor: "left", y: 0.985, yanchor: "top", font: { size: exp ? 22 : 17, color: "#2b3b43" } },
    annotations: annotations, shapes: shapes, paper_bgcolor: "#fff", plot_bgcolor: "#fff",
    font: { family: "Segoe UI, Tahoma, Geneva, Verdana, sans-serif", size: exp ? 14 : 11, color: "#24343d" },
    margin: { l: 82, r: exp ? 210 : 190, t: 92, b: 74 }, hovermode: "closest",
    xaxis: { type: "date", range: [win.first + "-01", ms24MonthEnd(win.end)], tickmode: "array",
             tickvals: ticks.map(ms24MonthEnd), ticktext: ticks.map(m => ms24MonthLabel(m)), showgrid: true, gridcolor: "#e8ecee", zeroline: false,
             title: { text: "Month (end of month)", font: { size: 12, color: "#44565f" } }, automargin: true },
    yaxis: { title: { text: unit, font: { size: 12, color: "#44565f" } }, showgrid: true, gridcolor: "#e8ecee", zeroline: false, automargin: true, tickformat: ",",
             range: (yr != null && yx != null && yx > yr) ? [yr, yx] : undefined, autorange: !(yr != null && yx != null && yx > yr) },
    showlegend: true,
    legend: { x: 1.01, xanchor: "left", y: 1, yanchor: "top", font: { size: exp ? 13 : 10.5 }, tracegroupgap: 0 },
    height: height,
  };
  if (exp) { layout.width = MS24_CONFIG.exportWidth; layout.height = MS24_CONFIG.exportHeight; }
  return { data: data, layout: layout };
}

function evoCsv(build, slot, card) {
  const scale = typeof ms24DisplayScale === "function" ? ms24DisplayScale(slot, card) : 1;
  const unit = typeof ms24UnitLabel === "function" ? ms24UnitLabel(slot, Number(card.unitScale) || 1) : (slot.unit || "");
  const obs = new Map(build.observed.map(p => [p.month, p.value]));
  const maps = build.lines.map(L => new Map(L.points.map(p => [p.month, p.value])));
  const head = ["Month (end of month)", "Observed"].concat(build.lines.map(L => L.name));
  const out = ["# " + slot.group + " - " + (slot.display || slot.label) + " (" + unit + ") - Most Probable projection of each study, " + evoBasisText(build.win.first.slice(5, 7) === "10" ? "wy" : "cal",
               build.win.first.slice(5, 7) === "10" ? parseInt(build.win.first.slice(0, 4), 10) + 1 : parseInt(build.win.first.slice(0, 4), 10)), head.map(ms24CsvCell).join(",")];
  for (const m of build.win.months) {
    const row = [m, obs.has(m) ? obs.get(m) * scale : ""];
    for (const mp of maps) row.push(mp.has(m) ? mp.get(m) * scale : "");
    out.push(row.join(","));
  }
  return out.join("\r\n");
}

/* ------------------------------ page logic ------------------------------ */
function evoSave() {
  try { localStorage.setItem(EVO_KEY, JSON.stringify({ basis: EVO.basis, year: EVO.year, rel: EVO.rel, slots: EVO.slots })); } catch (e) {}
}
function evoUrl(on) {
  try {
    const u = new URL(location.href);
    if (on) { u.searchParams.set("view", "evolution"); u.searchParams.set("basis", EVO.basis); u.searchParams.set("year", EVO.year); u.searchParams.set("rel", EVO.rel); u.searchParams.delete("study"); }
    else { ["view", "basis", "year", "rel"].forEach(k => u.searchParams.delete(k)); }
    return u.toString();
  } catch (e) { return location.href; }
}
function evoCard(id) { return Object.assign({}, typeof msCard === "function" ? msCard(id) : {}, MS.cards[id] || {}); }
function evoFileName(slot, ext) { return (slot.group + "_" + (slot.display || slot.label) + "_24MS_evolution_" + EVO.basis + EVO.year).replace(/[^A-Za-z0-9]+/g, "_") + "." + ext; }

function evoInitState() {
  const cat = MS.cat, saved = msJson(EVO_KEY, {}), q = new URLSearchParams(location.search);
  EVO.basis = (q.get("basis") || saved.basis) === "wy" ? "wy" : "cal";
  const years = evoYears(cat, EVO.basis);
  const wantYear = parseInt(q.get("year") || saved.year, 10);
  EVO.year = years.indexOf(wantYear) >= 0 ? wantYear : years[0];
  EVO.rel = parseInt(q.get("rel") || saved.rel, 10) === 7 ? 7 : 6;
  const defaults = EVO_DEFAULT_SLOTS.map(n => cat._byName.get(n)).filter(Boolean).map(s => s.id);
  const fromSaved = (saved.slots || []).filter(id => cat._byId.has(id) && evoIsPlottable(cat._byId.get(id)));
  EVO.slots = (fromSaved.length ? fromSaved : defaults).slice(0, MS24_CONFIG.maxSlots);
  EVO.height = MS.height; EVO.cols = MS.cols;
}

/* "Add / Remove Slots" picker: pool-elevation slots only (the only slots that have evolution data).
 * A reservoir with one listed slot is a plain tick row; one with several is a collapsible name. */
function evoPickListHtml() {
  const q = (EVO.pickQ || "").trim().toLowerCase(), chosen = new Set(EVO.slots), groups = new Map();
  for (const s of MS.cat.slots) {
    if (!evoIsPlottable(s)) continue;
    if (q && !(s.group + " " + (s.display || s.label) + " " + s.name).toLowerCase().includes(q)) continue;
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  let html = "";
  for (const [g, list] of groups) {
    if (list.length === 1) {
      const s = list[0];
      html += '<label class="ms-pk-item" style="padding:6px 4px;border-bottom:1px solid var(--line-soft);font-size:12px;font-weight:700;" title="' + msEsc(s.name) + '"><input type="checkbox" data-evo-slot="' + s.id + '"' +
        (chosen.has(s.id) ? " checked" : "") + "> " + msEsc(g) + '<span class="ms-pk-cnt">' + msEsc(s.display || s.label) + "</span></label>";
      continue;
    }
    const open = q ? true : EVO.groupsOpen.has(g);
    const nsel = list.filter(s => chosen.has(s.id)).length;
    html += '<button type="button" class="ms-pk-gh" data-evo-group="' + msEsc(g) + '"><span class="ms-pk-caret2">' + (open ? "\u25BE" : "\u25B8") + "</span>" + msEsc(g) +
      '<span class="ms-pk-cnt">' + (nsel ? "<b>" + nsel + " selected</b> \u00b7 " : "") + list.length + " slots</span></button>";
    if (open) {
      html += '<div class="ms-pk-gb">' + list.map(s => '<label class="ms-pk-item" title="' + msEsc(s.name) + '"><input type="checkbox" data-evo-slot="' + s.id + '"' +
        (chosen.has(s.id) ? " checked" : "") + "> " + msEsc(s.display || s.label) + "</label>").join("") + "</div>";
    }
  }
  return html || '<div class="cmp-note">No slots match.</div>';
}

function evoPickerHtml() {
  const n = EVO.slots.length;
  return '<details id="evoPicker" class="ms-picker"' + (EVO.pickOpen ? " open" : "") + '><summary title="Choose which slots are plotted">' +
    '<span class="ms-pk-ico">+</span><span class="ms-pk-txt"><b>Add / Remove Slots</b><small>' +
    (n ? n + (n === 1 ? " slot" : " slots") + " selected \u00b7 click to change" : "No slots selected \u00b7 click to add") + '</small></span><span class="ms-pk-caret">\u25BE</span></summary>' +
    '<div class="ms-pk-pop" style="left:0;right:auto;"><input type="search" id="evoSearch" placeholder="Search slots\u2026" aria-label="Search slots" value="' + msEsc(EVO.pickQ || "") + '">' +
    '<div class="ms-pk-actions"><button type="button" class="cmp-btn" id="evoCollapse">Collapse all</button>' +
    '<span class="cmp-note" id="evoPickNote"></span></div>' +
    '<div class="ms-pk-list" id="evoPickList">' + evoPickListHtml() + "</div></div></details>";
}

function evoControlsHtml() {
  const cat = MS.cat, years = evoYears(cat, EVO.basis);
  const win = evoWindow(cat, EVO.basis, EVO.year);
  const last = win.studies.length ? ms24MonthLabelLong(win.studies[win.studies.length - 1]) : "";
  return '<div class="ms-controls-row">' +
    '<label>Year type <select id="evoBasis"><option value="cal"' + (EVO.basis === "cal" ? " selected" : "") + '>Calendar year (Jan\u2013Dec)</option><option value="wy"' + (EVO.basis === "wy" ? " selected" : "") + ">Water year (Oct\u2013Sep)</option></select></label>" +
    '<div class="month-picker"><span class="mp-label">' + (EVO.basis === "wy" ? "Water year" : "Year") + '</span><button type="button" id="evoPrev" title="Previous year">&#9664;</button>' +
    '<select id="evoYear" aria-label="Year">' + years.map(y => '<option value="' + y + '"' + (y === EVO.year ? " selected" : "") + ">" + (EVO.basis === "wy" ? "WY " : "") + y + "</option>").join("") + "</select>" +
    '<button type="button" id="evoNext" title="Next year">&#9654;</button></div>' +
    '<label id="evoRelWrap" title="Applies to studies that ran both a 6 and a 7 maf Most Probable (Aug 2026 onward). Studies with only one run use it, marked with *.">Most Probable release ' +
    '<select id="evoRel"><option value="6"' + (EVO.rel === 6 ? " selected" : "") + '>6 maf</option><option value="7"' + (EVO.rel === 7 ? " selected" : "") + ">7 maf</option></select></label>" +
    '<label>Columns <select id="evoCols"><option value="1"' + (EVO.cols === 1 ? " selected" : "") + '>1</option><option value="2"' + (EVO.cols === 2 ? " selected" : "") + '>2</option><option value="3"' + (EVO.cols === 3 ? " selected" : "") + ">3</option></select></label>" +
    '<label>Plot height <input type="number" id="evoHeight" min="300" max="2800" step="20" value="' + EVO.height + '"></label></div>' +
    '<div class="cmp-note">' + win.studies.length + " stud" + (win.studies.length === 1 ? "y" : "ies") + " in this " + (EVO.basis === "wy" ? "water" : "calendar") + " year" +
    (last && win.studies.length < 12 ? " (through " + msEsc(last) + ")" : "") + " \u00b7 window " + msEsc(ms24MonthLabel(win.first)) + " to " + msEsc(ms24MonthLabel(win.end)) + " (" + EVO_WINDOW + " months).</div>" +
    '<div class="ms-controls-row" style="margin-top:10px;align-items:flex-start;">' + evoPickerHtml() +
    '<span class="ms-pk-chips" id="evoChips" style="margin:0;">' + EVO.slots.map(id => { const s = cat._byId.get(id);
      return '<span class="ms-pk-chip">' + msEsc(s.group + " \u00b7 " + (s.display || s.label)) + '<button type="button" data-evo-remove="' + id + '" title="Remove">&times;</button></span>'; }).join("") + "</span></div>";
}

function evoCardHtml(id) {
  const s = MS.cat._byId.get(id), c = evoCard(id);
  const scaleOpts = typeof ms24UnitOptions === "function" ? ms24UnitOptions(s) : [];
  return '<section class="plot-card ms-card" data-id="' + id + '"><div class="card-head"><div class="plot-card-slot"><strong>' +
    msEsc((typeof ms24GroupTitle === "function" ? ms24GroupTitle(s) : s.group) + " \u00b7 " + (s.display || s.label)) + "</strong><small>" + msEsc(s.name) + " \u00b7 year evolution</small></div>" +
    '<button type="button" class="mini-button" data-act="png" title="Download a report-style PNG with the logo">PNG</button>' +
    '<button type="button" class="mini-button" data-act="csv" title="Download the plotted values as CSV">CSV</button>' +
    '<button type="button" class="card-remove" data-act="remove">Remove</button></div>' +
    '<details class="ms-settings" data-open-key="evoOpen"' + (c.evoOpen ? " open" : "") + "><summary>Settings</summary><div class=\"ms-settings-body\">" +
    '<label class="field-span">Threshold lines <span class="hint">shared with the study view: value | label | color | dash | width | axis</span><textarea data-f="thr" rows="3" spellcheck="false">' +
    msEsc(typeof ms24ThresholdText === "function" ? ms24ThresholdText(s, c) : (c.thr || "")) + "</textarea></label>" +
    '<label>Y min <input type="text" data-f="emin" value="' + msEsc(c.emin == null ? "" : c.emin) + '" placeholder="auto"></label>' +
    '<label>Y max <input type="text" data-f="emax" value="' + msEsc(c.emax == null ? "" : c.emax) + '" placeholder="auto"></label>' +
    '<label>Title <input type="text" data-f="etitle" value="' + msEsc(c.etitle || "") + '" placeholder="auto"></label>' +
    '<label>Subtitle <input type="text" data-f="esub" value="' + msEsc(c.esub || "") + '" placeholder="auto"></label>' +
    (scaleOpts.length > 1 ? '<label>Units <select data-f="unitScale">' + scaleOpts.map(o => '<option value="' + o[0] + '"' + (o[0] === Number(c.unitScale) ? " selected" : "") + ">" + msEsc(o[1]) + "</option>").join("") + "</select></label>" : "") +
    '<label class="inline"><input type="checkbox" data-f="last"' + (c.last !== false ? " checked" : "") + "> Last observed line</label>" +
    '</div></details><div class="ms-plot plot-area"></div><div class="ms-notes"></div></section>';
}

function evoGrid() { return msEl("msEvoGrid"); }
function evoCardEl(id) { return evoGrid().querySelector('.ms-card[data-id="' + id + '"]'); }

function evoRender() {
  if (!MS.cat) return;
  const oldList = msEl("evoPickList");
  if (oldList) EVO.pickScroll = oldList.scrollTop;
  msEl("evoPanel").innerHTML = evoControlsHtml();
  const newList = msEl("evoPickList");
  if (newList) newList.scrollTop = EVO.pickScroll || 0;
  const grid = evoGrid();
  EVO.token++;
  for (const el of grid.querySelectorAll(".ms-plot")) { try { Plotly.purge(el); } catch (e) {} }
  grid.className = "ms-grid cols-" + EVO.cols;
  if (!EVO.slots.length) { grid.innerHTML = '<div class="status-card summary" style="grid-column:1/-1">No slots selected \u2014 use <b>Add a slot</b> above.</div>'; return; }
  grid.innerHTML = EVO.slots.map(evoCardHtml).join("");
  for (const id of EVO.slots) evoDraw(id);
}
function evoRedrawAll() { for (const id of EVO.slots) evoDraw(id); }

async function evoDraw(id) {
  const el = evoCardEl(id);
  if (!el) return;
  const slot = MS.cat._byId.get(id), card = evoCard(id), token = EVO.token;
  const plot = el.querySelector(".ms-plot"), notes = el.querySelector(".ms-notes");
  if (!plot.dataset.drawn) plot.innerHTML = '<div class="plot-slot-warning">Loading ' + msEsc(slot.name) + "\u2026</div>";
  let data;
  try { data = await ms24LoadSlotForEvo(id, EVO.basis, EVO.year); }
  catch (err) { plot.innerHTML = '<div class="plot-slot-warning">Could not read ' + msEsc(slot.name) + ": " + msEsc(err.message) + "</div>"; return; }
  if (token !== EVO.token || !evoCardEl(id)) return;
  const build = ms24EvoBuild(data, MS.cat, { basis: EVO.basis, year: EVO.year, rel: EVO.rel, role: EVO.role });
  const relWrap = msEl("evoRelWrap");
  if (relWrap) relWrap.style.display = build.anyReleaseLabel ? "" : "none";
  if (!build.lines.length) {
    try { Plotly.purge(plot); } catch (e) {}
    plot.dataset.drawn = "";
    plot.innerHTML = '<div class="plot-slot-warning">No Most Probable projections for this slot in ' + msEsc(evoBasisText(EVO.basis, EVO.year)) + ".</div>";
    notes.innerHTML = build.notes.map(n => '<div class="plot-note">' + msEsc(n) + "</div>").join("");
    EVO.last.delete(id);
    return;
  }
  const fig = ms24EvoFigure(build, slot, card, "screen", EVO.height);
  if (!plot.dataset.drawn) { plot.innerHTML = ""; plot.dataset.drawn = "1"; }
  plot.style.height = EVO.height + "px";
  await Plotly.react(plot, fig.data, fig.layout, typeof MS24_PLOTLY_CONFIG !== "undefined" ? MS24_PLOTLY_CONFIG : { responsive: true, displaylogo: false });
  try { Plotly.Plots.resize(plot); } catch (e) {}
  EVO.last.set(id, { build: build, card: card });
  notes.innerHTML = build.notes.map(n => '<div class="plot-note">' + msEsc(n) + "</div>").join("");
}

function evoSetBasis(basis) {
  EVO.basis = basis;
  const years = evoYears(MS.cat, basis);
  if (years.indexOf(EVO.year) < 0) EVO.year = years[0];
}

function evoOnChange(e) {
  const t = e.target, id = t.id;
  if (id === "evoBasis") { evoSetBasis(t.value); evoSave(); evoRefresh(); }
  else if (id === "evoYear") { EVO.year = parseInt(t.value, 10); evoSave(); evoRefresh(); }
  else if (id === "evoRel") { EVO.rel = parseInt(t.value, 10) === 7 ? 7 : 6; evoSave(); evoRefresh(); }
  else if (id === "evoCols") { EVO.cols = parseInt(t.value, 10) || 1; MS.cols = EVO.cols; msSave(); evoGrid().className = "ms-grid cols-" + EVO.cols; evoRedrawAll(); }
  else if (id === "evoHeight") { EVO.height = Math.max(300, Math.min(2800, parseInt(t.value, 10) || MS24_CONFIG.plotHeight)); t.value = EVO.height; MS.height = EVO.height; msSave(); evoRedrawAll(); }
  else if (t.getAttribute && t.getAttribute("data-evo-slot")) {
    const sid = t.getAttribute("data-evo-slot"), at = EVO.slots.indexOf(sid);
    if (t.checked && at < 0) {
      if (EVO.slots.length >= MS24_CONFIG.maxSlots) { t.checked = false; const note = msEl("evoPickNote"); if (note) note.textContent = "At most " + MS24_CONFIG.maxSlots + " plots at a time."; return; }
      EVO.slots.push(sid);
    } else if (!t.checked && at >= 0) EVO.slots.splice(at, 1);
    evoSave(); evoRender();
  }
}
function evoRefresh() { try { history.replaceState(null, "", evoUrl(true)); } catch (e) {} evoRender(); }

function evoStepYear(d) {
  const years = evoYears(MS.cat, EVO.basis), i = years.indexOf(EVO.year);      // years are newest first
  const j = i - d;
  if (j >= 0 && j < years.length) { EVO.year = years[j]; evoSave(); evoRefresh(); }
}

function evoOnClick(e) {
  const gh = e.target.closest && e.target.closest("[data-evo-group]");
  if (gh) {
    const g = gh.getAttribute("data-evo-group");
    if (EVO.groupsOpen.has(g)) EVO.groupsOpen.delete(g); else EVO.groupsOpen.add(g);
    msEl("evoPickList").innerHTML = evoPickListHtml();
    return;
  }
  if (e.target.id === "evoCollapse") { EVO.groupsOpen.clear(); msEl("evoPickList").innerHTML = evoPickListHtml(); return; }
  const rm = e.target.closest && e.target.closest("[data-evo-remove]");
  if (rm) { EVO.slots = EVO.slots.filter(x => x !== rm.getAttribute("data-evo-remove")); evoSave(); evoRender(); return; }
  if (e.target.id === "evoPrev") { evoStepYear(-1); return; }
  if (e.target.id === "evoNext") { evoStepYear(1); return; }
  const b = e.target.closest && e.target.closest("[data-act]");
  if (!b) return;
  const host = b.closest(".ms-card"), id = host.getAttribute("data-id"), act = b.getAttribute("data-act"), slot = MS.cat._byId.get(id);
  if (act === "remove") { EVO.slots = EVO.slots.filter(x => x !== id); evoSave(); evoRender(); return; }
  const last = EVO.last.get(id);
  if (!last) return;
  if (act === "csv") { ms24Download(evoCsv(last.build, slot, last.card), evoFileName(slot, "csv"), "text/csv"); return; }
  if (act === "png") {
    const old = b.textContent; b.textContent = "\u2026"; b.disabled = true;
    (async () => {
      try {
        const fig = ms24EvoFigure(last.build, slot, last.card, "export", MS24_CONFIG.exportHeight);
        await ms24ExportPng(fig, evoFileName(slot, "png"));
      } catch (err) {
        msStatus("PNG export failed: " + msEsc(err.message) + (location.protocol === "file:" ? " (open the page over HTTP, not from disk)" : ""), "error");
      }
      b.textContent = old; b.disabled = false;
    })();
  }
}

function evoOnCardChange(e) {
  const t = e.target, f = t.getAttribute && t.getAttribute("data-f");
  if (!f) return;
  const host = t.closest(".ms-card");
  if (!host) return;
  const id = host.getAttribute("data-id");
  const c = MS.cards[id] = Object.assign({}, MS.cards[id] || {});
  c[f] = t.type === "checkbox" ? t.checked : (f === "unitScale" ? Number(t.value) : t.value);
  msSave();
  evoDraw(id);
}
function evoOnToggle(e) {
  const d = e.target;
  if (!d || !d.getAttribute) return;
  const key = d.getAttribute("data-open-key"), host = d.closest && d.closest(".ms-card");
  if (!key || !host || key !== "evoOpen") return;
  const id = host.getAttribute("data-id");
  MS.cards[id] = Object.assign({}, MS.cards[id] || {}, { evoOpen: !!d.open });
  msSave();
}

/* ------------------------------ wiring into the landing / plots views ------------------------------ */
function evoInit() {
  evoInitState();
  const view = msEl("msEvoView");
  view.addEventListener("change", e => { if (e.target.getAttribute && e.target.getAttribute("data-f")) evoOnCardChange(e); else evoOnChange(e); });
  view.addEventListener("click", evoOnClick);
  view.addEventListener("input", e => {
    if (e.target.id !== "evoSearch") return;
    EVO.pickQ = e.target.value;
    msEl("evoPickList").innerHTML = evoPickListHtml();
  });
  view.addEventListener("toggle", e => { if (e.target.id === "evoPicker") EVO.pickOpen = e.target.open; }, true);
  document.addEventListener("click", e => {
    const box = msEl("evoPicker");
    if (box && box.open && !msClickInside(e, box)) box.open = false;
  });
  document.addEventListener("keydown", e => { const box = msEl("evoPicker"); if (e.key === "Escape" && box) box.open = false; });
  view.addEventListener("toggle", evoOnToggle, true);
  msEl("msEvoBtn").addEventListener("click", () => {
    try { history.pushState(null, "", evoUrl(true)); } catch (e) {}
    mslShow("evo");
    window.scrollTo(0, 0);
  });
  window.addEventListener("popstate", () => {
    if (new URLSearchParams(location.search).get("view") === "evolution") { evoInitState(); mslShow("evo"); }
  });
  if (new URLSearchParams(location.search).get("view") === "evolution") mslShow("evo");
}

const evoShowOrig = mslShow;
mslShow = function (view) {
  const evoView = msEl("msEvoView"), btn = msEl("msEvoBtn");
  if (view === "evo") {
    MSL.view = "evo";
    msEl("msLanding").style.display = "none";
    msEl("msPlotsView").style.display = "none";
    msEl("msBackBtn").style.display = "";
    evoView.style.display = "";
    btn.style.display = "none";
    evoRender();
    return;
  }
  if (evoView.style.display !== "none") {
    for (const el of evoGrid().querySelectorAll(".ms-plot")) { try { Plotly.purge(el); } catch (e) {} }
    try { history.replaceState(null, "", evoUrl(false)); } catch (e) {}
  }
  evoView.style.display = "none";
  btn.style.display = "";
  evoShowOrig(view);
};
const evoBuildPickerPrev = msBuildPicker;
msBuildPicker = function () { evoBuildPickerPrev(); evoInit(); };
