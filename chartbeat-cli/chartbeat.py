#!/usr/bin/env python3
"""chartbeat: push pictures, SVG drawings, Markdown and HTML to your chartbeat screens.

One file, standard library only, Python 3.8 or newer. Reads the key from CHARTBEAT_KEY or a config file
that only you can read; never from the command line.
"""
import argparse
import configparser
import json
import mimetypes
import os
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

__version__ = "1.0.0"
EXIT_OK, EXIT_OTHER, EXIT_USAGE, EXIT_AUTH, EXIT_NOT_FOUND, EXIT_CONTENT, EXIT_RATE, EXIT_SERVER, EXIT_CONFLICT = range(9)
RETRY_WAITS = (2, 5)
MAX_RETRY_AFTER = 30


class CliError(Exception):
    def __init__(self, message, code=EXIT_OTHER):
        super().__init__(message)
        self.code = code


# ---------- config ----------

def config_path():
    if os.name == "nt":
        return Path(os.environ.get("APPDATA", str(Path.home()))) / "chartbeat" / "config.ini"
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "chartbeat" / "config.ini"


def load_config():
    """First match wins: CHARTBEAT_KEY / CHARTBEAT_URL / CHARTBEAT_ROOM, then the config file."""
    cfg = {"key": os.environ.get("CHARTBEAT_KEY"), "url": os.environ.get("CHARTBEAT_URL"), "room": os.environ.get("CHARTBEAT_ROOM")}
    path = Path(os.environ.get("CHARTBEAT_CONFIG") or config_path())
    if (not cfg["key"] or not cfg["url"] or not cfg["room"]) and path.exists():
        if os.name != "nt":
            mode = path.stat().st_mode
            if mode & (stat.S_IRWXG | stat.S_IRWXO):
                raise CliError("%s can be read by other users; run: chmod 600 %s" % (path, path), EXIT_AUTH)
        parser = configparser.ConfigParser()
        parser.read(str(path), encoding="utf-8")
        section = parser["chartbeat"] if parser.has_section("chartbeat") else {}
        for k in ("key", "url", "room"):
            if not cfg[k] and section.get(k):
                cfg[k] = section.get(k).strip()
    if not cfg["url"]:
        # No built-in address, so a key is never sent anywhere you didn't name.
        raise CliError("No API address: set url = https://api.YOUR-DOMAIN/v1 in %s, or CHARTBEAT_URL" % config_path(), EXIT_AUTH)
    cfg["url"] = cfg["url"].rstrip("/")
    return cfg


# ---------- HTTP ----------

class Response:
    def __init__(self, status, headers, body):
        self.status, self.headers, self.body = status, headers, body

    def json(self):
        try:
            return json.loads(self.body.decode("utf-8")) if self.body else {}
        except ValueError:
            return {}


def exit_code_for(status):
    if status in (401, 403):
        return EXIT_AUTH
    if status == 404:
        return EXIT_NOT_FOUND
    if status in (413, 415, 422):
        return EXIT_CONTENT
    if status == 429:
        return EXIT_RATE
    if status in (409, 423):
        return EXIT_CONFLICT
    if status >= 500:
        return EXIT_SERVER
    return EXIT_OTHER


