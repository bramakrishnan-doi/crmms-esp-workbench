"use strict";

/* =========================================================================
 * ms24-overlay.js -- draws 24-Month Study scenarios on top of the ESP line plots.
 *
 * Needs (loaded before this file):  ms24-config.js, ms24-data.js   (same files the 24MS viewer uses)
 * Hook:  plots.js drawPlot() calls  ms24Overlay.decorate(...)  for line plots.
 *
 * A plot gets an "Overlay 24-Month Study" strip only when
 *   - it is a Line plot of raw values (not annual sums), and
 *   - its slot exists in data/24ms/catalog.json (same name, or listed in MS24_OVERLAY_MAP below), and
 *   - the ESP unit and the 24MS unit agree.
 * Nothing is downloaded until the user ticks the box: the catalog (~0.2 MB) loads once after a run opens,
 * history.parquet (all slots, loaded once) and months/<YYYY-MM>.parquet (the study month being drawn) load the first
 * time an overlay is switched on; each file is cached, so further slots and plots reuse it.
 * ========================================================================= */

/* ESP slot name -> 24MS slot name, for slots whose names differ. Same-name slots need no entry.
 *   "Powell.Inflow": "Powell.volume of inflow (SDI 1840)",                                         */
const MS24_OVERLAY_MAP = {
};

/* ESP slots that must never offer the overlay */
const MS24_OVERLAY_EXCLUDE = [];

/* months of observed history drawn before the study month */
const MS24_OVERLAY_HIST_MONTHS = 12;

