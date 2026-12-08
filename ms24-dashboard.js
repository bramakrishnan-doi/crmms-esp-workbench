"use strict";

/* =========================================================================
 * ms24-dashboard.js -- page controller for 24ms.html (24-Month Study viewer).
 * Needs ms24-config.js, ms24-data.js, ms24-plots.js and plotly.min.js loaded first.
 *
 * Page state (study month, history months, slots, columns) is kept in the URL and in localStorage;
 * per-plot settings (thresholds, axis limits, titles ...) are kept in localStorage.
 * Parquet files are read only for the slots that are shown, and cached for the session.
 * ========================================================================= */

const MS_STATE_KEY = "ms24.state.v1";
const MS_CARD_KEY = "ms24.cards.v1";

const MS = {
  cat: null, study: "", hist: MS24_CONFIG.defaultHistMonths, slots: [], hidden: new Set(),
  cols: MS24_CONFIG.defaultColumns, height: MS24_CONFIG.plotHeight,
  cards: {}, ac: {}, last: new Map(), token: 0, groupsOpen: new Set(),
};

/* ------------------------------ helpers ------------------------------ */
function msEsc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const msEl = id => document.getElementById(id);
function msJson(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key) || "null"); if (v && typeof v === typeof fallback) return v; } catch (e) {}
  return fallback;
}
function msSave() {
  try {
    localStorage.setItem(MS_STATE_KEY, JSON.stringify({ hist: MS.hist, slots: MS.slots, cols: MS.cols, height: MS.height, study: MS.study }));
    localStorage.setItem(MS_CARD_KEY, JSON.stringify(MS.cards));
  } catch (e) {}
  try {
    const u = new URL(location.href);
    u.searchParams.set("study", MS.study); u.searchParams.set("hist", MS.hist); u.searchParams.set("cols", MS.cols);
    if (MS.slots.length) u.searchParams.set("slots", MS.slots.join(",")); else u.searchParams.delete("slots");
    history.replaceState(null, "", u.toString());
  } catch (e) {}
}
function msStatus(html, kind) {
  const p = msEl("statusPanel");
  p.innerHTML = html ? '<div class="status-card ' + (kind || "") + '">' + html + "</div>" : "";
}
function msCard(id) {
  const slot = MS.cat._byId.get(id);
  return Object.assign(ms24DefaultCard(slot), MS.cards[id] || {});
}
function msFileName(slot, ext) {
  return (slot.group + "_" + (slot.display || slot.label) + "_24MS_" + MS.study).replace(/[^A-Za-z0-9]+/g, "_") + "." + ext;
}
function msClickInside(e, node) {          // judged by the event path, so re-rendered (detached) targets still count as inside
  if (e.composedPath) { const p = e.composedPath(); if (p && p.length) return p.indexOf(node) >= 0; }
  return node.contains(e.target);
}

/* ------------------------------ start-up ------------------------------ */
async function msInit() {
  msStatus("Loading 24-Month Study catalog\u2026", "loading");
  try {
    MS.cat = await ms24LoadCatalog();
  } catch (err) {
    msStatus("Could not load <b>" + msEsc(MS24_CONFIG.dataDir) + "catalog.json</b>: " + msEsc(err.message) +
      (location.protocol === "file:" ? "<br><span class='warn-line'>This page was opened from disk (file://); browsers block reading the data files. Serve the folder over HTTP (e.g. <code>python -m http.server</code>) or open it from GitHub Pages.</span>" :
       "<br><span class='warn-line'>Run <code>prepare_24ms.py</code> and commit the <code>data/24ms</code> folder next to this page.</span>"), "error");
    return;
  }
  msStatus("");
  MS.ac = (await ms24LoadAreaCapacity()) || {};          // small file; wait so the first draw already has the storage axis

  const saved = msJson(MS_STATE_KEY, {});
  MS.cards = msJson(MS_CARD_KEY, {});
  const q = new URLSearchParams(location.search);
  const studies = MS.cat.study_months.map(s => s.run_month);
  const pickStudy = q.get("study") || saved.study;
  MS.study = studies.indexOf(pickStudy) >= 0 ? pickStudy : studies[studies.length - 1];
  MS.hist = Math.max(1, Math.min(120, parseInt(q.get("hist") || saved.hist, 10) || MS24_CONFIG.defaultHistMonths));
  MS.cols = [1, 2, 3].indexOf(parseInt(q.get("cols") || saved.cols, 10)) >= 0 ? parseInt(q.get("cols") || saved.cols, 10) : MS24_CONFIG.defaultColumns;
  MS.height = Math.max(300, Math.min(1800, parseInt(saved.height, 10) || MS24_CONFIG.plotHeight));
  const fromUrl = (q.get("slots") || "").split(",").filter(id => MS.cat._byId.has(id));
  const fromSaved = (saved.slots || []).filter(id => MS.cat._byId.has(id));
  const defaults = MS24_CONFIG.defaultSlotNames.map(n => MS.cat._byName.get(n)).filter(Boolean).map(s => s.id);
  MS.slots = (fromUrl.length ? fromUrl : fromSaved.length ? fromSaved : defaults).slice(0, MS24_CONFIG.maxSlots);

  msBuildControls();
  msBuildPicker();
  msRender();
}

