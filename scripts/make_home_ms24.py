#!/usr/bin/env python3
"""
make_home_ms24.py -- refresh the 24-Month Study preview on the main menu (index.html).

Rebuilds ONLY the "ms24" part of data/home.json from catalog.json, history.parquet and
months/<latest study>.parquet. Every other key (such as "esp") is left as it was.

Usage (run from the repo root, after build_monthly_files.py):
    python scripts/make_home_ms24.py
    python scripts/make_home_ms24.py --slot "Powell.Pool Elevation" --label "Lake Powell Pool Elevation"
"""
import argparse
import datetime as dt
import json
import math
from pathlib import Path

import pandas as pd


def read_parquet(path):
    try:
        import pyarrow  # noqa: F401
        return pd.read_parquet(path)
    except ImportError:
        import duckdb
        return duckdb.sql("SELECT * FROM read_parquet('%s')" % str(path).replace("'", "''")).df()


def add_months(ym, n):
    t = int(ym[:4]) * 12 + int(ym[5:7]) - 1 + n
    return "%04d-%02d" % (t // 12, t % 12 + 1)


def scenario_name(role, rel):
    if role == "min":
        return "Min"
    if role == "max":
        return "Max"
    return "Most" if rel is None else "Most %g maf" % rel


def clean(v):
    return None if v is None or (isinstance(v, float) and not math.isfinite(v)) else round(float(v), 3)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--site-data", default="data/24ms")
    ap.add_argument("--home", default="data/home.json")
    ap.add_argument("--slot", default="Powell.Pool Elevation")
    ap.add_argument("--label", default="Lake Powell Pool Elevation")
    ap.add_argument("--hist-months", type=int, default=8, help="observed months shown before the study month")
    a = ap.parse_args()

    base = Path(a.site_data)
    cat = json.loads((base / "catalog.json").read_text(encoding="utf-8"))
    meta = next((s for s in cat["slots"] if s["name"] == a.slot), None)
    if meta is None:
        raise SystemExit("slot not found in catalog: %s" % a.slot)
    if not cat["study_months"]:
        raise SystemExit("catalog has no study months")
    sm = cat["study_months"][-1]
    S = sm["run_month"]
    scale = float(meta.get("scale", 1) or 1)

    h = read_parquet(base / "history.parquet")
    h = h[h["slot"] == a.slot].drop_duplicates("month", keep="last")
    hist_map = dict(zip(h["month"], h["value"] * scale))
    df = read_parquet(base / "months" / ("%s.parquet" % S))
    df = df[df["slot"] == a.slot]

    hist_months = [add_months(S, -k) for k in range(a.hist_months, 0, -1)]
    last_obs_m = next((m for m in reversed(hist_months) if m in hist_map), None)
    if last_obs_m is None:
        raise SystemExit("no observed history before %s for %s" % (S, a.slot))

    scen_maps = {}
    for sc in sm["scenarios"]:
        name = scenario_name(sc["role"], sc.get("release_maf"))
        if name in scen_maps:
            name = "%s (%s)" % (name, sc["mrid"])
        r = df[(df["mrid"] == sc["mrid"]) & (df["month"] >= S)]
        if not r.empty:
            scen_maps[name] = dict(zip(r["month"], r["value"] * scale))
    if not scen_maps:
        raise SystemExit("no scenario rows for %s in study month %s" % (a.slot, S))

    proj_months = sorted({m for mp in scen_maps.values() for m in mp})
    months = hist_months + [m for m in proj_months if m > hist_months[-1]]
    if hist_months[-1] != last_obs_m:
        months = [m for m in months if m <= last_obs_m or m >= S]

    sec = {"label": a.label, "unit": meta.get("unit") or "ft", "run": S, "months": months,
           "hist": [clean(hist_map.get(m)) if m <= last_obs_m else None for m in months],
           "scen": {}, "last_obs": {"month": last_obs_m, "value": clean(hist_map[last_obs_m])}}
    for name, mp in scen_maps.items():
        arr = [clean(mp[m]) if m in mp else None for m in months]
        arr[months.index(last_obs_m)] = clean(hist_map[last_obs_m])
        sec["scen"][name] = arr

    home_path = Path(a.home)
    home = json.loads(home_path.read_text(encoding="utf-8")) if home_path.exists() else {}
    home["ms24"] = sec
    home["ms24_generated"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    home_path.parent.mkdir(parents=True, exist_ok=True)
    home_path.write_text(json.dumps(home, separators=(",", ":")), encoding="utf-8")
    print("Wrote ms24 to %s: study month %s, %d months, scenarios: %s, last observed %s"
          % (home_path, S, len(months), ", ".join(sec["scen"]), last_obs_m))


if __name__ == "__main__":
    main()
