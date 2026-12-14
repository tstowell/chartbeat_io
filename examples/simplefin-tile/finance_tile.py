#!/usr/bin/env python3
"""Balances and spending as a chartbeat tile, from the simplefin-sync database.

Shows no dollar amounts, only percentages:

- Balances: for each account you list, today's balance as a % of a baseline
  you set, with the low and the high (and their dates) over the trailing 12
  months, or since a start date you give.
- Spending: outflows in your spending accounts (transfers left out) over the
  last 30 days and this month so far, as a % of your usual rate over the 90
  days before that; and your latest purchases, each as a % of a usual month.

Usage:
  finance_tile.py                       # print the tile's HTML
  finance_tile.py --push money     # or push it with the chartbeat command

Config: ~/.config/simplefin-sync/tile.ini (see tile.example.ini).
Standard library only, Python 3.9+. Read-only: it never writes the database.
"""

from __future__ import annotations

import argparse
import configparser
import html
import os
import re
import sqlite3
import subprocess
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path

DEFAULT_CONFIG = "~/.config/simplefin-sync/tile.ini"
DEFAULT_DB = "~/.local/share/simplefin-sync/finance.db"

# Colors picked to read on chartbeat's dark theme (background #0f1115).
GREEN = "#5fd38d"
AMBER = "#f2c14e"
RED = "#ff6b6b"
MUTED = "#a2a8b3"
TRACK = "#3a404a"
BASE = "#f2f1ec"
ACCENT = "#6ea8ff"


class TileError(Exception):
    pass


# --------------------------------------------------------------------------
# Config


def load_config(path: str | None) -> configparser.ConfigParser:
    path = os.path.expanduser(path or os.environ.get("FINANCE_TILE_CONFIG") or DEFAULT_CONFIG)
    cfg = configparser.ConfigParser()
    cfg.read_dict(
        {
            "tile": {
                "db": DEFAULT_DB,
                "title": "Balances and spending",
                "months": "12",
                "stale_hours": "36",
            },
            "spend": {
                # Blank means every account without a holdings list.
                "accounts": "",
                "recent_days": "30",
                "baseline_days": "90",
                # Case-insensitive words; a transaction whose description or payee
                # contains any of them isn't counted as spending.
                "exclude": "transfer, xfer, payment thank you, autopay, credit card payment",
                "show_transactions": "5",
                "min_baseline_days": "14",
            },
        }
    )
    if os.path.exists(path):
        try:
            cfg.read(path)
        except configparser.Error as exc:
            raise TileError(f"Can't read {path}: {exc}") from exc
    return cfg


def _split(value: str) -> list[str]:
    return [v.strip() for v in value.replace("\n", ",").split(",") if v.strip()]


def balance_specs(cfg) -> list[dict]:
    """[balance NAME] sections, in file order."""
    specs = []
    for section in cfg.sections():
        if not section.lower().startswith("balance"):
            continue
        s = cfg[section]
        label = section.split(None, 1)[1].strip() if " " in section else (s.get("account") or section)
        try:
            baseline = float(str(s.get("baseline", "")).replace(",", "").replace("$", ""))
        except ValueError:
            baseline = 0.0
        since = s.get("since", "").strip() or None
        if since:
            try:
                since = date.fromisoformat(since)
            except ValueError as exc:
                raise TileError(f"[{section}] since must look like 2026-12-01") from exc
        specs.append({"label": s.get("label", label), "account": s.get("account", label), "baseline": baseline,
                      "since": since})
    return specs


# --------------------------------------------------------------------------
# Reading the database


def open_db(path: str) -> sqlite3.Connection:
    p = Path(os.path.expanduser(path))
    if not p.exists():
        raise TileError(f"No database at {p}. Run simplefin_sync.py sync first.")
    db = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=30)
    db.row_factory = sqlite3.Row
    return db