/* ------------------------------ controls ------------------------------ */
function msBuildControls() {
  const studies = MS.cat.study_months.map(s => s.run_month);
  const byYear = new Map();
  for (const m of studies.slice().reverse()) { const y = m.slice(0, 4); if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(m); }
  msEl("msStudy").innerHTML = [...byYear].map(([y, ms]) => '<optgroup label="' + y + '">' +
    ms.map(m => '<option value="' + m + '">' + msEsc(ms24MonthLabelLong(m)) + "</option>").join("") + "</optgroup>").join("");
  msEl("msStudy").value = MS.study;
  msEl("msHist").value = MS.hist;
  msEl("msCols").value = String(MS.cols);
  msEl("msHeight").value = MS.height;

  const setStudy = m => { if (m && MS.cat._study.has(m)) { MS.study = m; msEl("msStudy").value = m; msSave(); msRender(); } };
  msEl("msStudy").addEventListener("change", e => setStudy(e.target.value));
  msEl("msPrev").addEventListener("click", () => { const i = studies.indexOf(MS.study); if (i > 0) setStudy(studies[i - 1]); });
  msEl("msNext").addEventListener("click", () => { const i = studies.indexOf(MS.study); if (i < studies.length - 1) setStudy(studies[i + 1]); });
  msEl("msHist").addEventListener("change", e => {
    MS.hist = Math.max(1, Math.min(120, parseInt(e.target.value, 10) || MS24_CONFIG.defaultHistMonths));
    e.target.value = MS.hist; msSave(); msRender();
  });
  msEl("msCols").addEventListener("change", e => { MS.cols = parseInt(e.target.value, 10) || 2; msSave(); msApplyGrid(); msRedrawAll(); });
  msEl("msHeight").addEventListener("change", e => {
    MS.height = Math.max(300, Math.min(1800, parseInt(e.target.value, 10) || MS24_CONFIG.plotHeight));
    e.target.value = MS.height; msSave(); msRedrawAll();
  });

  const grid = msEl("msGrid");
  grid.addEventListener("change", msOnCardChange);
  grid.addEventListener("click", msOnCardClick);
  grid.addEventListener("toggle", msOnCardToggle, true);
}

function msApplyGrid() { msEl("msGrid").className = "ms-grid cols-" + MS.cols; }

