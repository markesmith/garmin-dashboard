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

HISTORY_START = os.getenv("HISTORY_START") or "2000-01-01"  # fetch everything from this date
PREVIOUS_DATA_URL = os.getenv("PREVIOUS_DATA_URL", "")     # the live data.json, reused so each sync is quick
RECENT_DAYS = 42                                          # each sync re-checks this many days (catches edits/deletes)
FULL_REFRESH_DAYS = 7                                     # ...and re-downloads the whole history this often
MAP_DAYS = int(os.getenv("MAP_DAYS", "10"))               # runs in this window get a route map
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
    return "running" in key or key in {"run", "treadmill"}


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


def route_for(g: Garmin, activity_id: int) -> list | None:
    try:
        details = g.get_activity_details(activity_id, maxchart=10, maxpoly=4000)
    except Exception as e:  # noqa: BLE001
        log(f"  no route for {activity_id}: {type(e).__name__}")
        return None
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
    return [[round(lat, 5), round(lon, 5)] for lat, lon in pts]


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
    acts = g.get_activities_by_date(start, date.today().isoformat())
    return [slim(a) for a in acts if is_run(a) and (a.get("distance") or 0) > 0]


def main() -> None:
    g = login()
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")

    prev = load_previous()
    if prev:
        since = (date.today() - timedelta(days=RECENT_DAYS)).isoformat()
        log(f"Incremental sync: fetching activities since {since} ...")
        fresh = fetch_runs(g, since)
        old = {r["id"]: r for r in prev.get("runs", [])}
        kept = [r for r in prev["runs"] if (r.get("start") or "") < since]
        runs = kept + fresh
        full_at = prev["fullAt"]
    else:
        log(f"Full sync: fetching all activities since {HISTORY_START} (can take a couple of minutes) ...")
        runs = fetch_runs(g, HISTORY_START)
        old = {r["id"]: r for r in (prev or {}).get("runs", [])}
        full_at = now
    runs.sort(key=lambda r: r["start"] or "", reverse=True)
    log(f"{len(runs)} runs in total.")

    # Route maps for the latest run and anything in the last MAP_DAYS; reuse ones we already have.
    cutoff = (datetime.now() - timedelta(days=MAP_DAYS)).strftime("%Y-%m-%d")
    for i, r in enumerate(runs):
        if i == 0 or (r["start"] or "") >= cutoff:
            had = old.get(r["id"], {})
            r["route"] = had["route"] if "route" in had and had["route"] is not None else route_for(g, r["id"])
        else:
            r.pop("route", None)

    OUT_FILE.parent.mkdir(exist_ok=True)
    OUT_FILE.write_text(json.dumps({
        "updated": now,
        "fullAt": full_at,
        "historyStart": HISTORY_START,
        "runs": runs,
    }, separators=(",", ":")))
    log(f"Wrote {OUT_FILE.relative_to(ROOT)} ({OUT_FILE.stat().st_size // 1024} KB)")

    try:
        save_tokens(g.client.dumps())
    except Exception as e:  # noqa: BLE001
        log(f"Could not save tokens: {type(e).__name__}")


if __name__ == "__main__":
    main()
