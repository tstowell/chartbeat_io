#!/usr/bin/env python3
"""Tests for finance_tile.py with a fake database. Run: python3 test_finance_tile.py

Set TILE_SAMPLE_OUT=/some/file.html to also write the sample tile's HTML.
"""

import os
import random
import re
import sqlite3
import sys
import tempfile
import time
import unittest
from datetime import date, datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import finance_tile as ft  # noqa: E402
import simplefin_sync as ss  # noqa: E402

TODAY = date(2026, 12, 14)
NOW = datetime(2026, 12, 14, 9, 30).timestamp()


def make_db(path, days=365, spend_days=200, last_sync_hours=3.0, errors=None):
    from pathlib import Path
    db = ss.open_db(Path(path))
    with db:
        for aid, inst, name, holdings in [
            ("ACT-BROKER", "Example Brokerage", "Individual Brokerage (0000)", 1),
            ("ACT-CHECK", "Example CU", "Checking", 0),
            ("ACT-SAVE", "Example CU", "Savings", 0),
        ]:
            db.execute(
                "INSERT INTO accounts(id, conn_id, institution, name, currency, first_seen, last_seen, has_holdings) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (aid, "CON", inst, name, "USD", 0, 0, holdings),
            )
        rnd = random.Random(7)
        broker, check, save = 100000.0, 8000.0, 20000.0
        for i in range(days, -1, -1):
            d = (TODAY - timedelta(days=i)).isoformat()
            broker *= 1 + rnd.uniform(-0.012, 0.013)
            check += rnd.uniform(-180, 180)
            save += 15
            for aid, bal in [("ACT-BROKER", broker), ("ACT-CHECK", check), ("ACT-SAVE", save)]:
                cents = round(bal * 100)
                db.execute(
                    "INSERT INTO balances(account_id, day, balance, balance_cents, fetched_at) VALUES (?,?,?,?,?)",
                    (aid, d, f"{cents / 100:.2f}", cents, 0),
                )
        merchants = ["GAS STOP 1234", "AMAZON MKTP US*AB12C", "GROCERY MART", "HARDWARE TOWN",
                     "NETFLIX.COM", "ONLINE TRANSFER TO SAVINGS XXXXXX1234"]
        n = 0
        for i in range(spend_days, -1, -1):
            d = TODAY - timedelta(days=i)
            for _ in range(rnd.choice([0, 1, 1, 2])):
                n += 1
                m = rnd.choice(merchants)
                amt = -rnd.uniform(500, 2000) if "TRANSFER" in m else -rnd.uniform(8, 120)
                if i < 30:
                    amt *= 1.25  # spending a bit more lately
                cents = round(amt * 100)
                db.execute(
                    "INSERT INTO transactions(account_id, id, posted, day, amount, amount_cents, description, payee, "
                    "pending, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    ("ACT-CHECK", f"T{n}", 0, d.isoformat(), f"{cents / 100:.2f}", cents, m, None,
                     1 if i == 0 else 0, 0, 0),
                )
        # A paycheck that must not count.
        db.execute(
            "INSERT INTO transactions(account_id, id, posted, day, amount, amount_cents, description, pending, "
            "first_seen, last_seen) VALUES ('ACT-CHECK','PAY',0,?, '2500.00', 250000, 'PAYROLL', 0, 0, 0)",
            ((TODAY - timedelta(days=3)).isoformat(),),
        )
        import json

        db.execute(
            "INSERT INTO sync_runs(started_at, finished_at, ok, requests, accounts, new_transactions, holdings, "
            "errors_json) VALUES (?,?,?,?,?,?,?,?)",
            (NOW - last_sync_hours * 3600 - 20, NOW - last_sync_hours * 3600, 1, 1, 3, 4, 0,
             json.dumps(errors or [])),
        )
    db.close()


CONFIG = """
[tile]
db = {db}
title = Money check

[balance Brokerage]
account = individual brokerage
baseline = 100000

[balance Checking]
account = Example CU Checking
baseline = 8000

[balance Savings]
account = savings
baseline = 20000
since = 2026-11-01

[spend]
accounts = Example CU Checking
"""


class TileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "finance.db")
        self.cfgpath = os.path.join(self.tmp.name, "tile.ini")

    def tearDown(self):
        self.tmp.cleanup()

    def cfg(self, extra=""):
        with open(self.cfgpath, "w") as f:
            f.write(CONFIG.format(db=self.db) + extra)
        return ft.load_config(self.cfgpath)

    def test_full_tile_has_no_dollar_amounts(self):
        make_db(self.db)
        page = ft.build(self.cfg(), TODAY, NOW)
        out = os.environ.get("TILE_SAMPLE_OUT")
        if out:
            with open(out, "w") as f:
                f.write(page)
        self.assertNotIn("$", page)
        self.assertIn("Brokerage", page)
        self.assertIn("Last 30 days", page)
        self.assertIn("Synced 3 h ago", page)
        # Only em sizes, never px or other units.
        self.assertFalse(re.search(r"\d(px|pt|rem|vh|vw)\b", page))
        # No raw balances or cents leaked: no number with 4+ digits before a decimal.
        self.assertFalse(re.search(r"\d{4,}\.\d", page))
        # Account-number-looking text is cleaned.
        self.assertNotIn("XXXXXX1234", page)

    def test_balance_math(self):
        make_db(self.db)
        cfg = self.cfg()
        db = ft.open_db(self.db)
        specs = ft.balance_specs(cfg)
        r = ft.balance_row(db, specs[2], TODAY, 12)  # savings, since Nov 1
        db.close()
        self.assertEqual(r["first_day"], "2026-11-01")
        self.assertLessEqual(r["low"], r["now"])
        self.assertLessEqual(r["now"], r["high"])
        self.assertEqual(r["now_day"], TODAY.isoformat())
        self.assertEqual(r["high_day"], TODAY.isoformat())  # savings only grows

    def test_spend_excludes_transfers_and_income(self):
        make_db(self.db)
        db = ft.open_db(self.db)
        s = ft.spending(db, self.cfg(), TODAY)
        db.close()
        self.assertIsNone(s["problem"])
        self.assertGreater(s["recent_pct"], 105)  # we spent 25% more lately
        self.assertLess(s["recent_pct"], 160)
        self.assertTrue(all("TRANSFER" not in t["text"].upper() for t in s["latest"]))
        self.assertTrue(all("PAYROLL" not in t["text"] for t in s["latest"]))
        self.assertTrue(s["latest"][0]["pending"])

    def test_building_baseline(self):
        make_db(self.db, spend_days=35)
        db = ft.open_db(self.db)
        s = ft.spending(db, self.cfg(), TODAY)
        db.close()
        self.assertIn("building a baseline", s["problem"])

    def test_stale_sync_and_errors_show(self):
        make_db(self.db, last_sync_hours=50, errors=["Connection to Example Brokerage may need attention"])
        page = ft.build(self.cfg(), TODAY, NOW)
        self.assertIn("Synced 2 days ago", page)
        self.assertIn(ft.RED, page)
        self.assertIn("may need attention", page)

    def test_old_warning_clears_after_clean_run(self):
        make_db(self.db, last_sync_hours=2, errors=["gen.api: Requested date range exceeds recommended range"])
        db = sqlite3.connect(self.db)
        with db:
            db.execute("INSERT INTO sync_runs(started_at, finished_at, ok, requests, errors_json) "
                       "VALUES (?,?,1,1,'[]')", (NOW - 3600 - 5, NOW - 3600))
        db.close()
        page = ft.build(self.cfg(), TODAY, NOW)
        self.assertNotIn("recommended range", page)
        self.assertIn("Synced 1 h ago", page)

    def test_missing_account_and_baseline(self):
        make_db(self.db)
        page = ft.build(self.cfg("\n[balance Nope]\naccount = no such bank\nbaseline = 5\n"
                                 "\n[balance Empty]\naccount = savings\n"), TODAY, NOW)
        self.assertIn("account not found", page)
        self.assertIn("no baseline set", page)

    def test_ambiguous_account(self):
        make_db(self.db)
        db = ft.open_db(self.db)
        with self.assertRaises(ft.TileError):
            ft.find_account(db, "example cu")
        db.close()

    def test_missing_db_exits_2(self):
        with open(self.cfgpath, "w") as f:
            f.write(CONFIG.format(db=self.db + ".nope"))
        self.assertEqual(ft.main(["--config", self.cfgpath]), 2)

    def test_db_opened_read_only(self):
        make_db(self.db)
        db = ft.open_db(self.db)
        with self.assertRaises(sqlite3.OperationalError):
            db.execute("DELETE FROM accounts")
        db.close()

    def test_clean_text(self):
        self.assertEqual(ft.clean_text("ONLINE TRANSFER TO SAVINGS XXXXXX1234"), "ONLINE TRANSFER TO SAVINGS")
        self.assertEqual(ft.clean_text("GAS STOP 1234 SPRINGFIELD IL 62701 USA", 20), "GAS STOP SPRINGFIEL…")
        self.assertEqual(ft.clean_text(""), "(no description)")


if __name__ == "__main__":
    unittest.main(verbosity=1)
