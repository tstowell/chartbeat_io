#!/usr/bin/env python3
"""Weather tile for chartbeat, built from the National Weather Service API (no AI).

Prints the tile's HTML on stdout: current conditions, hazard pills, the next
four forecast periods and a 12-hour strip (temperature and precipitation every
2 hours). Sizes are in em only, so it scales with each screen.

Usage:
  weather-tile.py > tile.html
  weather-tile.py > ~/.cache/weather-tile.html && chartbeat item set weather \\
      ~/.cache/weather-tile.html --html --title Weather --theme dark --stale-after 2h --quiet
  weather-tile.py --report          # also print what each source returned, on stderr
  weather-tile.py --fixtures test_fixtures --lat 39.7456 --lon -97.0892 \\
      --timezone America/Chicago --now 2026-12-14T15:20:00-06:00 --report   # offline test

Config file (default ~/.config/weather-tile.conf; lat and lon are required,
here or as --lat/--lon):
  [weather]
  name = Home                   # shown top left
  lat = 39.7456                 # required: your spot, 4 decimals is plenty
  lon = -97.0892                #   (these are the NWS API documentation's example point)
  timezone = America/Chicago    # times on the tile; default is the host's own
  rows = 4                      # forecast periods; use 3 if the tile gets cut off
  timeout = 15                  # seconds per request
  station =                     # observation station id (e.g. KXYZ); default: nearest
  user_agent = weather-tile/1.0 (chartbeat dashboard)
                                # NWS asks for a contact in the User-Agent; add yours if you like

Read only: GET requests to api.weather.gov. Standard library only (Python 3.9+).
Prints nothing and exits 1 when neither forecast could be read, so a pipe that
checks the exit code leaves the old tile in place (it marks itself stale).
"""
import argparse
import concurrent.futures
import configparser
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta

API = "https://api.weather.gov"
TZ = None
NOW = time.time()
CFG = {}
FIXTURES = None
CACHE_DIR = os.path.expanduser("~/.cache/weather-tile")
PANEL = "background:#1c1c1c;border-radius:0.3em"


# ---------------------------------------------------------------- fetching

class FetchError(Exception):
    pass


def fetch_json(name, url):
    """GET a JSON document. `name` picks the file in --fixtures mode."""
    if FIXTURES:
        path = os.path.join(FIXTURES, name)
        if not os.path.exists(path):
            raise FetchError("no fixture %s" % name)
        with open(path, "rb") as f:
            return json.loads(f.read().decode("utf-8"))
    headers = {"User-Agent": CFG["user_agent"], "Accept": "application/geo+json"}
    last = None
    for attempt in (1, 2):  # the API has brief 500/503 hiccups; one retry
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=CFG["timeout"]) as r:
                return json.loads(r.read(5_000_000).decode("utf-8"))
        except urllib.error.HTTPError as e:
            last = FetchError("HTTP %d" % e.code)
            if e.code < 500:
                break
        except (urllib.error.URLError, OSError) as e:
            last = FetchError(str(getattr(e, "reason", e)))
        except ValueError:
            last = FetchError("not JSON")
        if attempt == 1:
            time.sleep(2)
    raise last


def points():
    """The /points lookup gives the forecast URLs for a spot. They rarely
    change, so keep them for a week."""
    lat, lon = "%.4f" % CFG["lat"], "%.4f" % CFG["lon"]
    cache = os.path.join(CACHE_DIR, "points-%s,%s.json" % (lat, lon))
    if not FIXTURES:
        try:
            if NOW - os.path.getmtime(cache) < 7 * 86400:
                with open(cache) as f:
                    return json.load(f)
        except (OSError, ValueError):
            pass
    p = fetch_json("points.json", "%s/points/%s,%s" % (API, lat, lon)).get("properties") or {}
    if not p.get("forecast"):
        raise FetchError("points: no forecast URL")
    keep = {k: p.get(k) for k in ("forecast", "forecastHourly", "observationStations", "timeZone")}
    if not FIXTURES:
        try:
            os.makedirs(CACHE_DIR, exist_ok=True)
            with open(cache, "w") as f:
                json.dump(keep, f)
        except OSError:
            pass
    return keep


