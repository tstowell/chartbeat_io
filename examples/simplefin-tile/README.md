# simplefin-tile

Your bank and brokerage balances and your spending as a dashboard item, from [SimpleFIN Bridge](https://beta-bridge.simplefin.org/) (a paid read-only feed of your accounts). It shows **percentages only, never dollar amounts**, so it's fine on a screen other people can see.

Two scripts, standard-library Python 3.9 or later:

- `simplefin_sync.py` syncs SimpleFIN into one SQLite database: accounts, a daily balance history, transactions, and daily snapshots of investment holdings. Other scripts read the database and never call SimpleFIN themselves.
- `finance_tile.py` reads that database (read-only) and prints the tile's HTML, or pushes it with the `chartbeat` command.

![The tile on a 4K TV, from fake data](previews/tv-3840x2160.png)

The tile has:

- **Balance vs your baseline**, one row per account you list: today as a % of a figure you set, with a bar marking the low (red tick) and high (green tick) over the past 12 months or since a date you give, your 100% mark (grey tick) and a dot for today.
- **Spending vs usual**: money out of your spending accounts in the last 30 days, and this month so far, as a % of your usual daily rate over the 90 days before. Transfers, card payments and money coming in don't count; pending charges do. Green under 90%, amber 90 to 110%, red above.
- **Latest**: the newest purchases, each as a % of a usual month. Account and reference numbers are stripped from the text.
- A footer with when the last good sync was (red when it's old) and any error SimpleFIN reported, such as a bank that needs reconnecting.

On a wide screen the two sections sit side by side; on a narrow one, like a phone, they stack ([phone preview](previews/phone-1206x2142.png)). Sizes are in em only.

## 1. Get an access URL (once)

Make a new app connection in SimpleFIN Bridge for this script, so you can revoke it on its own. Bridge gives you a one-time setup token.

```sh
python3 simplefin_sync.py claim
```

It asks for the token with hidden input (or reads `SIMPLEFIN_SETUP_TOKEN`), trades it for the access URL and saves that to `~/.config/simplefin-sync/access_url` with mode 600. The access URL has read-only credentials for every linked account inside it: treat it like a password, and never put it in a repo or a scheduled job's command line.

## 2. First sync, with history

```sh
python3 simplefin_sync.py sync --backfill 365
python3 simplefin_sync.py accounts
```

SimpleFIN allows about 24 requests a day per access URL. Its guide says 90 days per request, but Bridge now adds a warning to any response covering more than 45 days, so the script asks for 44 days at a time and a 365-day backfill costs 9 requests. The script keeps its own count and refuses to go over `max_requests_per_day` (12 by default). Banks keep different amounts of history; whatever they send is stored.

## 3. Run both on a schedule

Bridge refreshes each bank about once a day, so every 6 hours is plenty. SimpleFIN asks for an odd minute. With cron:

```cron
17 */6 * * *         python3 ~/simplefin-tile/simplefin_sync.py sync
25 0,6,12,18 * * *   python3 ~/simplefin-tile/finance_tile.py --push money
```

Or a systemd user timer (`OnCalendar=*-*-* 00/6:17:00`) running the sync, with `ExecStartPost=` running the tile; `loginctl enable-linger $USER` keeps it running while you're logged out.

The sync exits 0 when all is well, **1 when SimpleFIN reports a problem** (the message is on stderr), 2 for a setup problem (bad token, quota, network) and 3 for a file or database error. `status` shows recent runs, errors and requests used.

## 4. Set up the tile

```sh
cp tile.example.ini ~/.config/simplefin-sync/tile.ini
chmod 600 ~/.config/simplefin-sync/tile.ini     # your baselines are dollar figures
$EDITOR ~/.config/simplefin-sync/tile.ini
python3 finance_tile.py > /tmp/tile.html        # look first
python3 finance_tile.py --push money            # needs the chartbeat command on PATH
```

Each `[balance LABEL]` section names an account (its id, its exact name, "Institution Name", or a unique part of the name, as `simplefin_sync.py accounts` lists them), the `baseline` that counts as 100%, and optionally `since`, a start date for the low and high. `[spend]` lists the accounts whose outflows count as spending (blank means every account without holdings) and words that mark a transaction as not spending. The spending part needs at least 14 days of history before it shows numbers.

## Where the data lives

`~/.local/share/simplefin-sync/finance.db` (directory 700, file 600). It holds your full transaction history, so put it on an encrypted disk if you can (`path` in `config.example.ini`). It uses WAL mode, so the tile can read while a sync runs.

| Table | What's in it |
|---|---|
| `accounts` | one row per account, with the latest balance |
| `balances` | one row per account per day |
| `transactions` | every transaction; `pending`, and `gone_at` for pending items that vanished |
| `holdings` | one row per position per account per day |
| `connections` | the institutions linked in Bridge |
| `sync_runs`, `requests` | history of syncs and SimpleFIN calls |
| `raw_responses` | compressed copies of responses, so `reparse` can rebuild without new requests |

Money is stored as exact decimal text plus integer cents. Positive amounts are money in. The views `v_transactions`, `v_balances` and `v_holdings_latest` add REAL columns for quick SQL, for example:

```sql
SELECT substr(day, 1, 7) AS month, -SUM(amount_cents) / 100.0 AS spent
FROM v_transactions
WHERE account_name = 'Checking' AND amount_cents < 0 AND pending = 0
GROUP BY month ORDER BY month;
```

## What brokerages send

Holdings come through Bridge's `holdings` list, and some brokerages fill it only partly. In one we tried, share counts were right but most positions had a `market_value` of 0.00, `cost_basis` and `purchase_price` were always 0.00, and some descriptions were scraped page text like `keyboard_arrow_right BBBB info_outline Trade keyboard_arrow_down` with a blank currency. So the sync stores a 0 value on a position with shares as NULL (unknown), cleans scraped descriptions down to the symbol, and fills a blank currency from the account. If you need per-position values, price the shares yourself from a quote source. The account balance itself was usable, which is all the tile needs.

`test_fixtures/brokerage_account.json` has that shape with made-up ids, symbols and amounts.

## Commands

| Command | Requests | What it does |
|---|---|---|
| `simplefin_sync.py claim [--force]` | 1 claim | setup token to access URL |
| `simplefin_sync.py sync [--backfill DAYS] [--force] [-v]` | 1, or 1 per 44 days | fetch and store |
| `simplefin_sync.py accounts [--live]` | 0, or 1 | list accounts |
| `simplefin_sync.py status [-n N]` | 0 | recent runs, errors, requests used |
| `simplefin_sync.py show-raw [ACCOUNT]` | 0 | newest stored response for an account |
| `simplefin_sync.py reparse` | 0 | rebuild balances and holdings from stored responses |
| `finance_tile.py [--push ITEM] [--stale-after 12h]` | 0 | print or push the tile |

## Tests

```sh
python3 test_simplefin_sync.py     # against a local fake SimpleFIN server
python3 test_finance_tile.py       # against a fake database
```

Nothing leaves the machine. The previews were made from `test_finance_tile.py`'s fake data with `TILE_SAMPLE_OUT=sample.html` and rendered by chartbeat's own renderer.
