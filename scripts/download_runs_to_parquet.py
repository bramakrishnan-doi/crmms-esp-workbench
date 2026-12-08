#!/usr/bin/env python3
"""
Download monthly model projections AND observed history for every model run in
model-run-ids.csv (24-Month Study) from BOTH HDB servers (lchdb and uchdb2) and write
a parquet file using the 24MS schema:
  slot, Date, Trace, mrid, run_month, value, is_historical

Series come from the SLOTS list below. Values are stored exactly as HDB returns them
(no scaling).

Install:  pip install pandas pyarrow
Test:     python download_runs_to_parquet.py --since 2026-08 --limit 3
Full run: python download_runs_to_parquet.py
One server only:  python download_runs_to_parquet.py --svr lchdb
Stitch:   python download_runs_to_parquet.py --stitch
Append:   python download_runs_to_parquet.py --append-to existing.parquet --out merged.parquet
"""
import argparse
import csv
import hashlib
import json
import re
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import pandas as pd

BASE_URL = "https://www.usbr.gov/pn-bin/hdb/hdb.pl"
MAX_SDIS_PER_REQUEST = 20

# ---------------------------------------------------------------------------
# Series definitions
# ---------------------------------------------------------------------------
# uchdb2: one entry per reservoir. "elevation" gets the slot name
# "<Reservoir>.Pool Elevation". Every SDI in "other" gets
# "<Reservoir>.<HDB DataTypeName> (SDI <id>)", built from the HDB response.
UCHDB2_RESERVOIRS = {
    "Blue Mesa":     {"elevation": 1923, "other": [1852, 1835, 1770, 2259, 4150, 1915, 1714]},
    "Taylor Park":   {"elevation": 1922, "other": [1834, 1914, 1713]},
    "Morrow Point":  {"elevation": 1924, "other": [1853, 1845, 1836, 1771, 2261, 4154, 1916, 1715]},
    "Crystal":       {"elevation": 1925, "other": [1854, 1846, 1837, 2260, 4158, 1917, 1716, 2262, 1594]},
    "Powell":        {"elevation": 1928, "other": [1856, 1840, 1774, 2216, 4168, 1920, 1712, 1719, 1578]},
    "Flaming Gorge": {"elevation": 1927, "other": [1855, 1839, 1773, 2258, 4165, 1919, 1711, 1718, 1596, 1589]},
    "Fontenelle":    {"elevation": 1926, "other": [1838, 1772, 2257, 4162, 1918, 1717]},
    "Navajo":        {"elevation": 1929, "other": [2388, 2414, 1841, 1775, 2263, 1921, 1720, 1592]},
    "Vallecito":     {"elevation": 1938, "other": [2255, 2264, 1731]},
}

# lchdb: SDIs taken from the six report views. The site name is not known from the SQL,
# so slot names are built from HDB's own SiteName and DataTypeName:
# "<SiteName>.<DataTypeName> (SDI <id>)". Shared SDIs are included once.
LCHDB_VIEWS = {
    "Hoover Report":   [2093, 1776, 2114, 1874, 2066, 2103, 2084, 1721],
    "Davis Report":    [2114, 2094, 1777, 2213, 19269, 2115, 2096, 2100, 2086],
    "Parker Report":   [2115, 2095, 1778, 2116, 2097, 2068, 2069, 2101, 2087, 29107, 29188],
    "Hoover Report 2": [2212, 1863, 1721, 2319, 8906, 2078, 2070, 2074, 2073],
    "Davis Report 2":  [2213, 2166, 2100, 2086, 2098, 8907, 2079, 2071, 2075, 2277],
    "Parker Report 2": [2214, 2146, 2101, 2087, 2099, 8908, 2080, 2072, 2076, 2278],
}

LCHDB_FIXED = [
    {"slot": "Mead.Pool Elevation", "svr": "lchdb", "sdi": 1930},
]

CUSTOM_SLOT_NAMES = {
    # ("uchdb2", 1920): "Powell.Storage",
    # ("lchdb", 2100): "Mohave.Pool Elevation",
}


