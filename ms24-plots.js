"use strict";

/* =========================================================================
 * ms24-plots.js -- Plotly figures for the 24-Month Study viewer, in the style of the published
 * "End-of-Month Elevations" chart: grey observed history, one line per scenario starting at the
 * last observed point, shaded Min-Max band, dashed threshold lines, black "last observed" and
 * gold December lines, optional storage (maf) axis on the right, and a PNG export with logo.
 * ========================================================================= */

const MS24_PLOTLY_CONFIG = { responsive: true, displaylogo: false, scrollZoom: true, displayModeBar: true,
  modeBarButtonsToRemove: ["lasso2d", "select2d", "toImage"] };   // our own "PNG" button makes the report-style image

/* ------------------------------ threshold lines ------------------------------ */
/* Same text format as the ESP plots:  value | label | color | dash | width | axis   (axis x = vertical line at YYYY-MM) */
function ms24ParseLines(text) {
  const out = [];
  const dashes = ["solid", "dot", "dash", "longdash", "dashdot", "longdashdot"];
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const p = t.split("|").map(s => s.trim());
    const axis = (p[5] || "").toLowerCase() === "x" ? "x" : "y";
    let value;
    if (axis === "x") { if (!/^\d{4}-\d{2}(-\d{2})?$/.test(p[0])) continue; value = p[0].slice(0, 7); }
    else { value = Number(p[0]); if (!p[0] || !Number.isFinite(value)) continue; }
    out.push({
      axis: axis, value: value,
      label: p.length > 1 ? p[1] : undefined,                  // undefined -> default label, "" -> none
      color: /^#[0-9a-f]{6}$/i.test(p[2] || "") ? p[2] : MS24_CONFIG.colors.threshold,
      dash: dashes.indexOf(p[3]) >= 0 ? p[3] : "dash",
      width: Number(p[4]) >= 0.5 ? Number(p[4]) : 1.2,
    });
  }
  return out;
}

function ms24FmtNum(v) { return Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }); }

/* ------------------------------ unit / title helpers ------------------------------ */
function ms24UnitOptions(slot) {
  if (String(slot.unit).toLowerCase() === "acre-ft") return [[1, "acre-ft"], [0.001, "kaf"], [0.000001, "maf"]];
  return [[1, slot.unit || "value"]];
}
function ms24UnitLabel(slot, cardScale) {
  const o = ms24UnitOptions(slot).find(x => x[0] === cardScale);
  return o ? o[1] : (slot.unit || "");
}
function ms24DisplayScale(slot, card) { return (Number(slot.scale) || 1) * (Number(card.unitScale) || 1); }

function ms24GroupTitle(slot) { return MS24_CONFIG.groupTitles[slot.group] || slot.group; }

function ms24AutoTitle(slot) {
  const g = ms24GroupTitle(slot);
  if (slot.kind === "elevation") return g + " End-of-Month Elevations";
  if (slot.kind === "storage" && /^storage$/i.test(slot.label)) return g + " End-of-Month Storage";
  return g + " " + (slot.display || slot.label);
}
function ms24AutoSubtitle(view) {
  const months = view.series.filter(s => !s.missing).map(s => s.scenario.run_month);
  return "Projections from " + (ms24RunMonthsText(months.length ? months : [view.S])) + " 24-Month Study Inflow Scenarios";
}

function ms24ScenarioColor(sc) {
  const c = MS24_CONFIG.colors;
  if (sc.role === "min") return c.min;
  if (sc.role === "max") return sc.release_maf == null ? c.maxOther : c.max;
  if (sc.release_maf === 6) return c.most6;
  if (sc.release_maf === 7) return c.most7;
  return c.mostOther;
}

function ms24DefaultCard(slot) {
  return { thr: null, ymin: "", ymax: "", band: true, dec: true, last: true, storage: true, title: "", subtitle: "",
    unitScale: 1, open: false };
}
function ms24ThresholdText(slot, card) {
  if (card.thr != null) return card.thr;
  return MS24_CONFIG.defaultThresholds[slot.name] || "";
}

/* ------------------------------ axes ------------------------------ */
function ms24NiceStep(range, target) {
  const raw = Math.max(range, 1e-9) / (target || 8);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / pow;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * pow;
}

