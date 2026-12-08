#!/usr/bin/env python
"""
build_home_json.py - writes data/home.json, the tiny file behind the sparklines on the main menu page.

  24MS card : Powell pool elevation - last N observed months + the latest study's scenarios
  ESP card  : Mead pool elevation   - last N observed months + the latest ESP run (median, 10-90% band)

It reads ONLY files that already live in the repo (no raw model_runs.parquet needed):
  data/24ms/slots/powell-pool-elevation-*.parquet
  data/24ms/slots/mead-pool-elevation-*.parquet      (observed Mead history)
  data/runs/YYYY-MM.parquet                          (newest one is used)

Run from the repo root after each monthly update:   python build_home_json.py
"""
import argparse, glob, json, os, re
from datetime import datetime, timezone
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
ESP_SLOT = "Mead.Pool Elevation"


def month_range(a, b):
    return [p.strftime("%Y-%m") for p in pd.period_range(a, b, freq="M")]


def scenario_key(trace):
    t = str(trace)
    if re.search(r"max", t, re.I):
        return "Max"
    if re.search(r"min", t, re.I):
        return "Min"
    m = re.search(r"(\d+)\s*maf", t, re.I)
    return f"Most {m.group(1)} maf" if m else "Most"


def observed_series(df):
    h = df[df["is_historical"] & df["mrid"].isna()]
    return h.groupby("month")["value"].last().sort_index()


def build_ms24(df, label, hist_months):
    runs = df[df["run_month"].notna() & ~df["is_historical"]]
    if runs.empty:
        raise SystemExit("No scenario rows found in the Powell slot file")
    study = sorted(runs["run_month"].unique())[-1]

    cur = runs[runs["run_month"] == study]
    # Max is only modelled in some months: carry the latest Max run at or before the study month
    if not cur["trace"].str.contains("max", case=False).any():
        mx = runs[runs["trace"].str.contains("max", case=False) & (runs["run_month"] <= study)]
        if not mx.empty:
            last = sorted(mx["run_month"].unique())[-1]
            mx = mx[(mx["run_month"] == last) & (mx["month"] >= study)]
            cur = pd.concat([cur, mx])

    obs = observed_series(df)
    obs = obs[obs.index < study].iloc[-hist_months:]
    if obs.empty:
        raise SystemExit(f"No observed history before {study}")
    cur = cur.assign(key=cur["trace"].map(scenario_key))
    months = month_range(obs.index[0], cur["month"].max())
    idx = {m: i for i, m in enumerate(months)}
    n = len(months)

    hist = [None] * n
    for m, v in obs.items():
        hist[idx[m]] = round(float(v), 2)
    lm, lv = obs.index[-1], round(float(obs.iloc[-1]), 2)

    scen = {}
    for key, g in cur.groupby("key"):
        s = [None] * n
        s[idx[lm]] = lv
        for m, v in g.groupby("month")["value"].last().items():
            if m in idx:
                s[idx[m]] = round(float(v), 2)
        scen[key] = s
    order = ["Max", "Most 7 maf", "Most", "Most 6 maf", "Min"]
    scen = {k: scen[k] for k in order if k in scen} | {k: v for k, v in scen.items() if k not in order}
    return {"label": label, "unit": "ft", "run": study, "months": months, "hist": hist,
            "scen": scen, "last_obs": {"month": lm, "value": lv}}


