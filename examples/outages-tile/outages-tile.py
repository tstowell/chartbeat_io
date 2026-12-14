#!/usr/bin/env python3
"""Internet outages tile for chartbeat, built from public status feeds (no AI).

Prints the tile's HTML on stdout: provider pills, carrier pills, incident
lines, and a "Wider internet, last 24 h" list. Sizes are in em only, so it
scales with each screen.

Usage:
  outages-tile.py > tile.html
  outages-tile.py | chartbeat item set internet-outages --html - \\
      --title "Internet outages" --theme dark --order 18 --stale-after 4h --quiet
  outages-tile.py --report          # also print what each source returned, on stderr
  outages-tile.py --fixtures DIR    # read saved responses from DIR instead of the network

Config file (optional, default ~/.config/outages-tile.conf):
  [outages]
  timeout = 15                  # seconds per request
  ioda_timeout = 45             # IODA's API is slow; it gets longer, plus one retry
  timezone = America/New_York   # times on the tile; default is the host's own
  radar_token =                 # free Cloudflare API token with "Radar: Read"
                                # (adds the Cloudflare Radar outage list)
  outages_list = yes            # read subjects from the outages mailing list
  aws_stale_days = 14           # ignore AWS events with no update for this long
  statusgator_meta = meta       # StatusGator page names for providers with no feed
  statusgator_okta = okta
  statusgator_zscaler = zscaler-cloud
  statusgator_fastly = fastly

Read only: GET requests to public pages. Standard library only (Python 3.9+).
A source that can't be read shows grey; one failure never stops the tile.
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
from datetime import datetime, timezone

TZ = None  # set from the config's "timezone"; None means the host's local time

GREEN, AMBER, RED, GREY = "green", "amber", "red", "grey"
DOT = {GREEN: "#5c5", AMBER: "#fb3", RED: "#f66", GREY: "#666"}
RANK = {GREY: 0, GREEN: 1, AMBER: 2, RED: 3}
SG_DEFAULT = {"meta": "meta", "okta": "okta", "zscaler": "zscaler-cloud", "fastly": "fastly"}
UA = "Mozilla/5.0 (X11; Linux x86_64) outages-tile/1.0 (+chartbeat)"

IODA = "https://api.ioda.inetintel.cc.gatech.edu/v2"
CARRIERS = [("Verizon", [701, 6167, 22394]), ("AT&T", [7018, 20057]), ("T-Mobile", [21928])]

CFG = {}
FIXTURES = None
NOW = time.time()


# ---------------------------------------------------------------- fetching

class FetchError(Exception):
    pass


def fetch(name, url, headers=None, timeout=None):
    """Return the body as bytes. `name` picks the file in --fixtures mode."""
    if FIXTURES:
        path = os.path.join(FIXTURES, name)
        if not os.path.exists(path):
            raise FetchError("no fixture %s" % name)
        with open(path, "rb") as f:
            return f.read()
    h = {"User-Agent": UA, "Accept": "application/json, text/html;q=0.9, */*;q=0.5"}
    h.update(headers or {})
    req = urllib.request.Request(url, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout or CFG["timeout"]) as r:
            return r.read(5_000_000)
    except urllib.error.HTTPError as e:
        raise FetchError("HTTP %d" % e.code)
    except (urllib.error.URLError, OSError) as e:
        raise FetchError(str(getattr(e, "reason", e)))


def text_of(raw):
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16")
    return raw.decode("utf-8-sig", "replace")


def fetch_json(name, url, headers=None, timeout=None):
    try:
        return json.loads(text_of(fetch(name, url, headers, timeout)))
    except ValueError:
        raise FetchError("not JSON")


def iso(s):
    """ISO 8601 text to epoch seconds, or None."""
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def ct(epoch, with_day=False):
    """Epoch to a short Central time like '7:02 AM' (or 'Sun 7:02 AM')."""
    if epoch is None:
        return ""
    d = datetime.fromtimestamp(epoch, TZ) if TZ else datetime.fromtimestamp(epoch)
    t = d.strftime("%I:%M %p").lstrip("0")
    if with_day or NOW - epoch > 20 * 3600:
        t = d.strftime("%a ") + t
    return t


def short(s, n):
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"


def result(state, title="", start=None, src=""):
    return {"state": state, "title": title, "start": start, "src": src, "err": ""}


def worst(results):
    """Combine several reads of one provider: worst readable state wins."""
    ok = [r for r in results if r["state"] != GREY]
    if not ok:
        r = dict(results[0])
        r["err"] = "; ".join(x["err"] for x in results if x["err"])
        return r
    return max(ok, key=lambda r: RANK[r["state"]])


# ---------------------------------------------------------------- providers

def statuspage(name, base):
    """Atlassian Statuspage summary.json (also served by some other hosts)."""
    d = fetch_json(name, base + "/api/v2/summary.json")
    if "status" not in d:
        raise FetchError("not a status summary")
    incs = [i for i in d.get("incidents") or [] if i.get("status") not in ("resolved", "postmortem")]
    if incs:
        incs.sort(key=lambda i: {"critical": 3, "major": 2, "minor": 1}.get(i.get("impact"), 0), reverse=True)
        i = incs[0]
        state = RED if i.get("impact") in ("major", "critical") else AMBER
        extra = " (+%d more)" % (len(incs) - 1) if len(incs) > 1 else ""
        return result(state, i.get("name", "Incident") + extra, iso(i.get("started_at") or i.get("created_at")), base)
    ind = (d.get("status") or {}).get("indicator", "none")
    if ind in ("major", "critical"):
        return result(AMBER, (d["status"].get("description") or "Degraded components"), None, base)
    # "minor"/"maintenance" with no open incident is usually scheduled work or
    # one city's data centre; treat as normal.
    return result(GREEN, "", None, base)


def p_cloudflare():
    return statuspage("cloudflare.json", "https://www.cloudflarestatus.com")


def p_github():
    return statuspage("github.json", "https://www.githubstatus.com")


def p_akamai():
    return statuspage("akamai.json", "https://www.akamaistatus.com")


def p_openai():
    return statuspage("openai.json", "https://status.openai.com")


def p_anthropic():
    try:
        return statuspage("anthropic.json", "https://status.claude.com")
    except FetchError:
        return statuspage("anthropic2.json", "https://status.anthropic.com")


def google_feed(name, url):
    data = fetch_json(name, url)
    active = [i for i in data if not i.get("end")]
    if not active:
        return result(GREEN, "", None, url)
    sev = {"high": 3, "medium": 2, "low": 1}
    active.sort(key=lambda i: sev.get(i.get("severity"), 0), reverse=True)
    i = active[0]
    state = RED if i.get("severity") == "high" or i.get("status_impact") == "SERVICE_OUTAGE" else AMBER
    svc = i.get("service_name") or ", ".join(p.get("title", "") for p in i.get("affected_products") or [])
    title = (svc + ": " if svc else "") + (i.get("external_desc") or "Incident")
    return result(state, title, iso(i.get("begin")), url)


def p_google():
    reads = []
    for name, url in (("google-cloud.json", "https://status.cloud.google.com/incidents.json"),
                      ("google-workspace.json", "https://www.google.com/appsstatus/dashboard/incidents.json")):
        try:
            reads.append(google_feed(name, url))
        except FetchError as e:
            r = result(GREY, src=url)
            r["err"] = "%s: %s" % (url, e)
            reads.append(r)
    return worst(reads)


def p_amazon():
    url = "https://health.aws.amazon.com/public/currentevents"
    events = fetch_json("aws.json", url)
    if not isinstance(events, list):
        raise FetchError("unexpected AWS format")
    stale = NOW - CFG["aws_stale_days"] * 86400
    live = []
    for e in events:
        status = str(e.get("status", "0"))
        if status == "0":
            continue
        log = e.get("event_log") or []
        last = max([float(x.get("timestamp") or 0) for x in log] + [float(e.get("date") or 0)])
        if last < stale:
            continue  # long-running regional event with no recent news
        live.append((status, e))
    if not live:
        return result(GREEN, "", None, url)
    live.sort(key=lambda x: x[0], reverse=True)
    status, e = live[0]
    title = "%s, %s" % (e.get("service_name") or "AWS", e.get("region_name") or e.get("summary") or "")
    if e.get("summary"):
        title = "%s: %s" % (title, e["summary"])
    return result(RED if status == "3" else AMBER, title, float(e.get("date") or 0) or None, url)


def p_microsoft():
    url = "https://azure.status.microsoft/en-us/status/feed/"
    raw = text_of(fetch("azure.xml", url))
    if "<rss" not in raw and "<feed" not in raw:
        raise FetchError("not an RSS feed")
    items = re.findall(r"<item>(.*?)</item>", raw, re.S)
    live = []
    for it in items:
        title = re.search(r"<title>(.*?)</title>", it, re.S)
        date = re.search(r"<pubDate>(.*?)</pubDate>", it, re.S)
        t = html.unescape(re.sub(r"<!\[CDATA\[|\]\]>", "", title.group(1))).strip() if title else "Azure incident"
        when = None
        if date:
            try:
                when = datetime.strptime(date.group(1).strip()[:25], "%a, %d %b %Y %H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
            except ValueError:
                pass
        if when and when < NOW - 3 * 86400:
            continue
        live.append(result(AMBER, "Azure: " + t, when, url))
    if not live:
        return result(GREEN, "", None, url)
    if len(live) > 1:
        live[0]["title"] += " (+%d more)" % (len(live) - 1)
    return live[0]


def apple_feed(name, url):
    raw = text_of(fetch(name, url)).strip()
    m = re.search(r"\{.*\}", raw, re.S)
    if not m:
        raise FetchError("unexpected Apple format")
    data = json.loads(m.group(0))
    live = []
    for svc in data.get("services") or []:
        for ev in svc.get("events") or []:
            if str(ev.get("eventStatus", "")).lower() not in ("ongoing", "active"):
                continue
            kind = str(ev.get("statusType", ""))
            if kind.lower() == "maintenance":
                continue
            start = ev.get("epochStartDate")
            live.append(result(RED if kind.lower() == "outage" else AMBER,
                               "%s: %s" % (svc.get("serviceName", "Apple"), kind or "issue"),
                               float(start) / 1000 if start else None, url))
    if not live:
        return result(GREEN, "", None, url)
    live.sort(key=lambda r: RANK[r["state"]], reverse=True)
    if len(live) > 1:
        live[0]["title"] += " (+%d more)" % (len(live) - 1)
    return live[0]


def p_apple():
    reads = []
    for name, url in (("apple.js", "https://www.apple.com/support/systemstatus/data/system_status_en_US.js"),
                      ("apple-dev.js", "https://www.apple.com/support/systemstatus/data/developer/system_status_en_US.js")):
        try:
            reads.append(apple_feed(name, url))
        except (FetchError, ValueError) as e:
            r = result(GREY, src=url)
            r["err"] = "%s: %s" % (url, e)
            reads.append(r)
    return worst(reads)


def statusgator(label, slug):
    """Providers with no machine-readable feed: StatusGator's public page."""
    url = "https://statusgator.com/services/" + slug
    page = text_of(fetch("statusgator-%s.html" % slug, url))
    heads = [re.sub(r"<[^>]+>|\s+", " ", h).strip() for h in re.findall(r"<h[1-4][^>]*>(.*?)</h[1-4]>", page, re.S)]
    # Some pages (Meta's) put the verdict outside a heading: fall back to sentences in the page text.
    plain = re.sub(r"\s+", " ", re.sub(r"<script.*?</script>|<style.*?</style>|<[^>]+>", " ", page, flags=re.S))
    heads += re.findall(r"[A-Z][\w .&'-]{1,60}? (?:is up|is down|is having [\w ]{1,30}|has (?:minor |major )?(?:issues|problems|warnings?))\b", plain)
    heads = [h for h in heads if not h.rstrip().endswith("?")]  # skip the "Is X down?" question
    verdict = next((h for h in heads if re.search(r"\b(is|are|has|may be)\b", h, re.I)
                    and re.search(r"\b(up|down|issues?|warn\w*|degraded|outage|maintenance|problems?)\b", h, re.I)), None)
    if not verdict:
        raise FetchError("no status heading on StatusGator page")
    v = verdict.lower()
    if re.search(r"\bis up\b|maintenance", v):
        return result(GREEN, "", None, url)
    if re.search(r"\bdown\b|outage", v):
        return result(RED, "StatusGator: " + verdict, None, url)
    return result(AMBER, "StatusGator: " + verdict, None, url)


