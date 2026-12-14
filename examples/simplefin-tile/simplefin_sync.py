#!/usr/bin/env python3
"""Sync a SimpleFIN Bridge connection into a local SQLite database.

Keeps accounts, a daily balance history, transactions and daily snapshots of
investment holdings, so other scripts (a chartbeat tile, a spreadsheet feed,
Datasette) can read one database instead of calling SimpleFIN themselves.

Python 3.9 or newer, standard library only.

Commands:
  claim     Trade a one-time SimpleFIN setup token for an access URL and save it.
  sync      Fetch from SimpleFIN and update the database (one request, or a
            few with --backfill).
  accounts  List accounts in the database (or --live: one balances-only fetch).
  status    Show recent sync runs, requests used in the last 24 hours, errors.
  show-raw  Print the newest stored response for one account (to inspect the
            shape of holdings, for example).
  reparse   Rebuild balances and holdings from the stored raw responses, after
            the parser changes. Makes no requests.

Secrets never go on the command line or in the config file:
  SIMPLEFIN_SETUP_TOKEN  setup token for `claim` (otherwise you are prompted)
  SIMPLEFIN_ACCESS_URL   access URL (otherwise read from access_url_file)
"""

from __future__ import annotations

import argparse
import base64
import configparser
import getpass
import gzip
import html
import json
import os
import re
import sqlite3
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from decimal import ROUND_HALF_EVEN, Decimal, InvalidOperation
from pathlib import Path

VERSION = "1.0"
SCHEMA_VERSION = 1
DEFAULT_CONFIG = "~/.config/simplefin-sync/config.ini"
USER_AGENT = f"simplefin-sync/{VERSION}"
# SimpleFIN's developer guide says 90 days per request, but Bridge now adds a
# warning to every response whose range is over 45 days ("Requested date range
# exceeds recommended range of 45 days. In the future, this may be capped.").
# 44 keeps a day of margin for how Bridge counts the open-ended newest window.
MAX_WINDOW_DAYS = 44
DAY = 86400

# Only the tests turn this on, to talk to a local fake server over plain HTTP.
ALLOW_HTTP = False


class SetupError(Exception):
    """A problem the person has to fix (config, token, network, quota)."""


# --------------------------------------------------------------------------
# Config


def load_config(path: str | None) -> configparser.ConfigParser:
    path = path or os.environ.get("SIMPLEFIN_SYNC_CONFIG") or DEFAULT_CONFIG
    cfg = configparser.ConfigParser()
    cfg.read_dict(
        {
            "simplefin": {
                "access_url_file": "~/.config/simplefin-sync/access_url",
                # Overlap each sync by this many days so late-posting items aren't missed.
                "lookback_days": "10",
                "include_pending": "true",
                # Bridge expects about 24 requests a day per token and disables tokens
                # well past that. This script refuses to go over this many in 24 hours.
                "max_requests_per_day": "12",
                "timeout_seconds": "120",
            },
            "db": {
                "path": "~/.local/share/simplefin-sync/finance.db",
                # Raw responses are kept for `reparse`. 0 keeps them forever,
                # -1 stores none.
                "keep_raw_days": "400",
            },
        }
    )
    try:
        cfg.read(os.path.expanduser(path))
    except configparser.Error as exc:
        raise SetupError(f"Can't read the config file: {exc}") from exc
    return cfg


def _path(cfg, section, key) -> Path:
    return Path(os.path.expanduser(cfg.get(section, key)))


def write_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# --------------------------------------------------------------------------
# SimpleFIN protocol


def _require_https(url: str, what: str) -> urllib.parse.SplitResult:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" and not (ALLOW_HTTP and parts.scheme == "http"):
        raise SetupError(f"The {what} must start with https://")
    if not parts.hostname:
        raise SetupError(f"The {what} has no host name.")
    return parts


def decode_setup_token(token: str) -> str:
    token = "".join(token.split())
    try:
        url = base64.b64decode(token + "=" * (-len(token) % 4), validate=False).decode("utf-8")
    except Exception as exc:  # noqa: BLE001
        raise SetupError("That does not look like a SimpleFIN setup token.") from exc
    _require_https(url, "setup token's claim URL")
    return url


