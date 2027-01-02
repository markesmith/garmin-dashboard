"""Fetch running activities from Garmin Connect and write site/data.json.

Runs inside GitHub Actions. Auth order:
  1. Encrypted, auto-refreshed tokens in state/tokens.enc (decrypted with TOKEN_KEY)
  2. GARMIN_TOKENS secret (token JSON made once with scripts/get_tokens.py)
  3. GARMIN_EMAIL / GARMIN_PASSWORD secrets (optional fallback; fails if your account uses MFA)
After a successful login the current tokens are re-encrypted into state/tokens.enc,
so a refreshed token survives to the next run.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import sys
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from garminconnect import Garmin

ROOT = Path(__file__).resolve().parent.parent
STATE_FILE = ROOT / "state" / "tokens.enc"
OUT_FILE = ROOT / "site" / "data.json"
RUNS_DIR = ROOT / "site" / "runs"          # one small file per run: route + laps (committed, so it's only fetched once)

HISTORY_START = os.getenv("HISTORY_START") or "2000-01-01"  # fetch everything from this date
PREVIOUS_DATA_URL = os.getenv("PREVIOUS_DATA_URL", "")     # the live data.json, reused so each sync is quick
RECENT_DAYS = 42                                          # each sync re-checks this many days (catches edits/deletes)
FULL_REFRESH_DAYS = 7                                     # ...and re-downloads the whole history this often
BACKFILL_PER_SYNC = int(os.getenv("BACKFILL_PER_SYNC", "15"))  # older runs given route + laps per sync (2 requests each)
INTERVALS_PER_SYNC = int(os.getenv("INTERVALS_PER_SYNC", "40"))  # older runs checked for work/rest laps per sync
WEATHER_PER_SYNC = int(os.getenv("WEATHER_PER_SYNC", "40"))    # older runs given weather per sync (1 request each)
INDOOR = ("treadmill", "indoor", "virtual")
PRIVACY_TRIM_M = float(os.getenv("PRIVACY_TRIM_M", "200"))  # hide this many metres at start/end of each route (0 = off)
MAX_MAP_POINTS = 500


def log(msg: str) -> None:
    print(msg, flush=True)


# ---------- token handling ----------

def _fernet() -> Fernet | None:
    key = os.getenv("TOKEN_KEY", "").strip()
    if not key:
        return None
    digest = hashlib.sha256(key.encode()).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def load_saved_tokens() -> str | None:
    f = _fernet()
    if f and STATE_FILE.exists():
        try:
            return f.decrypt(STATE_FILE.read_bytes()).decode()
        except InvalidToken:
            log("state/tokens.enc could not be decrypted with TOKEN_KEY - ignoring it.")
    return None


def save_tokens(token_json: str) -> None:
    f = _fernet()
    if not f:
        log("TOKEN_KEY not set - refreshed tokens are not saved between runs.")
        return
    STATE_FILE.parent.mkdir(exist_ok=True)
    # Only rewrite when the tokens actually changed, so the repo isn't committed to every run.
    if STATE_FILE.exists():
        try:
            if f.decrypt(STATE_FILE.read_bytes()).decode() == token_json:
                return
        except InvalidToken:
            pass
    STATE_FILE.write_bytes(f.encrypt(token_json.encode()))
    log("Saved refreshed tokens to state/tokens.enc")


def login() -> Garmin:
    candidates = []
    saved = load_saved_tokens()
    if saved:
        candidates.append(("saved tokens", saved))
    secret = os.getenv("GARMIN_TOKENS", "").strip()
    if secret:
        if not secret.startswith("{"):
            try:
                secret = base64.b64decode(secret).decode()
            except Exception:
                pass
        candidates.append(("GARMIN_TOKENS secret", secret))

    for label, tokens in candidates:
        try:
            g = Garmin()
            g.login(tokens)
            log(f"Logged in with {label}.")
            return g
        except Exception as e:  # noqa: BLE001
            log(f"Login with {label} failed: {type(e).__name__}")

    email, pw = os.getenv("GARMIN_EMAIL"), os.getenv("GARMIN_PASSWORD")
    if email and pw:
        g = Garmin(email, pw)
        g.login()
        log("Logged in with email/password.")
        return g

    sys.exit(
        "Could not log in to Garmin Connect. Re-run scripts/get_tokens.py on your computer "
        "and update the GARMIN_TOKENS secret."
    )


# ---------- data shaping ----------

def is_run(a: dict) -> bool:
    key = ((a.get("activityType") or {}).get("typeKey") or "").lower()
    return "run" in key or key == "treadmill"     # running, trail_running, virtual_run, ultra_run, ...


def haversine(a, b) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 6371000 * 2 * math.asin(math.sqrt(h))


def trim_ends(points: list, metres: float) -> list:
    """Drop points within `metres` of the start and end, so home addresses aren't published."""
    if metres <= 0 or len(points) < 3:
        return points
    start, end = points[0], points[-1]
    kept = [p for p in points if haversine(p, start) > metres and haversine(p, end) > metres]
    return kept if len(kept) >= 2 else points


