#!/usr/bin/env python3
"""
update_24ms.py -- one command for the monthly update:
  1. find CSV runs that are not yet in model_runs.parquet
  2. back up the parquet, download only those months and merge into a temp file
  3. check download_report.csv and the merged file; stop (parquet untouched) if anything is wrong
  4. swap the new parquet in
  5. run prepare_24ms.py to rebuild the dashboard files

Usage (run from the folder holding the scripts):
    python update_24ms.py
    python update_24ms.py --stitch --overrides slot_overrides.json
    python update_24ms.py --since 2025-01 --until 2025-02     # force a month range (e.g. after fixing an MRID)
    python update_24ms.py --dry-run                           # show what would be done

Fixing a wrong MRID: remove that run's old rows from the parquet first (see the notes in the guide),
then run with --since/--until for that month.
"""
import argparse
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

import pandas as pd

MONTHS = {m: i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July",
     "August", "September", "October", "November", "December"], 1)}


def csv_runs(path):
    df = pd.read_csv(path, encoding="utf-8-sig")
    df["month_num"] = df["Month"].str.strip().map(MONTHS)
    df["run_month"] = df["Year"].astype(int).astype(str) + "-" + df["month_num"].astype(int).map("{:02d}".format)
    df["mrid"] = df["Model Run ID"].astype(int)
    dup = df[df.duplicated("mrid", keep=False)]
    return df, dup


def run(cmd, dry):
    print("\n$ " + " ".join(str(c) for c in cmd))
    if dry:
        return
    r = subprocess.run([str(c) for c in cmd])
    if r.returncode != 0:
        sys.exit(f"Step failed (exit {r.returncode}); parquet was not replaced.")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--csv", default="model-run-ids.csv")
    ap.add_argument("--parquet", default="model_runs.parquet")
    ap.add_argument("--downloader", default="download_runs_to_parquet.py")
    ap.add_argument("--prepare", default="prepare_24ms.py")
    ap.add_argument("--site-out", default="data/24ms", help="output folder for prepare_24ms.py")
    ap.add_argument("--overrides", help="slot_overrides.json for prepare_24ms.py")
    ap.add_argument("--report", default="download_report.csv")
    ap.add_argument("--backup-dir", default="parquet_backups")
    ap.add_argument("--cache-dir", help="default: hdb_cache_<YYYYMM of the first month downloaded>")
    ap.add_argument("--since")
    ap.add_argument("--until")
    ap.add_argument("--stitch", action="store_true")
    ap.add_argument("--skip-prepare", action="store_true")
    ap.add_argument("--force", action="store_true", help="continue even if the report has problems")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    pq = Path(a.parquet)
    runs, dup = csv_runs(a.csv)
    if len(dup):
        print("WARNING: duplicate MRIDs in the CSV (the downloader keeps the first of each):")
        print(dup[["Year", "Month", "File name", "Model Run ID"]].to_string(index=False))

    have = set()
    if pq.exists():
        have = set(pd.read_parquet(pq, columns=["mrid"])["mrid"].dropna().astype(int))
    new = runs[~runs["mrid"].isin(have)].drop_duplicates("mrid")

    since, until = a.since, a.until
    if not since:
        if new.empty:
            print("Nothing new: every CSV run is already in the parquet. Use --since/--until to force a month.")
        else:
            since = new["run_month"].min()
            until = until or new["run_month"].max()
    if not since:
        sys.exit(0)

    sel = runs[(runs["run_month"] >= since) & (runs["run_month"] <= (until or "9999-12"))]
    print(f"New MRIDs not in parquet: {len(new)}; downloading run months {since} to {until or 'latest'} ({len(sel)} CSV rows)")

    tmp = pq.with_name(pq.stem + ".new.parquet")
    cmd = [sys.executable, a.downloader, "--csv", a.csv, "--since", since,
           "--cache-dir", a.cache_dir or f"hdb_cache_{since.replace('-', '')}",
           "--report", a.report, "--out", tmp]
    if until:
        cmd += ["--until", until]
    if pq.exists():
        cmd += ["--append-to", pq]
    if a.stitch:
        cmd.append("--stitch")
    run(cmd, a.dry_run)

    if not a.dry_run:
        rep = pd.read_csv(a.report)
        bad = rep[rep["status"] != "ok"]
        notes = rep[rep["notes"].notna() & (rep["status"] == "ok")]
        if len(notes):
            print(f"\n{len(notes)} report rows are ok but have notes; review {a.report}.")
        if len(bad):
            print(bad[["mrid", "run_month", "trace", "rows", "status", "notes"]].to_string(index=False))
            if not a.force:
                sys.exit(f"\n{len(bad)} report rows not ok. Parquet NOT replaced ({tmp} kept for review). Use --force to override.")

        merged = pd.read_parquet(tmp)
        key = ["slot", "Date", "Trace", "mrid", "run_month"]
        d = int(merged.duplicated(key).sum())
        got = set(merged["mrid"].dropna().astype(int))
        missing = [int(m) for m in sel["mrid"] if m not in got]
        if d or (missing and not a.force):
            sys.exit(f"Check failed: {d} duplicate keys; MRIDs missing from merged file: {missing}. Parquet NOT replaced.")

        if pq.exists():
            Path(a.backup_dir).mkdir(exist_ok=True)
            b = Path(a.backup_dir) / f"{pq.stem}_{datetime.now():%Y%m%d_%H%M%S}.parquet"
            shutil.copy2(pq, b)
            print(f"Backup: {b}")
        tmp.replace(pq)
        print(f"Updated {pq}: {len(merged):,} rows, {len(got)} runs")

    if not a.skip_prepare:
        cmd = [sys.executable, a.prepare, "--src", pq, "--out", a.site_out]
        if a.overrides:
            cmd += ["--overrides", a.overrides]
        run(cmd, a.dry_run)
    print("\nDone." if not a.dry_run else "\nDry run only.")


if __name__ == "__main__":
    main()
