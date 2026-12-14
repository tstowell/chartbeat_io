"""Tests against a local fake SimpleFIN server. Nothing here reaches the internet.

Run: python3 -m unittest test_simplefin_sync.py
"""

import base64
import copy
import io
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import simplefin_sync as sfs

sfs.ALLOW_HTTP = True
NOW = int(time.time())


def payload():
    return {
        "errlist": [],
        "connections": [
            {"conn_id": "c1", "name": "Example Credit Union", "org_id": "o1", "sfin_url": "x"},
            {"conn_id": "c2", "name": "Brokerage", "org_id": "o2", "sfin_url": "x"},
        ],
        "accounts": [
            {
                "id": "A1", "name": "Checking", "conn_id": "c1", "currency": "USD",
                "balance": "1234.56", "available-balance": "1200.00", "balance-date": NOW,
                "transactions": [
                    {"id": "t1", "posted": NOW - 86400, "amount": "-42.10", "description": "WOODMANS"},
                    {"id": "t2", "posted": NOW - 3600, "amount": "1500.00", "description": "PAYROLL"},
                    {"id": "p1", "posted": 0, "transacted_at": NOW - 600, "amount": "-9.99",
                     "description": "PENDING COFFEE", "pending": True},
                ],
            },
            {
                "id": "B1", "name": "Brokerage", "conn_id": "c2", "currency": "USD",
                "balance": "50000", "balance-date": NOW,
                "transactions": [{"id": "e1", "posted": NOW - 7200, "amount": "-500", "description": "BUY VTI"}],
                "holdings": [
                    {"id": "h1", "created": NOW - 9 * 86400, "currency": "USD", "cost_basis": "1000.00",
                     "description": "Vanguard Total Stock Market ETF", "market_value": "1234.50",
                     "purchase_price": "200.00", "shares": "5.000", "symbol": "VTI"},
                    {"symbol": "GLD", "quantity": "2", "value": "400.10"},
                ],
            },
        ],
    }


class FakeBridge(BaseHTTPRequestHandler):
    data = payload()
    requests = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        FakeBridge.requests.append(("POST", self.path))
        if self.path == "/claim/good":
            port = self.server.server_address[1]
            body = f"http://user1:pa%3Ass@127.0.0.1:{port}/simplefin".encode()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(403)
            self.end_headers()

    def do_GET(self):
        FakeBridge.requests.append(("GET", self.path))
        expected = "Basic " + base64.b64encode(b"user1:pa:ss").decode()
        if self.headers.get("Authorization") != expected:
            self.send_response(403)
            self.end_headers()
            return
        data = FakeBridge.data
        q = parse_qs(urlsplit(self.path).query)
        if "balances-only" in q:
            data = copy.deepcopy(data)
            for a in data["accounts"]:
                a.pop("transactions", None)
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)


class SyncTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), FakeBridge)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        FakeBridge.data = payload()
        FakeBridge.requests = []
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.cfg_path = self.dir / "config.ini"
        self.cfg_path.write_text(
            f"[simplefin]\naccess_url_file = {self.dir}/access_url\n"
            f"[db]\npath = {self.dir}/data/finance.db\n"
        )
        self.access = f"http://user1:pa%3Ass@127.0.0.1:{self.port}/simplefin"
        os.environ["SIMPLEFIN_ACCESS_URL"] = self.access

    def tearDown(self):
        os.environ.pop("SIMPLEFIN_ACCESS_URL", None)
        os.environ.pop("SIMPLEFIN_SETUP_TOKEN", None)
        self.tmp.cleanup()

    def run_cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = sfs.main(["--config", str(self.cfg_path), *args])
        return code, out.getvalue(), err.getvalue()

    def db(self):
        db = sqlite3.connect(self.dir / "data" / "finance.db")
        db.row_factory = sqlite3.Row
        return db

    def test_claim_saves_private_file(self):
        os.environ.pop("SIMPLEFIN_ACCESS_URL")
        token = base64.b64encode(f"http://127.0.0.1:{self.port}/claim/good".encode()).decode()
        os.environ["SIMPLEFIN_SETUP_TOKEN"] = token
        code, out, _ = self.run_cli("claim")
        self.assertEqual(code, 0)
        path = self.dir / "access_url"
        self.assertEqual(path.read_text().strip(), self.access)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("pa%3Ass", out)
        code, _, _ = self.run_cli("claim")
        self.assertEqual(code, 1)  # refuses to overwrite

    def test_sync_stores_everything(self):
        code, out, err = self.run_cli("sync")
        self.assertEqual(code, 0, err)
        self.assertIn("4 new transaction(s), 2 holding(s)", out)
        db = self.db()
        self.assertEqual(db.execute("SELECT COUNT(*) FROM accounts").fetchone()[0], 2)
        acct = db.execute("SELECT * FROM accounts WHERE id='A1'").fetchone()
        self.assertEqual(acct["institution"], "Example Credit Union")
        self.assertEqual(acct["balance"], "1234.56")
        self.assertEqual(acct["balance_cents"], 123456)
        self.assertEqual(acct["has_holdings"], 0)
        bal = db.execute("SELECT * FROM balances WHERE account_id='A1'").fetchone()
        self.assertEqual(bal["day"], sfs.local_date(NOW))
        self.assertEqual(bal["available_cents"], 120000)
        t = db.execute("SELECT * FROM transactions WHERE id='t1'").fetchone()
        self.assertEqual(t["amount"], "-42.10")
        self.assertEqual(t["amount_cents"], -4210)
        p = db.execute("SELECT * FROM transactions WHERE id='p1'").fetchone()
        self.assertEqual(p["pending"], 1)
        self.assertIsNone(p["posted"])
        hs = {r["holding_key"]: r for r in db.execute("SELECT * FROM holdings")}
        self.assertEqual(hs["h1"]["symbol"], "VTI")
        self.assertEqual(hs["h1"]["shares"], "5.000")
        self.assertEqual(hs["h1"]["market_value_cents"], 123450)
        self.assertEqual(hs["h1"]["cost_basis"], "1000.00")
        self.assertEqual(hs["GLD"]["shares"], "2")  # alternate field names
        self.assertEqual(hs["GLD"]["market_value"], "400.10")
        self.assertIn('"symbol":"VTI"', hs["h1"]["extra_json"])
        # Views work
        self.assertEqual(db.execute("SELECT COUNT(*) FROM v_holdings_latest").fetchone()[0], 2)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM v_transactions").fetchone()[0], 4)
        # Files are private
        self.assertEqual((self.dir / "data" / "finance.db").stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.dir / "data").stat().st_mode & 0o777, 0o700)

    def test_request_never_has_credentials_in_url(self):
        self.run_cli("sync")
        for _, path in FakeBridge.requests:
            self.assertNotIn("pa", path.split("?")[0].replace("/simplefin", ""))
            self.assertNotIn("user1", path)
        q = parse_qs(urlsplit(FakeBridge.requests[0][1]).query)
        self.assertEqual(q["version"], ["2"])
        self.assertEqual(q["pending"], ["1"])
        self.assertIn("start-date", q)

    def test_second_sync_is_idempotent_and_tracks_changes(self):
        self.run_cli("sync")
        FakeBridge.data["accounts"][0]["transactions"].append(
            {"id": "t3", "posted": NOW, "amount": "-5.00", "description": "NEW"}
        )
        # Pending coffee posts under a new id; old pending id disappears.
        FakeBridge.data["accounts"][0]["transactions"] = [
            t for t in FakeBridge.data["accounts"][0]["transactions"] if t["id"] != "p1"
        ] + [{"id": "t4", "posted": NOW, "amount": "-9.99", "description": "COFFEE"}]
        # A position is sold.
        FakeBridge.data["accounts"][1]["holdings"] = FakeBridge.data["accounts"][1]["holdings"][:1]
        time.sleep(1.1)
        code, out, _ = self.run_cli("sync")
        self.assertEqual(code, 0)
        self.assertIn("2 new transaction(s)", out)
        db = self.db()
        self.assertEqual(db.execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 6)
        self.assertIsNotNone(db.execute("SELECT gone_at FROM transactions WHERE id='p1'").fetchone()[0])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM v_transactions").fetchone()[0], 5)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM holdings").fetchone()[0], 1)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM balances").fetchone()[0], 2)

    def test_pending_posting_under_same_id(self):
        self.run_cli("sync")
        for t in FakeBridge.data["accounts"][0]["transactions"]:
            if t["id"] == "p1":
                t.update(posted=NOW, pending=False)
        time.sleep(1.1)
        self.run_cli("sync")
        row = self.db().execute("SELECT * FROM transactions WHERE id='p1'").fetchone()
        self.assertEqual(row["pending"], 0)
        self.assertIsNone(row["gone_at"])

    def test_backfill_windows_stay_under_45_days(self):
        code, out, _ = self.run_cli("sync", "--backfill", "365")
        self.assertEqual(code, 0)
        gets = [p for m, p in FakeBridge.requests if m == "GET"]
        self.assertEqual(len(gets), 9)
        spans = []
        for p in gets:
            q = parse_qs(urlsplit(p).query)
            start = int(q["start-date"][0])
            end = int(q["end-date"][0]) if "end-date" in q else None
            # Bridge warns past 45 days; the open-ended window is measured to now.
            self.assertLessEqual((end or time.time()) - start, 45 * 86400)
            spans.append((start, end))
        self.assertIsNone(spans[-1][1])  # newest window is open-ended
        self.assertEqual([s for s, _ in spans], sorted(s for s, _ in spans))
        for (s1, e1), (s2, _) in zip(spans, spans[1:]):
            self.assertEqual(e1, s2)  # no gaps
        self.assertIn("4 new transaction(s)", out)  # same txns across windows count once

    def test_daily_request_limit(self):
        cfg = self.cfg_path.read_text().replace(
            "[simplefin]\n", "[simplefin]\nmax_requests_per_day = 2\n", 1
        )
        self.cfg_path.write_text(cfg)
        self.assertEqual(self.run_cli("sync")[0], 0)
        self.assertEqual(self.run_cli("sync")[0], 0)
        code, _, err = self.run_cli("sync")
        self.assertEqual(code, 2)
        self.assertIn("limit 2", err)
        self.assertEqual(len([r for r in FakeBridge.requests if r[0] == "GET"]), 2)
        self.assertEqual(self.run_cli("sync", "--force")[0], 0)

    def test_simplefin_errors_are_reported_and_exit_1(self):
        FakeBridge.data["errlist"] = [{"code": "con.auth", "msg": "Reconnect needed", "conn_id": "c1"}]
        code, _, err = self.run_cli("sync")
        self.assertEqual(code, 1)
        self.assertIn("Example Credit Union: con.auth: Reconnect needed", err)
        code, out, _ = self.run_cli("status")
        self.assertIn("Reconnect needed", out)

    def test_bad_credentials(self):
        os.environ["SIMPLEFIN_ACCESS_URL"] = f"http://user1:wrong@127.0.0.1:{self.port}/simplefin"
        code, _, err = self.run_cli("sync")
        self.assertEqual(code, 2)
        self.assertIn("403", err)
        code, out, _ = self.run_cli("status")
        self.assertIn("FAILED", out)

    def test_https_required(self):
        sfs.ALLOW_HTTP = False
        try:
            code, _, err = self.run_cli("sync")
        finally:
            sfs.ALLOW_HTTP = True
        self.assertEqual(code, 2)
        self.assertIn("https", err)

    def test_accounts_and_show_raw(self):
        self.run_cli("sync")
        code, out, _ = self.run_cli("accounts")
        self.assertEqual(code, 0)
        self.assertIn("$1,234.56", out)
        self.assertIn("2 holdings", out)
        self.assertIn("no holdings list", out)
        code, out, _ = self.run_cli("show-raw", "brokerage")
        self.assertEqual(code, 0)
        self.assertIn('"holdings"', out)
        self.assertNotIn("user1", out)
        code, out, _ = self.run_cli("accounts", "--live")
        self.assertEqual(code, 0)
        self.assertIn("2 holdings", out)
        self.assertIn("balances-only=1", FakeBridge.requests[-1][1])

    def test_reparse_rebuilds(self):
        self.run_cli("sync")
        db = self.db()
        db.execute("DELETE FROM holdings")
        db.commit()
        code, out, _ = self.run_cli("reparse")
        self.assertEqual(code, 0)
        self.assertEqual(self.db().execute("SELECT COUNT(*) FROM holdings").fetchone()[0], 2)
        self.assertEqual(self.db().execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 4)

    def test_holdings_in_extra_and_duplicate_symbols(self):
        b = FakeBridge.data["accounts"][1]
        b["extra"] = {"holdings": [{"symbol": "VTI", "shares": "1"}, {"symbol": "VTI", "shares": "2"}]}
        del b["holdings"]
        self.run_cli("sync")
        keys = sorted(r[0] for r in self.db().execute("SELECT holding_key FROM holdings"))
        self.assertEqual(keys, ["VTI", "VTI#2"])

    def test_v1_org_style_response(self):
        FakeBridge.data = {
            "errors": ["Something odd"],
            "accounts": [
                {"id": "X", "name": "Savings", "org": {"name": "Example CU", "domain": "example.com"},
                 "currency": "USD", "balance": "10", "balance-date": NOW, "transactions": []}
            ],
        }
        code, _, err = self.run_cli("sync")
        self.assertEqual(code, 1)
        self.assertIn("Something odd", err)
        self.assertEqual(self.db().execute("SELECT institution FROM accounts").fetchone()[0], "Example CU")

    def test_brokerage_shape_from_bridge(self):
        fixture = json.loads((Path(__file__).parent / "test_fixtures" / "brokerage_account.json").read_text())
        fixture.pop("_note")
        FakeBridge.data = {
            "errlist": [],
            "connections": [{"conn_id": fixture["conn_id"], "name": "Example Brokerage", "org_id": "o"}],
            "accounts": [fixture],
        }
        code, out, err = self.run_cli("sync")
        self.assertEqual(code, 0, err)
        self.assertIn("8 holding(s)", out)
        db = self.db()
        acct = db.execute("SELECT * FROM accounts").fetchone()
        self.assertEqual(acct["balance_cents"], 5432109)
        self.assertEqual(acct["available"], "0.00")
        h = {r["symbol"]: r for r in db.execute("SELECT * FROM holdings")}
        # Zero values on held positions are unknown, not zero.
        self.assertIsNone(h["HHHH"]["market_value"])
        self.assertIsNone(h["HHHH"]["market_value_cents"])
        self.assertEqual(h["HHHH"]["shares"], "300.00")
        self.assertEqual(h["CCCC"]["market_value_cents"], 4000000)
        for r in h.values():
            self.assertIsNone(r["cost_basis"])
            self.assertIsNone(r["purchase_price"])
            self.assertEqual(r["currency"], "USD")  # blank filled from the account
        # Scraped page text cleaned to the symbol; real names kept.
        self.assertEqual(h["BBBB"]["description"], "BBBB")
        self.assertEqual(h["FFFF"]["description"], "FFFF")
        self.assertEqual(h["DDDD"]["description"], "Example Dividend Equity ETF")
        self.assertEqual(h["EEEE"]["description"], "Example Royalty & Streaming Ltd")
        # The original is still kept.
        self.assertIn("keyboard_arrow_right", h["BBBB"]["extra_json"])
        known = db.execute(
            "SELECT COUNT(*), SUM(market_value_cents) FROM holdings WHERE market_value IS NOT NULL"
        ).fetchone()
        self.assertEqual(tuple(known), (4, 5290000))
        t = db.execute("SELECT * FROM transactions ORDER BY posted DESC").fetchone()
        self.assertEqual(t["payee"], "Transfer Money From Brokerage Reference Number in")
        self.assertIsNone(t["memo"])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 3)

    def test_clean_description(self):
        c = sfs.clean_description
        self.assertEqual(c("keyboard_arrow_right TIP info_outline Trade keyboard_arrow_down", "TIP"), "TIP")
        self.assertEqual(c("The Trade Desk Inc", "TTD"), "The Trade Desk Inc")
        self.assertEqual(c("Royalty &amp; Streaming", "X"), "Royalty & Streaming")
        self.assertEqual(c(None, "VT"), "VT")
        self.assertEqual(c("  ", "VT"), "VT")

    def test_zero_value_without_shares_stays_zero(self):
        self.assertEqual(sfs._value("0.00", sfs.Decimal("0")), sfs.Decimal("0.00"))
        self.assertIsNone(sfs._value("0.00", sfs.Decimal("5")))
        self.assertEqual(sfs._value("12.5", sfs.Decimal("5")), sfs.Decimal("12.5"))

    def test_lookback_capped_under_45_days(self):
        w = sfs.plan_windows(1_000_000_000, 120, None)
        self.assertEqual(w, [(1_000_000_000 - sfs.MAX_WINDOW_DAYS * 86400, None)])
        self.assertLess(sfs.MAX_WINDOW_DAYS, 45)

    def test_plan_windows_default(self):
        w = sfs.plan_windows(1_000_000, 10, None)
        self.assertEqual(w, [(1_000_000 - 10 * 86400, None)])


if __name__ == "__main__":
    unittest.main()