/* scenario chips for the selected study month: click to show / hide a scenario in every plot */
function msRenderScenarioChips() {
  const study = MS.cat._study.get(MS.study);
  const hostEl = msEl("msScenarios");
  const chips = study.scenarios.map(sc => {
    const key = ms24ScenarioKey(sc), off = MS.hidden.has(key);
    return '<button type="button" class="cmp-chip ms-chip' + (off ? " off" : "") + '" data-key="' + msEsc(key) + '" title="Click to ' + (off ? "show" : "hide") + ' this scenario">' +
      '<span class="cmp-swatch" style="background:' + ms24ScenarioColor(sc) + '"></span><div><b>' + msEsc(sc.label) + "</b><small>" +
      (sc.carried ? "carried forward from the " + msEsc(ms24MonthLabelLong(sc.run_month)) + " run" : "run " + msEsc(ms24MonthLabelLong(sc.run_month))) +
      "</small></div></button>";
  }).join("");
  hostEl.innerHTML = '<div class="cmp-chips">' + chips + "</div>" +
    '<div class="cmp-note">' + study.scenarios.length + " scenario" + (study.scenarios.length === 1 ? "" : "s") + " for the " +
    msEsc(ms24MonthLabelLong(MS.study)) + " study \u00b7 observed history through " + (study.history_end ? msEsc(ms24MonthLabelLong(study.history_end)) : "n/a") +
    " \u00b7 click a scenario to hide or show it.</div>";
  hostEl.querySelectorAll(".ms-chip").forEach(b => b.addEventListener("click", () => {
    const k = b.getAttribute("data-key");
    if (MS.hidden.has(k)) MS.hidden.delete(k); else MS.hidden.add(k);
    msRenderScenarioChips(); msRedrawAll();
  }));
}

/* ------------------------------ "Add / Remove Plots" picker ------------------------------ */
function msBuildPicker() {
  const host = msEl("msPicker");
  host.innerHTML =
    '<details id="msPickerBox" class="ms-picker"><summary title="Choose which slots are plotted">' +
      '<span class="ms-pk-ico">+</span><span class="ms-pk-txt"><b>Add / Remove Plots</b><small id="msPickCount"></small></span><span class="ms-pk-caret">\u25BE</span></summary>' +
    '<div class="ms-pk-pop">' +
      '<div class="ms-pk-top"><select id="msQuick"></select><select id="msKind"></select></div>' +
      '<input type="search" id="msSearch" placeholder="Search slots\u2026" aria-label="Search slots">' +
      '<div class="ms-pk-actions"><button type="button" class="cmp-btn" id="msClear">Clear all</button>' +
      '<button type="button" class="cmp-btn" id="msCollapse">Collapse all</button><span class="cmp-note" id="msPickNote"></span></div>' +
      '<div class="ms-pk-chips" id="msPickChips"></div><div class="ms-pk-list" id="msPickList"></div></div></details>';
  const kinds = [...new Set(MS.cat.slots.map(s => s.kind))];
  msEl("msKind").innerHTML = '<option value="">All kinds</option>' + kinds.map(k => '<option value="' + k + '">' + k[0].toUpperCase() + k.slice(1) + "</option>").join("");
  msEl("msQuick").innerHTML = '<option value="">Quick sets\u2026</option>' +
    MS24_CONFIG.quickSets.map(q => '<option value="' + q.id + '">' + msEsc(q.name) + "</option>").join("");

  msEl("msQuick").addEventListener("change", e => {
    const q = MS24_CONFIG.quickSets.find(x => x.id === e.target.value);
    if (q) { msSetSlots(msResolveQuickSet(q)); msEl("msPickNote").textContent = ""; }
    e.target.value = "";
  });
  msEl("msKind").addEventListener("change", msRenderPickList);
  msEl("msSearch").addEventListener("input", msRenderPickList);
  msEl("msClear").addEventListener("click", () => msSetSlots([]));
  msEl("msCollapse").addEventListener("click", () => { MS.groupsOpen.clear(); msRenderPickList(); });
  msEl("msPickList").addEventListener("click", e => {
    const gh = e.target.closest && e.target.closest("[data-group]");
    if (!gh) return;
    const g = gh.getAttribute("data-group");
    if (MS.groupsOpen.has(g)) MS.groupsOpen.delete(g); else MS.groupsOpen.add(g);
    msRenderPickList();
  });
  msEl("msPickList").addEventListener("change", e => {
    const id = e.target.getAttribute && e.target.getAttribute("data-slot");
    if (!id) return;
    const next = MS.slots.slice(), at = next.indexOf(id);
    if (e.target.checked && at < 0) {
      if (next.length >= MS24_CONFIG.maxSlots) { e.target.checked = false; msEl("msPickNote").textContent = "At most " + MS24_CONFIG.maxSlots + " plots at a time."; return; }
      next.push(id);
    } else if (!e.target.checked && at >= 0) next.splice(at, 1);
    msSetSlots(next);
  });
  msEl("msPickChips").addEventListener("click", e => {
    const rm = e.target.closest && e.target.closest("[data-remove]");
    if (rm) msSetSlots(MS.slots.filter(id => id !== rm.getAttribute("data-remove")));
  });
  const box = msEl("msPickerBox");
  document.addEventListener("click", e => { if (box.open && !msClickInside(e, box)) box.open = false; });
  document.addEventListener("keydown", e => { if (e.key === "Escape") box.open = false; });
  msUpdatePicker();
}