class Client:
    def __init__(self, cfg, timeout=60):
        if not cfg.get("key"):
            raise CliError("No API key: set CHARTBEAT_KEY or put key = ... in %s" % config_path(), EXIT_AUTH)
        self.key, self.url, self.timeout = cfg["key"], cfg["url"], timeout
        scale = float(os.environ.get("CHARTBEAT_RETRY_SCALE", "1"))  # tests only
        self.waits = [w * scale for w in RETRY_WAITS]

    def request(self, method, path, params=None, body=None, content_type=None):
        query = ""
        if params:
            pairs = []
            for k, v in params.items():
                if v is None:
                    continue
                for item in (v if isinstance(v, (list, tuple)) else [v]):
                    pairs.append((k, str(item).lower() if isinstance(item, bool) else str(item)))
            query = "?" + urllib.parse.urlencode(pairs) if pairs else ""
        data = None
        headers = {"Authorization": "Bearer " + self.key, "User-Agent": "chartbeat-cli/" + __version__, "Accept": "application/json"}
        if body is not None:
            if isinstance(body, (dict, list)):
                data = json.dumps(body).encode("utf-8")
                headers["Content-Type"] = "application/json"
            else:
                data = body
                headers["Content-Type"] = content_type or "application/octet-stream"
        attempts, waited_429 = 0, False
        while True:
            req = urllib.request.Request(self.url + path + query, data=data, method=method, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as r:
                    return Response(r.status, dict(r.headers), r.read())
            except urllib.error.HTTPError as e:
                resp = Response(e.code, dict(e.headers or {}), e.read() or b"")
                if e.code == 429 and not waited_429:
                    try:
                        wait = float(resp.headers.get("Retry-After") or resp.headers.get("retry-after") or 2)
                    except ValueError:
                        wait = 2
                    if wait <= MAX_RETRY_AFTER:
                        waited_429 = True
                        time.sleep(wait)
                        continue
                if e.code >= 500 and attempts < len(self.waits):
                    time.sleep(self.waits[attempts])
                    attempts += 1
                    continue
                info = resp.json()
                message = info.get("message") or info.get("error") or ("HTTP %d" % e.code)
                if info.get("rooms") and "Rooms:" not in message:
                    message += " (rooms: %s)" % ", ".join(info["rooms"])
                raise CliError(message, exit_code_for(e.code))
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                if attempts < len(self.waits):
                    time.sleep(self.waits[attempts])
                    attempts += 1
                    continue
                reason = getattr(e, "reason", e)
                raise CliError("Network error: %s" % reason, EXIT_SERVER)


# ---------- content ----------

TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".md": "text/markdown", ".markdown": "text/markdown", ".html": "text/html", ".htm": "text/html", ".txt": "text/markdown"}


def read_content(args, required):
    """Returns (bytes, content type) from FILE, - (stdin) or --text, or None."""
    source = getattr(args, "file", None)
    if args.text is not None:
        if source:
            raise CliError("Give a file or --text, not both", EXIT_USAGE)
        return args.text.encode("utf-8"), "text/markdown"
    if not source:
        if required:
            raise CliError("Give a file, - for stdin, or --text", EXIT_USAGE)
        return None
    if source == "-":
        raw = sys.stdin.buffer.read()
        if args.code:
            text = raw.decode("utf-8", "replace").rstrip("\n").replace("```", "``​`")
            return ("```\n%s\n```\n" % text).encode("utf-8"), "text/markdown"
        if args.html:
            return raw, "text/html"
        if args.md:
            return raw, "text/markdown"
        if args.svg:
            return raw, "image/svg+xml"
        if raw[:8] == b"\x89PNG\r\n\x1a\n":
            return raw, "image/png"
        if raw[:2] == b"\xff\xd8":
            return raw, "image/jpeg"
        raise CliError("For stdin, say --md, --html, --svg or --code", EXIT_USAGE)
    path = Path(source)
    try:
        raw = path.read_bytes()
    except OSError as e:
        raise CliError("Can't read %s: %s" % (source, e.strerror or e), EXIT_OTHER)
    if args.code:
        text = raw.decode("utf-8", "replace").rstrip("\n").replace("```", "``​`")
        return ("```\n%s\n```\n" % text).encode("utf-8"), "text/markdown"
    if args.md:
        return raw, "text/markdown"
    if args.html:
        return raw, "text/html"
    if args.svg:
        return raw, "image/svg+xml"
    ctype = TYPES.get(path.suffix.lower()) or mimetypes.guess_type(str(path))[0]
    if ctype not in ("image/png", "image/jpeg", "image/svg+xml", "text/markdown", "text/html"):
        raise CliError("Can't tell what %s is; use .png, .jpg, .svg, .md or .html, or --md, --html, --svg or --code" % source, EXIT_USAGE)
    return raw, ctype


def parse_duration(value):
    """600, 30s, 10m, 2h, 1d -> seconds."""
    v = str(value).strip().lower()
    units = {"s": 1, "m": 60, "h": 3600, "d": 86400}
    try:
        if v and v[-1] in units:
            return int(v[:-1]) * units[v[-1]]
        return int(v)
    except ValueError:
        raise argparse.ArgumentTypeError("use seconds, or a number with s, m, h or d (like 10m)")