def build_slots():
    slots, seen = [], set()

    def add(entry):
        key = (entry["svr"], entry["sdi"])
        if key in seen:
            return
        seen.add(key)
        if key in CUSTOM_SLOT_NAMES:
            entry = dict(entry, slot=CUSTOM_SLOT_NAMES[key])
        slots.append(entry)

    for s in LCHDB_FIXED:
        add(dict(s))
    for res, cfg in UCHDB2_RESERVOIRS.items():
        add({"slot": f"{res}.Pool Elevation", "svr": "uchdb2", "sdi": cfg["elevation"],
             "reservoir": res})
        for sdi in cfg["other"]:
            add({"svr": "uchdb2", "sdi": sdi, "reservoir": res})
    for view, sdis in LCHDB_VIEWS.items():
        for sdi in sdis:
            add({"svr": "lchdb", "sdi": sdi, "view": view})
    return slots


SLOTS = build_slots()

HORIZON_MONTHS = 23
HIST_MONTHS = 7
SUFFIX_FROM = (2026, 8)
COLUMNS = ["slot", "Date", "Trace", "mrid", "run_month", "value", "is_historical"]
KEY_COLUMNS = ["slot", "Date", "Trace", "mrid", "run_month"]

MONTHS = {m: i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July",
     "August", "September", "October", "November", "December"], 1)}


def add_months(d, n):
    y, m = divmod(d.year * 12 + d.month - 1 + n, 12)
    return date(y, m + 1, 1)


def fmt_hdb_date(d):
    return f"{d.month:02d}/{d.day:02d}/{d.year}"


def parse_ts(t):
    m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})", t or "")
    return date(int(m.group(3)), int(m.group(1)), int(m.group(2))) if m else None


def scenario_of(filename):
    f = filename.upper()
    if "_MIN" in f:
        return "MIN"
    if "_MAX" in f:
        return "MAX"
    m = re.search(r"_(\d+)_508", f)
    return f"MOST_{m.group(1)}" if m else "MOST"


def trace_label(scenario, run_month):
    if scenario.startswith("MOST_"):
        return f"24MS Most-{scenario.split('_')[1]}maf"
    detailed = (run_month.year, run_month.month) >= SUFFIX_FROM
    if detailed and scenario == "MIN":
        return "24MS Min-6maf"
    if detailed and scenario == "MAX":
        return "24MS Max-7maf"
    return {"MIN": "24MS Min", "MAX": "24MS Max", "MOST": "24MS Most"}[scenario]


def load_runs(csv_path):
    runs, seen, dups = [], {}, []
    with open(csv_path, newline="", encoding="utf-8-sig") as fh:
        for row in csv.DictReader(fh):
            try:
                year = int(row["Year"])
                month = MONTHS[row["Month"].strip()]
                mrid = int(row["Model Run ID"])
                fname = row["File name"].strip()
            except (KeyError, ValueError):
                print(f"Skipping unreadable row: {row}", file=sys.stderr)
                continue
            if mrid in seen:
                dups.append((mrid, seen[mrid], fname))
                continue
            seen[mrid] = fname
            runs.append({"mrid": mrid, "run_month": date(year, month, 1),
                         "scenario": scenario_of(fname), "file": fname})
    return runs, dups


def http_get(url, retries=3, timeout=90):
    last = None
    for attempt in range(retries + 1):
        try:
            req = Request(url, headers={"User-Agent": "hdb-24ms-downloader/1.0",
                                        "Accept": "application/json"})
            with urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8")
        except Exception as exc:
            last = exc
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"request failed: {last}")


def get_json(url, cache_file):
    if cache_file.exists():
        return json.loads(cache_file.read_text(encoding="utf-8"))
    text = http_get(url)
    payload = json.loads(text)
    cache_file.write_text(text, encoding="utf-8")
    return payload


def request_groups():
    by_svr = {}
    for s in SLOTS:
        by_svr.setdefault(s["svr"], []).append(s)
    groups = []
    for svr, slots in by_svr.items():
        for i in range(0, len(slots), MAX_SDIS_PER_REQUEST):
            groups.append((svr, slots[i:i + MAX_SDIS_PER_REQUEST]))
    return groups


