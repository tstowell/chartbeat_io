#!/usr/bin/env python3
"""Top talkers from OPNsense Insight (NetFlow) as Markdown for a chartbeat screen.

Lists the busiest internal (private-address) and external hosts by bytes,
with bytes sent and received, over the last hour, day or week.

Usage:
  traffic-tile.py --window hour | chartbeat item set traffic-hour --md - --title "Traffic, last hour" --stale-after 1h
  traffic-tile.py --window day  | chartbeat item set traffic-day  --md - --title "Traffic, last day"  --stale-after 3h
  traffic-tile.py --window week | chartbeat item set traffic-week --md - --title "Traffic, last week" --stale-after 1d

Uses the same config file as opnsense-tile.py (url, key, secret, and
fingerprint or cafile). The API user needs "Diagnostics: Network Insight",
and Insight must be on (Reporting > NetFlow, Capture local).

Insight keeps 5-minute data for an hour, hourly data for a day and daily
data for a year, so "day" covers about the last 23 hours and "week" the
last 7 calendar days (UTC). Totals are approximate.

Names: reverse DNS for every listed host comes from the firewall's own
resolver. With --leases, internal hosts are named from the Dnsmasq DHCP
lease table instead where it has a name (needs the privilege
"Services: Dnsmasq DNS/DHCP: Settings", which also allows changing
Dnsmasq settings). External hosts also get their network owner from RDAP (ARIN's
service, which redirects to the right registry), cached for a week in
~/.cache/traffic-tile/owners.json. That sends those public addresses to
the registries; turn it off with --no-owners.

GET requests only; standard library only (Python 3.6+).
"""
import argparse
import importlib.util
import ipaddress
import json
import urllib.request
import os
import sys
import time
import urllib.parse
from datetime import datetime

TOP = 5
RDAP = "https://rdap.arin.net/registry/ip/%s"   # ARIN redirects to the right registry
CACHE = os.path.expanduser("~/.cache/traffic-tile/owners.json")
CACHE_DAYS = 7
WINDOWS = {
    # name: (seconds back, label)
    "hour": (3600 - 60, "last hour"),
    "day": (86400 - 3600, "last day"),
    "week": (7 * 86400, "last week"),
}

# Reuse the API client and config reader from opnsense-tile.py next to this file.
_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("opnsense_tile", os.path.join(_here, "opnsense-tile.py"))
ot = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ot)


def human(n):
    n = float(n)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1000 or unit == "TB":
            return ("%.0f %s" % (n, unit)) if unit == "B" else ("%.1f %s" % (n, unit))
        n /= 1000.0


def is_internal(addr):
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return None
    if ip.is_multicast or ip.is_unspecified:
        return None
    return ip.is_private or ip.is_link_local