def rooms_of(args, cfg):
    """--room repeated; none means the machine's default room, or all; --room all means all."""
    rooms = getattr(args, "room", None) or []
    if not rooms and cfg.get("room"):
        rooms = [cfg["room"]]
    rooms = [r for item in rooms for r in item.split(",") if r]
    if "all" in rooms:
        return None
    return rooms or None


# ---------- output ----------

def out(args, data, line):
    if getattr(args, "quiet", False):
        return
    if getattr(args, "json", False):
        print(json.dumps(data, indent=2))
    elif line is not None:
        print(line)


def notes(args, truncated, warnings):
    if args.quiet:
        return
    if truncated:
        print("Note: the content didn't fit and was cut at the bottom", file=sys.stderr)
    for w in warnings or []:
        print("Note: %s" % w, file=sys.stderr)


def table(rows, cols):
    if not rows:
        return "(none)"
    widths = [max(len(c), *(len(str(r.get(k, "") if r.get(k) is not None else "")) for r in rows)) for c, k in cols]
    fmt = "  ".join("%%-%ds" % w for w in widths)
    lines = [fmt % tuple(c for c, _ in cols)]
    for r in rows:
        lines.append(fmt % tuple("" if r.get(k) is None else str(r.get(k)) for _, k in cols))
    return "\n".join(l.rstrip() for l in lines)


def confirm(args, question):
    if getattr(args, "yes", False):
        return
    if not sys.stdin.isatty():
        raise CliError("%s Add --yes to confirm when not at a terminal." % question, EXIT_USAGE)
    answer = input(question + " [y/N] ").strip().lower()
    if answer not in ("y", "yes"):
        raise CliError("Cancelled", EXIT_OTHER)


# ---------- commands ----------

def cmd_push(args, client, cfg, default_priority="info"):
    body, ctype = read_content(args, True)
    params = {"title": args.title, "priority": args.priority or default_priority, "seconds": args.seconds,
              "expiresIn": args.expires, "theme": args.theme, "room": rooms_of(args, cfg)}
    data = client.request("POST", "/push", params, body, ctype).json()
    out(args, data, data.get("id"))
    notes(args, data.get("truncated"), data.get("warnings"))


def cmd_alert(args, client, cfg):
    cmd_push(args, client, cfg, default_priority="warning")


def cmd_dismiss(args, client, cfg):
    if args.id:
        data = client.request("DELETE", "/push/" + urllib.parse.quote(args.id, safe="")).json()
        out(args, data, args.id)
    else:
        data = client.request("DELETE", "/push", {"room": rooms_of(args, cfg)}).json()
        out(args, data, "cleared")


def cmd_item_set(args, client, cfg):
    content = read_content(args, False)
    enabled = True if args.enable else False if args.disable else None
    name = urllib.parse.quote(args.name, safe="")
    rooms = rooms_of(args, cfg) if (args.room or cfg.get("room")) else None
    explicit_all = args.room and "all" in [r for x in args.room for r in x.split(",")]
    if content:
        body, ctype = content
        params = {"title": args.title, "theme": args.theme, "order": args.order, "staleAfterSeconds": args.stale_after,
                  "room": rooms, "mustExist": True if args.must_exist else None}
        if explicit_all:
            params["room"] = "all"
        data = client.request("PUT", "/dashboard/" + name, params, body, ctype).json()
        if enabled is not None:
            data = client.request("PATCH", "/dashboard/" + name, body={"enabled": enabled}).json()
    else:
        patch = {}
        for key, value in (("title", args.title), ("theme", args.theme), ("order", args.order), ("enabled", enabled), ("staleAfterSeconds", args.stale_after)):
            if value is not None:
                patch[key] = value
        if explicit_all:
            patch["rooms"] = "all"
        elif args.room:
            patch["rooms"] = rooms
        if not patch:
            raise CliError("Nothing to change: give content or a setting", EXIT_USAGE)
        data = client.request("PATCH", "/dashboard/" + name, body=patch).json()
    out(args, data, args.name)
    notes(args, data.get("truncated"), data.get("warnings"))