def group_tag(svr, slots):
    digest = hashlib.md5(",".join(str(s["sdi"]) for s in slots).encode()).hexdigest()[:8]
    return f"{svr}_{digest}"


def slot_label(slot):
    if slot.get("slot"):
        return slot["slot"]
    return f"{slot.get('reservoir', slot['svr'])}.SDI {slot['sdi']}"


def slot_name(slot, series):
    if slot.get("slot"):
        return slot["slot"]
    series = series or {}
    dtn = (series.get("DataTypeName") or "").strip()
    prefix = slot.get("reservoir") or (series.get("SiteName") or "").strip() or slot["svr"]
    return f"{prefix}.{dtn} (SDI {slot['sdi']})" if dtn else f"{prefix}.SDI {slot['sdi']}"


def process_run(run, horizon, cache_dir):
    rm = run["run_month"]
    end = add_months(rm, horizon)
    trace = trace_label(run["scenario"], rm)
    rows, notes = [], []
    for svr, slots in request_groups():
        params = {"svr": svr, "sdi": ",".join(str(s["sdi"]) for s in slots),
                  "tstp": "MN", "t1": fmt_hdb_date(rm), "t2": fmt_hdb_date(end),
                  "table": "M", "mrid": str(run["mrid"]), "format": "json"}
        url = f"{BASE_URL}?{urlencode(params)}"
        cache = cache_dir / f"m{run['mrid']}_{rm:%Y%m}_{end:%Y%m}_{group_tag(svr, slots)}.json"
        payload = get_json(url, cache)
        by_sdi = {str(s.get("SDI")): s for s in (payload.get("Series") or [])}
        if not by_sdi:
            notes.append(f"{svr}: no series returned for {len(slots)} SDIs")
            continue

        for slot in slots:
            s = by_sdi.get(str(slot["sdi"]))
            if s is None:
                notes.append(f"{slot_label(slot)}: SDI {slot['sdi']} missing ({svr})")
                continue
            name = slot_name(slot, s)
            returned = str(s.get("MRID", "")).strip()
            if returned and returned != str(run["mrid"]):
                notes.append(f"{name}: returned MRID {returned}, expected {run['mrid']}")
                continue
            kept = 0
            for d in s.get("Data") or []:
                dt = parse_ts(d.get("t"))
                if dt is None or dt < rm or dt > end:
                    continue
                try:
                    val = float(d.get("v"))
                except (TypeError, ValueError):
                    notes.append(f"{name} {dt}: non-numeric value {d.get('v')!r}")
                    continue
                if val != val:
                    continue
                rows.append({"slot": name, "Date": dt, "Trace": trace,
                             "mrid": run["mrid"], "run_month": f"{rm:%Y-%m}",
                             "value": val, "is_historical": False})
                kept += 1
            if kept == 0:
                notes.append(f"{name}: no usable data")
            elif kept < horizon + 1:
                notes.append(f"{name}: only {kept} of {horizon + 1} months")
    return {"rows": rows, "notes": notes, "error": None, "trace": trace}


def safe_process(run, horizon, cache_dir):
    try:
        return process_run(run, horizon, cache_dir)
    except Exception as exc:
        return {"rows": [], "notes": [], "error": str(exc),
                "trace": trace_label(run["scenario"], run["run_month"])}