def find_account(db, key: str):
    """Match by id, then exact name, then 'Institution Name', then part of a name."""
    rows = db.execute("SELECT * FROM accounts").fetchall()
    k = key.strip().lower()
    for test in (
        lambda r: r["id"].lower() == k,
        lambda r: (r["name"] or "").lower() == k,
        lambda r: f"{r['institution'] or ''} {r['name'] or ''}".lower() == k,
        lambda r: k in f"{r['institution'] or ''} {r['name'] or ''}".lower(),
    ):
        hits = [r for r in rows if test(r)]
        if len(hits) == 1:
            return hits[0]
        if len(hits) > 1:
            raise TileError(f'"{key}" matches {len(hits)} accounts; use more of the name or the account id')
    return None


def balance_row(db, spec: dict, today: date, months: int) -> dict:
    out = {"label": spec["label"], "problem": None}
    acct = find_account(db, spec["account"])
    if acct is None:
        out["problem"] = "account not found"
        return out
    if spec["baseline"] <= 0:
        out["problem"] = "no baseline set"
        return out
    start = today - timedelta(days=round(months * 365 / 12))
    if spec["since"] and spec["since"] > start:
        start = spec["since"]
    rows = db.execute(
        "SELECT day, balance_cents FROM balances WHERE account_id=? AND day>=? AND balance_cents IS NOT NULL "
        "ORDER BY day",
        (acct["id"], start.isoformat()),
    ).fetchall()
    if not rows:
        out["problem"] = "no balance history yet"
        return out
    base = spec["baseline"] * 100  # cents
    pts = [(r["day"], r["balance_cents"] * 100.0 / base) for r in rows]
    low = min(pts, key=lambda p: (p[1], p[0]))
    high = max(pts, key=lambda p: (p[1], p[0]))
    out.update(today=today, now=pts[-1][1], now_day=pts[-1][0], low=low[1], low_day=low[0], high=high[1], high_day=high[0],
               first_day=pts[0][0], days=len(pts))
    return out


def spend_accounts(db, cfg) -> list[sqlite3.Row]:
    names = _split(cfg.get("spend", "accounts"))
    if not names:
        return db.execute("SELECT * FROM accounts WHERE has_holdings=0 ORDER BY institution, name").fetchall()
    accts = []
    for n in names:
        a = find_account(db, n)
        if a is None:
            raise TileError(f'Spending account "{n}" not found')
        accts.append(a)
    return accts


def _excluded(row, words: list[str]) -> bool:
    text = f"{row['description'] or ''} {row['payee'] or ''}".lower()
    return any(w in text for w in words)


def spending(db, cfg, today: date) -> dict:
    accts = spend_accounts(db, cfg)
    recent_days = cfg.getint("spend", "recent_days")
    baseline_days = cfg.getint("spend", "baseline_days")
    words = [w.lower() for w in _split(cfg.get("spend", "exclude"))]
    out = {"accounts": [a["name"] for a in accts], "problem": None, "recent_days": recent_days}
    if not accts:
        out["problem"] = "no spending accounts"
        return out
    ids = [a["id"] for a in accts]
    marks = ",".join("?" * len(ids))
    recent_start = today - timedelta(days=recent_days - 1)   # inclusive window ending today
    base_end = recent_start - timedelta(days=1)
    base_start = recent_start - timedelta(days=baseline_days)
    rows = db.execute(
        f"""SELECT t.*, a.name AS account_name FROM transactions t JOIN accounts a ON a.id=t.account_id
            WHERE t.account_id IN ({marks}) AND t.gone_at IS NULL AND t.amount_cents < 0 AND t.day >= ?
            ORDER BY t.day DESC, COALESCE(t.posted, t.transacted_at, t.first_seen) DESC""",
        (*ids, base_start.isoformat()),
    ).fetchall()
    rows = [r for r in rows if not _excluded(r, words)]
    first = db.execute(
        f"SELECT MIN(day) FROM transactions WHERE account_id IN ({marks}) AND gone_at IS NULL", ids
    ).fetchone()[0]
    if first is None:
        out["problem"] = "no transactions yet"
        return out
    covered_start = max(base_start, date.fromisoformat(first))
    covered = (base_end - covered_start).days + 1
    if covered < cfg.getint("spend", "min_baseline_days"):
        out["problem"] = f"building a baseline ({max(covered, 0)} of {baseline_days} days so far)"
        return out
    base_sum = sum(-r["amount_cents"] for r in rows if covered_start.isoformat() <= r["day"] <= base_end.isoformat())
    per_day = base_sum / covered
    if per_day <= 0:
        out["problem"] = "no spending in the baseline period"
        return out
    recent = sum(-r["amount_cents"] for r in rows if r["day"] >= recent_start.isoformat())
    month_start = today.replace(day=1)
    mtd = sum(-r["amount_cents"] for r in rows if r["day"] >= month_start.isoformat())
    month_days = (today - month_start).days + 1
    usual_month = per_day * 30
    out.update(
        recent_pct=recent * 100.0 / (per_day * recent_days),
        mtd_pct=mtd * 100.0 / (per_day * month_days) if month_days else None,
        month_days=month_days,
        baseline_days=covered,
        latest=[
            {
                "day": r["day"],
                "text": clean_text(r["payee"] or r["description"]),
                "pct": -r["amount_cents"] * 100.0 / usual_month,
                "pending": bool(r["pending"]),
                "account": r["account_name"],
            }
            for r in rows[: cfg.getint("spend", "show_transactions")]
        ],
        multi=len(accts) > 1,
    )
    return out