def cmd_item_list(args, client, cfg):
    data = client.request("GET", "/dashboard", {"room": args.room}).json()
    items = data.get("items", [])
    for i in items:
        i["rooms"] = "all" if i.get("rooms") == "all" else ",".join(i.get("rooms") or [])
    out(args, data, table(items, [("NAME", "name"), ("TITLE", "title"), ("ROOMS", "rooms"), ("ORDER", "order"), ("ENABLED", "enabled"), ("UPDATED", "updatedAt"), ("STALE", "stale")]))


def cmd_item_rm(args, client, cfg):
    confirm(args, "Remove dashboard item %s from every screen?" % args.name)
    data = client.request("DELETE", "/dashboard/" + urllib.parse.quote(args.name, safe="")).json()
    out(args, data, args.name)


def cmd_screens(args, client, cfg):
    data = client.request("GET", "/screens", {"room": args.room}).json()
    rows = data.get("screens", [])
    for r in rows:
        r["size"] = "%sx%s" % (r.get("width"), r.get("height"))
        r["connected"] = "yes" if r.get("connected") else "no"
    out(args, data, table(rows, [("NAME", "name"), ("TITLE", "title"), ("ROOM", "room"), ("SIZE", "size"), ("CONNECTED", "connected"), ("PAIRED", "pairedAt"), ("BY", "pairedBy"), ("LAST SEEN", "lastSeenAt")]))


def cmd_pair_list(args, client, cfg):
    data = client.request("GET", "/pair").json()
    rows = data.get("pairings", [])
    for r in rows:
        r["size"] = "%sx%s" % (r.get("width"), r.get("height"))
        r["asked"] = "%ss ago" % r.get("askedSecondsAgo")
    out(args, data, table(rows, [("CODE", "code"), ("SIZE", "size"), ("ASKED", "asked"), ("EXPIRES IN", "expiresInSeconds"), ("BROWSER", "browser")]))


def cmd_pair_approve(args, client, cfg):
    body = {"code": args.code, "number": args.number, "name": args.name}
    if args.title:
        body["title"] = args.title
    if args.room:
        body["room"] = args.room
    if args.replace:
        body["replace"] = True
    data = client.request("POST", "/pair/approve", body=body).json()
    line = "%s paired in room %s" % (data.get("name", args.name), data.get("room", args.room or "main"))
    if data.get("width"):
        line += " (%sx%s, %s, asked %ss ago)" % (data.get("width"), data.get("height"), data.get("browser", ""), data.get("askedSecondsAgo"))
    out(args, data, line)


def cmd_screen_move(args, client, cfg):
    data = client.request("PATCH", "/screens/" + urllib.parse.quote(args.screen, safe=""), body={"room": args.room}).json()
    out(args, data, "%s -> %s" % (args.screen, args.room))


def cmd_screen_set(args, client, cfg):
    patch = {}
    if args.title is not None:
        patch["title"] = args.title
    if args.theme is not None:
        patch["theme"] = args.theme
    if args.rotate is not None:
        patch["rotateSeconds"] = None if args.rotate == 0 else args.rotate
    if not patch:
        raise CliError("Nothing to change: give --title, --theme or --rotate", EXIT_USAGE)
    data = client.request("PATCH", "/screens/" + urllib.parse.quote(args.screen, safe=""), body=patch).json()
    out(args, data, args.screen)


def cmd_screen_command(args, client, cfg):
    body = {"action": args.action}
    if args.screen:
        body["screen"] = args.screen
    elif args.room:
        rooms = [r for x in args.room for r in x.split(",") if r]
        if "all" not in rooms:
            body["room"] = rooms
    data = client.request("POST", "/screens/command", body=body).json()
    out(args, data, "%s sent to %s connection(s)" % (args.action, data.get("connections", 0)))


def cmd_screen_unpair(args, client, cfg):
    confirm(args, "Unpair screen %s? It goes back to showing a pairing code." % args.screen)
    data = client.request("DELETE", "/screens/" + urllib.parse.quote(args.screen, safe="")).json()
    out(args, data, args.screen)


def cmd_rooms(args, client, cfg):
    data = client.request("GET", "/rooms").json()
    rows = data.get("rooms", [])
    for r in rows:
        r["screens"] = ",".join(r.get("screens") or []) or "-"
    out(args, data, table(rows, [("NAME", "name"), ("TITLE", "title"), ("ROTATE", "rotateSeconds"), ("SCREENS", "screens"), ("ITEMS", "items")]))