def p_meta():
    return statusgator("Meta", CFG["sg"]["meta"])


def p_okta():
    return statusgator("Okta", CFG["sg"]["okta"])


def p_zscaler():
    return statusgator("Zscaler", CFG["sg"]["zscaler"])


def p_fastly():
    return statusgator("Fastly", CFG["sg"]["fastly"])


PROVIDERS = [
    ("Microsoft", p_microsoft), ("Amazon", p_amazon), ("Apple", p_apple), ("Google", p_google),
    ("Cloudflare", p_cloudflare), ("Anthropic", p_anthropic), ("OpenAI", p_openai), ("Meta", p_meta),
    ("GitHub", p_github), ("Akamai", p_akamai), ("Fastly", p_fastly), ("Okta", p_okta), ("Zscaler", p_zscaler),
]


# ---------------------------------------------------------------- carriers

def ioda_json(name, url):
    """IODA's API is slow and sometimes drops the connection: longer timeout, one retry."""
    try:
        return fetch_json(name, url, timeout=CFG["ioda_timeout"])
    except FetchError:
        if FIXTURES:
            raise
        time.sleep(3)
        return fetch_json(name, url, timeout=CFG["ioda_timeout"])


def ioda_alerts(asn):
    url = "%s/outages/alerts?entityType=asn&entityCode=%d&from=%d&until=%d" % (IODA, asn, NOW - 21600, NOW)
    d = ioda_json("ioda-as%d.json" % asn, url)
    rows = d.get("data") if isinstance(d, dict) else d
    if rows is None:
        raise FetchError("unexpected IODA format")
    return [a for a in rows if str(a.get("level", "")).lower() in ("critical", "warning")]