_NUMBERS = re.compile(r"\b(?:x{2,}\d+|\d{4,})\b", re.I)
_REF = re.compile(r"reference number:?\s*\S*", re.I)


def clean_text(s: str | None, limit: int = 26) -> str:
    """Short merchant text, without account or reference numbers."""
    t = _REF.sub("", s or "")
    t = _NUMBERS.sub("", t)
    t = re.sub(r"\s+", " ", t).strip(" -*#")
    if len(t) > limit:
        t = t[: limit - 1].rstrip() + "…"
    return t or "(no description)"


def sync_state(db, cfg, now: float) -> dict:
    last_ok = db.execute("SELECT MAX(finished_at) FROM sync_runs WHERE ok=1").fetchone()[0]
    last = db.execute("SELECT * FROM sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").fetchone()
    errors = []
    if last is not None:
        import json

        errors = json.loads(last["errors_json"] or "[]")
        if not last["ok"] and last["failure"]:
            errors = ["Last sync failed: " + last["failure"]] + errors
    age_h = None if last_ok is None else (now - last_ok) / 3600
    return {"age_h": age_h, "stale": age_h is None or age_h > cfg.getfloat("tile", "stale_hours"), "errors": errors}


# --------------------------------------------------------------------------
# HTML (em units only; chartbeat adds the background and margins)


def esc(s) -> str:
    return html.escape(str(s), quote=True)


def short_day(d: str, today: date | None = None) -> str:
    dt = date.fromisoformat(d)
    if today is not None and dt.year != today.year:
        return f"{dt.strftime('%b')} {dt.day} '{dt.year % 100:02d}"
    return f"{dt.strftime('%b')} {dt.day}"


def pct(v: float) -> str:
    if v is None:
        return "–"
    if abs(v) >= 995:
        return f"{v / 100:.0f}×"
    return f"{v:.0f}%"


def spend_color(v: float) -> str:
    if v is None:
        return MUTED
    return GREEN if v < 90 else AMBER if v <= 110 else RED


def range_bar(r: dict) -> str:
    lo = min(r["low"], 100.0)
    hi = max(r["high"], 100.0)
    span = (hi - lo) or 1.0

    def pos(v):
        return 4 + (v - lo) / span * 92

    lo_x, hi_x, now_x, base_x = pos(r["low"]), pos(r["high"]), pos(r["now"]), pos(100.0)
    now_color = GREEN if r["now"] >= 100 else AMBER
    return (
        '<div style="display:flex;position:relative;height:1.1em;width:100%">'
        f'<div style="position:absolute;left:4%;width:92%;top:0.5em;height:0.1em;background:{TRACK};opacity:0.45"></div>'
        f'<div style="position:absolute;left:{lo_x:.1f}%;width:{max(hi_x - lo_x, 0.5):.1f}%;top:0.45em;height:0.2em;'
        f'background:{TRACK};border-radius:0.1em"></div>'
        f'<div style="position:absolute;left:{base_x:.1f}%;top:0.15em;width:0.08em;height:0.8em;background:{MUTED}"></div>'
        f'<div style="position:absolute;left:{lo_x:.1f}%;top:0.25em;width:0.15em;height:0.6em;background:{RED}"></div>'
        f'<div style="position:absolute;left:{hi_x:.1f}%;top:0.25em;width:0.15em;height:0.6em;background:{GREEN}"></div>'
        f'<div style="position:absolute;left:{now_x:.1f}%;top:0.2em;width:0.7em;height:0.7em;margin-left:-0.35em;'
        f'border-radius:0.35em;background:{now_color}"></div>'
        "</div>"
    )