/* data range (+ thresholds that are reasonably close), padded and snapped to a tick step; user min/max win */
function ms24YRange(values, thresholds, userMin, userMax) {
  const v = values.filter(Number.isFinite);
  if (!v.length) return null;
  let lo = Math.min.apply(null, v), hi = Math.max.apply(null, v);
  const span = hi - lo || Math.max(1, Math.abs(hi) * 0.05);
  for (const t of thresholds) if (t >= lo - span && t <= hi + span) { lo = Math.min(lo, t); hi = Math.max(hi, t); }
  const pad = (hi - lo) * 0.06 || 1;
  let a = lo - pad, b = hi + pad;
  const step = ms24NiceStep(b - a, 8);
  a = Math.floor(a / step) * step; b = Math.ceil(b / step) * step;
  if (Number.isFinite(userMin)) a = userMin;
  if (Number.isFinite(userMax)) b = userMax;
  if (!(b > a)) b = a + step;
  return { lo: a, hi: b, step: ms24NiceStep(b - a, 8) };
}

function ms24ShiftDate(iso, days) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* ------------------------------ figure ------------------------------ */
/* view: ms24BuildStudyView(...)   slot: catalog slot   card: per-plot settings   opts: { ac, mode: "screen"|"export", height } */
function ms24BuildFigure(view, slot, card, opts) {
  opts = opts || {};
  const C = MS24_CONFIG.colors, exp = opts.mode === "export";
  const scale = ms24DisplayScale(slot, card);
  const unit = ms24UnitLabel(slot, Number(card.unitScale) || 1);
  const isElev = slot.kind === "elevation";
  const decimals = isElev ? 2 : (Math.abs(scale) < 0.01 ? 3 : 0);
  const fmt = isElev ? ",.2f" : (decimals ? ",." + decimals + "f" : ",.0f");
  const X = m => ms24MonthEnd(m);
  const Y = v => v * scale;
  const fs = exp ? 1.18 : 1;

  const allMonths = ms24ViewMonths(view);
  const data = [];

  // --- shaded Min-Max band (behind everything)
  if (card.band !== false && view.band) {
    const b = view.band;
    data.push({ type: "scatter", mode: "lines", x: b.months.map(X).concat(b.months.slice().reverse().map(X)),
      y: b.hi.map(Y).concat(b.lo.slice().reverse().map(Y)), fill: "toself", fillcolor: C.band,
      line: { width: 0 }, hoverinfo: "skip", showlegend: false, name: "Min-Max range" });
  }

  // --- observed history
  const histName = { elevation: "Historical Elevations", storage: "Historical Storage" }[slot.kind] || "Historical";
  if (view.hist.length) {
    data.push({ type: "scatter", mode: "lines", name: histName, x: view.hist.map(p => X(p.month)), y: view.hist.map(p => Y(p.value)),
      line: { color: C.historical, width: exp ? 3 : 2.4 },
      hovertemplate: "%{y:" + fmt + "} " + unit + "<extra>" + histName + "</extra>" });
  }

  // --- scenarios: a thin connector from the last observed point + the projection itself
  for (const s of view.series) {
    if (s.missing) continue;
    const sc = s.scenario, color = ms24ScenarioColor(sc);
    const hasDigit = sc.role === "most" && sc.release_maf != null;
    if (view.lastObs) {
      data.push({ type: "scatter", mode: "lines", x: [X(view.lastObs.month), X(s.points[0].month)],
        y: [Y(view.lastObs.value), Y(s.points[0].value)], line: { color: color, width: exp ? 3 : 2.4 },
        hoverinfo: "skip", showlegend: false, legendgroup: sc.label });
    }
    const tr = { type: "scatter", name: sc.label, legendgroup: sc.label, x: s.points.map(p => X(p.month)), y: s.points.map(p => Y(p.value)),
      line: { color: color, width: exp ? 3 : 2.4 },
      hovertemplate: "%{y:" + fmt + "} " + unit + "<extra>" + sc.label + "</extra>" };
    if (hasDigit) {            // circled release volume (6 / 7) on every projected month, as in the published chart
      tr.mode = "lines+markers+text";
      tr.marker = { symbol: "circle", size: exp ? 23 : 17, color: "#ffffff", line: { color: color, width: exp ? 2 : 1.6 } };
      tr.text = s.points.map(() => String(+sc.release_maf));
      tr.textposition = "middle center";
      tr.textfont = { size: Math.round(10 * fs), color: color };
      tr.cliponaxis = false;
    } else tr.mode = "lines";
    data.push(tr);
  }

  // --- threshold lines
  const lines = ms24ParseLines(ms24ThresholdText(slot, card));
  const shapes = [], annotations = [];
  const hLines = lines.filter(l => l.axis === "y");
  for (const l of hLines) {
    shapes.push({ type: "line", xref: "paper", x0: 0, x1: 1, yref: "y", y0: l.value, y1: l.value,
      line: { color: l.color, width: l.width, dash: l.dash } });
    const label = l.label === undefined ? (isElev ? "Elevation " + ms24FmtNum(l.value) + " ft" : ms24FmtNum(l.value) + (unit ? " " + unit : "")) : l.label;
    if (label) annotations.push({ text: label, xref: "paper", x: 0.008, xanchor: "left", yref: "y", y: l.value, yanchor: "top",
      showarrow: false, yshift: -2, font: { size: Math.round(11.5 * fs), color: "#111" } });
  }
  for (const l of lines.filter(l => l.axis === "x")) {
    const x = X(l.value);
    shapes.push({ type: "line", xref: "x", x0: x, x1: x, yref: "paper", y0: 0, y1: 1, line: { color: l.color, width: l.width, dash: l.dash } });
    if (l.label) annotations.push({ text: l.label, xref: "x", x: x, xanchor: "left", xshift: 4, yref: "paper", y: 1, yanchor: "top",
      showarrow: false, textangle: -90, font: { size: Math.round(10.5 * fs), color: l.color } });
  }

  // --- x axis: one tick per month, at the END of the month, labelled with that month
  const first = allMonths[0], last = allMonths[allMonths.length - 1];
  const contiguous = first ? ms24MonthsBetween(first, last) : [];
  const stride = Math.max(1, Math.ceil(contiguous.length / (exp ? 44 : 38)));
  const tickMonths = contiguous.filter((_, i) => i % stride === 0);
  if (card.dec !== false) {
    for (const m of contiguous) if (m.slice(5) === "12")
      shapes.unshift({ type: "line", xref: "x", x0: X(m), x1: X(m), yref: "paper", y0: 0, y1: 1, line: { color: C.december, width: exp ? 2.4 : 2 }, layer: "below" });
  }
  if (card.last !== false && view.lastObs) {
    const x = X(view.lastObs.month);
    shapes.push({ type: "line", xref: "x", x0: x, x1: x, yref: "paper", y0: 0, y1: 1, line: { color: C.lastObserved, width: exp ? 1.8 : 1.4 } });
  }

  // --- y axis
  const vals = [];
  for (const p of view.hist) vals.push(Y(p.value));
  for (const s of view.series) for (const p of s.points) vals.push(Y(p.value));
  const yr = ms24YRange(vals, hLines.map(l => l.value), parseFloat(card.ymin), parseFloat(card.ymax));
  const withStorage = card.storage !== false && isElev && opts.ac && opts.ac.elev && yr;
  const yaxis = { title: { text: (isElev ? "Pool Elevation" : (slot.display || slot.label)) + (unit ? " (" + unit + ")" : ""), font: { size: Math.round(13 * fs) } },
    gridcolor: "#e6ebee", zeroline: false, tickfont: { size: Math.round(11 * fs) }, automargin: true, separatethousands: true };
  if (yr) {
    yaxis.range = [yr.lo, yr.hi];
    yaxis.autorange = false;
    const ticks = [];
    for (let v = Math.ceil(yr.lo / yr.step - 1e-9) * yr.step; v <= yr.hi + 1e-9; v += yr.step) ticks.push(+v.toFixed(6));
    if (withStorage) { yaxis.tickmode = "array"; yaxis.tickvals = ticks; yaxis.ticktext = ticks.map(v => ms24FmtNum(v)); }
    else { yaxis.tickmode = "linear"; yaxis.tick0 = ticks.length ? ticks[0] : yr.lo; yaxis.dtick = yr.step; }
    if (withStorage) {
      const st = ticks.map(v => { const s = ms24Interp(opts.ac.elev, opts.ac.stor, v); return s == null ? "" : (s / 1e6).toFixed(2); });
      data.push({ type: "scatter", mode: "markers", x: [X(first)], y: [yr.lo], yaxis: "y2", marker: { opacity: 0 },
        hoverinfo: "skip", showlegend: false });
      var yaxis2 = { overlaying: "y", side: "right", range: [yr.lo, yr.hi], autorange: false, tickmode: "array", tickvals: ticks, ticktext: st,
        showgrid: false, zeroline: false, tickfont: { size: Math.round(11 * fs) }, title: { text: "Storage (maf)", font: { size: Math.round(13 * fs) } } };
    }
  }

  // --- layout
  const H = opts.height || (exp ? MS24_CONFIG.exportHeight : MS24_CONFIG.plotHeight);
  const title = card.title || ms24AutoTitle(slot);
  const sub = card.subtitle || ms24AutoSubtitle(view);
  const margin = exp ? { l: 100, r: withStorage ? 110 : 50, t: 130, b: 300 } : { l: 70, r: withStorage ? 70 : 24, t: 92, b: 150 };
  const plotH = H - margin.t - margin.b;
  const layout = {
    title: { text: title + '<br><span style="font-size:' + Math.round(13 * fs) + 'px;color:#222">' + sub + "</span>",
      x: 0.5, xanchor: "center", y: 0.975, yanchor: "top", font: { size: Math.round(19 * fs), color: "#111" } },
    height: H, margin: margin, paper_bgcolor: "#ffffff", plot_bgcolor: "#ffffff",
    font: { family: '"Segoe UI", Tahoma, Geneva, Verdana, sans-serif', size: Math.round(11 * fs), color: "#24343d" },
    hovermode: "x unified", dragmode: "zoom", shapes: shapes, annotations: annotations,
    hoverlabel: { font: { size: 11 }, namelength: -1, bgcolor: "#fff", bordercolor: "#aab5b9" },
    legend: { orientation: "h", x: 0, xanchor: "left", y: -((exp ? 100 : 92) / Math.max(plotH, 80)), yanchor: "top",
      font: { size: Math.round(11.5 * fs) } },
    xaxis: { type: "date", tickmode: "array", tickvals: tickMonths.map(X), ticktext: tickMonths.map(ms24MonthLabel), tickangle: -90,
      tickfont: { size: Math.round(11 * fs) }, hoverformat: "%b %Y", showgrid: true, gridcolor: "#edf1f3", automargin: true,
      range: first ? [ms24ShiftDate(X(first), -12), ms24ShiftDate(X(last), 12)] : undefined },
    yaxis: yaxis,
  };
  if (yaxis2) layout.yaxis2 = yaxis2;
  return { data: data, layout: layout };
}