def rdap_owner(addr):
    """Network owner for a public address from RDAP, or None."""
    req = urllib.request.Request(RDAP % addr, headers={"Accept": "application/rdap+json",
                                                       "User-Agent": "traffic-tile"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            d = json.loads(r.read().decode("utf-8", "replace"))
    except (OSError, ValueError):
        return None
    # Prefer the registrant organisation's name, then the network's name.
    for e in d.get("entities", []):
        if "registrant" in (e.get("roles") or []):
            for item in (e.get("vcardArray") or [None, []])[1]:
                if item and item[0] == "fn" and item[3]:
                    return str(item[3])
    return d.get("name")


def owners(addrs):
    """Look up owners, with a cache so each address is fetched once a week."""
    try:
        with open(CACHE) as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    now = time.time()
    out, changed = {}, False
    for a in addrs:
        hit = cache.get(a)
        if hit and now - hit.get("t", 0) < CACHE_DAYS * 86400:
            out[a] = hit.get("owner")
            continue
        o = rdap_owner(a)
        if o is not None:
            cache[a] = {"owner": o, "t": now}
            changed = True
        elif not hit:
            # failed lookup: remember it for an hour only, then try again
            cache[a] = {"owner": None, "t": now - CACHE_DAYS * 86400 + 3600}
            changed = True
        out[a] = o if o is not None else (hit or {}).get("owner")
    if changed:
        # drop entries older than a month so the file stays small
        cache = {k: v for k, v in cache.items() if now - v.get("t", 0) < 30 * 86400}
        try:
            os.makedirs(os.path.dirname(CACHE), exist_ok=True)
            with open(CACHE, "w") as f:
                json.dump(cache, f)
        except OSError:
            pass
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--window", choices=sorted(WINDOWS), default="hour")
    ap.add_argument("--config", default=os.path.expanduser("~/.config/opnsense-tile.conf"))
    ap.add_argument("--no-names", action="store_true", help="skip reverse DNS")
    ap.add_argument("--leases", action="store_true",
                    help="name internal hosts from the Dnsmasq DHCP lease table")
    ap.add_argument("--no-owners", action="store_true", help="skip RDAP owner lookups for external hosts")
    args = ap.parse_args()
    api = ot.Api(ot.load_config(args.config))
    back, label = WINDOWS[args.window]
    now = int(time.time())
    start = now - back

    rows = api.get("/api/diagnostics/networkinsight/top/FlowSourceAddrTotals/%d/%d/src_addr,direction/octets/500/"
                   % (start, now))
    if rows is None:
        print("## Traffic, %s: UNREACHABLE\n" % label)
        print("**%s**\n" % api.err)
        print("*Updated %s*" % datetime.now().strftime("%a %H:%M"))
        return

    # Per address: direction "in" = traffic the host sent, "out" = traffic it received.
    hosts = {}
    for r in rows:
        addr = r.get("src_addr") or ""
        kind = is_internal(addr)
        if kind is None:
            continue
        h = hosts.setdefault(addr, {"sent": 0, "recv": 0, "internal": kind})
        if r.get("direction") == "in":
            h["sent"] += r.get("total") or 0
        else:
            h["recv"] += r.get("total") or 0

    def top(internal):
        sel = [(a, h) for a, h in hosts.items() if h["internal"] == internal]
        sel.sort(key=lambda x: x[1]["sent"] + x[1]["recv"], reverse=True)
        return sel[:TOP]

    internal, external = top(True), top(False)

    names = {}
    everyone = [a for a, _ in internal + external]
    if everyone and not args.no_names:
        q = "&".join("address[]=" + urllib.parse.quote(a) for a in everyone)
        names = api.get("/api/diagnostics/dns/reverse_lookup?" + q) or {}
    if internal and args.leases:
        # Dnsmasq DHCP lease table: hostname the client gave when it got its address.
        lt = api.get("/api/dnsmasq/leases/search?current=1&rowCount=-1")
        for r in (lt or {}).get("rows", []):
            host = (r.get("hostname") or "").strip()
            if r.get("address") and host and host != "*":
                names[r["address"]] = host
    who = {} if args.no_owners else owners([a for a, _ in external])

    print("## Traffic, %s\n" % label)
    if not hosts:
        print("No flow data for this window. Is Insight capturing (Reporting > NetFlow)?\n")
    for title, sel in (("Internal", internal), ("External", external)):
        if not sel:
            continue
        ext = title == "External"
        print("| %s |%s Sent | Received |" % (title, " Owner |" if ext else ""))
        print("|---|%s---|---|" % ("---|" if ext else ""))
        for addr, h in sel:
            name = names.get(addr) or addr
            if name != addr:
                # internal: short host name; external: full reverse name
                name = "%s (%s)" % (name if ext else name.split(".")[0], addr)
            owner = (" %s |" % (who.get(addr) or "?").replace("|", "/")) if ext else ""
            print("| %s |%s %s | %s |" % (name, owner, human(h["sent"]), human(h["recv"])))
        print()
    print("*Updated %s*" % datetime.now().strftime("%a %H:%M"))


if __name__ == "__main__":
    main()