def downsample(points: list, n: int) -> list:
    if len(points) <= n:
        return points
    step = len(points) / n
    out = [points[int(i * step)] for i in range(n)]
    out.append(points[-1])
    return out


def encode_polyline(points: list) -> str:
    """Google encoded-polyline format: ~4x smaller than a JSON list of coordinates."""
    out, plat, plon = [], 0, 0
    for lat, lon in points:
        ilat, ilon = round(lat * 1e5), round(lon * 1e5)
        for v in (ilat - plat, ilon - plon):
            v = ~(v << 1) if v < 0 else v << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plon = ilat, ilon
    return "".join(out)


DETAIL_VERSION = 2          # bump to make the sync re-fetch every run's file
SERIES_STEP_M = 20         # keep one sample per ~20 m for Auto Laps
SERIES_MAX_POINTS = 3000


def series_from(details: dict) -> dict | None:
    """Distance/time/HR/elevation along the run, thinned to one sample per ~20 m,
    so the dashboard can split the run into laps of any distance. Delta-encoded to stay small."""
    descs = (details or {}).get("metricDescriptors") or []
    rows = (details or {}).get("activityDetailMetrics") or []
    idx = {d.get("key"): d.get("metricsIndex") for d in descs}
    di = idx.get("sumDistance")
    ti = idx.get("sumDuration", idx.get("sumMovingDuration", idx.get("sumElapsedDuration")))
    hi, ei = idx.get("directHeartRate"), idx.get("directElevation")
    if di is None or ti is None or not rows:
        if rows:
            log(f"  no distance/time series (keys: {sorted(k for k in idx if k)[:20]})")
        return None

    def get(m, i):
        try:
            v = m[i] if i is not None else None
            return None if v is None else float(v)
        except (IndexError, TypeError, ValueError):
            return None

    pts = []
    for r in rows:
        m = r.get("metrics") or []
        d, t = get(m, di), get(m, ti)
        if d is None or t is None:
            continue
        if pts and (d < pts[-1][0] or t < pts[-1][1]):
            continue
        pts.append((d, t, get(m, hi), get(m, ei)))
    if len(pts) < 2:
        return None
    eles = [p[3] for p in pts if p[3] is not None]
    cm = bool(eles) and max(abs(e) for e in eles) > 9000      # guard against centimetres

    step = max(SERIES_STEP_M, pts[-1][0] / SERIES_MAX_POINTS)
    kept = [pts[0]]
    for p in pts[1:-1]:
        if p[0] - kept[-1][0] >= step:
            kept.append(p)
    kept.append(pts[-1])

    D, T, H, E = [], [], [], []
    pd = pt = 0
    for d, t, h, e in kept:
        di_, ti_ = round(d), round(t)
        D.append(di_ - pd); T.append(ti_ - pt); pd, pt = di_, ti_
        H.append(round(h) if h else 0)
        E.append(None if e is None else round(e / 100 if cm else e))
    out = {"d": D, "t": T}
    if any(H):
        out["hr"] = H
    if any(e is not None for e in E):
        out["e"] = E
    return out