def fetch_history(runs, hist_months, cache_dir):
    needed = set()
    for r in runs:
        for k in range(1, hist_months + 1):
            needed.add(add_months(r["run_month"], -k))
    start, end = min(needed), max(needed)

    rows, lookup, notes = [], {}, []
    for svr, slots in request_groups():
        params = {"svr": svr, "sdi": ",".join(str(s["sdi"]) for s in slots),
                  "tstp": "MN", "t1": fmt_hdb_date(start), "t2": fmt_hdb_date(end),
                  "table": "R", "mrid": "0", "format": "json"}
        url = f"{BASE_URL}?{urlencode(params)}"
        cache = cache_dir / f"hist_{start:%Y%m}_{end:%Y%m}_{group_tag(svr, slots)}.json"
        payload = get_json(url, cache)
        by_sdi = {str(s.get("SDI")): s for s in (payload.get("Series") or [])}
        for slot in slots:
            s = by_sdi.get(str(slot["sdi"]))
            if s is None:
                notes.append(f"{slot_label(slot)}: SDI {slot['sdi']} missing from history ({svr})")
                continue
            name = slot_name(slot, s)
            kept = 0
            for d in s.get("Data") or []:
                dt = parse_ts(d.get("t"))
                if dt is None or dt not in needed:
                    continue
                try:
                    val = float(d.get("v"))
                except (TypeError, ValueError):
                    continue
                if val != val:
                    continue
                rows.append({"slot": name, "Date": dt, "Trace": "Historical",
                             "mrid": None, "run_month": None,
                             "value": val, "is_historical": True})
                lookup[(name, dt)] = val
                kept += 1
            if kept == 0:
                notes.append(f"{name}: no historical data")
    notes.append(f"history window {start:%Y-%m} to {end:%Y-%m}, {len(needed)} months needed")
    return rows, lookup, notes


def stitch_rows(runs, lookup, trace_by_mrid):
    names = sorted({k[0] for k in lookup})
    rows = []
    for r in runs:
        last = add_months(r["run_month"], -1)
        for name in names:
            val = lookup.get((name, last))
            if val is None:
                continue
            rows.append({"slot": name, "Date": last,
                         "Trace": trace_by_mrid[r["mrid"]],
                         "mrid": r["mrid"], "run_month": f"{r['run_month']:%Y-%m}",
                         "value": val, "is_historical": True})
    return rows


def conform_date(new_dates, old_dates):
    sample = old_dates.dropna().iloc[0] if old_dates.notna().any() else None
    if pd.api.types.is_datetime64_any_dtype(old_dates):
        return pd.to_datetime(new_dates)
    if isinstance(sample, str):
        return new_dates.map(lambda d: d.isoformat())
    return new_dates


def append_existing(new_df, path):
    old = pd.read_parquet(path)
    missing = [c for c in COLUMNS if c not in old.columns]
    if missing:
        raise SystemExit(f"{path} is missing columns: {missing}")
    new_df = new_df.copy()
    new_df["Date"] = conform_date(new_df["Date"], old["Date"])
    merged = pd.concat([old[COLUMNS], new_df[COLUMNS]], ignore_index=True)
    return merged.drop_duplicates(subset=KEY_COLUMNS, keep="last")