def cmd_room_set(args, client, cfg):
    body = {}
    if args.title is not None:
        body["title"] = args.title
    if args.rotate is not None:
        body["rotateSeconds"] = args.rotate
    data = client.request("PUT", "/rooms/" + urllib.parse.quote(args.name, safe=""), body=body).json()
    out(args, data, args.name)


def cmd_room_rm(args, client, cfg):
    confirm(args, "Delete room %s? Its screens move to main." % args.name)
    data = client.request("DELETE", "/rooms/" + urllib.parse.quote(args.name, safe="")).json()
    out(args, data, args.name)


def cmd_render(args, client, cfg):
    body, ctype = read_content(args, True)
    if ctype in ("image/png", "image/jpeg"):
        raise CliError("render takes Markdown, HTML or SVG", EXIT_USAGE)
    resp = client.request("POST", "/render", {"size": args.size, "theme": args.theme}, body, ctype)
    target = Path(args.output)
    try:
        target.write_bytes(resp.body)
    except OSError as e:
        raise CliError("Can't write %s: %s" % (args.output, e.strerror or e), EXIT_OTHER)
    headers = {k.lower(): v for k, v in resp.headers.items()}
    cut = headers.get("x-chartbeat-truncated", "").lower() == "true"
    warnings = [w for w in urllib.parse.unquote(headers.get("x-chartbeat-warnings", "")).split("\n") if w]
    out(args, {"output": str(target), "bytes": len(resp.body), "truncated": cut, "warnings": warnings}, str(target))
    notes(args, cut, warnings)


# ---------- argument parsing ----------

