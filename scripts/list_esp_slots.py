#!/usr/bin/env python3
"""
list_esp_slots.py -- list the slots in one ESP run parquet file (or every .parquet in a folder).

The ESP parquet files written by convert_to_parquet.py have one row per slot value, with the columns
object_slot ("Powell.Pool Elevation"), object_name, slot_name, unit, timestep_type, rdf_source, trace_number,
period_date, value.

Usage
    python scripts/list_esp_slots.py data/runs/2026-07.parquet
    python scripts/list_esp_slots.py data/runs                       # every month file in the folder
    python scripts/list_esp_slots.py data/runs/2026-07.parquet --out esp_slots.csv
    python scripts/list_esp_slots.py data/runs/2026-07.parquet --catalog data/24ms/catalog.json

Prints one line per slot and writes a CSV (default esp_slots.csv). With --catalog, also marks which ESP slots have
the same name in the 24-Month Study catalog and whether the units agree (these are the slots the 24MS overlay can use).
"""
import argparse
import json
import sys
from pathlib import Path

import pandas as pd

WANT = ["object_slot", "object_name", "slot_name", "unit", "timestep_type", "rdf_source",
        "trace_number", "period_date", "model_run_month"]


def read_cols(path):
    try:
        import pyarrow.parquet as pq
        have = set(pq.ParquetFile(path).schema_arrow.names)
        cols = [c for c in WANT if c in have]
        return pd.read_parquet(path, columns=cols)
    except ImportError:
        import duckdb
        have = [r[0] for r in duckdb.sql("DESCRIBE SELECT * FROM read_parquet('%s')" % str(path).replace("'", "''")).fetchall()]
        cols = [c for c in WANT if c in have]
        return duckdb.sql("SELECT %s FROM read_parquet('%s')" % (", ".join(cols), str(path).replace("'", "''"))).df()


def summarize(df, label):
    if "object_slot" not in df.columns:
        if {"object_name", "slot_name"} <= set(df.columns):
            df["object_slot"] = df["object_name"].astype(str) + "." + df["slot_name"].astype(str)
        else:
            sys.exit("%s: no object_slot (or object_name + slot_name) column" % label)
    for c in df.columns:                      # category columns -> plain strings so groupby is simple
        if str(df[c].dtype) == "category":
            df[c] = df[c].astype(str)
    keys = [c for c in ["object_slot", "object_name", "slot_name", "unit", "timestep_type"] if c in df.columns]
    g = df.groupby(keys, dropna=False, sort=True)
    out = g.size().rename("rows").reset_index()
    if "trace_number" in df.columns:
        out["traces"] = g["trace_number"].nunique().values
    if "period_date" in df.columns:
        out["first_date"] = g["period_date"].min().values
        out["last_date"] = g["period_date"].max().values
    if "rdf_source" in df.columns:
        out["rdf_source"] = g["rdf_source"].agg(lambda s: ";".join(sorted(set(s)))).values
    out.insert(0, "file", label)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("path", help="an ESP .parquet file, or a folder of them")
    ap.add_argument("--out", default="esp_slots.csv", help="CSV to write (default esp_slots.csv)")
    ap.add_argument("--catalog", help="data/24ms/catalog.json: flag slots that also exist in the 24-Month Study")
    ap.add_argument("--quiet", action="store_true", help="do not print the table")
    a = ap.parse_args()

    p = Path(a.path)
    files = sorted(p.glob("*.parquet")) if p.is_dir() else [p]
    if not files or not all(f.exists() for f in files):
        sys.exit("no parquet file found at %s" % p)

    parts = [summarize(read_cols(f), f.name) for f in files]
    res = pd.concat(parts, ignore_index=True)

    if len(files) > 1:                          # folder: which month files contain each slot
        res = (res.groupby([c for c in ["object_slot", "object_name", "slot_name", "unit", "timestep_type"] if c in res.columns], dropna=False)
                  .agg(files=("file", "nunique"), first_file=("file", "min"), last_file=("file", "max"), rows=("rows", "sum"))
                  .reset_index().sort_values("object_slot"))
    else:
        res = res.drop(columns=["file"]).sort_values("object_slot")

    if a.catalog:
        cat = json.loads(Path(a.catalog).read_text(encoding="utf-8"))
        ms = {s["name"]: s for s in cat["slots"]}
        def flag(r):
            m = ms.get(r["object_slot"])
            if not m:
                return "not in 24MS"
            return "in 24MS (unit %s)" % (m.get("unit") or "?")
        res["in_24ms"] = res.apply(flag, axis=1)

    res.to_csv(a.out, index=False)
    if not a.quiet:
        with pd.option_context("display.max_rows", None, "display.max_columns", None, "display.width", 220, "display.max_colwidth", 60):
            print(res.to_string(index=False))
    print("\n%d slots from %d file(s); written to %s" % (res["object_slot"].nunique(), len(files), a.out))


if __name__ == "__main__":
    main()