def build_esp(esp, mead_slot_df, label, hist_months, lo=10, hi=90):
    s = esp.copy()
    s["ym"] = s["period_date"].astype(str).str.slice(0, 7)
    # the 30 ensemble traces carry an esp_year; the deterministic traces do not
    if "esp_year" in s.columns and s["esp_year"].notna().any():
        s = s[s["esp_year"].notna()]
    g = s.groupby("ym")["value"]
    q = pd.DataFrame({"lo": g.quantile(lo / 100), "med": g.median(), "hi": g.quantile(hi / 100)}).sort_index()
    first = q.index[0]

    obs = observed_series(mead_slot_df)
    obs = obs[obs.index < first].iloc[-hist_months:]
    if obs.empty:
        raise SystemExit(f"No observed Mead history before {first}")
    months = month_range(obs.index[0], q.index[-1])
    idx = {m: i for i, m in enumerate(months)}
    n = len(months)
    hist = [None] * n
    for m, v in obs.items():
        hist[idx[m]] = round(float(v), 2)
    lm, lv = obs.index[-1], round(float(obs.iloc[-1]), 2)

    def col(name):
        a = [None] * n
        a[idx[lm]] = lv
        for m, v in q[name].items():
            a[idx[m]] = round(float(v), 2)
        return a

    run = str(esp["model_run_month"].dropna().iloc[0]) if "model_run_month" in esp.columns and esp["model_run_month"].notna().any() else first
    return {"label": label, "unit": "ft", "run": run, "months": months, "hist": hist,
            "median": col("med"), "lo": col("lo"), "hi": col("hi"), "band": f"{lo}-{hi}%",
            "last_obs": {"month": lm, "value": lv}}


def find_one(pattern):
    hits = sorted(glob.glob(pattern))
    if not hits:
        raise SystemExit(f"Not found: {pattern}")
    return hits[0]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", default=HERE, help="repo root (default: folder of this script)")
    ap.add_argument("--hist-months", type=int, default=12)
    ap.add_argument("--esp-file", help="specific ESP run parquet (default: newest data/runs/YYYY-MM.parquet)")
    ap.add_argument("--esp-slot", default=ESP_SLOT)
    ap.add_argument("--out", help="default: <repo>/data/home.json")
    a = ap.parse_args()
    repo = a.repo
    out_path = a.out or os.path.join(repo, "data", "home.json")
    out = {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}

    powell = pd.read_parquet(find_one(os.path.join(repo, "data", "24ms", "slots", "powell-pool-elevation-*.parquet")))
    out["ms24"] = build_ms24(powell, "Powell pool elevation", a.hist_months)

    esp_path = a.esp_file
    if not esp_path:
        runs = [p for p in glob.glob(os.path.join(repo, "data", "runs", "*.parquet")) if re.fullmatch(r"\d{4}-\d{2}\.parquet", os.path.basename(p))]
        if not runs:
            raise SystemExit("No data/runs/YYYY-MM.parquet files found")
        esp_path = sorted(runs)[-1]
    cols = ["period_date", "trace_number", "esp_year", "object_slot", "value", "model_run_month"]
    try:
        esp = pd.read_parquet(esp_path, columns=cols, filters=[("object_slot", "==", a.esp_slot)])
    except Exception:
        esp = pd.read_parquet(esp_path, columns=cols)
        esp = esp[esp["object_slot"].astype(str) == a.esp_slot]
    if esp.empty:
        allslots = pd.read_parquet(esp_path, columns=["object_slot"])["object_slot"].astype(str).unique()
        near = [s for s in allslots if "mead" in s.lower() and "elev" in s.lower()]
        raise SystemExit(f"Slot '{a.esp_slot}' not in {os.path.basename(esp_path)}. Similar slots: {near[:10]}  (use --esp-slot)")
    mead = pd.read_parquet(find_one(os.path.join(repo, "data", "24ms", "slots", "mead-pool-elevation-*.parquet")))
    out["esp"] = build_esp(esp, mead, "Mead pool elevation", a.hist_months)

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"))
    e, m = out["esp"], out["ms24"]
    print(f"wrote {out_path} ({os.path.getsize(out_path):,} bytes)")
    print(f"  ESP : run {e['run']}, last observed Mead {e['last_obs']['value']} ft in {e['last_obs']['month']}, {len(e['months'])} months")
    print(f"  24MS: study {m['run']}, last observed Powell {m['last_obs']['value']} ft in {m['last_obs']['month']}, scenarios {list(m['scen'])}")


if __name__ == "__main__":
    main()