const ms24Overlay = (function () {
  const KEY = "crmmsMs24Overlay.v1";
  const state = { on: {}, study: "auto" };
  try { Object.assign(state, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch (e) { /* ignore */ }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ } }

  const loaded = new Map();        // "slot id|study month" -> { hist, runs }
  const loading = new Set();
  let catalogState = "idle";       // idle | loading | ready | failed

  /* ---------------------------- small helpers ---------------------------- */
  function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

  function normUnit(u) {
    return String(u == null ? "" : u).toLowerCase().replace(/\s+/g, "")
      .replace(/\/(month|mon|mo|period)$/, "").replace(/^(acre-?ft|acrefeet|acre-feet|af)$/, "acre-ft")
      .replace(/^(feet|ft\.?)$/, "ft");
  }

  function scenarioColor(sc) {
    const c = MS24_CONFIG.colors;
    if (sc.role === "min") return c.min;
    if (sc.role === "max") return sc.release_maf == null ? c.maxOther : c.max;
    if (sc.release_maf === 6) return c.most6;
    if (sc.release_maf === 7) return c.most7;
    return c.mostOther;
  }

  function espRunMonth() {
    const r = typeof model !== "undefined" && model ? model.runDate : null;
    return r && r.year && r.month ? r.year + "-" + String(r.month).padStart(2, "0") : null;
  }

  /* study to draw: the user's pick, or "auto" = same month as the ESP run, else the nearest earlier study */
  function resolveStudy() {
    const list = ms24Catalog.study_months.map(s => s.run_month).sort();
    if (state.study !== "auto" && ms24Catalog._study.has(state.study)) return { key: state.study, note: "" };
    const want = espRunMonth();
    if (!want) return { key: list[list.length - 1], note: "Latest study" };
    let pick = null;
    for (const m of list) if (m <= want) pick = m;
    if (!pick) return { key: list[0], note: "No study on or before " + ms24MonthLabel(want) + "; showing the earliest" };
    return { key: pick, note: pick === want ? "" : "No " + ms24MonthLabel(want) + " study; showing " + ms24MonthLabel(pick) };
  }

  function slotMetaFor(espSlot) {
    if (MS24_OVERLAY_EXCLUDE.indexOf(espSlot) >= 0) return null;
    return ms24Catalog._byName.get(MS24_OVERLAY_MAP[espSlot] || espSlot) || null;
  }

  function redrawCard(cardEl) {
    if (cardEl && cardEl._item && typeof currentPreset !== "undefined" && currentPreset) drawPlot(cardEl, cardEl._item, currentPreset);
  }
  function redrawAll() { document.querySelectorAll(".plot-card").forEach(redrawCard); }

  /* ---------------------------- catalog ---------------------------- */
  function kickCatalog() {
    if (catalogState !== "idle") return;
    catalogState = "loading";
    ms24LoadCatalog().then(() => { catalogState = "ready"; redrawAll(); })
      .catch(err => { catalogState = "failed"; console.info("24MS overlay unavailable:", err && err.message); });
  }

  /* ---------------------------- traces ---------------------------- */
  /* pure: study view -> Plotly traces (ESP plots keep their own traces; these carry no `meta`, so click-highlight ignores them) */
  function buildTraces(view, unit, factor, offset, scale) {
    const f = (Number.isFinite(factor) ? factor : 1) * (Number.isFinite(scale) ? scale : 1);
    const o = Number.isFinite(offset) ? offset : 0;
    const tv = v => v * f + o;
    const traces = [], chips = [];
    const ends = ms24MonthEnd;

    if (view.band && view.band.months.length > 1) {
      const x = view.band.months.map(ends);
      traces.push({ type: "scatter", mode: "lines", x: x, y: view.band.lo.map(tv), line: { width: 0 },
                    hoverinfo: "skip", showlegend: false });
      traces.push({ type: "scatter", mode: "lines", x: x, y: view.band.hi.map(tv), line: { width: 0 },
                    fill: "tonexty", fillcolor: MS24_CONFIG.colors.band, hoverinfo: "skip", showlegend: false });
    }
    const obs = view.hist.slice();
    if (obs.length) {
      traces.push({ type: "scatter", mode: "lines", x: obs.map(p => ends(p.month)), y: obs.map(p => tv(p.value)),
                    line: { color: MS24_CONFIG.colors.historical, width: 2.4 }, name: "Observed (24MS history)", showlegend: false,
                    hovertemplate: "Observed<br>%{x|%b %Y}<br>%{y:.2f} " + unit + "<extra></extra>" });
      chips.push({ color: MS24_CONFIG.colors.historical, label: "Observed" });
    }
    for (const s of view.series) {
      if (s.missing) continue;
      const pts = (view.lastObs ? [view.lastObs] : []).concat(s.points);
      const name = ms24ScenarioShort(s.scenario);
      const color = scenarioColor(s.scenario);
      traces.push({ type: "scatter", mode: "lines", x: pts.map(p => ends(p.month)), y: pts.map(p => tv(p.value)),
                    line: { color: color, width: 2.6 }, name: "24MS " + name, showlegend: false,
                    hovertemplate: "24MS " + esc(name) + "<br>%{x|%b %Y}<br>%{y:.2f} " + unit + "<extra></extra>" });
      chips.push({ color: color, label: name });
    }
    return { traces: traces, chips: chips };
  }

  /* ---------------------------- the strip above each plot ---------------------------- */
  function ensureStrip(cardEl) {
    let strip = cardEl.querySelector(".ms24-ov-strip");
    if (strip) return strip;
    strip = document.createElement("div");
    strip.className = "ms24-ov-strip";
    const plotArea = cardEl.querySelector(".plot-area");
    cardEl.insertBefore(strip, plotArea);
    strip.addEventListener("change", e => {
      const t = e.target;
      if (t.matches("input[data-ov=on]")) { state.on[cardEl._item.slot] = t.checked; save(); redrawCard(cardEl); }
      else if (t.matches("select[data-ov=study]")) { state.study = t.value; save(); redrawAll(); }
    });
    return strip;
  }
  function removeStrip(cardEl) { const s = cardEl.querySelector(".ms24-ov-strip"); if (s) s.remove(); }

  function studyOptions(selected) {
    const list = ms24Catalog.study_months.map(s => s.run_month).sort().reverse();
    return '<option value="auto"' + (selected === "auto" ? " selected" : "") + ">Auto (match ESP run)</option>" +
      list.map(m => '<option value="' + m + '"' + (selected === m ? " selected" : "") + ">" + esc(ms24MonthLabelLong(m)) + "</option>").join("");
  }

  function paintStrip(strip, o) {
    const on = !!o.on;
    let h = '<label class="ms24-ov-check"><input type="checkbox" data-ov="on"' + (on ? " checked" : "") + (o.disabled ? " disabled" : "") +
            "> Overlay 24-Month Study</label>";
    if (!o.disabled) {
      h += '<label class="ms24-ov-sel">Study <select data-ov="study">' + studyOptions(state.study) + "</select></label>";
    }
    if (on && o.chips) h += '<span class="ms24-ov-chips">' + o.chips.map(c => '<span class="ms24-ov-chip"><i style="background:' + c.color + '"></i>' + esc(c.label) + "</span>").join("") + "</span>";
    if (o.note) h += '<span class="ms24-ov-note">' + esc(o.note) + "</span>";
    strip.innerHTML = h;
  }

  /* ---------------------------- hook called from drawPlot ---------------------------- */
  function decorate(cardEl, item, preset, traces, layout, unit) {
    try {
      if (item.plot_type !== "line" || item.transform !== "raw") { removeStrip(cardEl); return; }
      if (catalogState === "idle") kickCatalog();
      if (catalogState !== "ready") { removeStrip(cardEl); return; }
      const meta = slotMetaFor(item.slot);
      if (!meta) { removeStrip(cardEl); return; }

      const espSlot = typeof model !== "undefined" && model ? model.slots.get(item.slot) : null;
      const espUnit = item.display_unit || (espSlot && espSlot.unit) || "";
      const strip = ensureStrip(cardEl);
      if (!item.display_unit && normUnit(espSlot && espSlot.unit) !== normUnit(meta.unit)) {
        paintStrip(strip, { disabled: true, note: "Units differ (ESP " + ((espSlot && espSlot.unit) || "?") + " vs 24MS " + meta.unit + "); overlay not available." });
        return;
      }
      const on = !!state.on[item.slot];
      if (!on) { paintStrip(strip, { on: false }); return; }

      const pick = resolveStudy();
      const dkey = meta.id + "|" + pick.key;
      const data = loaded.get(dkey);
      if (!data) {
        paintStrip(strip, { on: true, note: "Loading 24MS data\u2026" });
        if (!loading.has(dkey)) {
          loading.add(dkey);
          ms24LoadSlotForStudy(meta.id, pick.key).then(d => { loaded.set(dkey, d); loading.delete(dkey); redrawAll(); })
            .catch(err => { loading.delete(dkey); paintStrip(strip, { on: true, note: "Could not load 24MS data: " + (err && err.message) }); });
        }
        return;
      }
      const view = ms24BuildStudyView(data, ms24Catalog._study.get(pick.key), MS24_OVERLAY_HIST_MONTHS);
      const built = buildTraces(view, unit, item.unit_factor, item.unit_offset, meta.scale);
      for (const t of built.traces) traces.push(t);
      const notes = [];
      notes.push(ms24MonthLabelLong(pick.key) + " study" + (pick.note ? " \u00b7 " + pick.note : ""));
      for (const n of view.notes) notes.push(n);
      paintStrip(strip, { on: true, chips: built.chips, note: notes.join(" \u00b7 ") });
    } catch (err) {
      console.warn("24MS overlay skipped:", err);                 // never break the ESP plot
    }
  }

  /* styles for the strip (kept here so mockup.css needs no edit) */
  const css = document.createElement("style");
  css.textContent =
    ".ms24-ov-strip{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;margin:8px 12px 0;padding:6px 10px;border:1px solid var(--line,#dbe5e9);border-radius:8px;background:#f8fbfb;font-size:11.5px;color:var(--ink-soft,#334957)}" +
    ".ms24-ov-check{display:inline-flex;align-items:center;gap:6px;font-weight:700;cursor:pointer}" +
    ".ms24-ov-sel{display:inline-flex;align-items:center;gap:6px}" +
    ".ms24-ov-sel select{font-family:inherit;font-size:11.5px;border:1px solid var(--line,#dbe5e9);border-radius:5px;padding:2px 6px;background:#fff}" +
    ".ms24-ov-chips{display:inline-flex;flex-wrap:wrap;gap:4px 12px}" +
    ".ms24-ov-chip{display:inline-flex;align-items:center;gap:5px}" +
    ".ms24-ov-chip i{display:inline-block;width:18px;height:3px;border-radius:2px}" +
    ".ms24-ov-note{color:var(--ink-faint,#6b7f8b)}";
  document.head.appendChild(css);

  return { decorate: decorate, _buildTraces: buildTraces, _normUnit: normUnit, _scenarioColor: scenarioColor };
})();
