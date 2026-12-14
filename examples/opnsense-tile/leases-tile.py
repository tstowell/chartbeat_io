#!/usr/bin/env python3
"""OPNsense Dnsmasq DHCP leases as Markdown for a chartbeat screen.

Lists current IPv4 leases grouped by interface: name, address, vendor
(from the MAC), static or dynamic, and time left. Devices whose MAC address
hasn't been seen before are marked **new** for a day, so an unknown device
on the network stands out.

Usage:
  leases-tile.py | chartbeat item set dhcp-leases --md - --title "DHCP leases" --stale-after 1h

Uses the same config file as opnsense-tile.py. The API user needs
"Services: Dnsmasq DNS/DHCP: Settings" (the only privilege that opens the
lease table; it also allows changing Dnsmasq settings).
Remembers MAC addresses in ~/.cache/leases-tile/seen.json.
GET requests only; standard library only (Python 3.6+).
"""
import argparse
import importlib.util
import ipaddress
import json
import os
import time
from datetime import datetime

MAX_ROWS = 30          # per tile; the rest are counted
NEW_HOURS = 24         # how long a first-seen device stays marked new
SEEN = os.path.expanduser("~/.cache/leases-tile/seen.json")

_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("opnsense_tile", os.path.join(_here, "opnsense-tile.py"))
ot = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ot)


def left(expire, now):
    if not expire:
        return "never"
    s = int(expire) - now
    if s <= 0:
        return "expired"
    if s >= 86400:
        return "%dd %dh" % (s // 86400, s % 86400 // 3600)
    if s >= 3600:
        return "%dh %dm" % (s // 3600, s % 3600 // 60)
    return "%dm" % (s // 60)


def cell(text):
    return str(text).replace("|", "/").strip()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--config", default=os.path.expanduser("~/.config/opnsense-tile.conf"))
    args = ap.parse_args()
    api = ot.Api(ot.load_config(args.config))
    now = int(time.time())

    data = api.get("/api/dnsmasq/leases/search?current=1&rowCount=-1")
    if data is None:
        print("## DHCP leases: UNREACHABLE\n")
        print("**%s**\n" % api.err)
        print("*Updated %s*" % datetime.now().strftime("%a %H:%M"))
        return

    rows = []
    for r in data.get("rows", []):
        try:
            if ipaddress.ip_address(r.get("address", "")).version != 4:
                continue
        except ValueError:
            continue
        rows.append(r)

    # First-seen times per MAC, to flag new devices.
    try:
        with open(SEEN) as f:
            seen = json.load(f)
    except (OSError, ValueError):
        seen = None   # first run: treat everything as known
    first_run = seen is None
    seen = seen or {}
    for r in rows:
        mac = (r.get("hwaddr") or "").lower()
        if mac and mac not in seen:
            seen[mac] = 0 if first_run else now
    try:
        os.makedirs(os.path.dirname(SEEN), exist_ok=True)
        with open(SEEN, "w") as f:
            json.dump(seen, f)
    except OSError:
        pass

    rows.sort(key=lambda r: (r.get("if_descr") or "", ipaddress.ip_address(r["address"])))
    static = sum(1 for r in rows if r.get("lease_type") == "static")
    new = [r for r in rows if now - seen.get((r.get("hwaddr") or "").lower(), 0) < NEW_HOURS * 3600]

    head = "## DHCP leases: %d (%d static, %d dynamic)" % (len(rows), static, len(rows) - static)
    if new:
        head += ", %d new" % len(new)
    print(head + "\n")

    shown = 0
    current_if = None
    for r in rows:
        if shown >= MAX_ROWS:
            break
        ifd = r.get("if_descr") or "Other"
        if ifd != current_if:
            if current_if is not None:
                print()
            print("| %s | Address | Vendor | Type | Left |" % cell(ifd))
            print("|---|---|---|---|---|")
            current_if = ifd
        name = r.get("hostname") or ""
        if name in ("", "*"):
            name = "(no name) " + (r.get("hwaddr") or "")
        if r in new:
            name = "**%s** new" % cell(name)
        vendor = (r.get("mac_info") or "").split(",")[0][:24]
        print("| %s | %s | %s | %s | %s |" % (cell(name), r["address"], cell(vendor),
                                              r.get("lease_type", ""), left(r.get("expire"), now)))
        shown += 1
    if len(rows) > shown:
        print("\n*%d more not shown*" % (len(rows) - shown))
    print("\n*Updated %s*" % datetime.now().strftime("%a %H:%M"))


if __name__ == "__main__":
    main()