/* ------------------------------ PNG export (report style + logo) ------------------------------ */
function ms24LoadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("could not load " + src));
    img.src = src;
  });
}

async function ms24ExportPng(fig, filename) {
  const W = MS24_CONFIG.exportWidth, H = MS24_CONFIG.exportHeight, S = MS24_CONFIG.exportScale;
  const holder = document.createElement("div");
  holder.style.cssText = "position:fixed;left:-20000px;top:0;width:" + W + "px;height:" + H + "px;background:#fff";
  document.body.appendChild(holder);
  try {
    await Plotly.newPlot(holder, fig.data, Object.assign({}, fig.layout, { width: W, height: H }), { staticPlot: true, displayModeBar: false });
    const url = await Plotly.toImage(holder, { format: "png", width: W, height: H, scale: S });
    const base = await ms24LoadImage(url);
    const canvas = document.createElement("canvas");
    canvas.width = base.width; canvas.height = base.height;
    const g = canvas.getContext("2d");
    g.drawImage(base, 0, 0);
    try {                                   // logo, bottom right (skipped quietly if the file is missing)
      const logo = await ms24LoadImage(MS24_CONFIG.logoPath);
      const lw = MS24_CONFIG.logoExportWidth * S, lh = lw * logo.height / logo.width;
      g.drawImage(logo, canvas.width - lw - 30 * S, canvas.height - lh - 22 * S, lw, lh);
    } catch (err) { console.warn("Logo not added to PNG:", err.message); }
    const blob = await new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error("canvas export failed (page opened from disk?)"))), "image/png"));
    ms24Download(blob, filename);
  } finally {
    try { Plotly.purge(holder); } catch (e) {}
    holder.remove();
  }
}

function ms24Download(blobOrText, filename, mime) {
  const blob = blobOrText instanceof Blob ? blobOrText : new Blob([blobOrText], { type: mime || "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