def build_parser():
    p = argparse.ArgumentParser(prog="chartbeat", description="Push pictures, SVG drawings, Markdown and HTML to your chartbeat screens.")
    p.add_argument("--version", action="version", version="chartbeat " + __version__)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", help="print the full answer as JSON")
    common.add_argument("--quiet", action="store_true", help="print nothing on success")
    sub = p.add_subparsers(dest="command", metavar="COMMAND")
    sub.required = True

    def content_opts(sp):
        sp.add_argument("file", nargs="?", metavar="FILE|-")
        sp.add_argument("--text", help="a short line of Markdown")
        kind = sp.add_mutually_exclusive_group()
        kind.add_argument("--md", action="store_true", help="treat the input as Markdown")
        kind.add_argument("--html", action="store_true", help="treat the input as HTML")
        kind.add_argument("--svg", action="store_true", help="treat the input as SVG")
        kind.add_argument("--code", action="store_true", help="show the input as a code block")
        sp.add_argument("--title")
        sp.add_argument("--theme", choices=["light", "dark", "auto"])

    for name, fn, help_ in (("push", cmd_push, "show something once (priority info unless you say otherwise)"),
                            ("alert", cmd_alert, "push with priority warning and an alert frame")):
        sp = sub.add_parser(name, parents=[common], help=help_)
        content_opts(sp)
        sp.add_argument("--priority", choices=["info", "immediate", "warning", "critical"])
        sp.add_argument("--seconds", type=int, help="how long it shows, 1 to 300 (default 60)")
        sp.add_argument("--expires", type=parse_duration, help="drop it if it hasn't started by then (default 10m)")
        sp.add_argument("--room", action="append", help="repeatable; default all rooms")
        sp.set_defaults(func=fn)

    sp = sub.add_parser("dismiss", parents=[common], help="end a push, or whatever is showing or waiting")
    sp.add_argument("id", nargs="?")
    sp.add_argument("--room", action="append")
    sp.set_defaults(func=cmd_dismiss)

    item = sub.add_parser("item", help="dashboard items").add_subparsers(dest="item_command", metavar="set|list|rm")
    item.required = True
    sp = item.add_parser("set", parents=[common], help="create or change a dashboard item")
    sp.add_argument("name")
    content_opts(sp)
    sp.add_argument("--order", type=int)
    en = sp.add_mutually_exclusive_group()
    en.add_argument("--enable", action="store_true")
    en.add_argument("--disable", action="store_true")
    sp.add_argument("--stale-after", type=parse_duration, dest="stale_after")
    sp.add_argument("--room", action="append")
    sp.add_argument("--must-exist", action="store_true", dest="must_exist")
    sp.set_defaults(func=cmd_item_set)
    sp = item.add_parser("list", parents=[common])
    sp.add_argument("--room")
    sp.set_defaults(func=cmd_item_list)
    sp = item.add_parser("rm", parents=[common])
    sp.add_argument("name")
    sp.add_argument("--yes", action="store_true")
    sp.set_defaults(func=cmd_item_rm)

    sp = sub.add_parser("screens", parents=[common], help="list paired screens")
    sp.add_argument("--room")
    sp.set_defaults(func=cmd_screens)

    pair = sub.add_parser("pair", help="pair screens").add_subparsers(dest="pair_command", metavar="list|approve")
    pair.required = True
    sp = pair.add_parser("list", parents=[common])
    sp.set_defaults(func=cmd_pair_list)
    sp = pair.add_parser("approve", parents=[common])
    sp.add_argument("code")
    sp.add_argument("number", type=int)
    sp.add_argument("--name", required=True)
    sp.add_argument("--title")
    sp.add_argument("--room")
    sp.add_argument("--replace", action="store_true")
    sp.set_defaults(func=cmd_pair_approve)

    screen = sub.add_parser("screen", help="one screen").add_subparsers(dest="screen_command", metavar="move|set|next|reload|identify|unpair")
    screen.required = True
    sp = screen.add_parser("move", parents=[common])
    sp.add_argument("screen")
    sp.add_argument("room")
    sp.set_defaults(func=cmd_screen_move)
    sp = screen.add_parser("set", parents=[common])
    sp.add_argument("screen")
    sp.add_argument("--title")
    sp.add_argument("--theme", choices=["light", "dark"])
    sp.add_argument("--rotate", type=int, help="seconds per item; 0 goes back to the room's speed")
    sp.set_defaults(func=cmd_screen_set)
    for action in ("next", "reload", "identify"):
        sp = screen.add_parser(action, parents=[common])
        sp.add_argument("screen", nargs="?")
        sp.add_argument("--room", action="append")
        sp.set_defaults(func=cmd_screen_command, action=action)
    sp = screen.add_parser("unpair", parents=[common])
    sp.add_argument("screen")
    sp.add_argument("--yes", action="store_true")
    sp.set_defaults(func=cmd_screen_unpair)

    sp = sub.add_parser("rooms", parents=[common], help="list rooms")
    sp.set_defaults(func=cmd_rooms)
    room = sub.add_parser("room", help="create, change or delete a room").add_subparsers(dest="room_command", metavar="set|rm")
    room.required = True
    sp = room.add_parser("set", parents=[common])
    sp.add_argument("name")
    sp.add_argument("--title")
    sp.add_argument("--rotate", type=int)
    sp.set_defaults(func=cmd_room_set)
    sp = room.add_parser("rm", parents=[common])
    sp.add_argument("name")
    sp.add_argument("--yes", action="store_true")
    sp.set_defaults(func=cmd_room_rm)

    sp = sub.add_parser("render", parents=[common], help="preview Markdown, HTML or SVG as a PNG without showing it")
    sp.add_argument("file", nargs="?", metavar="FILE|-")
    sp.add_argument("--text")
    kind = sp.add_mutually_exclusive_group()
    kind.add_argument("--md", action="store_true")
    kind.add_argument("--html", action="store_true")
    kind.add_argument("--svg", action="store_true")
    kind.add_argument("--code", action="store_true")
    sp.add_argument("-o", "--output", required=True)
    sp.add_argument("--size", default="1920x1080")
    sp.add_argument("--theme", choices=["light", "dark", "auto"])
    sp.set_defaults(func=cmd_render)
    return p


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        cfg = load_config()
        client = Client(cfg)
        args.func(args, client, cfg)
        return EXIT_OK
    except CliError as e:
        print("chartbeat: %s" % e, file=sys.stderr)
        return e.code
    except KeyboardInterrupt:
        return EXIT_OTHER


if __name__ == "__main__":
    sys.exit(main())
