#!/usr/bin/env python3
"""
build_monthly_files.py -- write the 24MS viewer files that replace the per-slot parquet files.

Run AFTER   python scripts/prepare_24ms.py --src data/model_runs.parquet --out data/24ms --no-slot-files
(prepare_24ms.py still writes catalog.json, coverage.json, area_capacity.json; this script reads catalog.json.)

Writes, under --site-data (default data/24ms):
  history.parquet             slot, month, value   observed history, ALL slots (rewritten each run)
  months/<YYYY-MM>.parquet    slot, month, trace, mrid, run_month, value
                              ALL slots, every scenario the catalog lists for that study month (carried-forward Max
                              included, rows before the study month dropped). Written once; skipped if it exists.
  evolution/<YYYY>.parquet    same columns; ELEVATION slots, Most Probable runs of the studies run in calendar year YYYY.
                              Only the newest year's file is rewritten each run.

Usage
    python scripts/build_monthly_files.py --src data/model_runs.parquet --site-data data/24ms
    python scripts/build_monthly_files.py --rebuild-months 2025-01 2025-02     # after correcting those runs
    python scripts/build_monthly_files.py --rebuild                            # everything
"""
import argparse
import json
import sys
from pathlib import Path

import pandas as pd

EVO_MONTHS = 36          # window used by the Year Evolution view


def read_parquet(path):
    try:
        import pyarrow  # noqa: F401
        return pd.read_parquet(path)
    except ImportError:
        import duckdb
        return duckdb.sql("SELECT * FROM read_parquet('%s')" % str(path).replace("'", "''")).df()


def write_parquet(df, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        import pyarrow  # noqa: F401
        df.to_parquet(path, engine="pyarrow", compression="snappy", index=False)
    except ImportError:
        import duckdb
        con = duckdb.connect()
        con.register("d", df)
        con.execute("COPY d TO '%s' (FORMAT PARQUET, COMPRESSION SNAPPY)" % str(path).replace("'", "''"))


def add_months(ym, n):
    t = int(ym[:4]) * 12 + int(ym[5:7]) - 1 + n
    return "%04d-%02d" % (t // 12, t % 12 + 1)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", default="data/model_runs.parquet")
    ap.add_argument("--site-data", default="data/24ms")
    ap.add_argument("--rebuild", action="store_true", help="rewrite every monthly and evolution file")
    ap.add_argument("--rebuild-months", nargs="*", default=[], metavar="YYYY-MM",
                    help="rewrite these study months (and the evolution file of their year)")
    a = ap.parse_args()

    base = Path(a.site_data)
    cat_path = base / "catalog.json"
    if not cat_path.exists():
        sys.exit("catalog.json not found in %s -- run prepare_24ms.py first" % base)
    cat = json.loads(cat_path.read_text(encoding="utf-8"))
    study = {s["run_month"]: s for s in cat["study_months"]}
    elev = {s["name"] for s in cat["slots"] if s.get("kind") == "elevation"}
    redo = set(a.rebuild_months)
    bad = sorted(m for m in redo if m not in study)
    if bad:
        sys.exit("not study months in the catalog: %s" % bad)

    df = read_parquet(a.src)
    need = {"slot", "Date", "Trace", "mrid", "run_month", "value", "is_historical"}
    if need - set(df.columns):
        sys.exit("missing columns: %s" % sorted(need - set(df.columns)))
    df["month"] = pd.to_datetime(df["Date"]).dt.strftime("%Y-%m")
    df["mrid"] = pd.to_numeric(df["mrid"]).astype("Int64")
    df["run_month"] = df["run_month"].astype("string")
    df["is_historical"] = df["is_historical"].astype(bool)
    df["value"] = pd.to_numeric(df["value"]).astype(float)
    df["trace"] = df["Trace"].astype(str)
    df = df.drop_duplicates(["slot", "month", "trace", "mrid", "run_month"], keep="last")

    hist = df[df["is_historical"] & df["mrid"].isna()][["slot", "month", "value"]]
    hist = hist.drop_duplicates(["slot", "month"], keep="last").sort_values(["slot", "month"]).reset_index(drop=True)
    write_parquet(hist, base / "history.parquet")

    proj = df[df["mrid"].notna() & ~df["is_historical"]]
    by_mrid = {int(m): g for m, g in proj.groupby("mrid")}
    cols = ["slot", "month", "trace", "mrid", "run_month", "value"]

    def finish(parts, keep):
        out = pd.concat(parts, ignore_index=True)
        out = out[keep(out)].copy()
        out["mrid"] = out["mrid"].astype("int32")
        out["run_month"] = out["run_month"].astype(str)
        return out[cols].sort_values(["slot", "mrid", "month"]).reset_index(drop=True)

    wrote = skipped = empty = 0
    for S in sorted(study):
        path = base / "months" / ("%s.parquet" % S)
        if path.exists() and not a.rebuild and S not in redo:
            skipped += 1
            continue
        mrids = sorted({int(sc["mrid"]) for sc in study[S]["scenarios"]})
        parts = [by_mrid[m] for m in mrids if m in by_mrid]
        if not parts:
            print("WARNING: no rows for study %s (MRIDs %s)" % (S, mrids))
            empty += 1
            continue
        write_parquet(finish(parts, lambda t, S=S: t["month"] >= S), path)
        wrote += 1

    years = sorted({S[:4] for S in study})
    newest = years[-1]
    ev_wrote = ev_skipped = 0
    for Y in years:
        path = base / "evolution" / ("%s.parquet" % Y)
        year_redo = any(m[:4] == Y for m in redo)
        if path.exists() and Y != newest and not a.rebuild and not year_redo:
            ev_skipped += 1
            continue
        parts = []
        for S in sorted(study):
            if S[:4] != Y:
                continue
            for sc in study[S]["scenarios"]:
                if sc["role"] != "most" or sc.get("carried") or int(sc["mrid"]) not in by_mrid:
                    continue
                g = by_mrid[int(sc["mrid"])]
                g = g[g["slot"].isin(elev) & (g["month"] >= S) & (g["month"] <= add_months(S, EVO_MONTHS - 1))]
                if len(g):
                    parts.append(g)
        if not parts:
            print("note: no Most Probable elevation rows for %s" % Y)
            continue
        write_parquet(finish(parts, lambda t: t["month"].notna()), path)
        ev_wrote += 1

    print("history.parquet     : %d rows, %d slots, %s .. %s" % (len(hist), hist.slot.nunique(), hist.month.min(), hist.month.max()))
    print("months/             : %d written, %d skipped (already exist)%s" % (wrote, skipped, ", %d without data" % empty if empty else ""))
    print("evolution/          : %d written, %d skipped; %d elevation slots" % (ev_wrote, ev_skipped, len(elev)))


if __name__ == "__main__":
    main()