def balance_html(r: dict) -> str:
    head = (
        '<div style="display:flex;justify-content:space-between;align-items:baseline">'
        f'<div style="display:flex;font-weight:600">{esc(r["label"])}</div>'
    )
    if r.get("problem"):
        return (head + f'<div style="display:flex;color:{MUTED};font-size:0.8em">{esc(r["problem"])}</div></div>')
    color = GREEN if r["now"] >= 100 else AMBER
    head += f'<div style="display:flex;font-weight:700;color:{color}">{pct(r["now"])}</div></div>'
    foot = (
        f'<div style="display:flex;justify-content:space-between;font-size:0.65em;color:{MUTED}">'
        f'<div style="display:flex">low {pct(r["low"])} · {short_day(r["low_day"])}</div>'
        f'<div style="display:flex">since {short_day(r["first_day"], r["today"])}</div>'
        f'<div style="display:flex">high {pct(r["high"])} · {short_day(r["high_day"])}</div>'
        "</div>"
    )
    return (
        '<div style="display:flex;flex-direction:column;margin-bottom:0.55em">'
        + head + range_bar(r) + foot + "</div>"
    )


def meter(label: str, value: float, sub: str) -> str:
    color = spend_color(value)
    fill = max(0.0, min(value, 150.0)) / 150 * 100
    mark = 100 / 150 * 100
    return (
        '<div style="display:flex;flex-direction:column;margin-bottom:0.4em">'
        '<div style="display:flex;justify-content:space-between;align-items:baseline">'
        f'<div style="display:flex">{esc(label)}</div>'
        f'<div style="display:flex;font-weight:700;color:{color}">{pct(value)}</div></div>'
        '<div style="display:flex;position:relative;height:0.45em;width:100%;margin-top:0.1em">'
        f'<div style="position:absolute;left:0;top:0;width:100%;height:0.45em;background:{TRACK};border-radius:0.2em"></div>'
        f'<div style="position:absolute;left:0;top:0;width:{fill:.1f}%;height:0.45em;background:{color};border-radius:0.2em"></div>'
        f'<div style="position:absolute;left:{mark:.1f}%;top:-0.15em;width:0.08em;height:0.75em;background:{BASE}"></div>'
        "</div>"
        f'<div style="display:flex;font-size:0.6em;color:{MUTED};margin-top:0.15em">{esc(sub)}</div>'
        "</div>"
    )


def spend_html(s: dict) -> str:
    parts = [f'<div style="display:flex;font-size:0.75em;color:{MUTED};margin:0.3em 0 0.25em 0">SPENDING vs USUAL</div>']
    if s.get("problem"):
        parts.append(f'<div style="display:flex;color:{MUTED};font-size:0.8em">{esc(s["problem"])}</div>')
        return '<div style="display:flex;flex-direction:column">' + "".join(parts) + "</div>"
    parts.append(meter(f"Last {s['recent_days']} days", s["recent_pct"],
                       f"vs the {s['baseline_days']} days before"))
    parts.append(meter("This month so far", s["mtd_pct"], f"{s['month_days']} days in, same daily rate"))
    if s["latest"]:
        rows = []
        for t in s["latest"]:
            who = esc(t["text"] + (" (pending)" if t["pending"] else ""))
            p = t["pct"]
            shown = "<0.1%" if p < 0.1 else (f"{p:.1f}%" if p < 10 else f"{p:.0f}%")
            rows.append(
                '<div style="display:flex;justify-content:space-between;font-size:0.7em;margin-top:0.12em">'
                f'<div style="display:flex;color:{MUTED};width:3.6em">{short_day(t["day"])}</div>'
                f'<div style="display:flex;flex:1">{who}</div>'
                f'<div style="display:flex;font-weight:600;color:{ACCENT}">{shown}</div>'
                "</div>"
            )
        parts.append(f'<div style="display:flex;font-size:0.6em;color:{MUTED};margin-top:0.25em">'
                     "LATEST, as % of a usual month</div>")
        parts.extend(rows)
    return '<div style="display:flex;flex-direction:column">' + "".join(parts) + "</div>"


