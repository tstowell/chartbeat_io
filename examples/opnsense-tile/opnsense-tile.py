#!/usr/bin/env python3
"""OPNsense firewall status as Markdown for a chartbeat screen.

Reads the firewall's REST API from another host on a network that can
reach its web interface, and prints a Markdown tile:
version and pending updates, system alerts, uptime, load, memory, disk,
and (optional) gateway status and stopped services.

Usage:
  opnsense-tile.py | chartbeat item set firewall --md - --title "Firewall" --stale-after 1h
  opnsense-tile.py --config /path/to/opnsense-tile.conf

Config file (default ~/.config/opnsense-tile.conf, keep it chmod 600):
  [opnsense]
  url = https://192.0.2.1          # firewall web UI address
  key = ...                        # API key of a dedicated user
  secret = ...                     # API secret
  cafile = /path/to/firewall-cert.pem  # optional: the firewall's CA or its self-signed cert
  fingerprint = AB:CD:...          # optional instead of cafile: SHA-256 of the
                                   # firewall's certificate (pins that exact cert,
                                   # works when the cert's name doesn't match url)
  gateways = yes                   # optional, needs "System: Gateways"
  services = yes                   # optional, needs "Status: Services"

Read only: the script only sends GET requests. Standard library only (Python 3.6+).
"""
import argparse
import configparser
import base64
import json
import os
import ssl
import sys
import hashlib
import http.client
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

DISK_WARN = 90     # percent used
MEM_WARN = 90      # percent used
LOSS_WARN = 5.0    # percent packet loss on a gateway


def load_config(path):
    cp = configparser.ConfigParser(inline_comment_prefixes=("#",))
    if not cp.read(path):
        sys.exit("cannot read config %s" % path)
    c = cp["opnsense"]
    return {
        "url": c.get("url", "").rstrip("/"),
        "key": c.get("key", ""),
        "secret": c.get("secret", ""),
        "cafile": c.get("cafile", "") or None,
        "fingerprint": c.get("fingerprint", "").replace(":", "").strip().lower() or None,
        "gateways": c.getboolean("gateways", fallback=False),
        "services": c.getboolean("services", fallback=False),
    }