def route_and_series(g: Garmin, activity_id: int) -> tuple[str | None, dict | None]:
    details = g.get_activity_details(activity_id, maxchart=4000, maxpoly=4000)
    series = series_from(details)
    return route_from(g, activity_id, details), series


def route_from(g: Garmin, activity_id: int, details: dict) -> str | None:
    poly = ((details or {}).get("geoPolylineDTO") or {}).get("polyline") or []
    pts = [(p["lat"], p["lon"]) for p in poly if p.get("lat") is not None and p.get("lon") is not None]
    if len(pts) < 2:
        # Fallback endpoint: list of [timestamp_ms, lat, lon]
        try:
            full = g.get_activity_polyline_full_resolution(activity_id) or {}
            pts = [(p[1], p[2]) for p in full.get("polyline") or [] if len(p) >= 3 and p[1] is not None]
        except Exception:  # noqa: BLE001
            pts = []
    if len(pts) < 2:
        return None
    pts = trim_ends(pts, PRIVACY_TRIM_M)
    pts = downsample(pts, MAX_MAP_POINTS)
    return encode_polyline(pts)


def _num(v, nd=0):
    return None if v is None else round(float(v), nd) if nd else round(float(v))


def _elev(v):
    if v is None:
        return None
    v = float(v)
    return round(v / 100 if abs(v) > 9000 else v)   # guard against centimetre values


def laps_for(g: Garmin, activity_id: int) -> list | None:
    data = g.get_activity_splits(activity_id) or {}
    laps = data.get("lapDTOs") or []
    out = []
    for i, l in enumerate(laps, 1):
        out.append({
            "n": l.get("lapIndex") or i,
            "km": _num((l.get("distance") or 0) / 1000, 3),
            "secs": _num(l.get("duration") or l.get("elapsedDuration") or 0, 1),
            "hr": _num(l.get("averageHR")),
            "maxHr": _num(l.get("maxHR")),
            "minEle": _elev(l.get("minElevation")),
            "maxEle": _elev(l.get("maxElevation")),
            "gain": _elev(l.get("elevationGain")),
            "loss": _elev(l.get("elevationLoss")),
        })
    return out or None


IVL_KIND = {"INTERVAL_ACTIVE": "work", "INTERVAL_RECOVERY": "rest", "INTERVAL_REST": "rest",
            "INTERVAL_WARMUP": "warm", "INTERVAL_COOLDOWN": "cool"}


def _gmt(t: str | None) -> datetime | None:
    try:
        return datetime.fromisoformat((t or "").replace("Z", "").split(".")[0])
    except ValueError:
        return None


def needs_intervals(laps: list | None) -> bool:
    """Only runs with several laps that aren't all even auto laps (1 km / 1 mile) can hold work and rest laps."""
    if not laps or len(laps) < 2:
        return False
    ks = [l.get("km") or 0 for l in laps[:-1]]
    return not (all(abs(k - 1) < 0.02 for k in ks) or all(abs(k - 1.609) < 0.03 for k in ks))


def intervals_for(g: Garmin, activity_id: int, laps: list | None) -> list:
    """Garmin's own grouping of the laps into work / rest / warm-up / cool-down (its "typed splits", as used by
    Garmin Connect's interval filter). Empty when the run wasn't an interval session."""
    if not needs_intervals(laps):
        return []
    sp = (g.get_activity_typed_splits(activity_id) or {}).get("splits") or []
    starts = [t for t in (_gmt(x.get("startTimeGMT")) for x in sp) if t]
    if not starts:
        return []
    t_start = min(starts)
    out = []
    for x in sp:
        kind = IVL_KIND.get(x.get("type") or "")
        t0 = _gmt(x.get("startTimeGMT"))
        if not kind or not t0:
            continue
        out.append({
            "k": kind,
            "t0": _num((t0 - t_start).total_seconds(), 1),          # seconds after the run started
            "el": _num(x.get("elapsedDuration") or x.get("duration") or 0, 1),
            "km": _num((x.get("distance") or 0) / 1000, 3),
            "secs": _num(x.get("duration") or x.get("elapsedDuration") or 0, 1),
            "hr": _num(x.get("averageHR")),
            "maxHr": _num(x.get("maxHR")),
            "gain": _elev(x.get("elevationGain")),
            "loss": _elev(x.get("elevationLoss")),
        })
    out.sort(key=lambda v: v["t0"])
    return out if any(v["k"] != "work" for v in out) else []


