#!/usr/bin/env python3
"""
prepare_24ms.py (v2) -- turn the big long-format 24-Month Study file (model_runs.parquet) into small,
dashboard-ready files for a STATIC site (GitHub Pages).

Why: the browser should only download what the user selects. Instead of one 1.1M-row file, this writes

    <out>/catalog.json            slots, runs, and for every study month the scenarios to plot
                                  (Max carry-forward already resolved), observed-history span
    <out>/slots/<slot-id>.parquet one small file per slot: observed history + every run for that slot
    <out>/coverage.json           rows per (slot, run month) for the data-coverage heatmap (loaded lazily)
    <out>/area_capacity.json      elevation -> storage tables (for the storage axis), when found
    <out>/slot_report.csv         one line per slot (label, kind, unit guess ...) to REVIEW; not used by the website

Per-slot columns:  month (YYYY-MM, END-of-period month) | trace | mrid (nullable int32) |
                   run_month (YYYY-MM, null for history) | value | is_historical
Rows are sorted history first, then by run_month, mrid, month. Snappy compression (decodable by hyparquet).

Usage
    python prepare_24ms.py --src model_runs.parquet --out data/24ms --overrides slot_overrides.json

Area-capacity tables: the two files meadElevationVolume.csv / powellElevationVolume.csv are looked for in the
current folder, the script's folder and the source file's folder. Anywhere else:
    --area-capacity "Mead.Pool Elevation=C:/path/meadElevationVolume.csv"

Needs pandas + (pyarrow OR duckdb).
"""
import argparse, datetime as dt, hashlib, json, re, shutil, sys
from pathlib import Path
import numpy as np
import pandas as pd

MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August",
               "September", "October", "November", "December"]
TRACE_RE = re.compile(r"^\s*24MS\s+(Min|Most|Max)(?:-(\d+(?:\.\d+)?)maf)?\s*$", re.I)
SCENARIO_NAME = {"min": "Probable Minimum", "most": "Most Probable", "max": "Probable Maximum"}
ROLE_ORDER = ["min", "most", "max"]
DEFAULT_GROUP_ALIASES = {"Mead": "Lake Mead"}          # elevation slot is "Mead.*", every other Mead slot is "Lake Mead.*"
DEFAULT_AREA_CAPACITY = {"Mead.Pool Elevation": "meadElevationVolume.csv",
                         "Powell.Pool Elevation": "powellElevationVolume.csv"}
KIND_ORDER = ["elevation", "storage", "inflow", "release", "evaporation", "delivery", "power", "other"]

# ----------------------------------------------------------------------------- parquet I/O
def read_parquet(path):
    try:
        import pyarrow  # noqa: F401
        return pd.read_parquet(path)
    except ImportError:
        import duckdb
        return duckdb.sql("SELECT * FROM read_parquet('%s')" % str(path).replace("'", "''")).df()

def write_parquet(df, path):
    try:
        import pyarrow  # noqa: F401
        df.to_parquet(path, engine="pyarrow", compression="snappy", index=False)
    except ImportError:
        import duckdb
        con = duckdb.connect(); con.register("d", df)
        con.execute("COPY d TO '%s' (FORMAT PARQUET, COMPRESSION SNAPPY)" % str(path).replace("'", "''"))

# ----------------------------------------------------------------------------- classification
def parse_trace(trace):
    """-> (role, release_maf). role: hist | min | most | max | other"""
    if str(trace).strip().lower() == "historical":
        return "hist", None
    m = TRACE_RE.match(str(trace))
    if not m:
        return "other", None
    return m.group(1).lower(), (float(m.group(2)) if m.group(2) else None)

def split_slot(name):
    obj, _, dtype = name.partition(".")
    return (obj, dtype) if dtype else ("Other", name)

def kind_of(dtype):
    d = dtype.lower()
    if "pool elevation" in d or "ws elevation" in d: return "elevation"
    if d.startswith("storage") or "change in reservoir storage" in d or "bank storage" in d: return "storage"
    if "evaporation" in d: return "evaporation"
    if "inflow" in d: return "inflow"
    if "release" in d or "spill" in d or d.startswith("volume of flow") or d.startswith("average total release"): return "release"
    if "diversion" in d or "delivery" in d or "requirement" in d or "wet water" in d or "pumping" in d: return "delivery"
    if "energy" in d or "capacity" in d or "maintenance factor" in d or "headwater" in d: return "power"
    return "other"