def carrier(name, asns):
    alerts, errs, read = [], [], 0
    for asn in asns:
        try:
            alerts += [(asn, a) for a in ioda_alerts(asn)]
            read += 1
        except FetchError as e:
            errs.append("AS%d: %s" % (asn, e))
    if not read:
        r = result(GREY, src="IODA")
        r["err"] = "; ".join(errs)
        return r
    if not alerts:
        return result(GREEN, "", None, "IODA")
    nets = sorted({"AS%d" % a for a, _ in alerts})
    kinds = sorted({str(x.get("datasource", "")) for _, x in alerts if x.get("datasource")})
    start = min((float(x.get("time") or NOW) for _, x in alerts), default=None)
    title = "IODA saw %d drop alert%s on %s%s" % (len(alerts), "" if len(alerts) == 1 else "s", ", ".join(nets),
                                                  " (%s)" % "/".join(kinds) if kinds else "")
    # Amber only: an IODA alert alone isn't a confirmed outage.
    return result(AMBER, title, start, "IODA")


# ---------------------------------------------------------------- wider internet

def radar_rows():
    tok = CFG["radar_token"]
    if not tok:
        return [], "Cloudflare Radar skipped (no radar_token)"
    url = "https://api.cloudflare.com/client/v4/radar/annotations/outages?dateRange=1d&limit=25&format=json"
    d = fetch_json("radar.json", url, {"Authorization": "Bearer " + tok})
    rows = []
    for a in (d.get("result") or {}).get("annotations") or []:
        locs = [x.get("name") for x in a.get("locationsDetails") or [] if x.get("name")] or a.get("locations") or []
        nets = [x.get("name") for x in a.get("asnsDetails") or [] if x.get("name")]
        place = nets[0] if nets and len(locs) <= 1 and a.get("scope") != "country" else (", ".join(locs) or (nets[0] if nets else "?"))
        if nets and locs and place == nets[0]:
            place = "%s (%s)" % (nets[0], locs[0])
        cause = ((a.get("outage") or {}).get("outageCause") or a.get("description") or "cause not stated")
        cause = cause.replace("_", " ").capitalize() if cause.isupper() else cause
        start, end = iso(a.get("startDate")), iso(a.get("endDate"))
        rows.append({"place": place, "cause": cause, "start": start, "ongoing": not end or end > NOW,
                     "weight": 3 + (1 if a.get("scope") == "country" or not nets else 0), "src": "Radar"})
    return rows, ""