_logged_weather = False


def weather_for(g: Garmin, run: dict) -> dict | None:
    """Garmin's weather for a run (taken from a weather station near the start, at the start time).
    Kept in Garmin's own units (temperature in °F, wind speed as Garmin gives it); kilom converts for display.
    Indoor runs have none, so they're skipped without asking Garmin."""
    global _logged_weather
    if any(k in (run.get("type") or "") for k in INDOOR):
        return None
    try:
        w = g.get_activity_weather(run["id"]) or {}
    except Exception as e:  # noqa: BLE001
        if "404" in str(e) or "NotFound" in type(e).__name__ or "204" in str(e):
            return None
        raise
    if not _logged_weather and w:
        _logged_weather = True
        keep = {k: w.get(k) for k in ("issueDate", "temp", "apparentTemp", "windSpeed", "windGust", "windDirection",
                                     "windDirectionCompassPoint", "relativeHumidity")}
        log(f"  weather sample for {run['id']} ({run.get('start')}): {keep}")
    if w.get("temp") is None:
        return None
    return {
        "temp": w.get("temp"), "feels": w.get("apparentTemp"),
        "wind": w.get("windSpeed"), "gust": w.get("windGust"),
        "deg": w.get("windDirection"), "dir": (w.get("windDirectionCompassPoint") or "").upper() or None,
        "desc": (w.get("weatherTypeDTO") or {}).get("desc"), "hum": w.get("relativeHumidity"),
    }


def write_details(g: Garmin, run: dict) -> None:
    """Fetch route, laps and weather for one run and save site/runs/<id>.json. Raises if Garmin errors, so it's retried later."""
    run_id = run["id"]
    RUNS_DIR.mkdir(exist_ok=True)
    route, series = route_and_series(g, run_id)
    laps = laps_for(g, run_id)
    detail = {"v": DETAIL_VERSION, "route": route, "laps": laps, "s": series, "wx": weather_for(g, run),
              "ivl": intervals_for(g, run_id, laps)}
    (RUNS_DIR / f"{run_id}.json").write_text(json.dumps(detail, separators=(",", ":")))


def slim(a: dict) -> dict:
    dist_m = a.get("distance") or 0
    secs = a.get("duration") or a.get("movingDuration") or 0   # timer time - matches Garmin's "Avg Pace"
    return {
        "id": a.get("activityId"),
        "name": a.get("activityName") or "Run",
        "start": a.get("startTimeLocal"),            # "YYYY-MM-DD HH:MM:SS" in your local time
        "type": (a.get("activityType") or {}).get("typeKey"),
        "km": round(dist_m / 1000, 3),
        "secs": round(secs),
        "hr": round(a["averageHR"]) if a.get("averageHR") else None,
        "maxHr": round(a["maxHR"]) if a.get("maxHR") else None,
        "elev": round(a["elevationGain"]) if a.get("elevationGain") is not None else None,
    }