def unit_guess(dtype, kind):
    d = dtype.lower()
    if kind == "elevation" or "headwater" in d: return "ft"
    if "maintenance factor" in d: return "fraction"
    if "energy conversion" in d: return "kWh/af"
    if "generation capacity" in d: return "MW"
    if "energy" in d: return "MWh"
    if d.startswith("average") or "wet water flow" in d: return "cfs"
    if kind in ("storage", "inflow", "release", "evaporation", "delivery") or d.startswith("volume of"): return "acre-ft"
    return ""

def friendly_label(dtype):
    s = re.sub(r"\s*\(SDI\s*\d+\)\s*$", "", dtype)
    s = re.sub(r"\s*\(sum of [^)]*\)", "", s)
    s = s.replace(", end of period primary reading", "").replace(", end of period reading", "")
    s = s.replace("reservoir ws elevation", "Pool Elevation")
    s = re.sub(r"^volume of ", "", s)
    s = s.strip()
    return s[:1].upper() + s[1:] if s else dtype

def slug(name):
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:60].strip("-")
    return "%s-%s" % (base or "slot", hashlib.md5(name.encode("utf-8")).hexdigest()[:6])

# ----------------------------------------------------------------------------- study months
def scenario_entry(r, carried, label_month):
    y, m = int(label_month[:4]), int(label_month[5:7])
    rel = None if pd.isna(r.release_maf) else float(r.release_maf)
    label = "%s %d %s" % (MONTH_NAMES[m - 1], y, SCENARIO_NAME[r.role])
    if rel is not None: label += " (%.1f maf release)" % rel
    return {"role": r.role, "mrid": int(r.mrid), "trace": r.trace, "release_maf": rel, "label": label,
            "run_month": r.run_month, "carried": bool(carried)}

def build_study_months(runs, hist_months):
    """For each run month: the scenarios to plot. Max is only modelled in some months, so otherwise the latest
    earlier Max run is carried forward (the dashboard drops its rows before the study month)."""
    out = []
    for s in sorted(runs.run_month.unique()):
        cur = runs[runs.run_month == s]
        scen = []
        for role in ROLE_ORDER:
            sel = cur[cur.role == role].sort_values(["release_maf", "mrid"], na_position="first")
            for r in sel.itertuples():
                scen.append(scenario_entry(r, False, r.run_month))
            if role == "max" and sel.empty:
                prev = runs[(runs.role == "max") & (runs.run_month < s)]
                if not prev.empty:
                    lm = prev.run_month.max()
                    for r in prev[prev.run_month == lm].sort_values(["release_maf", "mrid"], na_position="first").itertuples():
                        scen.append(scenario_entry(r, True, lm))
        before = [h for h in hist_months if h < s]
        out.append({"run_month": s, "scenarios": scen, "history_end": before[-1] if before else None,
                    "n_slots": int(cur.n_slots.max())})
    return out

def ranges(months):
    """['2011-02','2011-03','2011-05'] -> '2011-02..2011-03, 2011-05'"""
    ms = sorted(set(months)); out, start, prev = [], None, None
    idx = lambda m: int(m[:4]) * 12 + int(m[5:7])
    for m in ms:
        if start is None: start = prev = m
        elif idx(m) == idx(prev) + 1: prev = m
        else: out.append(start if start == prev else "%s..%s" % (start, prev)); start = prev = m
    if start is not None: out.append(start if start == prev else "%s..%s" % (start, prev))
    return ", ".join(out)

