#!/usr/bin/env python3
"""Turn `zfs list` and `zpool status` into Markdown for a chartbeat screen.

Usage:
  zfs-tile.py                          # runs both commands itself
  zfs-tile.py ZFS_LIST.txt ZPOOL.txt   # reads saved output instead
  zfs-tile.py | chartbeat item set zfs --md - --title "ZFS" --stale-after 2h

Standard library only (Python 3.6+).
"""
import re
import subprocess
import sys
from datetime import datetime

UNITS = {"B": 0, "K": 1, "M": 2, "G": 3, "T": 4, "P": 5}


def to_bytes(s):
    m = re.match(r"^([\d.]+)([BKMGTP]?)$", s)
    if not m:
        return 0.0
    return float(m.group(1)) * 1024 ** UNITS.get(m.group(2) or "B", 0)


def read(arg, cmd):
    if arg:
        with open(arg) as f:
            return f.read()
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          universal_newlines=True).stdout


def parse_zfs_list(text):
    rows = []
    for line in text.splitlines():
        p = line.split()
        if len(p) < 5 or p[0] == "NAME" or line.startswith("root@"):
            continue
        rows.append({"name": p[0], "used": p[1], "avail": p[2], "refer": p[3]})
    return rows


def parse_zpool_status(text):
    pools, pool, key, in_config = [], None, None, False
    for line in text.splitlines():
        m = re.match(r"^\s*(pool|state|status|action|scan|errors):\s?(.*)$", line)
        if m:
            key, val = m.group(1), m.group(2).strip()
            in_config = False
            if key == "pool":
                pool = {"name": val, "devices": [], "status": "", "scan": "", "errors": ""}
                pools.append(pool)
            elif pool is not None:
                pool[key] = val
            continue
        if re.match(r"^\s*config:", line):
            in_config, key = True, None
            continue
        if pool is None:
            continue
        if in_config:
            p = line.split()
            if len(p) >= 5 and p[2].isdigit():
                pool["devices"].append({"name": p[0], "state": p[1], "read": p[2],
                                        "write": p[3], "cksum": p[4]})
        elif key in ("status", "action", "scan") and line.strip():
            pool[key] += " " + line.strip()
    return pools


def main():
    a = sys.argv[1:]
    zl = read(a[0] if len(a) > 0 else None, ["zfs", "list"])
    zs = read(a[1] if len(a) > 1 else None, ["zpool", "status"])
    datasets = parse_zfs_list(zl)
    pools = parse_zpool_status(zs)

    out = []
    for pool in pools:
        state = pool.get("state", "?")
        errs = sum(int(d["read"]) + int(d["write"]) + int(d["cksum"]) for d in pool["devices"])
        bad = state != "ONLINE" or errs > 0 or any(d["state"] != "ONLINE" for d in pool["devices"])
        mark = "WARNING" if bad else "OK"
        out.append(("## %s: %s %s" % (pool["name"], state, "" if mark == "OK" else "(WARNING)")).rstrip())

        top = next((d for d in datasets if d["name"] == pool["name"]), None)
        if top:
            used, avail = to_bytes(top["used"]), to_bytes(top["avail"])
            pct = 100 * used / (used + avail) if used + avail else 0
            out.append("**%s used, %s free (%d%% full)**" % (top["used"], top["avail"], round(pct)))
            out.append("")

        scan = pool.get("scan", "")
        m = re.search(r"scrub repaired (\S+) in (\S+) with (\d+) errors on (.+)$", scan)
        if m:
            when = m.group(4).strip()
            try:
                when = datetime.strptime(when, "%a %b %d %H:%M:%S %Y").strftime("%b %-d, %-I:%M %p")
            except ValueError:
                pass
            out.append("Last scrub %s: %s errors, repaired %s" % (when, m.group(3), m.group(1)))
        elif scan:
            out.append("Scan: " + scan)

        leaves = [d for d in pool["devices"] if d["name"] != pool["name"]]
        if leaves:
            out.append("")
            out.append("| Device | State | Errors (R/W/C) |")
            out.append("|---|---|---|")
            for d in leaves:
                vdev = d["name"].startswith(("mirror", "raidz", "draid", "spare", "logs", "cache"))
                name = "**%s**" % d["name"] if vdev else d["name"]
                state = d["state"] if d["state"] == "ONLINE" else "**%s**" % d["state"]
                out.append("| %s | %s | %s/%s/%s |" % (name, state, d["read"], d["write"], d["cksum"]))
        if "legacy on-disk format" in pool.get("status", ""):
            out.append("")
            out.append("*Legacy on-disk format (upgrade available)*")
        elif pool.get("status"):
            out.append("")
            out.append("*%s*" % pool["status"])
        out.append("")

    kids = [d for d in datasets if "/" in d["name"]]
    if kids:
        kids.sort(key=lambda d: to_bytes(d["used"]), reverse=True)
        out.append("| Dataset | Used |")
        out.append("|---|---:|")
        for d in kids[:10]:
            out.append("| %s | %s |" % (d["name"].split("/", 1)[1], d["used"]))
        if len(kids) > 10:
            out.append("| *%d more* | |" % (len(kids) - 10))
        out.append("")

    out.append("*Updated %s*" % datetime.now().strftime("%b %-d, %-I:%M %p"))
    print("\n".join(out))


if __name__ == "__main__":
    main()