def load_previous() -> dict | None:
    """The data.json currently published on the dashboard, if it's usable for an incremental sync."""
    if not PREVIOUS_DATA_URL or os.getenv("FULL_REFRESH", "").lower() in {"1", "true", "yes"}:
        return None
    try:
        req = urllib.request.Request(PREVIOUS_DATA_URL + f"?t={int(datetime.now().timestamp())}",
                                     headers={"Cache-Control": "no-cache"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            prev = json.load(resp)
    except Exception as e:  # noqa: BLE001
        log(f"No previous data to build on ({type(e).__name__}) - doing a full download.")
        return None
    full_at = prev.get("fullAt")
    if prev.get("historyStart") != HISTORY_START or not full_at:
        return None
    if datetime.now(timezone.utc) - datetime.fromisoformat(full_at) > timedelta(days=FULL_REFRESH_DAYS):
        log("Weekly full re-download.")
        return None
    return prev


def fetch_runs(g: Garmin, start: str) -> list[dict]:
    # Ask Garmin for running activities only (includes treadmill, trail, track and virtual runs);
    # rides and everything else are never downloaded. is_run() double-checks.
    acts = g.get_activities_by_date(start, date.today().isoformat(), activitytype="running")
    kinds: dict[str, int] = {}
    for a in acts:
        k = (a.get("activityType") or {}).get("typeKey") or "?"
        kinds[k] = kinds.get(k, 0) + 1
    log(f"Garmin returned {len(acts)} activities: {kinds}")
    return [slim(a) for a in acts if is_run(a) and (a.get("distance") or 0) > 0]


def rename_request() -> tuple[int, str] | None:
    """A rename sent from the dashboard (workflow inputs RENAME_ID / RENAME_NAME)."""
    rid, name = os.getenv("RENAME_ID", "").strip(), " ".join(os.getenv("RENAME_NAME", "").split())
    if not rid and not name:
        return None
    if not rid.isdigit() or not name or len(name) > 100:
        sys.exit("Rename request ignored: needs a numeric activity id and a name of 1-100 characters.")
    return int(rid), name




def main() -> None:
    rename = rename_request()
    g = login()
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")

    if rename:
        g.set_activity_name(str(rename[0]), rename[1])
        log(f"Renamed activity {rename[0]} in Garmin Connect.")

    prev = load_previous()
    if prev:
        since = (date.today() - timedelta(days=RECENT_DAYS)).isoformat()
        log(f"Incremental sync: fetching activities since {since} ...")
        fresh = fetch_runs(g, since)
        kept = [r for r in prev["runs"] if (r.get("start") or "") < since]
        runs = kept + fresh
        full_at = prev["fullAt"]
    else:
        log(f"Full sync: fetching all activities since {HISTORY_START} (can take a couple of minutes) ...")
        runs = fetch_runs(g, HISTORY_START)
        full_at = now
    runs.sort(key=lambda r: r["start"] or "", reverse=True)
    log(f"{len(runs)} runs in total.")

    # Route + laps: every run from the recent window straight away, plus a few older ones per sync
    # (newest first) so the back catalogue fills in slowly without hammering Garmin.
    have, no_wx, no_ivl = set(), set(), set()   # runs with an up-to-date file; of those, runs lacking weather / lap types
    for f in (RUNS_DIR.glob("*.json") if RUNS_DIR.exists() else []):
        try:
            d = json.loads(f.read_text())
        except Exception:  # noqa: BLE001
            continue
        if d.get("v", 1) >= DETAIL_VERSION:
            have.add(int(f.stem))
            if "wx" not in d:
                no_wx.add(int(f.stem))
            if "ivl" not in d and needs_intervals(d.get("laps")):
                no_ivl.add(int(f.stem))
    recent_cut = (date.today() - timedelta(days=RECENT_DAYS)).isoformat()
    missing = [r for r in runs if r["id"] not in have]
    todo = [r for r in missing if (r["start"] or "") >= recent_cut]
    todo += [r for r in missing if (r["start"] or "") < recent_cut][:BACKFILL_PER_SYNC]
    done = fails = 0
    for r in todo:
        try:
            write_details(g, r)
            have.add(r["id"])
            no_wx.discard(r["id"])
            no_ivl.discard(r["id"])
            done += 1
            fails = 0
        except Exception as e:  # noqa: BLE001
            if "404" in str(e) or "NotFound" in type(e).__name__:
                # Garmin has nothing for this one - record that so it isn't retried forever.
                RUNS_DIR.mkdir(exist_ok=True)
                (RUNS_DIR / f"{r['id']}.json").write_text(json.dumps({"v": DETAIL_VERSION, "route": None, "laps": None, "s": None, "wx": None}))
                have.add(r["id"])
                continue
            fails += 1
            log(f"  details for {r['id']} failed ({type(e).__name__}).")
            if fails >= 3:
                log("  Several failures in a row - stopping for this sync, will retry next time.")
                break
    # Weather for runs saved before kilom collected it: recent ones straight away, then a batch of older ones.
    by_id = {r["id"]: r for r in runs}
    wx_todo = [by_id[i] for i in no_wx if i in by_id]
    wx_todo.sort(key=lambda r: r["start"] or "", reverse=True)
    wx_todo = [r for r in wx_todo if (r["start"] or "") >= recent_cut] + \
              [r for r in wx_todo if (r["start"] or "") < recent_cut][:WEATHER_PER_SYNC]
    wx_done = fails = 0
    for r in wx_todo:
        f = RUNS_DIR / f"{r['id']}.json"
        try:
            d = json.loads(f.read_text())
            d["wx"] = weather_for(g, r)
            f.write_text(json.dumps(d, separators=(",", ":")))
            no_wx.discard(r["id"])
            wx_done += 1
            fails = 0
        except Exception as e:  # noqa: BLE001
            fails += 1
            log(f"  weather for {r['id']} failed ({type(e).__name__}).")
            if fails >= 3:
                break

    # Work / rest lap types for interval runs saved before kilom collected them (same pattern as weather).
    iv_todo = [by_id[i] for i in no_ivl if i in by_id]
    iv_todo.sort(key=lambda r: r["start"] or "", reverse=True)
    iv_todo = [r for r in iv_todo if (r["start"] or "") >= recent_cut] + \
              [r for r in iv_todo if (r["start"] or "") < recent_cut][:INTERVALS_PER_SYNC]
    iv_done = fails = 0
    for r in iv_todo:
        f = RUNS_DIR / f"{r['id']}.json"
        try:
            d = json.loads(f.read_text())
            d["ivl"] = intervals_for(g, r["id"], d.get("laps"))
            f.write_text(json.dumps(d, separators=(",", ":")))
            no_ivl.discard(r["id"])
            iv_done += 1
            fails = 0
        except Exception as e:  # noqa: BLE001
            if "404" in str(e) or "NotFound" in type(e).__name__:
                d["ivl"] = []
                f.write_text(json.dumps(d, separators=(",", ":")))
                no_ivl.discard(r["id"])
                continue
            fails += 1
            log(f"  lap types for {r['id']} failed ({type(e).__name__}).")
            if fails >= 3:
                break

    remaining = len([r for r in runs if r["id"] not in have or r["id"] in no_wx or r["id"] in no_ivl])
    log(f"Route/laps: fetched {done}; weather: fetched {wx_done}; lap types: fetched {iv_done}; "
        f"{remaining} runs still to backfill.")
    if os.getenv("GITHUB_OUTPUT"):          # tells the workflow whether the heartbeat is still needed
        with open(os.environ["GITHUB_OUTPUT"], "a") as fh:
            fh.write(f"backfill_remaining={remaining}\n")

    # Tidy up files for runs that no longer exist (only after a full download, when we know the full list).
    if not prev and RUNS_DIR.exists():
        ids = {r["id"] for r in runs}
        for f in RUNS_DIR.glob("*.json"):
            if int(f.stem) not in ids:
                f.unlink()

    for r in runs:
        r.pop("route", None)
        if r["id"] in have:
            r["d"] = 1
        else:
            r.pop("d", None)

    if rename:   # older runs come from the previous data.json, so apply the new name here too
        for r in runs:
            if r["id"] == rename[0]:
                r["name"] = rename[1]

    OUT_FILE.parent.mkdir(exist_ok=True)
    OUT_FILE.write_text(json.dumps({
        "updated": now,
        "fullAt": full_at,
        "historyStart": HISTORY_START,
        "backfillRemaining": remaining,
        "runs": runs,
    }, separators=(",", ":")))
    log(f"Wrote {OUT_FILE.relative_to(ROOT)} ({OUT_FILE.stat().st_size // 1024} KB)")

    try:
        save_tokens(g.client.dumps())
    except Exception as e:  # noqa: BLE001
        log(f"Could not save tokens: {type(e).__name__}")


if __name__ == "__main__":
    main()