def parse_ym(s):
    y, m = s.split("-")
    return (int(y), int(m))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--csv", default="model-run-ids.csv")
    ap.add_argument("--out", default="model_runs.parquet")
    ap.add_argument("--append-to", help="Existing parquet to merge new rows into")
    ap.add_argument("--cache-dir", default="hdb_cache")
    ap.add_argument("--report", default="download_report.csv")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--svr", help="Only these servers, comma-separated (lchdb,uchdb2). Default: both")
    ap.add_argument("--horizon", type=int, default=HORIZON_MONTHS)
    ap.add_argument("--hist-months", type=int, default=HIST_MONTHS)
    ap.add_argument("--no-history", action="store_true", help="Skip observed history")
    ap.add_argument("--stitch", action="store_true",
                    help="Copy the last observed month onto each run's trace")
    ap.add_argument("--since", help="Only runs on/after YYYY-MM")
    ap.add_argument("--until", help="Only runs on/before YYYY-MM")
    ap.add_argument("--limit", type=int, help="Only the first N runs (for testing)")
    ap.add_argument("--extra", action="append",
                    help="Extra run not in the CSV, as mrid:YYYY-MM:SCENARIO (e.g. 3344:2026-11:MOST)")
    args = ap.parse_args()

    if args.svr:
        wanted = {s.strip() for s in args.svr.split(",") if s.strip()}
        SLOTS[:] = [s for s in SLOTS if s["svr"] in wanted]
        if not SLOTS:
            raise SystemExit(f"No series for server(s): {args.svr}")

    runs, dups = load_runs(args.csv)
    for mrid, first, second in dups:
        print(f"WARNING duplicate mrid {mrid}: kept {first}, skipped {second}", file=sys.stderr)

    for e in args.extra or []:
        mrid, ym, scen = e.split(":")
        y, m = parse_ym(ym)
        runs.append({"mrid": int(mrid), "run_month": date(y, m, 1),
                     "scenario": scen.upper(), "file": "(extra)"})

    if args.since:
        lo = parse_ym(args.since)
        runs = [r for r in runs if (r["run_month"].year, r["run_month"].month) >= lo]
    if args.until:
        hi = parse_ym(args.until)
        runs = [r for r in runs if (r["run_month"].year, r["run_month"].month) <= hi]
    if args.limit:
        runs = runs[:args.limit]
    if not runs:
        raise SystemExit("No runs selected.")

    cache_dir = Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)

    by_server = {}
    for s in SLOTS:
        by_server[s["svr"]] = by_server.get(s["svr"], 0) + 1
    print(f"{len(SLOTS)} series {by_server}, {len(request_groups())} requests per run")
    all_rows, report = [], []
    print(f"Downloading {len(runs)} runs with {args.workers} workers...")
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(safe_process, r, args.horizon, cache_dir): r for r in runs}
        for i, fut in enumerate(as_completed(futures), 1):
            run, res = futures[fut], fut.result()
            status = "error" if res["error"] else ("empty" if not res["rows"] else "ok")
            all_rows.extend(res["rows"])
            report.append({"mrid": run["mrid"], "run_month": f"{run['run_month']:%Y-%m}",
                           "file": run["file"], "trace": res["trace"],
                           "rows": len(res["rows"]), "status": status,
                           "notes": res["error"] or "; ".join(res["notes"])})
            print(f"[{i}/{len(runs)}] mrid {run['mrid']} {run['run_month']:%Y-%m} "
                  f"{res['trace']}: {status}, {len(res['rows'])} rows")

    if not args.no_history:
        print("Downloading observed history...")
        try:
            hist_rows, lookup, hist_notes = fetch_history(runs, args.hist_months, cache_dir)
            all_rows.extend(hist_rows)
            report.append({"mrid": "", "run_month": "", "file": "(historical)",
                           "trace": "Historical", "rows": len(hist_rows),
                           "status": "ok" if hist_rows else "empty",
                           "notes": "; ".join(hist_notes)})
            print(f"Historical rows: {len(hist_rows)}")
            if args.stitch:
                trace_by_mrid = {r["mrid"]: trace_label(r["scenario"], r["run_month"]) for r in runs}
                st = stitch_rows(runs, lookup, trace_by_mrid)
                all_rows.extend(st)
                print(f"Stitch rows: {len(st)}")
        except Exception as exc:
            print(f"WARNING history failed: {exc}", file=sys.stderr)
            report.append({"mrid": "", "run_month": "", "file": "(historical)",
                           "trace": "Historical", "rows": 0, "status": "error",
                           "notes": str(exc)})
    elif args.stitch:
        print("--stitch needs history; ignored because of --no-history", file=sys.stderr)

    pd.DataFrame(report).sort_values(["file", "run_month", "mrid"], key=lambda s: s.astype(str)) \
        .to_csv(args.report, index=False)

    if not all_rows:
        raise SystemExit(f"No data downloaded. See {args.report}.")

    df = pd.DataFrame(all_rows, columns=COLUMNS)
    df["mrid"] = df["mrid"].astype("Int64")
    df["value"] = df["value"].astype(float)
    df["is_historical"] = df["is_historical"].astype(bool)
    df = df.drop_duplicates(subset=KEY_COLUMNS, keep="last")

    if args.append_to:
        if Path(args.out).resolve() == Path(args.append_to).resolve():
            shutil.copy2(args.append_to, args.append_to + ".bak")
        df = append_existing(df, args.append_to)

    df = df.sort_values(["slot", "Trace", "mrid", "Date"], na_position="first").reset_index(drop=True)
    df.to_parquet(args.out, index=False)

    failed = sum(1 for r in report if r["status"] != "ok")
    print(f"\nWrote {len(df)} rows to {args.out}")
    print(f"Items with problems: {failed} (see {args.report})")


if __name__ == "__main__":
    main()