# ----------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", required=True, help="model_runs.parquet")
    ap.add_argument("--out", required=True, help="output folder, e.g. data/24ms")
    ap.add_argument("--overrides", help="slot_overrides.json (labels, units, groups); optional")
    ap.add_argument("--area-capacity", action="append", default=[], metavar='"Slot name=file.csv"',
                    help="elevation->storage table for an elevation slot (repeatable)")
    ap.add_argument("--no-slot-files", action="store_true",
                    help="do not write slots/*.parquet (catalog, coverage and the other index files are still written)")
    a = ap.parse_args()

    src, out = Path(a.src), Path(a.out)
    if not src.exists(): sys.exit("source file not found: %s" % src)
    df = read_parquet(src)
    need = {"slot", "Date", "Trace", "mrid", "run_month", "value", "is_historical"}
    if need - set(df.columns): sys.exit("missing columns: %s" % sorted(need - set(df.columns)))
    n_in = len(df)

    df["month"] = pd.to_datetime(df["Date"]).dt.strftime("%Y-%m")      # value is END of this month
    df["mrid"] = pd.to_numeric(df["mrid"]).astype("Int64")
    df["run_month"] = df["run_month"].astype("string")
    df["is_historical"] = df["is_historical"].astype(bool)
    df["value"] = pd.to_numeric(df["value"]).astype(float)
    df["trace"] = df["Trace"].astype(str)
    key = ["slot", "month", "trace", "mrid", "run_month"]
    dups = int(df.duplicated(key).sum())
    if dups: df = df.drop_duplicates(key, keep="last")

    parsed = df["trace"].map(parse_trace)
    df["role"] = parsed.map(lambda t: t[0]); df["release_maf"] = parsed.map(lambda t: t[1])
    other = sorted(df.loc[df.role == "other", "trace"].unique())

    overrides = {}
    if a.overrides and Path(a.overrides).exists():
        overrides = json.loads(Path(a.overrides).read_text(encoding="utf-8"))
    aliases = dict(DEFAULT_GROUP_ALIASES); aliases.update(overrides.get("group_aliases", {}))
    slot_ov = overrides.get("slots", {})

    # --- observed history and runs
    hist_mask = df.is_historical & df.mrid.isna()
    hist_months = sorted(df.loc[hist_mask, "month"].unique())
    proj = df[df.mrid.notna()]
    stitch = int((df.is_historical & df.mrid.notna()).sum())
    runs = (proj.groupby("mrid").agg(run_month=("run_month", "first"), trace=("trace", "first"), role=("role", "first"),
                release_maf=("release_maf", "first"), n_slots=("slot", "nunique"), rows=("value", "size"),
                first=("month", "min"), last=("month", "max")).reset_index().sort_values(["run_month", "mrid"]))
    run_months = sorted(runs.run_month.unique())

    # --- area-capacity tables
    ac_map = dict(DEFAULT_AREA_CAPACITY)
    for item in a.area_capacity:
        k, _, v = item.partition("="); ac_map[k.strip()] = v.strip()
    search_dirs = [Path.cwd(), Path(__file__).resolve().parent, src.resolve().parent]
    ac_json, ac_missing = {}, []
    for sname, fname in ac_map.items():
        cands = [Path(fname)] + [d / fname for d in search_dirs]
        p = next((c for c in cands if c.exists()), None)
        if not p: ac_missing.append("%s -> %s" % (sname, fname)); continue
        t = pd.read_csv(p); t.columns = [c.strip() for c in t.columns]
        t = t[["Elevation", "Storage"]].dropna().sort_values("Elevation")
        if not (t.Elevation.is_monotonic_increasing and np.all(np.diff(t.Storage) > 0)):
            print("WARNING: %s is not strictly increasing; skipped" % p); continue
        ac_json[sname] = {"elevation_unit": "ft", "storage_unit": "acre-ft",
                          "elev": [round(float(x), 3) for x in t.Elevation], "stor": [round(float(x), 2) for x in t.Storage]}

    # --- slot files
    sdir = out / "slots"
    if not a.no_slot_files:
        if sdir.exists(): shutil.rmtree(sdir)
        sdir.mkdir(parents=True, exist_ok=True)
    rm_index = {m: i for i, m in enumerate(run_months)}
    cov, slots_meta = {}, []
    cols = ["month", "trace", "mrid", "run_month", "value", "is_historical"]
    for name, g in df.groupby("slot", sort=True):
        obj, dtype = split_slot(name)
        ov = slot_ov.get(name, {})
        kind = ov.get("kind") or kind_of(dtype)
        sid = slug(name)
        g = g.sort_values(["is_historical", "run_month", "mrid", "month"], ascending=[False, True, True, True])
        if not a.no_slot_files:
            w = g[cols].copy(); w["mrid"] = w["mrid"].astype("Int32")
            write_parquet(w, sdir / (sid + ".parquet"))
        gp = g[g.mrid.notna()]
        counts = [0] * len(run_months)
        for rm, n in gp.groupby("run_month").size().items():
            counts[rm_index[rm]] = int(n)
        cov[sid] = counts
        sdi = re.search(r"\(SDI\s*(\d+)\)\s*$", dtype)
        slots_meta.append({
            "id": sid, "name": name, "object": obj, "group": ov.get("group") or aliases.get(obj, " ".join(obj.split())),
            "data_type": dtype, "sdi": int(sdi.group(1)) if sdi else None,
            "label": ov.get("label") or friendly_label(dtype), "kind": kind,
            "unit": ov.get("unit") if "unit" in ov else unit_guess(dtype, kind),
            "unit_source": "override" if "unit" in ov else "guess", "scale": float(ov.get("scale", 1)),
            "file": "slots/%s.parquet" % sid, "rows": int(len(g)),
            "first": g.month.min(), "last": g.month.max(),
            "n_runs": int(gp.mrid.nunique()), "n_hist": int(g.is_historical.sum()),
            "has_area_capacity": name in ac_json,
        })
    slots_meta.sort(key=lambda s: (s["group"].lower(), KIND_ORDER.index(s["kind"]) if s["kind"] in KIND_ORDER else 99, s["label"].lower()))

    study = build_study_months(runs, hist_months)
    runs_json = [{"mrid": int(r.mrid), "run_month": r.run_month, "trace": r.trace, "role": r.role,
                  "release_maf": None if pd.isna(r.release_maf) else float(r.release_maf), "n_slots": int(r.n_slots),
                  "rows": int(r.rows), "first": r.first, "last": r.last} for r in runs.itertuples()]
    catalog = {
        "version": 1, "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": src.name, "source_rows": int(n_in), "date_semantics": "month keys are END-of-period values (YYYY-MM)",
        "observed": {"first": hist_months[0] if hist_months else None, "last": hist_months[-1] if hist_months else None, "months": len(hist_months)},
        "has_stitch_rows": stitch > 0, "run_months": run_months, "study_months": study, "runs": runs_json, "slots": slots_meta,
        "groups": sorted({s["group"] for s in slots_meta}, key=str.lower),
    }
    out.mkdir(parents=True, exist_ok=True)
    (out / "catalog.json").write_text(json.dumps(catalog, separators=(",", ":")), encoding="utf-8")
    (out / "coverage.json").write_text(json.dumps({"run_months": run_months, "counts": cov}, separators=(",", ":")), encoding="utf-8")
    if ac_json: (out / "area_capacity.json").write_text(json.dumps(ac_json, separators=(",", ":")), encoding="utf-8")
    rep = pd.DataFrame([{k: s[k] for k in ("group", "label", "kind", "unit", "unit_source", "sdi", "name", "n_runs", "first", "last", "has_area_capacity")}
                        for s in slots_meta])
    rep["sdi"] = rep["sdi"].astype("Int64")
    rep.to_csv(out / "slot_report.csv", index=False)

    # --- report (kept short on purpose)
    size = sum(f.stat().st_size for f in out.rglob("*") if f.is_file())
    print("source rows        : %d (duplicates dropped: %d)" % (n_in, dups))
    print("slots / runs       : %d slots, %d runs, %d study months (%s .. %s)" % (len(slots_meta), len(runs), len(study), run_months[0], run_months[-1]))
    print("observed history   : %s .. %s (%d months)" % (hist_months[0], hist_months[-1], len(hist_months)))
    print("output             : %d slot files + catalog/coverage, %.2f MB total" % (len(slots_meta), size / 1e6))
    print("area-capacity      : %s" % (", ".join(ac_json) or "none FOUND"))
    for m in ac_missing:
        print("   not found: %s   (looked in: %s)" % (m, "; ".join(str(d) for d in search_dirs)))
    print("slot review file   : %s" % (out / "slot_report.csv"))
    if other: print("WARNING unrecognised trace labels (treated as 'other', not plotted): %s" % other)
    if stitch: print("note: %d stitch rows (is_historical with mrid) kept in the slot files" % stitch)

    print("\nSlots per run (older runs simply have fewer slots):")
    for n, g in runs.groupby("n_slots"):
        print("   %3d slots: %3d runs  (%s)" % (n, len(g), ranges(g.run_month)))
    top = int(runs.n_slots.max())
    odd = runs[runs.n_slots < 0.9 * top]
    if len(odd):
        print("   -> unusually small runs: %s" % "; ".join("%s %s (%d)" % (r.run_month, r.trace, r.n_slots) for r in odd.itertuples()))

    print("\nStudy-month scenario sets:")
    sets = {}
    for s in study:
        own = sorted({x["role"] for x in s["scenarios"] if not x["carried"]})
        key = "+".join(own) + (" (+ carried max)" if any(x["carried"] for x in s["scenarios"]) else "")
        sets.setdefault(key or "none", []).append(s["run_month"])
    for k, v in sorted(sets.items(), key=lambda kv: -len(kv[1])):
        print("   %-28s %3d months  %s" % (k, len(v), ranges(v) if len(v) <= 60 else "(many)"))
    for s in study:
        roles = {x["role"] for x in s["scenarios"] if not x["carried"]}
        if "most" not in roles:
            tr = sorted(runs[runs.run_month == s["run_month"]].trace.unique())
            print("WARNING %s has no Most Probable run; traces present: %s" % (s["run_month"], tr))
    no_max = [s["run_month"] for s in study if not any(x["role"] == "max" for x in s["scenarios"])]
    if no_max: print("note: no Max available (none earlier to carry forward): %s" % no_max)

if __name__ == "__main__":
    main()