def ioda_country_rows():
    url = "%s/outages/events?from=%d&until=%d&entityType=country&format=codf" % (IODA, NOW - 86400, NOW)
    d = ioda_json("ioda-events.json", url)
    rows = []
    for e in (d.get("data") if isinstance(d, dict) else d) or []:
        ent = e.get("entity") or {}
        place = e.get("location_name") or ent.get("name") or str(e.get("location", "")).split("/")[-1] or "?"
        start = e.get("start") or e.get("from")
        dur = e.get("duration") or 0
        try:
            start = float(start)
            end = start + float(dur) if dur else None
        except (TypeError, ValueError):
            start, end = None, None
        score = float(e.get("score") or 0)
        rows.append({"place": place, "cause": "IODA: connectivity drop", "start": start,
                     "ongoing": end is None or end > NOW - 1800, "weight": 2, "score": score, "src": "IODA"})
    rows.sort(key=lambda r: r.get("score", 0), reverse=True)
    return rows[:8]


def outages_list_rows():
    if not CFG["outages_list"]:
        return []
    root = "https://puck.nether.net/pipermail/outages/"
    months = []
    if not FIXTURES:
        # Read the month folders from the archive index rather than guessing
        # the name: a month with no posts yet has no folder (HTTP 404).
        try:
            index = text_of(fetch("outages-index.html", root))
            for mo in re.findall(r'href="(\d{4}-[A-Za-z]+)/date\.html"', index, re.I):
                if mo not in months:
                    months.append(mo)
        except FetchError:
            pass
    if not months:
        months = [datetime.now(timezone.utc).strftime("%Y-%B")]
    msgs = []
    for month in months[:2]:  # newest first on the index; previous month covers the 24h edge
        base = root + month + "/"
        try:
            page = text_of(fetch("outages-list.html", base + "date.html"))
        except FetchError:
            continue
        found = re.findall(r'<LI><A HREF="(\d+\.html)">(.*?)</A>', page, re.I | re.S)
        msgs = [(base + h, t) for h, t in found[-10:]] + msgs
        if FIXTURES or len(msgs) >= 10:
            break
    msgs = msgs[-10:]
    cache_file = os.path.expanduser("~/.cache/outages-tile/list-dates.json")
    try:
        with open(cache_file) as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    rows, seen = [], set()
    for url, subj in reversed(msgs):  # newest last on the page
        subj = html.unescape(re.sub(r"<[^>]+>", "", subj))
        subj = re.sub(r"^\s*(\[outages\]\s*)?((re|fwd?):\s*)*", "", subj, flags=re.I).strip()
        key = subj.lower()[:40]
        if key in seen:
            continue
        seen.add(key)
        when = cache.get(url)
        if when is None and not FIXTURES:
            try:
                msg = text_of(fetch("outages-msg.html", url))
                m = re.search(r"<I>\s*(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d) (\w+) (\d{4})\s*</I>", msg)
                if m:
                    when = datetime.strptime("%s %s" % (m.group(1), m.group(3)), "%a %b %d %H:%M:%S %Y")
                    off = {"UTC": 0, "GMT": 0, "EST": -5, "EDT": -4, "CST": -6, "CDT": -5, "MST": -7, "MDT": -6, "PST": -8, "PDT": -7}.get(m.group(2), 0)
                    when = when.replace(tzinfo=timezone.utc).timestamp() - off * 3600
                    cache[url] = when
            except FetchError:
                pass
        if when and when < NOW - 86400:
            continue
        rows.append({"place": short(subj, 18), "cause": "outages list: " + subj, "start": when,
                     "ongoing": None, "weight": 1, "src": "list"})
    try:
        os.makedirs(os.path.dirname(cache_file), exist_ok=True)
        with open(cache_file, "w") as f:
            json.dump({k: v for k, v in cache.items() if v and v > NOW - 40 * 86400}, f)
    except OSError:
        pass
    return rows