def periods(name, url):
    d = fetch_json(name, url)
    ps = (d.get("properties") or {}).get("periods") or []
    if not ps:
        raise FetchError("%s: no periods" % name)
    return ps


def alerts():
    url = "%s/alerts/active?point=%.4f,%.4f" % (API, CFG["lat"], CFG["lon"])
    out = []
    for f in fetch_json("alerts.json", url).get("features") or []:
        a = f.get("properties") or {}
        ev = a.get("event") or ""
        if not ev or ev == "Hazardous Weather Outlook":
            continue
        if a.get("status", "Actual") != "Actual" or a.get("messageType") == "Cancel":
            continue
        end = iso(a.get("ends")) or None
        exp = iso(a.get("expires"))
        if (end and end < NOW) or (not end and exp and exp < NOW):
            continue
        out.append({"event": ev, "ends": end})
    # warnings first, then watches, then the rest; one pill per kind of alert
    rank = lambda a: 0 if "Warning" in a["event"] else 1 if "Watch" in a["event"] else 2
    seen, uniq = set(), []
    for a in sorted(out, key=lambda a: (rank(a), a["ends"] or 9e12)):
        if a["event"] not in seen:
            seen.add(a["event"])
            uniq.append(a)
    return uniq[:2]


def observation(stations_url):
    """Latest observation from the configured station, or the nearest of the
    first three stations that has a temperature from the last 3 hours."""
    if CFG["station"]:
        ids = [CFG["station"].upper()]
    else:
        d = fetch_json("stations.json", stations_url)
        ids = [(f.get("properties") or {}).get("stationIdentifier") for f in d.get("features") or []]
        ids = [i for i in ids if i][:3]
    errs = []
    for sid in ids:
        try:
            o = fetch_json("obs-%s.json" % sid, "%s/stations/%s/observations/latest" % (API, sid)).get("properties") or {}
        except FetchError as e:
            errs.append("%s %s" % (sid, e))
            continue
        t = iso(o.get("timestamp"))
        temp = to_f(o.get("temperature"))
        if temp is None or not t or NOW - t > 3 * 3600:
            errs.append("%s stale or no temperature" % sid)
            continue
        chill = to_f(o.get("windChill"))
        heat = to_f(o.get("heatIndex"))
        feels = chill if chill is not None else heat
        if feels is not None and abs(feels - temp) < 2:
            feels = None
        mph = to_mph(o.get("windSpeed"))
        deg = (o.get("windDirection") or {}).get("value")
        wind = "Calm" if not mph else "%s %d mph" % (compass(deg), round(mph)) if deg is not None else "%d mph" % round(mph)
        return {"temp": round(temp), "sky": o.get("textDescription") or "", "feels": None if feels is None else round(feels),
                "wind": wind, "time": t, "src": sid}
    raise FetchError("; ".join(errs) or "no stations")


# ---------------------------------------------------------------- helpers

