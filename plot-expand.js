"use strict";

/* =========================================================================
 * plot-expand.js -- "Expand plot" button on every ESP chart.
 *
 * Adds one more icon to the chart's own toolbar (next to camera / zoom / pan / home). Clicking it opens the
 * same plot in a large pop-up. In the pop-up:  Esc or a click outside closes it, the left/right arrow keys
 * (or the < > buttons) step through the other plots on the page, and the chart is re-drawn at pop-up size.
 *
 * It re-uses drawPlot() from plots.js, so every plot type, the 24MS overlay and trace highlighting work unchanged.
 * Hooks in plots.js:  drawPlot() uses plotExpand.config() and honours card._fixedHeight (both guarded).
 * ========================================================================= */
const plotExpand = (function () {
  /* four corner brackets (Plotly toolbar icons are drawn in a 1000 x 1000 box) */
  const ICON = { width: 1000, height: 1000,
    path: "M100 100h300v100H200v200H100zM900 100v300H800V200H600V100zM100 900V600h100v200h200v100zM900 900H600V800h200V600h100z" };

  let cfg = null;
  function config() {
    if (!cfg) {
      cfg = Object.assign({}, PLOTLY_CONFIG, {
        modeBarButtonsToAdd: [{ name: "expandPlot", title: "Expand plot", icon: ICON,
                                click: function (gd) { open(gd.closest ? gd.closest(".plot-card") : null); } }],
      });
    }
    return cfg;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  let ui = null;     // { backdrop, card, title, sub, count, list, idx, lastFocus, onKey, onResize, raf }

  function visibleCards() {
    return Array.prototype.filter.call(document.querySelectorAll(".plot-card"), function (c) {
      return c !== (ui && ui.card) && c._item && c.querySelector(".plot-area") && c.offsetParent !== null;
    });
  }

  function popupHeight() {
    /* dialog is ~94% of the window; reserve room for its header, the overlay strip and padding */
    return Math.max(320, Math.floor(window.innerHeight * 0.94 - 56 - 90));
  }

  function subtitle(item) {
    const t = typeof TRANSFORM_LABELS !== "undefined" ? (TRANSFORM_LABELS[item.transform] || item.transform) : item.transform;
    return item.plot_type === "scatter" ? item.slot + " \u00b7 " + item.y_slot : item.slot + " \u00b7 " + t;
  }

  function show(i) {
    const n = ui.list.length;
    ui.idx = (i + n) % n;
    const src = ui.list[ui.idx];
    const mc = ui.card;
    const area = mc.querySelector(".plot-area");
    if (area && typeof Plotly !== "undefined") { try { Plotly.purge(area); } catch (e) { /* ignore */ } }
    mc._item = src._item;
    mc._rawItem = src._rawItem;
    mc._itemId = src._itemId;
    mc._fixedHeight = popupHeight();
    ui.title.textContent = src._item.title || src._item.slot;
    ui.sub.textContent = subtitle(src._item);
    ui.count.textContent = (ui.idx + 1) + " / " + n;
    ui.prev.disabled = ui.next.disabled = n < 2;
    drawPlot(mc, mc._item, currentPreset);
  }

  function open(srcCard) {
    if (!srcCard || !srcCard._item) return;
    if (ui) close();
    const list = visibleCards();
    const idx = list.indexOf(srcCard);
    if (idx < 0) return;

    const backdrop = el("div", "px-backdrop");
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    const dialog = el("div", "px-dialog");
    const head = el("div", "px-head");
    const tb = el("div", "px-title");
    const title = el("strong", "", "");
    const sub = el("small", "", "");
    tb.appendChild(title); tb.appendChild(sub);
    const nav = el("div", "px-nav");
    const prev = el("button", "top-hist-btn", "\u2039"); prev.type = "button"; prev.title = "Previous plot (\u2190)";
    const count = el("span", "px-count", "");
    const next = el("button", "top-hist-btn", "\u203a"); next.type = "button"; next.title = "Next plot (\u2192)";
    nav.appendChild(prev); nav.appendChild(count); nav.appendChild(next);
    const closeBtn = el("button", "top-hist-btn", "Close \u2715"); closeBtn.type = "button"; closeBtn.title = "Close (Esc)";
    head.appendChild(tb); head.appendChild(nav); head.appendChild(closeBtn);

    /* a card of its own: class plot-card keeps highlight / overlay redraws working, _isExpanded hides the expand icon */
    const card = el("div", "plot-card px-card");
    card._isExpanded = true;
    const area = el("div", "plot-area");
    card.appendChild(area);
    dialog.appendChild(head); dialog.appendChild(card);
    backdrop.appendChild(dialog);

    ui = { backdrop: backdrop, card: card, title: title, sub: sub, count: count, prev: prev, next: next,
           list: list, idx: idx, lastFocus: document.activeElement, raf: 0 };

    ui.onKey = function (e) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
      const tag = (e.target && e.target.tagName) || "";
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(tag)) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); show(ui.idx - 1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); show(ui.idx + 1); }
    };
    ui.onResize = function () {
      if (!ui || ui.raf) return;
      ui.raf = requestAnimationFrame(function () {
        if (!ui) return;
        ui.raf = 0;
        ui.card._fixedHeight = popupHeight();
        drawPlot(ui.card, ui.card._item, currentPreset);
      });
    };
    prev.addEventListener("click", function () { show(ui.idx - 1); });
    next.addEventListener("click", function () { show(ui.idx + 1); });
    closeBtn.addEventListener("click", close);
    backdrop.addEventListener("mousedown", function (e) { if (e.target === backdrop) close(); });
    document.addEventListener("keydown", ui.onKey, true);
    window.addEventListener("resize", ui.onResize);

    document.body.appendChild(backdrop);
    document.body.style.overflow = "hidden";
    show(idx);
    closeBtn.focus();
  }

  function close() {
    if (!ui) return;
    const u = ui;
    ui = null;
    document.removeEventListener("keydown", u.onKey, true);
    window.removeEventListener("resize", u.onResize);
    const area = u.card.querySelector(".plot-area");
    if (area && typeof Plotly !== "undefined") { try { Plotly.purge(area); } catch (e) { /* ignore */ } }
    if (u.backdrop.parentNode) u.backdrop.parentNode.removeChild(u.backdrop);
    document.body.style.overflow = "";
    if (u.lastFocus && u.lastFocus.focus) { try { u.lastFocus.focus(); } catch (e) { /* ignore */ } }
  }

  const css = document.createElement("style");
  css.textContent =
    ".px-backdrop{position:fixed;top:0;left:0;right:0;bottom:0;z-index:2000;background:rgba(18,35,49,.58);display:flex;align-items:center;justify-content:center}" +
    ".px-dialog{background:#fff;border-radius:16px;box-shadow:0 24px 70px rgba(0,0,0,.38);width:96vw;max-width:2000px;max-height:96vh;display:flex;flex-direction:column;overflow:hidden}" +
    ".px-head{display:flex;align-items:center;gap:14px;padding:10px 16px;border-bottom:1px solid var(--line,#dbe5e9);flex:0 0 auto}" +
    ".px-title{flex:1 1 auto;min-width:0}" +
    ".px-title strong{display:block;font-size:15px;color:var(--ink,#122331);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
    ".px-title small{display:block;font-size:11px;color:var(--ink-faint,#6b7f8b);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
    ".px-nav{display:inline-flex;align-items:center;gap:8px}" +
    ".px-count{font-size:12px;color:var(--ink-soft,#334957);min-width:44px;text-align:center}" +
    ".px-card{flex:1 1 auto;overflow:auto;margin:0!important;border:0!important;box-shadow:none!important;border-radius:0!important;padding:6px 12px 12px!important}";
  document.head.appendChild(css);

  return { config: config, open: open, close: close };
})();