# ---------------------------------------------------------------- HTML

def pill(name, state, size="1em"):
    return ('<div style="display:flex;align-items:center;background:#1c1c1c;border-radius:1em;padding:0.15em 0.6em;font-size:%s">'
            '<div style="width:0.6em;height:0.6em;border-radius:50%%;background:%s;margin-right:0.35em"></div>%s</div>'
            % (size, DOT[state], html.escape(name)))


def build_html(prov, carr, rows):
    now = datetime.fromtimestamp(NOW, TZ) if TZ else datetime.fromtimestamp(NOW)
    stamp = now.strftime("%a %b ") + str(now.day) + " · " + now.strftime("%I:%M %p").lstrip("0")
    out = ['<div><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.4em">'
           '<div style="font-size:1.4em;font-weight:bold">Internet outages</div>'
           '<div style="font-size:0.8em;color:#999">%s</div></div>' % html.escape(stamp)]
    out.append('<div style="display:flex;flex-wrap:wrap;gap:0.3em;margin-bottom:0.4em">%s</div>'
               % "".join(pill(n, r["state"]) for n, r in prov))
    out.append('<div style="display:flex;gap:0.3em;margin-bottom:0.5em">%s</div>'
               % "".join(pill(n, r["state"], "1.1em") for n, r in carr))

    bad = [(n, r) for n, r in prov + carr if r["state"] in (RED, AMBER)]
    bad.sort(key=lambda x: RANK[x[1]["state"]], reverse=True)
    if bad:
        for n, r in bad[:4]:
            when = " · since %s" % ct(r["start"]) if r["start"] else ""
            out.append('<div style="font-size:0.95em;margin-bottom:0.2em"><span style="color:%s;font-weight:bold">%s:</span> %s%s</div>'
                       % (DOT[r["state"]], html.escape(n), html.escape(short(r["title"], 70)), html.escape(when)))
    else:
        greys = any(r["state"] == GREY for _, r in prov + carr)
        msg = "All major providers and carriers report normal" + (" except grey ones unread." if greys else ".")
        out.append('<div style="font-size:0.95em;color:#5c5;margin-bottom:0.4em">%s</div>' % msg)

    out.append('<div style="display:flex;flex-direction:column;background:#1c1c1c;border-radius:0.3em;padding:0.4em 0.6em;font-size:1em">'
               '<div style="color:#999;font-size:0.85em;margin-bottom:0.2em">Wider internet · last 24 h</div>')
    if rows is None:
        out.append('<div style="color:#999">Couldn\'t read the outage lists.</div>')
    elif not rows:
        out.append("<div>No significant outages reported.</div>")
    for r in rows or []:
        bits = [r["cause"]]
        if r["start"]:
            bits.append(ct(r["start"]))
        if r["ongoing"] is not None:
            bits.append("ongoing" if r["ongoing"] else "ended")
        out.append('<div style="display:flex;margin-bottom:0.15em"><div style="width:30%%;font-weight:bold">%s</div>'
                   '<div style="flex:1">%s</div></div>' % (html.escape(short(r["place"], 18)), html.escape(short(" · ".join(bits), 60))))
    out.append("</div></div>")
    return "".join(out)