def iso(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def local(epoch):
    return datetime.fromtimestamp(epoch, TZ) if TZ else datetime.fromtimestamp(epoch)


def to_f(q):
    """NWS quantity {"value": .., "unitCode": "wmoUnit:degC"} to °F."""
    if not isinstance(q, dict) or q.get("value") is None:
        return None
    v = float(q["value"])
    return v if str(q.get("unitCode", "")).endswith("degF") else v * 9 / 5 + 32


def to_mph(q):
    if not isinstance(q, dict) or q.get("value") is None:
        return None
    v, u = float(q["value"]), str(q.get("unitCode", ""))
    if u.endswith("km_h-1"):
        return v / 1.609344
    if u.endswith("m_s-1"):
        return v * 2.236936
    return v


def compass(deg):
    names = "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW".split()
    return names[int((float(deg) % 360) / 22.5 + 0.5) % 16]


def hour_label(epoch):
    d = local(epoch)
    return "%d%s" % (d.hour % 12 or 12, "a" if d.hour < 12 else "p")


def clock(epoch):
    d = local(epoch)
    if d.minute == 0 and d.hour == 0:
        return "midnight"
    if d.minute == 0 and d.hour == 12:
        return "noon"
    return d.strftime("%I:%M %p").lstrip("0").replace(":00", "")


def until(epoch):
    """'until 6 PM', 'until 6 AM Tue', 'until Wed 6 PM'. Midnight counts as the
    end of the day before ('until midnight' = end of today)."""
    if not epoch:
        return ""
    d = local(epoch)
    day = local(epoch - 60) if (d.hour == 0 and d.minute == 0) else d
    days = (day.date() - local(NOW).date()).days
    if days <= 0:
        return " until " + clock(epoch)
    if days == 1:
        return " until %s %s" % (clock(epoch), day.strftime("%a"))
    return " until %s %s" % (day.strftime("%a"), clock(epoch))


def pop(p):
    v = (p.get("probabilityOfPrecipitation") or {}).get("value")
    return int(v) if v is not None else 0


def precip_type(text):
    t = text.lower()
    if "freezing" in t:
        return "ice"
    if "sleet" in t or "ice pellets" in t:
        return "sleet"
    wet = any(w in t for w in ("rain", "drizzle", "thunder")) or ("showers" in t and "snow showers" not in t)
    white = "snow" in t or "flurries" in t
    if wet and white:
        return "mix"
    return "snow" if white else "rain" if wet else ""


def snow_amount(detail):
    m = re.search(r"snow accumulation of ([^.]+?) (?:inch|inches)\b", detail or "", re.I)
    if not m:
        return ""
    a = m.group(1).lower().strip()
    a = re.sub(r"^(around|about) (an|one)$", "~1", a)
    a = re.sub(r"^less than (half an|a half|one half)$", "<½", a)
    a = re.sub(r"^less than (one|an)$", "<1", a)
    a = re.sub(r"^(around|about) ", "~", a)
    a = re.sub(r"^(\d+) to (\d+)$", r"\1-\2", a)
    return a + '"' if len(a) <= 5 else ""


def condense(short_fc):
    """'Chance Light Snow then Mostly Cloudy' -> 'Light snow'."""
    s = re.split(r"\s+then\s+", short_fc or "")[0]
    s = re.sub(r"\b(Slight Chance|Chance|Likely)\b", "", s)
    s = re.sub(r"\s+", " ", s).strip() or (short_fc or "")
    return s[:1].upper() + s[1:].lower()


def fit(s, n):
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"


def period_name(name):
    n = name or ""
    if n.endswith(" Night") and n not in ("Tonight",):
        return n[:3] + " night"
    return {"This Afternoon": "This aft.", "Overnight": "Overnight", "Christmas Day": "Christmas",
            "New Year's Day": "New Year's"}.get(n, fit(n, 10))


def esc(s):
    return html.escape(str(s), quote=False)


# ---------------------------------------------------------------- building

def summary(p):
    text = condense(p.get("shortForecast"))
    extra = []
    if pop(p) >= 30 or (pop(p) > 0 and precip_type(p.get("shortForecast") or "")):
        extra.append("%d%%" % pop(p))
    amt = snow_amount(p.get("detailedForecast"))
    if amt:
        extra.append(amt)
    tail = (" " + " ".join(extra)) if extra else ""
    return fit(text, max(8, 22 - len(tail))) + tail


def build_html(now_c, hazards, fc, hourly):
    o = []
    # header
    if hazards:
        pills = []
        for a in hazards:
            bg, fg = ("#5a1010", "#ff9a9a") if "Warning" in a["event"] else ("#5a3d00", "#ffd27a")
            pills.append('<div style="background:%s;color:%s;border-radius:0.3em;padding:0.1em 0.5em;font-size:1em">%s</div>'
                         % (bg, fg, esc(fit(a["event"], 28) + until(a["ends"]))))
        hz = pills[0] if len(pills) == 1 else '<div style="display:flex;gap:0.4em">%s</div>' % "".join(pills)
    else:
        hz = "<div></div>"
    stamp = ""
    if now_c:
        stamp = local(now_c["time"]).strftime("%I:%M %p %a").lstrip("0")
        if now_c.get("forecast"):
            stamp = "forecast " + stamp
    o.append('<div><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.4em">'
             '<div style="font-size:1.4em;font-weight:bold">%s</div>%s<div style="font-size:0.8em;color:#999">%s</div></div>'
             % (esc(CFG["name"]), hz, esc(stamp)))

    # current conditions
    o.append('<div style="display:flex;gap:0.5em">')
    o.append('<div style="display:flex;flex-direction:column;width:34%%;%s;padding:0.4em 0.6em">' % PANEL)
    if now_c:
        o.append('<div style="font-size:6em;font-weight:bold;line-height:1">%d°</div>' % now_c["temp"])
        o.append('<div style="font-size:1.3em">%s</div>' % esc(fit(now_c["sky"], 20)))
        feels = "Feels %d° · " % now_c["feels"] if now_c.get("feels") is not None else ""
        o.append('<div style="font-size:1em;color:#bbb">%sWind %s</div>' % (feels, esc(now_c["wind"])))
    else:
        o.append('<div style="font-size:6em;font-weight:bold;line-height:1">—</div>')
    o.append("</div>")

    # forecast periods
    o.append('<div style="display:flex;flex-direction:column;flex:1;%s;padding:0.4em 0.6em;font-size:1.35em">' % PANEL)
    for p in (fc or [])[: CFG["rows"]]:
        t = p.get("temperature")
        color = "#f96" if p.get("isDaytime") else "#8cf"
        o.append('<div style="display:flex"><div style="width:28%%">%s</div><div style="flex:1">%s</div>'
                 '<div style="color:%s">%s</div></div>'
                 % (esc(period_name(p.get("name"))), esc(summary(p)), color, "%d°" % t if t is not None else "—"))
    o.append("</div></div>")

    # next 12 hours, every 2 hours starting with the next hour
    if hourly:
        nxt = [p for p in hourly if (iso(p.get("startTime")) or 0) > NOW][0:13:2][:7]
        if nxt:
            labels = "".join('<div style="flex:1">%s</div>' % hour_label(iso(p["startTime"])) for p in nxt)
            temps = "".join('<div style="flex:1">%s</div>' % ("%d°" % p["temperature"] if p.get("temperature") is not None else "—") for p in nxt)
            cells = []
            for p in nxt:
                v = pop(p)
                if v >= 30:
                    kind = precip_type(p.get("shortForecast") or "")
                    cells.append('<div style="flex:1;color:#6bf">%d%%%s</div>' % (v, " " + kind if kind else ""))
                else:
                    cells.append('<div style="flex:1">%d%%</div>' % v)
            o.append('<div style="display:flex;flex-direction:column;margin-top:0.5em;%s;padding:0.3em 0.6em">' % PANEL)
            o.append('<div style="display:flex;color:#999;font-size:0.9em"><div style="flex:1.3">Next 12 h</div>%s</div>' % labels)
            o.append('<div style="display:flex;font-size:1.9em;font-weight:bold"><div style="flex:1.3"></div>%s</div>' % temps)
            o.append('<div style="display:flex;font-size:1.1em"><div style="flex:1.3;color:#999">Precip</div>%s</div>' % "".join(cells))
            o.append("</div>")
    o.append("</div>")
    return "".join(o)


def from_hourly(hourly):
    """Current conditions from this hour's forecast, when no station reads."""
    cur = [p for p in hourly if (iso(p.get("startTime")) or 0) <= NOW < (iso(p.get("endTime")) or 0)]
    if not cur or cur[0].get("temperature") is None:
        return None
    p = cur[0]
    wind = ("%s %s" % (p.get("windDirection") or "", p.get("windSpeed") or "")).strip() or "—"
    return {"temp": p["temperature"], "sky": condense(p.get("shortForecast")), "feels": None,
            "wind": wind.replace(" to ", "-"), "time": iso(p["startTime"]), "forecast": True, "src": "hourly forecast"}


def load_config(path):
    cp = configparser.ConfigParser(inline_comment_prefixes=("#",))
    cp.read(path)
    c = cp["weather"] if cp.has_section("weather") else {}
    get = lambda k, d: ((c.get(k, "") if c else "") or "").strip() or d
    return {
        "name": get("name", "Weather"),
        "lat": float(get("lat", "nan")),
        "lon": float(get("lon", "nan")),
        "timezone": get("timezone", ""),
        "rows": max(1, min(6, int(get("rows", "4")))),
        "timeout": float(get("timeout", "15")),
        "station": get("station", ""),
        "user_agent": get("user_agent", "weather-tile/1.0 (chartbeat dashboard)"),
    }


def main():
    global CFG, FIXTURES, NOW, TZ
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--config", default=os.path.expanduser("~/.config/weather-tile.conf"))
    ap.add_argument("--report", action="store_true", help="print what each source returned, on stderr")
    ap.add_argument("--fixtures", help="read saved responses from this folder (for testing)")
    ap.add_argument("--now", help="pretend it is this time (ISO 8601), for testing")
    ap.add_argument("--lat", type=float, help="latitude (overrides the config)")
    ap.add_argument("--lon", type=float, help="longitude (overrides the config)")
    ap.add_argument("--timezone", help="e.g. America/Chicago (overrides the config)")
    args = ap.parse_args()
    CFG = load_config(args.config)
    if args.lat is not None:
        CFG["lat"] = args.lat
    if args.lon is not None:
        CFG["lon"] = args.lon
    if args.timezone:
        CFG["timezone"] = args.timezone
    if CFG["lat"] != CFG["lat"] or CFG["lon"] != CFG["lon"]:  # NaN: not set
        sys.stderr.write("weather-tile: set lat and lon in %s or with --lat/--lon\n" % args.config)
        return 2
    FIXTURES = args.fixtures
    if args.now:
        NOW = iso(args.now) or NOW
    if CFG["timezone"]:
        try:
            from zoneinfo import ZoneInfo
            TZ = ZoneInfo(CFG["timezone"])
        except Exception:
            sys.stderr.write("unknown timezone %s, using local time\n" % CFG["timezone"])

    notes = []
    try:
        pt = points()
    except FetchError as e:
        sys.stderr.write("weather-tile: can't read the NWS points lookup: %s\n" % e)
        return 1

    def safe(label, fn, *a):
        try:
            return fn(*a)
        except (FetchError, ValueError, KeyError, TypeError, AttributeError, IndexError) as e:
            notes.append("%s: %s" % (label, e))
            return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        f_fc = ex.submit(safe, "forecast", periods, "forecast.json", pt["forecast"])
        f_hr = ex.submit(safe, "hourly", periods, "hourly.json", pt.get("forecastHourly") or pt["forecast"] + "/hourly")
        f_al = ex.submit(safe, "alerts", alerts)
        f_ob = ex.submit(safe, "observation", observation, pt.get("observationStations") or "")
        fc, hourly, hazards, obs = f_fc.result(), f_hr.result(), f_al.result(), f_ob.result()

    # Drop periods that have already ended. If none are left, the copy we got
    # is stale (an old cached response), so treat that forecast as unread.
    for label, ps in (("forecast", fc), ("hourly", hourly)):
        if ps is not None:
            left = [p for p in ps if (iso(p.get("endTime")) or NOW + 1) > NOW]
            if not left:
                notes.append("%s: stale (last period ended %s)" % (label, ps[-1].get("endTime")))
            if label == "forecast":
                fc = left or None
            else:
                hourly = left or None
    if not fc and not hourly:
        sys.stderr.write("weather-tile: no forecast readable; %s\n" % "; ".join(notes))
        return 1
    now_c = obs or (from_hourly(hourly) if hourly else None)
    print(build_html(now_c, hazards or [], fc, hourly))

    if args.report:
        w = sys.stderr.write
        w("current:  %s\n" % (("%s° %s, %s (%s, %s)" % (now_c["temp"], now_c["sky"], now_c["wind"], now_c["src"],
                                                         local(now_c["time"]).strftime("%a %I:%M %p"))) if now_c else "none"))
        w("hazards:  %s\n" % (", ".join(a["event"] + until(a["ends"]) for a in hazards) if hazards else "none" if hazards is not None else "unread"))
        w("periods:  %d\n" % len(fc or []))
        w("hourly:   %d\n" % len(hourly or []))
        for n in notes:
            w("  note: %s\n" % n)
    return 0


if __name__ == "__main__":
    sys.exit(main())