function msResolveQuickSet(q) {
  let list = MS.cat.slots;
  if (q.slots) return q.slots.map(n => MS.cat._byName.get(n)).filter(Boolean).map(s => s.id);
  if (q.groups) list = list.filter(s => q.groups.indexOf(s.group) >= 0);
  if (q.kind) list = list.filter(s => s.kind === q.kind);
  if (q.labels) list = q.labels.map(l => list.find(s => s.label === l)).filter(Boolean);
  return list.map(s => s.id).slice(0, MS24_CONFIG.maxSlots);
}

function msSetSlots(ids) {
  MS.slots = ids.filter((id, i) => MS.cat._byId.has(id) && ids.indexOf(id) === i).slice(0, MS24_CONFIG.maxSlots);
  msSave(); msUpdatePicker(); msRender();
}

function msUpdatePicker() {
  const n = MS.slots.length;
  msEl("msPickCount").textContent = n ? n + (n === 1 ? " plot" : " plots") + " selected \u00b7 click to change" : "No plots selected \u00b7 click to add";
  msRenderPickList();
}

function msRenderPickList() {
  const chosen = new Set(MS.slots);
  msEl("msPickChips").innerHTML = MS.slots.map(id => {
    const s = MS.cat._byId.get(id);
    return '<span class="ms-pk-chip">' + msEsc(s.group + " \u00b7 " + (s.display || s.label)) + '<button type="button" data-remove="' + id + '" title="Remove">&times;</button></span>';
  }).join("");
  const q = msEl("msSearch").value.trim().toLowerCase(), kind = msEl("msKind").value;
  const groups = new Map();
  for (const s of MS.cat.slots) {
    if (kind && s.kind !== kind) continue;
    if (q && !(s.group + " " + (s.display || s.label) + " " + s.name).toLowerCase().includes(q)) continue;
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  let html = "";
  for (const [g, list] of groups) {
    const open = q || kind ? true : MS.groupsOpen.has(g);
    const nsel = list.filter(s => chosen.has(s.id)).length;
    html += '<button type="button" class="ms-pk-gh" data-group="' + msEsc(g) + '"><span class="ms-pk-caret2">' + (open ? "\u25BE" : "\u25B8") + "</span>" + msEsc(g) +
      '<span class="ms-pk-cnt">' + (nsel ? "<b>" + nsel + " selected</b> \u00b7 " : "") + list.length + " slots</span></button>";
    if (open) {
      html += '<div class="ms-pk-gb">' + list.map(s => '<label class="ms-pk-item" title="' + msEsc(s.name) + '"><input type="checkbox" data-slot="' + s.id + '"' +
        (chosen.has(s.id) ? " checked" : "") + "> " + msEsc(s.display || s.label) + "</label>").join("") + "</div>";
    }
  }
  msEl("msPickList").innerHTML = html || '<div class="cmp-note">No slots match.</div>';
}

/* ------------------------------ plots ------------------------------ */
function msRender() {
  msApplyGrid();
  msRenderScenarioChips();
  const grid = msEl("msGrid");
  MS.token++;
  for (const el of grid.querySelectorAll(".ms-plot")) { try { Plotly.purge(el); } catch (e) {} }
  if (!MS.slots.length) {
    grid.innerHTML = '<div class="status-card summary" style="grid-column:1/-1">No plots selected \u2014 click <b>Add / Remove Plots</b> to choose slots or a quick set.</div>';
    return;
  }
  grid.innerHTML = MS.slots.map(id => msCardHtml(id)).join("");
  for (const id of MS.slots) msDrawCard(id);
}

function msRedrawAll() { for (const id of MS.slots) msDrawCard(id); }

function msCardHtml(id) {
  const s = MS.cat._byId.get(id), c = msCard(id);
  const scaleOpts = ms24UnitOptions(s);
  const hasAc = !!(s.kind === "elevation" && MS.ac && MS.ac[s.name]);
  return '<section class="plot-card ms-card" data-id="' + id + '">' +
    '<div class="card-head"><div class="plot-card-slot"><strong>' + msEsc(ms24GroupTitle(s) + " \u00b7 " + (s.display || s.label)) + "</strong><small>" + msEsc(s.name) + "</small></div>" +
    '<button type="button" class="mini-button" data-act="png" title="Download a report-style PNG with the logo">PNG</button>' +
    '<button type="button" class="mini-button" data-act="csv" title="Download the plotted values as CSV">CSV</button>' +
    '<button type="button" class="card-remove" data-act="remove">Remove</button></div>' +
    '<details class="ms-settings" data-open-key="open"' + (c.open ? " open" : "") + "><summary>Settings</summary><div class=\"ms-settings-body\">" +
    '<label class="field-span">Threshold lines <span class="hint">one per line: value | label | color | dash | width | axis (add x for a vertical line at a month, e.g. 2027-06). Applied when you click away.</span>' +
    '<textarea data-f="thr" rows="3" spellcheck="false" placeholder="1035 | Elevation 1,035 ft | #222222 | dash | 1.2">' + msEsc(ms24ThresholdText(s, c)) + "</textarea></label>" +
    '<label>Y min <input type="text" data-f="ymin" value="' + msEsc(c.ymin) + '" placeholder="auto"></label>' +
    '<label>Y max <input type="text" data-f="ymax" value="' + msEsc(c.ymax) + '" placeholder="auto"></label>' +
    '<label>Title <input type="text" data-f="title" value="' + msEsc(c.title) + '" placeholder="auto"></label>' +
    '<label>Subtitle <input type="text" data-f="subtitle" value="' + msEsc(c.subtitle) + '" placeholder="auto"></label>' +
    (scaleOpts.length > 1 ? '<label>Units <select data-f="unitScale">' + scaleOpts.map(o => '<option value="' + o[0] + '"' + (o[0] === Number(c.unitScale) ? " selected" : "") + ">" + msEsc(o[1]) + "</option>").join("") + "</select></label>" : "") +
    '<label class="inline"><input type="checkbox" data-f="band"' + (c.band !== false ? " checked" : "") + "> Min\u2013Max band</label>" +
    '<label class="inline"><input type="checkbox" data-f="dec"' + (c.dec !== false ? " checked" : "") + "> December lines</label>" +
    '<label class="inline"><input type="checkbox" data-f="last"' + (c.last !== false ? " checked" : "") + "> Last observed line</label>" +
    (hasAc ? '<label class="inline"><input type="checkbox" data-f="storage"' + (c.storage !== false ? " checked" : "") + "> Storage axis (maf)</label>" : "") +
    "</div></details>" +
    '<div class="ms-plot plot-area"></div><div class="ms-notes"></div>' +
    '<details class="ms-table"><summary>Data table</summary><div class="ms-table-wrap dt-scroll"></div></details></section>';
}

function msCardEl(id) { return msEl("msGrid").querySelector('.ms-card[data-id="' + id + '"]'); }

async function msDrawCard(id) {
  const el = msCardEl(id);
  if (!el) return;
  const slot = MS.cat._byId.get(id), card = msCard(id), token = MS.token;
  const plot = el.querySelector(".ms-plot"), notes = el.querySelector(".ms-notes");
  if (!plot.dataset.drawn) plot.innerHTML = '<div class="plot-slot-warning">Loading ' + msEsc(slot.name) + "\u2026</div>";
  let data;
  try { data = await ms24LoadSlotForStudy(id, MS.study); }
  catch (err) { plot.innerHTML = '<div class="plot-slot-warning">Could not read ' + msEsc(slot.name) + ": " + msEsc(err.message) + "</div>"; return; }
  if (token !== MS.token || !msCardEl(id)) return;           // page state changed while loading
  const study = MS.cat._study.get(MS.study);
  const view = ms24BuildStudyView(data, study, MS.hist);
  view.series = view.series.filter(s => !MS.hidden.has(s.key));
  view.band = ms24BuildBand(view.series, view.lastObs);
  const opts = { ac: MS.ac && MS.ac[slot.name], mode: "screen", height: MS.height };
  const fig = ms24BuildFigure(view, slot, card, opts);
  if (!plot.dataset.drawn) { plot.innerHTML = ""; plot.dataset.drawn = "1"; }
  plot.style.height = MS.height + "px";
  await Plotly.react(plot, fig.data, Object.assign({}, fig.layout, { height: MS.height }), MS24_PLOTLY_CONFIG);
  try { Plotly.Plots.resize(plot); } catch (e) {}
  MS.last.set(id, { view: view, card: card, ac: opts.ac });
  notes.innerHTML = view.notes.map(n => '<div class="plot-note">' + msEsc(n) + "</div>").join("");
  el.querySelector(".ms-table-wrap").innerHTML = msTableHtml(view, slot, card);
}

function msTableHtml(view, slot, card) {
  const scale = ms24DisplayScale(slot, card), isElev = slot.kind === "elevation";
  const dec = isElev ? 2 : (Math.abs(scale) < 0.01 ? 3 : 0);
  const f = v => v == null ? "" : (v * scale).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  const months = ms24ViewMonths(view);
  const histMap = new Map(view.hist.map(p => [p.month, p.value]));
  const maps = view.series.map(s => new Map(s.points.map(p => [p.month, p.value])));
  let h = '<table class="data-table"><thead><tr><th class="period">Month</th><th>Historical</th>' +
    view.series.map(s => '<th title="' + msEsc(s.scenario.label) + '">' + msEsc(ms24ScenarioShort(s.scenario)) + "</th>").join("") + "</tr></thead><tbody>";
  for (const m of months) {
    h += '<tr><td class="period">' + msEsc(ms24MonthLabel(m)) + "</td><td>" + f(histMap.get(m)) + "</td>" + maps.map(mp => "<td>" + f(mp.get(m)) + "</td>").join("") + "</tr>";
  }
  return h + "</tbody></table>";
}

/* ------------------------------ card events ------------------------------ */
function msOnCardChange(e) {
  const t = e.target, f = t.getAttribute && t.getAttribute("data-f");
  if (!f) return;
  const host = t.closest(".ms-card");
  if (!host) return;
  const id = host.getAttribute("data-id");
  const c = MS.cards[id] = Object.assign({}, MS.cards[id] || {});
  c[f] = t.type === "checkbox" ? t.checked : (f === "unitScale" ? Number(t.value) : t.value);
  msSave();
  msDrawCard(id);
}

function msOnCardToggle(e) {
  const d = e.target;
  if (!d || !d.getAttribute) return;
  const key = d.getAttribute("data-open-key");
  const host = d.closest && d.closest(".ms-card");
  if (!key || !host) return;
  const id = host.getAttribute("data-id");
  MS.cards[id] = Object.assign({}, MS.cards[id] || {}, { [key]: !!d.open });
  msSave();
}

async function msOnCardClick(e) {
  const b = e.target.closest && e.target.closest("[data-act]");
  if (!b) return;
  const host = b.closest(".ms-card"), id = host.getAttribute("data-id");
  const act = b.getAttribute("data-act"), slot = MS.cat._byId.get(id);
  if (act === "remove") { msSetSlots(MS.slots.filter(x => x !== id)); return; }
  const last = MS.last.get(id);
  if (!last) return;
  if (act === "csv") {
    const scale = ms24DisplayScale(slot, last.card), unit = ms24UnitLabel(slot, Number(last.card.unitScale) || 1);
    ms24Download(ms24ViewCsv(last.view, slot, scale, unit), msFileName(slot, "csv"), "text/csv");
  } else if (act === "png") {
    const old = b.textContent;
    b.textContent = "\u2026"; b.disabled = true;
    try {
      const fig = ms24BuildFigure(last.view, slot, last.card, { ac: last.ac, mode: "export", height: MS24_CONFIG.exportHeight });
      await ms24ExportPng(fig, msFileName(slot, "png"));
    } catch (err) {
      msStatus("PNG export failed: " + msEsc(err.message) + (location.protocol === "file:" ? " (open the page over HTTP, not from disk)" : ""), "error");
    }
    b.textContent = old; b.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", msInit);
