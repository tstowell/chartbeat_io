#!/usr/bin/env python3
"""Debian/Ubuntu host status as Markdown for a chartbeat screen.

Shows pending updates (security ones called out, like Cockpit's notice),
whether a reboot is needed, uptime, load, memory, disk, failed services,
and when the package lists were last refreshed.

Usage:
  system-tile.py | chartbeat item set host-NAME --md - --title "NAME" --stale-after 1h

No root needed: run it as an ordinary user. apt-get -s only simulates,
and everything else comes from /proc, /boot and systemctl.
It never installs anything and never refreshes the package lists itself:
Debian's apt-daily timer (or unattended-upgrades) does that.
Standard library only (Python 3.6+).
"""
import glob
import os
import re
import shutil
import socket
import subprocess
import time
from datetime import datetime

DISKS = ["/"]  # add mount points to show, e.g. ["/", "/home", "/tank"]


def run(cmd):
    try:
        return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              universal_newlines=True, timeout=120).stdout
    except (OSError, subprocess.TimeoutExpired):
        return None


def human(n):
    for unit in ("B", "K", "M", "G", "T", "P"):
        if n < 1024 or unit == "P":
            return ("%.1f%s" % (n, unit)) if unit != "B" else "%dB" % n
        n /= 1024.0


def duration(sec):
    sec = int(sec)
    d, h, m = sec // 86400, sec % 86400 // 3600, sec % 3600 // 60
    if d:
        return "%dd %dh" % (d, h)
    if h:
        return "%dh %dm" % (h, m)
    return "%dm" % m


def os_name():
    try:
        with open("/etc/os-release") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    return line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return "Linux"


def pending_updates():
    """(all, security) package names from a dry-run upgrade, or None."""
    out = run(["apt-get", "-s", "-o", "Debug::NoLocking=1", "dist-upgrade"])
    if out is None:
        return None
    allp, sec = [], []
    for line in out.splitlines():
        m = re.match(r"^Inst (\S+) .*\((.*)\)", line)
        if not m:
            continue
        allp.append(m.group(1))
        if re.search(r"security", m.group(2), re.I):
            sec.append(m.group(1))
    return allp, sec


def lists_age():
    stamps = ["/var/lib/apt/periodic/update-success-stamp", "/var/lib/apt/lists/partial"]
    for p in stamps + ["/var/lib/apt/lists"]:
        if os.path.exists(p):
            return time.time() - os.path.getmtime(p)
    return None


def reboot_needed():
    if os.path.exists("/var/run/reboot-required"):
        return "requested by an update"
    running = os.uname().release
    kernels = [os.path.basename(k)[len("vmlinuz-"):] for k in glob.glob("/boot/vmlinuz-*")]
    if kernels:
        newest = sorted(kernels, key=lambda v: [int(x) if x.isdigit() else x
                                                 for x in re.split(r"[.-]", v)])[-1]
        if newest != running:
            return "newer kernel %s installed" % newest
    return None


def meminfo():
    vals = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                k, v = line.split(":", 1)
                vals[k] = int(v.split()[0]) * 1024
    except OSError:
        return None
    return vals.get("MemTotal", 0), vals.get("MemAvailable", 0)


def failed_units():
    out = run(["systemctl", "--failed", "--plain", "--no-legend", "--no-pager"])
    if out is None:
        return None
    return [l.split()[0] for l in out.splitlines() if l.strip()]


def main():
    host = socket.gethostname()
    warn = []
    lines = []

    upd = pending_updates()
    if upd is None:
        upd_line = "Updates: couldn't check"
    else:
        allp, sec = upd
        if sec:
            warn.append("security")
            upd_line = "**%d security update%s waiting**, %d updates in all" % (
                len(sec), "" if len(sec) == 1 else "s", len(allp))
        elif allp:
            upd_line = "%d update%s waiting, none for security" % (len(allp), "" if len(allp) == 1 else "s")
        else:
            upd_line = "Up to date"
    age = lists_age()
    if age is not None:
        if age > 2 * 86400:
            warn.append("stale lists")
            upd_line += " (**package lists %s old**, is apt-daily running?)" % duration(age)
        else:
            upd_line += " (lists checked %s ago)" % duration(age)

    rb = reboot_needed()
    if rb:
        warn.append("reboot")

    mark = "WARNING" if warn else "OK"
    lines.append("## %s: %s" % (host, mark))
    lines.append(os_name())
    lines.append("")
    lines.append(upd_line)
    if upd and upd[1]:
        names = upd[1][:6]
        more = len(upd[1]) - len(names)
        lines.append("")
        lines.append("Security: " + ", ".join(names) + (" and %d more" % more if more > 0 else ""))
    if rb:
        lines.append("")
        lines.append("**Reboot needed:** " + rb)
    lines.append("")

    rows = []
    with open("/proc/uptime") as f:
        rows.append(("Uptime", duration(float(f.read().split()[0]))))
    with open("/proc/loadavg") as f:
        l1, l5, l15 = f.read().split()[:3]
    cpus = os.cpu_count() or 1
    load = "%s / %s / %s (%d CPU%s)" % (l1, l5, l15, cpus, "" if cpus == 1 else "s")
    if float(l5) > cpus:
        load = "**%s**" % load
        warn.append("load")
    rows.append(("Load 1/5/15 min", load))

    mem = meminfo()
    if mem and mem[0]:
        used = mem[0] - mem[1]
        pct = round(100.0 * used / mem[0])
        val = "%s of %s (%d%%)" % (human(used), human(mem[0]), pct)
        if pct >= 90:
            warn.append("memory")
        rows.append(("Memory used", "**%s**" % val if pct >= 90 else val))

    for mnt in DISKS:
        try:
            du = shutil.disk_usage(mnt)
        except OSError:
            continue
        pct = round(100.0 * du.used / du.total)
        val = "%s free of %s (%d%% full)" % (human(du.free), human(du.total), pct)
        if pct >= 90:
            warn.append("disk")
        rows.append(("Disk " + mnt, "**%s**" % val if pct >= 90 else val))

    failed = failed_units()
    if failed is not None:
        if failed:
            shown = ", ".join(failed[:4]) + (" and %d more" % (len(failed) - 4) if len(failed) > 4 else "")
            warn.append("failed")
            rows.append(("Failed services", "**%s**" % shown))
        else:
            rows.append(("Failed services", "none"))

    lines.append("| | |")
    lines.append("|---|---|")
    for k, v in rows:
        lines.append("| %s | %s |" % (k, v))
    lines.append("")
    lines.append("*Updated %s*" % datetime.now().strftime("%b %-d, %-I:%M %p"))

    # the stats below the heading can add warnings, so set the heading last
    lines[0] = "## %s: %s" % (host, "WARNING" if warn else "OK")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
