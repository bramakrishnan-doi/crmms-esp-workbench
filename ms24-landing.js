"use strict";

/* =========================================================================
 * ms24-landing.js -- "24-Month Study Runs" landing page for 24ms.html.
 * One tile per study month (grouped by year); clicking a tile opens the plots page for that month.
 * Load it AFTER ms24-dashboard.js. It reuses the dashboard's globals (MS, msEl, msRender, msSave ...)
 * and wraps msRender / msBuildPicker, so ms24-dashboard.js itself needs no edits.
 *
 * View is kept in the URL:  no ?study=  -> landing tiles;   ?study=2026-10  -> plots for that study month.
 * The browser Back button and the "<- 24MS Runs" header button both return to the tiles.
 * ========================================================================= */

const MSL = { view: "landing", year: "all", q: "" };

/* "Min · Most 6/7 · Max*"   (* = Max carried forward from an earlier run) */
function mslSummary(study) {
  const sc = study.scenarios, parts = [];
  if (sc.some(s => s.role === "min")) parts.push("Min");
  const most = sc.filter(s => s.role === "most");
  if (most.length) {
    const rel = [...new Set(most.map(s => s.release_maf).filter(v => v != null))].sort((a, b) => a - b);
    parts.push("Most" + (rel.length ? " " + rel.join("/") : ""));
  }
  const max = sc.find(s => s.role === "max");
  if (max) parts.push("Max" + (max.carried ? "*" : ""));
  return parts.join(" \u00b7 ") || "no scenarios";
}

function mslUrl(study) {
  const u = new URL(location.href);
  if (study) u.searchParams.set("study", study); else u.searchParams.delete("study");
  return u.toString();
}

function mslShow(view) {
  MSL.view = view;
  msEl("msLanding").style.display = view === "landing" ? "" : "none";
  msEl("msPlotsView").style.display = view === "plots" ? "" : "none";
  msEl("msBackBtn").style.display = view === "plots" ? "" : "none";
  if (view === "landing") mslBuild();
}

function mslBuild() {
  const q = MSL.q.trim().toLowerCase();
  const byYear = new Map();
  let shown = 0;
  for (const s of MS.cat.study_months.slice().sort((x, y) => x.run_month.localeCompare(y.run_month))) {   // Jan -> Dec within each year
    const y = s.run_month.slice(0, 4);
    if (MSL.year !== "all" && y !== MSL.year) continue;
    const text = (ms24MonthLabelLong(s.run_month) + " " + s.run_month + " " + mslSummary(s) + " " + s.scenarios.map(x => x.label).join(" ")).toLowerCase();
    if (q && text.indexOf(q) < 0) continue;
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(s);
    shown++;
  }
  let html = "";
  for (const [y, list] of [...byYear].sort((p, q2) => q2[0].localeCompare(p[0]))) {   // newest year first
    html += '<div class="hist-year"><div class="hist-year-label">' + y + '</div><div class="hist-grid">' +
      list.map(s => {
        const tip = s.scenarios.map(x => x.label).join("\n") + "\nObserved history through " + (s.history_end ? ms24MonthLabelLong(s.history_end) : "n/a");
        const dots = s.scenarios.map(x => '<span style="background:' + ms24ScenarioColor(x) + '" title="' + msEsc(x.label) + '"></span>').join("");
        return '<button type="button" class="month-tile ms-tile' + (s.run_month === MS.study ? " selected" : "") + '" data-study="' + s.run_month + '" title="' + msEsc(tip) + '">' +
          '<div class="ms-tile-top"><span class="mt-month">' + msEsc(ms24MonthLabelLong(s.run_month)) + '</span><span class="ms-tile-badge">' + s.n_slots + " slots</span></div>" +
          '<div class="mt-meta">' + msEsc(mslSummary(s)) + "</div>" +
          '<div class="mt-meta">Observed through ' + (s.history_end ? msEsc(ms24MonthLabel(s.history_end)) : "n/a") + "</div>" +
          '<div class="ms-dots">' + dots + "</div>" +
          '<span class="mt-open">Open \u2192</span></button>';
      }).join("") + "</div></div>";
  }
  msEl("msTileBody").innerHTML = html || '<div class="empty-note">No study months match.</div>';
  msEl("msTileCount").textContent = shown + " of " + MS.cat.study_months.length + " study months" + " \u00b7 * = Max carried forward from an earlier run";
}

/* open the plots page for one study month */
function mslOpen(month, push) {
  if (!MS.cat._study.has(month)) return;
  MS.study = month;
  msEl("msStudy").value = month;
  if (push !== false) { try { history.pushState(null, "", mslUrl(month)); } catch (e) {} }
  mslShow("plots");
  msSave();
  mslRenderPlots();
  window.scrollTo(0, 0);
}

function mslBack() {
  try { history.pushState(null, "", mslUrl(null)); } catch (e) {}
  mslShow("landing");
  window.scrollTo(0, 0);
}

/* browser Back / Forward */
function mslSync() {
  const s = new URLSearchParams(location.search).get("study");
  if (s && MS.cat._study.has(s)) mslOpen(s, false); else mslShow("landing");
}

function mslInit() {
  const years = [...new Set(MS.cat.study_months.map(s => s.run_month.slice(0, 4)))].sort().reverse();
  msEl("msTileYear").innerHTML = '<option value="all">All years</option>' + years.map(y => '<option value="' + y + '">' + y + "</option>").join("");
  msEl("msTileSearch").addEventListener("input", e => { MSL.q = e.target.value; mslBuild(); });
  msEl("msTileYear").addEventListener("change", e => { MSL.year = e.target.value; mslBuild(); });
  msEl("msTileBody").addEventListener("click", e => {
    const t = e.target.closest && e.target.closest("[data-study]");
    if (t) mslOpen(t.getAttribute("data-study"));
  });
  msEl("msBackBtn").addEventListener("click", mslBack);
  window.addEventListener("popstate", mslSync);
  const s = new URLSearchParams(location.search).get("study");
  mslShow(s && MS.cat._study.has(s) ? "plots" : "landing");
}

/* hooks: draw plots only while the plots page is showing; start the landing page once the catalog is ready */
const mslRenderPlots = msRender;
msRender = function () { if (MSL.view === "plots") mslRenderPlots(); };
const mslBuildPickerOrig = msBuildPicker;
msBuildPicker = function () { mslBuildPickerOrig(); mslInit(); };