def claim_access_url(setup_token: str, timeout: float = 60) -> str:
    claim_url = decode_setup_token(setup_token)
    req = urllib.request.Request(
        claim_url, data=b"", method="POST", headers={"Content-Length": "0", "User-Agent": USER_AGENT}
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8").strip()
    except urllib.error.HTTPError as exc:
        if exc.code == 403:
            raise SetupError(
                "SimpleFIN refused the token (403). A setup token works only once; "
                "if it was already claimed, make a new one in SimpleFIN Bridge."
            ) from exc
        raise SetupError(f"Claim failed with HTTP {exc.code}.") from exc
    except urllib.error.URLError as exc:
        raise SetupError(f"Could not reach SimpleFIN: {exc.reason}") from exc
    parts = _require_https(body, "access URL SimpleFIN returned")
    if not parts.username or not parts.password:
        raise SetupError("SimpleFIN returned an access URL without credentials.")
    return body


def _split_access_url(access_url: str) -> tuple[str, str]:
    """Return (base URL without credentials, Basic auth header value)."""
    parts = _require_https(access_url, "access URL")
    if not parts.username:
        raise SetupError("The access URL has no credentials in it.")
    user = urllib.parse.unquote(parts.username)
    pw = urllib.parse.unquote(parts.password or "")
    host = parts.hostname or ""
    if parts.port:
        host = f"{host}:{parts.port}"
    base = urllib.parse.urlunsplit((parts.scheme, host, parts.path.rstrip("/"), "", ""))
    auth = "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode()
    return base, auth


def fetch_accounts(
    access_url: str,
    start: int | None = None,
    end: int | None = None,
    include_pending: bool = False,
    balances_only: bool = False,
    timeout: float = 120,
) -> tuple[dict, bytes]:
    """Return (parsed JSON, raw body). Never puts credentials in the URL."""
    base, auth = _split_access_url(access_url)
    params = [("version", "2")]
    if start is not None:
        params.append(("start-date", str(int(start))))
    if end is not None:
        params.append(("end-date", str(int(end))))
    if include_pending:
        params.append(("pending", "1"))
    if balances_only:
        params.append(("balances-only", "1"))
    url = f"{base}/accounts?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(
        url, headers={"Authorization": auth, "User-Agent": USER_AGENT, "Accept": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 403:
            raise SetupError(
                "SimpleFIN refused the access URL (403). Access may have been revoked "
                "or disabled; claim a new setup token."
            ) from exc
        if exc.code == 402:
            raise SetupError("SimpleFIN says payment is required (402).") from exc
        raise SetupError(f"SimpleFIN returned HTTP {exc.code}.") from exc
    except urllib.error.URLError as exc:
        raise SetupError(f"Could not reach SimpleFIN: {exc.reason}") from exc
    try:
        return json.loads(raw.decode("utf-8")), raw
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise SetupError("SimpleFIN sent something that is not JSON.") from exc


# --------------------------------------------------------------------------
# Turning a response into plain records


def _dec(value) -> Decimal | None:
    if value is None or value == "":
        return None
    try:
        d = Decimal(str(value).replace(",", "").strip())
    except (InvalidOperation, TypeError, ValueError):
        return None
    return d if d.is_finite() else None


def _num(d: Decimal | None) -> str | None:
    """Exact decimal as text, for storage."""
    return None if d is None else format(d, "f")


def _cents(d: Decimal | None) -> int | None:
    return None if d is None else int((d * 100).quantize(Decimal(1), rounding=ROUND_HALF_EVEN))


def _int(value) -> int | None:
    try:
        v = int(float(value))
    except (TypeError, ValueError):
        return None
    return v if v > 0 else None


def local_date(ts: int) -> str:
    """YYYY-MM-DD in this machine's time zone (set TZ to change it)."""
    return datetime.fromtimestamp(ts, tz=timezone.utc).astimezone().strftime("%Y-%m-%d")


def _first(d: dict, *names):
    for n in names:
        if n in d and d[n] not in (None, ""):
            return d[n]
    return None


# Some brokerages (via Bridge) send scraped page text as the description,
# e.g. "keyboard_arrow_right BBBB info_outline Trade keyboard_arrow_down".
_ICON_WORD = re.compile(r"^[a-z]+(?:_[a-z]+)+$")  # Material icon names like info_outline
_UI_WORDS = {"trade", "flag", "more_vert", "info_outline"}


def clean_description(description, symbol: str | None) -> str | None:
    if description is None:
        return symbol
    text = html.unescape(str(description)).strip()
    words = text.split()
    if any(_ICON_WORD.match(w) for w in words):
        kept = [w for w in words if not _ICON_WORD.match(w) and w.lower() not in _UI_WORDS]
        text = " ".join(kept)
        if not text or (symbol and text.upper() == symbol.upper()):
            return symbol
    return text or symbol


def _value(raw, shares: Decimal | None) -> Decimal | None:
    """A value of exactly 0 on a position with shares means "not provided".

    One brokerage via Bridge sends market_value 0.00 for many real positions, and
    cost_basis and purchase_price 0.00 for all of them. Storing those as 0
    would read as worthless; NULL means unknown.
    """
    d = _dec(raw)
    if d is not None and d == 0 and shares is not None and shares != 0:
        return None
    return d


def parse_holdings(account: dict) -> list[dict]:
    """Holdings aren't in the SimpleFIN spec; Bridge sends a `holdings` list.

    Accepts a few spellings, keeps every holding's original JSON in
    `extra_json`, stores zero values on held positions as unknown (NULL),
    cleans scraped descriptions and fills a blank currency from the account.
    """
    raw = account.get("holdings")
    if raw is None and isinstance(account.get("extra"), dict):
        raw = account["extra"].get("holdings")
    if not isinstance(raw, list):
        return []
    out = []
    for i, h in enumerate(raw):
        if not isinstance(h, dict):
            continue
        symbol = _first(h, "symbol", "ticker")
        symbol = None if symbol is None else str(symbol).strip() or None
        description = clean_description(_first(h, "description", "name", "security_name"), symbol)
        hid = _first(h, "id", "holding_id")
        key = str(hid or symbol or description or f"#{i}")
        shares = _dec(_first(h, "shares", "quantity", "units"))
        out.append(
            {
                "key": key,
                "holding_id": None if hid is None else str(hid),
                "symbol": symbol,
                "description": description,
                "currency": (str(_first(h, "currency") or "").strip() or account.get("currency") or "USD"),
                "shares": shares,
                "market_value": _value(_first(h, "market_value", "market-value", "value"), shares),
                "cost_basis": _value(_first(h, "cost_basis", "cost-basis"), shares),
                "purchase_price": _value(_first(h, "purchase_price", "purchase-price"), shares),
                "created": _int(_first(h, "created")),
                "extra_json": json.dumps(h, sort_keys=True, separators=(",", ":")),
            }
        )
    return out


def normalize(data: dict) -> tuple[list[dict], list[dict], list[str]]:
    """Return (connections, accounts, error messages). Handles protocol v1 and v2."""
    connections = []
    conn_names = {}
    for c in data.get("connections") or []:
        if isinstance(c, dict) and c.get("conn_id"):
            name = c.get("name") or c.get("org_id") or c["conn_id"]
            conn_names[c["conn_id"]] = name
            connections.append(
                {"conn_id": str(c["conn_id"]), "name": name, "org_id": c.get("org_id"), "org_url": c.get("org_url")}
            )

    errors: list[str] = []
    for e in data.get("errors") or []:
        errors.append(str(e))
    for e in data.get("errlist") or []:
        if isinstance(e, dict):
            where = conn_names.get(e.get("conn_id")) or e.get("conn_id") or ""
            msg = f"{e.get('code', '')}: {e.get('msg', '')}".strip(": ")
            errors.append(f"{where}: {msg}" if where else msg)
        else:
            errors.append(str(e))

    accounts = []
    for a in data.get("accounts") or []:
        if not isinstance(a, dict) or not a.get("id"):
            continue
        org = a.get("org") if isinstance(a.get("org"), dict) else {}
        conn_id = a.get("conn_id") or org.get("id") or org.get("domain")
        institution = conn_names.get(a.get("conn_id")) or org.get("name") or org.get("domain") or conn_id or ""
        if conn_id and conn_id not in conn_names:
            conn_names[conn_id] = institution
            connections.append({"conn_id": str(conn_id), "name": institution, "org_id": None, "org_url": org.get("url")})
        txns = []
        for t in a.get("transactions") or []:
            if not isinstance(t, dict) or not t.get("id"):
                continue
            posted = _int(t.get("posted"))
            txns.append(
                {
                    "id": str(t["id"]),
                    "posted": posted,
                    "transacted_at": _int(t.get("transacted_at")),
                    "amount": _dec(t.get("amount")),
                    "description": (t.get("description") or "").strip(),
                    "payee": (t.get("payee") or "").strip() or None,
                    "memo": (t.get("memo") or "").strip() or None,
                    "pending": bool(t.get("pending")) or posted is None,
                    "extra_json": json.dumps(t["extra"], sort_keys=True) if isinstance(t.get("extra"), dict) else None,
                }
            )
        accounts.append(
            {
                "id": str(a["id"]),
                "conn_id": None if conn_id is None else str(conn_id),
                "name": a.get("name") or str(a["id"]),
                "institution": institution,
                "currency": a.get("currency") or "USD",
                "balance": _dec(a.get("balance")),
                "available": _dec(a.get("available-balance")),
                "balance_date": _int(a.get("balance-date")),
                "extra_json": json.dumps(a["extra"], sort_keys=True) if isinstance(a.get("extra"), dict) else None,
                "transactions": txns,
                "holdings": parse_holdings(a),
                "has_holdings_field": "holdings" in a
                or (isinstance(a.get("extra"), dict) and "holdings" in a["extra"]),
            }
        )
    return connections, accounts, errors


# --------------------------------------------------------------------------
# Database

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);

-- One row per call to SimpleFIN, so the daily quota can be enforced.
CREATE TABLE IF NOT EXISTS requests (
    id          INTEGER PRIMARY KEY,
    at          INTEGER NOT NULL,          -- unix time
    kind        TEXT NOT NULL,             -- sync, backfill, live
    start_date  INTEGER,
    end_date    INTEGER,
    ok          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS requests_at ON requests(at);

CREATE TABLE IF NOT EXISTS sync_runs (
    id                INTEGER PRIMARY KEY,
    started_at        INTEGER NOT NULL,
    finished_at       INTEGER,
    ok                INTEGER,             -- 1 fetched and stored, 0 failed
    requests          INTEGER DEFAULT 0,
    accounts          INTEGER DEFAULT 0,
    new_transactions  INTEGER DEFAULT 0,
    holdings          INTEGER DEFAULT 0,
    errors_json       TEXT,                -- SimpleFIN's own error list, shown to you
    failure           TEXT                 -- why the run failed, if it did
);

-- Compressed copies of each response, for `reparse` and `show-raw`.
CREATE TABLE IF NOT EXISTS raw_responses (
    id          INTEGER PRIMARY KEY,
    request_id  INTEGER REFERENCES requests(id),
    fetched_at  INTEGER NOT NULL,
    body_gz     BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS connections (
    conn_id     TEXT PRIMARY KEY,
    name        TEXT,
    org_id      TEXT,
    org_url     TEXT,
    last_seen   INTEGER
);

CREATE TABLE IF NOT EXISTS accounts (
    id                  TEXT PRIMARY KEY,  -- SimpleFIN account id
    conn_id             TEXT,
    institution         TEXT,
    name                TEXT,
    currency            TEXT,
    first_seen          INTEGER,
    last_seen           INTEGER,
    balance             TEXT,              -- exact decimal as text
    balance_cents       INTEGER,
    available           TEXT,
    balance_date        INTEGER,           -- when the bank says the balance applied
    has_holdings        INTEGER DEFAULT 0, -- 1 if the response carried a holdings list
    extra_json          TEXT
);

-- Daily balance history: the last value seen for each account on each day
-- (day = balance-date in this machine's time zone).
CREATE TABLE IF NOT EXISTS balances (
    account_id      TEXT NOT NULL REFERENCES accounts(id),
    day             TEXT NOT NULL,         -- YYYY-MM-DD
    balance         TEXT,
    balance_cents   INTEGER,
    available       TEXT,
    available_cents INTEGER,
    balance_date    INTEGER,
    fetched_at      INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
);

CREATE TABLE IF NOT EXISTS transactions (
    account_id      TEXT NOT NULL REFERENCES accounts(id),
    id              TEXT NOT NULL,         -- SimpleFIN transaction id
    posted          INTEGER,               -- unix time, NULL while pending
    transacted_at   INTEGER,
    day             TEXT,                  -- local date of posted (or transacted_at, or first_seen)
    amount          TEXT,                  -- exact decimal, positive = money in
    amount_cents    INTEGER,
    description     TEXT,
    payee           TEXT,
    memo            TEXT,
    pending         INTEGER NOT NULL DEFAULT 0,
    first_seen      INTEGER NOT NULL,
    last_seen       INTEGER NOT NULL,
    -- Set when a pending transaction stops appearing (it usually comes back
    -- posted under a new id). Leave these out of spending totals.
    gone_at         INTEGER,
    extra_json      TEXT,
    PRIMARY KEY (account_id, id)
);
CREATE INDEX IF NOT EXISTS transactions_day ON transactions(day);

-- Daily holdings snapshot: each sync replaces that account's rows for that day.
CREATE TABLE IF NOT EXISTS holdings (
    account_id      TEXT NOT NULL REFERENCES accounts(id),
    day             TEXT NOT NULL,
    holding_key     TEXT NOT NULL,         -- holding id, else symbol, else description
    holding_id      TEXT,
    symbol          TEXT,
    description     TEXT,
    currency        TEXT,
    shares          TEXT,
    market_value    TEXT,
    market_value_cents INTEGER,
    cost_basis      TEXT,
    purchase_price  TEXT,
    created         INTEGER,
    fetched_at      INTEGER NOT NULL,
    extra_json      TEXT,                  -- the holding exactly as SimpleFIN sent it
    PRIMARY KEY (account_id, day, holding_key)
);

-- Convenience views with numbers as REAL, for quick SQL and Datasette.
CREATE VIEW IF NOT EXISTS v_transactions AS
    SELECT t.*, a.institution, a.name AS account_name, CAST(t.amount AS REAL) AS amount_num
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.gone_at IS NULL;

CREATE VIEW IF NOT EXISTS v_balances AS
    SELECT b.*, a.institution, a.name AS account_name, CAST(b.balance AS REAL) AS balance_num
    FROM balances b JOIN accounts a ON a.id = b.account_id;

CREATE VIEW IF NOT EXISTS v_holdings_latest AS
    SELECT h.*, a.institution, a.name AS account_name,
           CAST(h.shares AS REAL) AS shares_num, CAST(h.market_value AS REAL) AS market_value_num
    FROM holdings h JOIN accounts a ON a.id = h.account_id
    WHERE h.day = (SELECT MAX(day) FROM holdings h2 WHERE h2.account_id = h.account_id);
"""


def open_db(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    if not path.exists():
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
    db = sqlite3.connect(path, timeout=30)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")  # readers (tile, Datasette) don't block the sync
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript(SCHEMA)
    db.execute(
        "INSERT INTO meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO NOTHING",
        (str(SCHEMA_VERSION),),
    )
    db.commit()
    for suffix in ("", "-wal", "-shm"):
        p = Path(str(path) + suffix)
        if p.exists():
            try:
                os.chmod(p, 0o600)
            except OSError:
                pass
    return db


def requests_last_24h(db: sqlite3.Connection, now: int) -> int:
    return db.execute("SELECT COUNT(*) FROM requests WHERE at > ?", (now - DAY,)).fetchone()[0]


def ingest(
    db: sqlite3.Connection,
    data: dict,
    fetched_at: int,
    window: tuple[int | None, int | None] | None = None,
    include_pending: bool = True,
    balances_only: bool = False,
) -> dict:
    """Store one /accounts response. Returns counts and SimpleFIN's errors.

    `window` is the (start, end) the request asked for. Pending transactions
    inside it that were seen before but aren't in this response get gone_at.
    """
    connections, accounts, errors = normalize(data)
    counts = {"accounts": len(accounts), "new_transactions": 0, "holdings": 0, "errors": errors}

    for c in connections:
        db.execute(
            """INSERT INTO connections(conn_id, name, org_id, org_url, last_seen) VALUES (?,?,?,?,?)
               ON CONFLICT(conn_id) DO UPDATE SET name=excluded.name,
                 org_id=COALESCE(excluded.org_id, org_id), org_url=COALESCE(excluded.org_url, org_url),
                 last_seen=MAX(COALESCE(last_seen,0), excluded.last_seen)""",
            (c["conn_id"], c["name"], c["org_id"], c["org_url"], fetched_at),
        )

    for a in accounts:
        db.execute(
            """INSERT INTO accounts(id, conn_id, institution, name, currency, first_seen, last_seen,
                   balance, balance_cents, available, balance_date, has_holdings, extra_json)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(id) DO UPDATE SET
                 conn_id=excluded.conn_id, institution=excluded.institution, name=excluded.name,
                 currency=excluded.currency,
                 first_seen=MIN(first_seen, excluded.first_seen),
                 -- Only move the "current" balance forward in time (reparse replays old data).
                 balance=CASE WHEN excluded.last_seen >= last_seen THEN excluded.balance ELSE balance END,
                 balance_cents=CASE WHEN excluded.last_seen >= last_seen THEN excluded.balance_cents ELSE balance_cents END,
                 available=CASE WHEN excluded.last_seen >= last_seen THEN excluded.available ELSE available END,
                 balance_date=CASE WHEN excluded.last_seen >= last_seen THEN excluded.balance_date ELSE balance_date END,
                 has_holdings=MAX(has_holdings, excluded.has_holdings),
                 extra_json=CASE WHEN excluded.last_seen >= last_seen THEN excluded.extra_json ELSE extra_json END,
                 last_seen=MAX(last_seen, excluded.last_seen)""",
            (
                a["id"], a["conn_id"], a["institution"], a["name"], a["currency"], fetched_at, fetched_at,
                _num(a["balance"]), _cents(a["balance"]), _num(a["available"]), a["balance_date"],
                1 if a["has_holdings_field"] else 0, a["extra_json"],
            ),
        )

        if a["balance"] is not None:
            day = local_date(a["balance_date"] or fetched_at)
            db.execute(
                """INSERT INTO balances(account_id, day, balance, balance_cents, available, available_cents,
                       balance_date, fetched_at) VALUES (?,?,?,?,?,?,?,?)
                   ON CONFLICT(account_id, day) DO UPDATE SET
                     balance=excluded.balance, balance_cents=excluded.balance_cents,
                     available=excluded.available, available_cents=excluded.available_cents,
                     balance_date=excluded.balance_date, fetched_at=excluded.fetched_at
                   WHERE excluded.fetched_at >= balances.fetched_at""",
                (
                    a["id"], day, _num(a["balance"]), _cents(a["balance"]), _num(a["available"]),
                    _cents(a["available"]), a["balance_date"], fetched_at,
                ),
            )

        if a["has_holdings_field"]:
            day = local_date(a["balance_date"] or fetched_at)
            newest = db.execute(
                "SELECT MAX(fetched_at) FROM holdings WHERE account_id=? AND day=?", (a["id"], day)
            ).fetchone()[0]
            if newest is None or fetched_at >= newest:
                db.execute("DELETE FROM holdings WHERE account_id=? AND day=?", (a["id"], day))
                seen_keys: dict[str, int] = {}
                for h in a["holdings"]:
                    key = h["key"]
                    if key in seen_keys:  # same symbol twice (e.g. two lots) without ids
                        seen_keys[key] += 1
                        key = f"{key}#{seen_keys[key]}"
                    else:
                        seen_keys[key] = 1
                    db.execute(
                        """INSERT INTO holdings(account_id, day, holding_key, holding_id, symbol, description,
                               currency, shares, market_value, market_value_cents, cost_basis, purchase_price,
                               created, fetched_at, extra_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        (
                            a["id"], day, key, h["holding_id"], h["symbol"], h["description"], h["currency"],
                            _num(h["shares"]), _num(h["market_value"]), _cents(h["market_value"]),
                            _num(h["cost_basis"]), _num(h["purchase_price"]), h["created"], fetched_at,
                            h["extra_json"],
                        ),
                    )
                    counts["holdings"] += 1

        if balances_only:
            continue

        returned = set()
        for t in a["transactions"]:
            if t["pending"] and not include_pending:
                continue
            returned.add(t["id"])
            when = t["posted"] or t["transacted_at"] or fetched_at
            known = db.execute(
                "SELECT 1 FROM transactions WHERE account_id=? AND id=?", (a["id"], t["id"])
            ).fetchone()
            db.execute(
                """INSERT INTO transactions(account_id, id, posted, transacted_at, day, amount, amount_cents,
                       description, payee, memo, pending, first_seen, last_seen, gone_at, extra_json)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)
                   ON CONFLICT(account_id, id) DO UPDATE SET
                     posted=excluded.posted, transacted_at=excluded.transacted_at, day=excluded.day,
                     amount=excluded.amount, amount_cents=excluded.amount_cents,
                     description=excluded.description, payee=excluded.payee, memo=excluded.memo,
                     pending=excluded.pending, gone_at=NULL, extra_json=excluded.extra_json,
                     first_seen=MIN(first_seen, excluded.first_seen),
                     last_seen=MAX(last_seen, excluded.last_seen)
                   WHERE excluded.last_seen >= transactions.last_seen""",
                (
                    a["id"], t["id"], t["posted"], t["transacted_at"], local_date(when), _num(t["amount"]),
                    _cents(t["amount"]), t["description"], t["payee"], t["memo"], 1 if t["pending"] else 0,
                    fetched_at, fetched_at, t["extra_json"],
                ),
            )
            if known is None:
                counts["new_transactions"] += 1

        # Pending items that vanished inside the window we just asked for.
        if include_pending and window is not None:
            start, end = window
            rows = db.execute(
                """SELECT id, COALESCE(transacted_at, first_seen) AS t FROM transactions
                   WHERE account_id=? AND pending=1 AND gone_at IS NULL AND last_seen < ?""",
                (a["id"], fetched_at),
            ).fetchall()
            for r in rows:
                in_window = (start is None or r["t"] >= start) and (end is None or r["t"] < end)
                if in_window and r["id"] not in returned:
                    db.execute(
                        "UPDATE transactions SET gone_at=? WHERE account_id=? AND id=?",
                        (fetched_at, a["id"], r["id"]),
                    )
    return counts


def store_raw(db: sqlite3.Connection, request_id: int, fetched_at: int, raw: bytes, keep_days: int) -> None:
    if keep_days < 0:
        return
    db.execute(
        "INSERT INTO raw_responses(request_id, fetched_at, body_gz) VALUES (?,?,?)",
        (request_id, fetched_at, gzip.compress(raw)),
    )
    if keep_days > 0:
        db.execute("DELETE FROM raw_responses WHERE fetched_at < ?", (fetched_at - keep_days * DAY,))


# --------------------------------------------------------------------------
# Commands


def get_access_url(cfg) -> str:
    env = os.environ.get("SIMPLEFIN_ACCESS_URL", "").strip()
    if env:
        return env
    path = _path(cfg, "simplefin", "access_url_file")
    if not path.exists():
        raise SetupError(f"No access URL. Run `claim` first, or set SIMPLEFIN_ACCESS_URL. (Looked in {path}.)")
    mode = path.stat().st_mode & 0o077
    if mode:
        print(f"Warning: {path} is readable by others; run chmod 600 on it.", file=sys.stderr)
    return path.read_text(encoding="utf-8").strip()


def cmd_claim(cfg, args) -> int:
    path = _path(cfg, "simplefin", "access_url_file")
    if path.exists() and not args.force:
        print(f"{path} already exists. Use --force to replace it.", file=sys.stderr)
        return 1
    token = os.environ.get("SIMPLEFIN_SETUP_TOKEN", "").strip()
    if not token:
        token = getpass.getpass("Paste the SimpleFIN setup token (input hidden): ").strip()
    access_url = claim_access_url(token)
    write_private(path, access_url + "\n")
    host = urllib.parse.urlsplit(access_url).hostname
    print(f"Claimed. Access URL for {host} saved to {path} (owner-only).")
    print("The setup token is now used up. Next: `sync --backfill 365`.")
    return 0


def plan_windows(now: int, lookback_days: int, backfill_days: int | None) -> list[tuple[int, int | None]]:
    """Date windows to request, oldest first, each at most MAX_WINDOW_DAYS long."""
    lookback_days = max(1, min(lookback_days, MAX_WINDOW_DAYS))
    if not backfill_days:
        return [(now - lookback_days * DAY, None)]
    windows = []
    end = now + DAY  # include today
    start_limit = now - backfill_days * DAY
    while end > start_limit:
        start = max(start_limit, end - MAX_WINDOW_DAYS * DAY)
        windows.append((start, end))
        end = start
    windows.reverse()
    windows[-1] = (windows[-1][0], None)  # newest window open-ended
    return windows


def cmd_sync(cfg, args) -> int:
    now = int(time.time())
    db = open_db(_path(cfg, "db", "path"))
    include_pending = cfg.getboolean("simplefin", "include_pending")
    keep_raw = cfg.getint("db", "keep_raw_days")
    max_per_day = cfg.getint("simplefin", "max_requests_per_day")
    timeout = cfg.getfloat("simplefin", "timeout_seconds")
    windows = plan_windows(now, cfg.getint("simplefin", "lookback_days"), args.backfill)

    used = requests_last_24h(db, now)
    if used + len(windows) > max_per_day and not args.force:
        raise SetupError(
            f"This would make {len(windows)} request(s) with {used} already used in the last 24 hours "
            f"(limit {max_per_day}). SimpleFIN disables tokens that go well past ~24 a day. "
            "Wait, or pass --force if you're sure."
        )
    access_url = get_access_url(cfg)

    run_id = db.execute("INSERT INTO sync_runs(started_at) VALUES (?)", (now,)).lastrowid
    db.commit()
    totals = {"requests": 0, "accounts": 0, "new_transactions": 0, "holdings": 0}
    errors: list[str] = []
    no_holdings: list[str] = []
    try:
        for start, end in windows:
            kind = "backfill" if args.backfill else "sync"
            fetched_at = int(time.time())
            try:
                data, raw = fetch_accounts(
                    access_url, start=start, end=end, include_pending=include_pending, timeout=timeout
                )
            except SetupError:
                db.execute(
                    "INSERT INTO requests(at, kind, start_date, end_date, ok) VALUES (?,?,?,?,0)",
                    (fetched_at, kind, start, end),
                )
                db.commit()
                raise
            req_id = db.execute(
                "INSERT INTO requests(at, kind, start_date, end_date, ok) VALUES (?,?,?,?,1)",
                (fetched_at, kind, start, end),
            ).lastrowid
            totals["requests"] += 1
            with db:
                store_raw(db, req_id, fetched_at, raw, keep_raw)
                c = ingest(db, data, fetched_at, window=(start, end), include_pending=include_pending)
            totals["accounts"] = max(totals["accounts"], c["accounts"])
            totals["new_transactions"] += c["new_transactions"]
            totals["holdings"] = max(totals["holdings"], c["holdings"])
            for e in c["errors"]:
                if e not in errors:
                    errors.append(e)
            if end is None:
                _, accts, _ = normalize(data)
                no_holdings = [f"{a['institution']} {a['name']}" for a in accts if not a["has_holdings_field"]]
    except Exception as exc:
        db.execute(
            """UPDATE sync_runs SET finished_at=?, ok=0, requests=?, errors_json=?, failure=? WHERE id=?""",
            (int(time.time()), totals["requests"], json.dumps(errors), str(exc), run_id),
        )
        db.commit()
        raise
    db.execute(
        """UPDATE sync_runs SET finished_at=?, ok=1, requests=?, accounts=?, new_transactions=?, holdings=?,
               errors_json=? WHERE id=?""",
        (
            int(time.time()), totals["requests"], totals["accounts"], totals["new_transactions"],
            totals["holdings"], json.dumps(errors), run_id,
        ),
    )
    db.commit()

    print(
        f"Synced {totals['accounts']} account(s) with {totals['requests']} request(s): "
        f"{totals['new_transactions']} new transaction(s), {totals['holdings']} holding(s)."
    )
    if args.verbose and no_holdings:
        print("No holdings list from: " + ", ".join(no_holdings))
    for e in errors:
        print(f"SimpleFIN: {e}", file=sys.stderr)
    return 1 if errors else 0


def _fmt_money(cents: int | None, currency: str) -> str:
    if cents is None:
        return "-"
    sign = "-" if cents < 0 else ""
    sym = "$" if currency == "USD" else f"{currency} "
    return f"{sign}{sym}{abs(cents) // 100:,}.{abs(cents) % 100:02d}"


def cmd_accounts(cfg, args) -> int:
    if args.live:
        db = open_db(_path(cfg, "db", "path"))
        now = int(time.time())
        if requests_last_24h(db, now) + 1 > cfg.getint("simplefin", "max_requests_per_day") and not args.force:
            raise SetupError("Daily request limit reached; try later or pass --force.")
        data, _ = fetch_accounts(
            get_access_url(cfg), balances_only=True, timeout=cfg.getfloat("simplefin", "timeout_seconds")
        )
        db.execute("INSERT INTO requests(at, kind, ok) VALUES (?, 'live', 1)", (now,))
        db.commit()
        _, accts, errors = normalize(data)
        for e in errors:
            print(f"! {e}", file=sys.stderr)
        for a in accts:
            h = f"{len(a['holdings'])} holdings" if a["has_holdings_field"] else "no holdings list"
            print(
                f"{a['institution']:<28} {a['name']:<28} {_fmt_money(_cents(a['balance']), a['currency']):>16}"
                f"  {h:<18} id={a['id']}"
            )
        return 0
    db = open_db(_path(cfg, "db", "path"))
    rows = db.execute(
        """SELECT a.*, (SELECT COUNT(*) FROM holdings h WHERE h.account_id=a.id
                         AND h.day=(SELECT MAX(day) FROM holdings h2 WHERE h2.account_id=a.id)) AS n_hold,
                  (SELECT MIN(day) FROM balances b WHERE b.account_id=a.id) AS since
           FROM accounts a ORDER BY institution, name"""
    ).fetchall()
    if not rows:
        print("No accounts yet. Run `sync` first.")
    for r in rows:
        h = f"{r['n_hold']} holdings" if r["has_holdings"] else "no holdings list"
        print(
            f"{(r['institution'] or ''):<28} {r['name']:<28} {_fmt_money(r['balance_cents'], r['currency']):>16}"
            f"  {h:<18} since {r['since'] or '-'}  id={r['id']}"
        )
    return 0


def cmd_status(cfg, args) -> int:
    db = open_db(_path(cfg, "db", "path"))
    now = int(time.time())
    print(f"Requests in the last 24 hours: {requests_last_24h(db, now)} "
          f"(limit {cfg.getint('simplefin', 'max_requests_per_day')})")
    runs = db.execute("SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?", (args.n,)).fetchall()
    for r in runs:
        when = datetime.fromtimestamp(r["started_at"]).strftime("%Y-%m-%d %H:%M")
        state = {1: "ok", 0: "FAILED"}.get(r["ok"], "running?")
        line = (f"{when}  {state:<8} {r['requests']} req, {r['accounts']} accts, "
                f"{r['new_transactions']} new txns, {r['holdings']} holdings")
        print(line)
        if r["failure"]:
            print(f"    failure: {r['failure']}")
        for e in json.loads(r["errors_json"] or "[]"):
            print(f"    SimpleFIN: {e}")
    if not runs:
        print("No syncs yet.")
    return 0


def cmd_show_raw(cfg, args) -> int:
    db = open_db(_path(cfg, "db", "path"))
    row = db.execute("SELECT body_gz FROM raw_responses ORDER BY fetched_at DESC, id DESC LIMIT 1").fetchone()
    if not row:
        print("No stored responses (keep_raw_days may be -1, or no sync yet).")
        return 1
    data = json.loads(gzip.decompress(row["body_gz"]).decode("utf-8"))
    want = (args.account or "").lower()
    found = False
    for a in data.get("accounts") or []:
        if want and want not in str(a.get("id", "")).lower() and want not in str(a.get("name", "")).lower():
            continue
        found = True
        a = dict(a)
        txns = a.get("transactions") or []
        if not args.all_transactions:
            a["transactions"] = txns[:3] + ([f"... {len(txns) - 3} more"] if len(txns) > 3 else [])
        print(json.dumps(a, indent=2, sort_keys=True))
    if not found:
        print("No matching account in the newest response.")
        return 1
    return 0


def cmd_reparse(cfg, args) -> int:
    db = open_db(_path(cfg, "db", "path"))
    rows = db.execute(
        """SELECT r.fetched_at, r.body_gz, q.start_date, q.end_date FROM raw_responses r
           LEFT JOIN requests q ON q.id = r.request_id ORDER BY r.fetched_at, r.id"""
    ).fetchall()
    if not rows:
        print("No stored responses to reparse.")
        return 1
    include_pending = cfg.getboolean("simplefin", "include_pending")
    with db:
        db.execute("DELETE FROM holdings")
        db.execute("DELETE FROM balances")
        for r in rows:
            data = json.loads(gzip.decompress(r["body_gz"]).decode("utf-8"))
            ingest(db, data, r["fetched_at"], window=None, include_pending=include_pending)
    print(f"Reparsed {len(rows)} stored response(s). Balances and holdings rebuilt; transactions updated.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--config", help=f"config file (default {DEFAULT_CONFIG} or $SIMPLEFIN_SYNC_CONFIG)")
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("claim", help="trade a setup token for an access URL")
    p.add_argument("--force", action="store_true", help="replace an existing access URL file")
    p = sub.add_parser("sync", help="fetch from SimpleFIN and update the database")
    p.add_argument("--backfill", type=int, metavar="DAYS",
                   help="also fetch this many days of history, in 44-day requests (one per 44 days)")
    p.add_argument("--force", action="store_true", help="go past max_requests_per_day")
    p.add_argument("-v", "--verbose", action="store_true", help="say which accounts sent no holdings list")
    p = sub.add_parser("accounts", help="list accounts")
    p.add_argument("--live", action="store_true", help="ask SimpleFIN (one balances-only request)")
    p.add_argument("--force", action="store_true", help="with --live, go past max_requests_per_day")
    p = sub.add_parser("status", help="recent syncs, requests used and errors")
    p.add_argument("-n", type=int, default=10, help="how many runs to show")
    p = sub.add_parser("show-raw", help="print the newest stored response for an account")
    p.add_argument("account", nargs="?", help="part of the account name or id")
    p.add_argument("--all-transactions", action="store_true", help="don't trim the transaction list")
    sub.add_parser("reparse", help="rebuild balances and holdings from stored responses")
    args = parser.parse_args(argv)

    try:
        cfg = load_config(args.config)
    except SetupError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    commands = {
        "claim": cmd_claim, "sync": cmd_sync, "accounts": cmd_accounts, "status": cmd_status,
        "show-raw": cmd_show_raw, "reparse": cmd_reparse,
    }
    try:
        return commands[args.command](cfg, args)
    except SetupError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    except (OSError, sqlite3.Error) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main())