class Api:
    def __init__(self, cfg):
        self.base = cfg["url"]
        token = base64.b64encode(("%s:%s" % (cfg["key"], cfg["secret"])).encode()).decode()
        self.auth = "Basic " + token
        self.pin = cfg["fingerprint"]
        if self.pin:
            # Trust exactly one certificate, checked by its SHA-256 below.
            self.ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            self.ctx.check_hostname = False
            self.ctx.verify_mode = ssl.CERT_NONE
        else:
            self.ctx = ssl.create_default_context(cafile=cfg["cafile"])

    def get(self, path):
        """Return parsed JSON, or None with the error kept in self.err."""
        if self.pin:
            return self.get_pinned(path)
        req = urllib.request.Request(self.base + path, headers={"Authorization": self.auth})
        try:
            with urllib.request.urlopen(req, context=self.ctx, timeout=20) as r:
                return json.loads(r.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            self.err = "HTTP %d on %s" % (e.code, path)
        except (urllib.error.URLError, OSError, ValueError) as e:
            self.err = "%s on %s" % (getattr(e, "reason", e), path)
        return None


    def get_pinned(self, path):
        u = urllib.parse.urlsplit(self.base)
        conn = http.client.HTTPSConnection(u.hostname, u.port or 443, context=self.ctx, timeout=20)
        try:
            conn.connect()
            der = conn.sock.getpeercert(binary_form=True)
            got = hashlib.sha256(der).hexdigest()
            if got != self.pin:
                self.err = "certificate fingerprint mismatch (got %s)" % got
                return None
            conn.request("GET", u.path.rstrip("/") + path, headers={"Authorization": self.auth})
            r = conn.getresponse()
            body = r.read()
            if r.status != 200:
                self.err = "HTTP %d on %s" % (r.status, path)
                return None
            return json.loads(body.decode("utf-8", "replace"))
        except (OSError, ValueError, http.client.HTTPException) as e:
            self.err = "%s on %s" % (e, path)
            return None
        finally:
            conn.close()


def pct(text):
    try:
        return float(str(text).strip().rstrip("%"))
    except ValueError:
        return None


def ms(text):
    try:
        return float(str(text).strip().split()[0])
    except (ValueError, IndexError):
        return None


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--config", default=os.path.expanduser("~/.config/opnsense-tile.conf"))
    args = ap.parse_args()
    cfg = load_config(args.config)
    api = Api(cfg)
    warn = []
    lines = []

    info = api.get("/api/diagnostics/system/system_information")
    if info is None:
        # Can't reach the firewall at all: that is the headline.
        print("## Firewall: UNREACHABLE (WARNING)\n")
        print("**%s**\n" % api.err)
        print("*Updated %s*" % datetime.now().strftime("%a %H:%M"))
        return

    name = info.get("name", "firewall").split(".")[0]
    versions = info.get("versions") or []
    if versions:
        lines.append("**Version:** %s" % versions[0])
    if "pending" in str(info.get("updates", "")).lower():
        warn.append("updates")
        lines.append("**Updates: pending** (as of the firewall's last check)")
    else:
        lines.append("**Updates:** none found at last check")

    t = api.get("/api/diagnostics/system/system_time")
    if t:
        load = t.get("loadavg", "")
        lines.append("**Uptime:** %s, **load** %s" % (t.get("uptime", "?"), load))
        lines.append("**Last config change:** %s" % t.get("config", "?"))

    res = api.get("/api/diagnostics/system/system_resources")
    mem = (res or {}).get("memory", {})
    try:
        used = 100.0 * float(mem["used"]) / float(mem["total"])
        s = "%d%% of %s MB" % (used, mem.get("total_frmt", "?"))
        if used >= MEM_WARN:
            warn.append("memory")
            s = "**%s**" % s
        lines.append("**Memory:** " + s)
    except (KeyError, ValueError, TypeError, ZeroDivisionError):
        pass

    disk = api.get("/api/diagnostics/system/system_disk")
    for d in (disk or {}).get("devices", []):
        if d.get("mountpoint") != "/":
            continue
        p = pct(d.get("used_pct"))
        s = "%s used of %s" % (d.get("used_pct", "?"), d.get("total", "?"))
        if p is not None and p >= DISK_WARN:
            warn.append("disk")
            s = "**%s**" % s
        lines.append("**Disk:** " + s)

    st = api.get("/api/core/system/status")
    if st is None:
        lines.append("*System status not readable (%s)*" % api.err)
    else:
        alerts = []
        for sub in (st.get("subsystems") or {}).values():
            if sub.get("status") in ("ERROR", "WARNING"):
                alerts.append("%s: %s" % (sub.get("title") or "System", sub.get("message", "")))
        if alerts:
            warn.append("alerts")
            lines.append("**Alerts:** **%s**" % "; ".join(alerts))
        else:
            lines.append("**Alerts:** none")

    table = []
    if cfg["gateways"]:
        gw = api.get("/api/routes/gateway/status")
        if gw is None:
            lines.append("*Gateways not readable (%s)*" % api.err)
        else:
            table.append("| Gateway | State | Delay | Loss |")
            table.append("|---|---|---|---|")
            for g in gw.get("items", []):
                state = g.get("status_translated", g.get("status", "?"))
                bad = g.get("status") not in ("none",)
                loss = pct(g.get("loss"))
                if loss is not None and loss >= LOSS_WARN:
                    bad = True
                if bad:
                    warn.append("gateway")
                    state = "**%s**" % state
                table.append("| %s | %s | %s | %s |" % (
                    g.get("name", "?"), state, g.get("delay", "~"), g.get("loss", "~")))

    if cfg["services"]:
        sv = api.get("/api/core/service/search")
        if sv is None:
            lines.append("*Services not readable (%s)*" % api.err)
        else:
            down = [r.get("description") or r.get("name")
                    for r in sv.get("rows", [])
                    if not r.get("running") and not r.get("locked")]
            if down:
                warn.append("services")
                lines.append("**Stopped services:** **%s**" % ", ".join(down))
            else:
                lines.append("**Services:** all running")

    head = "## %s: %s" % (name, "WARNING" if warn else "OK")
    print(head + "\n")
    for l in lines:
        print(l + "  ")
    if table:
        print()
        print("\n".join(table))
    print("\n*Updated %s*" % datetime.now().strftime("%a %H:%M"))


if __name__ == "__main__":
    main()