# ---------------------------------------------------------------- main

def run(fn, *args):
    try:
        return fn(*args)
    except (FetchError, ValueError, KeyError, TypeError, AttributeError) as e:
        r = result(GREY)
        r["err"] = "%s: %s" % (type(e).__name__, e) if not isinstance(e, FetchError) else str(e)
        return r


def load_config(path):
    cp = configparser.ConfigParser(inline_comment_prefixes=("#",))
    cp.read(path)
    c = cp["outages"] if cp.has_section("outages") else {}
    get = lambda k, d: (c.get(k, d) if c else d) or d
    return {
        "timeout": float(get("timeout", "15")),
        "timezone": (c.get("timezone", "") if c else "").strip(),
        "radar_token": (c.get("radar_token", "") if c else "").strip() or os.environ.get("RADAR_TOKEN", ""),
        "outages_list": str(get("outages_list", "yes")).lower() in ("1", "yes", "true", "on"),
        "aws_stale_days": float(get("aws_stale_days", "14")),
        "sg": {k: get("statusgator_" + k, SG_DEFAULT[k]) for k in SG_DEFAULT},
        "ioda_timeout": float(get("ioda_timeout", "45")),
    }


def main():
    global FIXTURES, CFG
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--config", default=os.path.expanduser("~/.config/outages-tile.conf"))
    ap.add_argument("--report", action="store_true", help="print each source's result on stderr")
    ap.add_argument("--fixtures", help="read saved responses from this folder (for testing)")
    args = ap.parse_args()
    CFG = load_config(args.config)
    if CFG["timezone"]:
        global TZ
        try:
            from zoneinfo import ZoneInfo
            TZ = ZoneInfo(CFG["timezone"])
        except Exception:
            sys.stderr.write("unknown timezone %s, using local time\n" % CFG["timezone"])
    FIXTURES = args.fixtures

    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as ex:
        pf = [(n, ex.submit(run, fn)) for n, fn in PROVIDERS]
        cf = [(n, ex.submit(run, carrier, n, asns)) for n, asns in CARRIERS]
        radar_f = ex.submit(lambda: radar_rows())
        ioda_f = ex.submit(ioda_country_rows)
        list_f = ex.submit(outages_list_rows)
        prov = [(n, f.result()) for n, f in pf]
        carr = [(n, f.result()) for n, f in cf]

        wider, notes, read_any = [], [], False
        for label, fut in (("Cloudflare Radar", radar_f), ("IODA countries", ioda_f), ("outages list", list_f)):
            try:
                got = fut.result()
                if isinstance(got, tuple):
                    got, note = got
                    if note:
                        notes.append(note)
                        continue
                read_any = True
                wider += got
            except Exception as e:  # never let one list break the tile
                notes.append("%s: %s" % (label, e))

    wider.sort(key=lambda r: (r["ongoing"] is True, r["weight"], r.get("score", 0), r["start"] or 0), reverse=True)
    seen, uniq = set(), []
    for r in wider:  # one row per place (Radar and IODA often report the same country)
        k = r["place"].lower()
        if k not in seen:
            seen.add(k)
            uniq.append(r)
    rows = uniq[:5] if read_any else None
    print(build_html(prov, carr, rows))

    if args.report:
        w = sys.stderr.write
        for n, r in prov + carr:
            w("%-11s %-6s %s%s\n" % (n, r["state"], short(r["title"], 70), ("  [" + r["err"] + "]") if r["err"] else ""))
        w("wider: %d rows from %s\n" % (len(wider), ", ".join(sorted({r["src"] for r in wider})) or "none"))
        for n in notes:
            w("  note: %s\n" % n)


if __name__ == "__main__":
    main()