def footer_html(state: dict) -> str:
    bits = []
    if state["age_h"] is None:
        bits.append(f'<div style="display:flex;color:{RED}">No successful sync yet</div>')
    else:
        a = state["age_h"]
        ago = f"{a * 60:.0f} min ago" if a < 1 else f"{a:.0f} h ago" if a < 48 else f"{a / 24:.0f} days ago"
        color = RED if state["stale"] else MUTED
        bits.append(f'<div style="display:flex;color:{color}">Synced {ago}</div>')
    for e in state["errors"][:2]:
        e = e if len(e) <= 70 else e[:69] + "…"
        bits.append(f'<div style="display:flex;color:{RED}">{esc(e)}</div>')
    return ('<div style="display:flex;flex-direction:column;font-size:0.6em;margin-top:0.5em">'
            + "".join(bits) + "</div>")


def build(cfg, today: date | None = None, now: float | None = None) -> str:
    now = time.time() if now is None else now
    today = today or datetime.fromtimestamp(now).date()
    db = open_db(cfg.get("tile", "db"))
    try:
        months = cfg.getint("tile", "months")
        balances = [balance_row(db, s, today, months) for s in balance_specs(cfg)]
        spend = spending(db, cfg, today)
        state = sync_state(db, cfg, now)
    finally:
        db.close()
    title = esc(cfg.get("tile", "title"))
    parts = [
        '<div style="display:flex;flex-direction:column;width:100%">',
        f'<div style="display:flex;font-size:1.15em;font-weight:700;margin-bottom:0.35em">{title}</div>',
    ]
    # Two columns on a wide screen; they wrap into one on a phone.
    col = 'display:flex;flex-direction:column;flex-grow:1;flex-shrink:1;flex-basis:16em;min-width:14em'
    parts.append('<div style="display:flex;flex-wrap:wrap;column-gap:2.5em;width:100%">')
    if balances:
        parts.append(f'<div style="{col}">')
        parts.append(f'<div style="display:flex;font-size:0.75em;color:{MUTED};margin:0.3em 0 0.25em 0">'
                     "BALANCE vs YOUR BASELINE</div>")
        parts.extend(balance_html(b) for b in balances)
        parts.append("</div>")
    parts.append(f'<div style="{col}">' + spend_html(spend) + "</div>")
    parts.append("</div>")
    parts.append(footer_html(state))
    parts.append("</div>")
    return "".join(parts)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", help=f"config file (default {DEFAULT_CONFIG} or $FINANCE_TILE_CONFIG)")
    ap.add_argument("--push", metavar="ITEM", help="push to this chartbeat dashboard item instead of printing")
    ap.add_argument("--stale-after", default="12h", help="with --push: chartbeat stale badge (default 12h)")
    args = ap.parse_args(argv)
    try:
        cfg = load_config(args.config)
        page = build(cfg)
    except (TileError, sqlite3.Error) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    if not args.push:
        print(page)
        return 0
    cmd = ["chartbeat", "item", "set", args.push, "--html", "-", "--title", cfg.get("tile", "title"),
           "--theme", "dark", "--stale-after", args.stale_after, "--quiet"]
    try:
        return subprocess.run(cmd, input=page, text=True).returncode
    except OSError as exc:
        print(f"Error: couldn't run chartbeat: {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main())
