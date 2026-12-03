"use strict";

/* =========================================================================
 * ms24-config.js -- settings for the 24-Month Study (24MS) viewer.  EDIT HERE.
 * Everything that is a matter of taste or of your data lives in this file;
 * ms24-data.js / ms24-plots.js / ms24-dashboard.js contain no site-specific values.
 * ========================================================================= */
const MS24_CONFIG = {
  /* folder written by prepare_24ms.py (relative to 24ms.html) */
  dataDir: "./data/24ms/",

  /* logo composited onto exported PNGs (bottom right). Put the file here, or change the path. */
  logoPath: "./assets/BofR-vert.png",

  /* months of observed history shown before the study month (user can change it on the page) */
  defaultHistMonths: 7,

  /* slots plotted when the page opens (full slot names as in the parquet file) */
  defaultSlotNames: ["Powell.Pool Elevation", "Mead.Pool Elevation"],

  /* plot height (px) and columns on screen.
   * One column is ~1,176 px wide, so 1260 keeps the same proportions as the old 2-column plots (578 x 620). */
  plotHeight: 800,
  defaultColumns: 1,

  /* PNG export size (px). scale 2 = sharper image. */
  exportWidth: 1400,
  exportHeight: 1070,
  exportScale: 2,
  logoExportWidth: 100,                 // logo width in the exported image (px, before scale)

  /* colours (same as the R plots) */
  colors: {
    historical: "#333333",              // R grey20
    min: "#DA3139",                     // Min-6maf
    most6: "#5ed45e",                   // Most-6maf
    most7: "#2E8B57",                   // Most-7maf
    mostOther: "#26AE44",               // Most Probable with no 6/7 maf label (older studies)
    max: "#1C39BB",                     // Max-7maf
    maxOther: "#104E8B",                // Max with no release label (older studies)
    band: "rgba(205, 188, 140, 0.30)",  // shaded Min-Max band
    lastObserved: "#111111",
    december: "rgba(244, 196, 48, 0.75)",
    threshold: "#222222",
  },

  /* name used in chart titles for each reservoir group (catalog "group"); default = the group name */
  groupTitles: {
    "Powell": "Lake Powell", "Lake Mead": "Lake Mead", "Lake Mohave": "Lake Mohave", "Lake Havasu": "Lake Havasu",
    "Blue Mesa": "Blue Mesa Reservoir", "Crystal": "Crystal Reservoir", "Flaming Gorge": "Flaming Gorge Reservoir",
    "Fontenelle": "Fontenelle Reservoir", "Morrow Point": "Morrow Point Reservoir", "Navajo": "Navajo Reservoir",
    "Taylor Park": "Taylor Park Reservoir", "Vallecito": "Vallecito Reservoir",
  },

  /* Threshold / reference lines pre-loaded for a slot. Same text format as the ESP plots:
   *   value | label | color | dash | width | axis      (one per line; axis x = vertical line at a month YYYY-MM)
   * Users can edit them on each plot ("Settings"); their edits are remembered in the browser.
   * Leave the label out entirely ("1035") for the default "Elevation 1,035 ft"; leave it empty ("1035 | | #222222") for no label. */
  defaultThresholds: {
    "Mead.Pool Elevation": [
      "1035 | Elevation 1,035 ft | #222222 | dash | 1.2",
      "1025 | Elevation 1,025 ft | #222222 | dash | 1.2",
      "1010 | Elevation 1,010 ft | #222222 | dash | 1.2",
      "1000 | Elevation 1,000 ft | #222222 | dash | 1.2",
    ].join("\n"),
    "Powell.Pool Elevation": [
      "3510 | Protection Elevation | #c0392b | dash | 1.25",
      "3490 | Minimum Power Pool | #c0392b | dash | 1.25",
    ].join("\n"),
  },

  /* Quick sets in the "Add / Remove Plots" menu. Give slot names, or groups (every pool elevation of those groups). */
  quickSets: [
    { id: "mainstem", name: "Powell + Mead elevations", slots: ["Powell.Pool Elevation", "Mead.Pool Elevation"] },
    { id: "upper", name: "Upper Basin elevations",
      groups: ["Blue Mesa", "Crystal", "Flaming Gorge", "Fontenelle", "Morrow Point", "Navajo", "Powell", "Taylor Park", "Vallecito"], kind: "elevation" },
    { id: "lower", name: "Lower Basin elevations", groups: ["Lake Mead", "Lake Mohave", "Lake Havasu"], kind: "elevation" },
    { id: "all-elev", name: "All pool elevations", kind: "elevation" },
    { id: "powell-flows", name: "Powell: inflow, release, storage", groups: ["Powell"], labels: ["Inflow", "Total release", "Storage"] },
    { id: "mead-flows", name: "Mead: inflow, release, storage", groups: ["Lake Mead"], labels: ["Side inflow", "Total release", "Storage"] },
  ],

  maxSlots: 12,
};
