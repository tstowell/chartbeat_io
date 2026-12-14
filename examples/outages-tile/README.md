# outages-tile

A status board for the big cloud, AI and network providers as an HTML dashboard item, built from their public status feeds. No API keys needed (one optional, below), no AI, standard-library Python 3.9 or later, GET requests only.

The tile has:

- a pill per provider, green, amber, red or grey (couldn't read): Microsoft (Azure), Amazon, Apple, Google, Cloudflare, Anthropic, OpenAI, Meta, GitHub, Akamai, Fastly, Okta and Zscaler;
- a pill per US carrier: Verizon, AT&T and T-Mobile;
- one line for each amber or red pill (up to 4), with the incident's title and when it started;
- a "Wider internet · last 24 h" box with up to 5 regional or national outages.

Sizes are in em only, so it scales with each screen. A source that doesn't answer shows grey, and one failure never stops the tile. Everything is fetched in parallel with a timeout per request (15 seconds by default).

## Where each pill comes from

| Pill | Source | Rule |
|---|---|---|
| Microsoft | Azure status RSS feed | any item from the last 3 days is amber |
| Amazon | AWS Health Dashboard's public `currentevents` JSON | status 3 is red, 1 or 2 amber; events with no update for 14 days are skipped, because the feed keeps long-running regional events for months |
| Apple | Apple's system status data files (consumer and developer) | an ongoing Outage is red, any other ongoing issue amber, maintenance ignored |
| Google | Google Cloud and Google Workspace `incidents.json` | an open incident with high severity, or marked a service outage, is red, otherwise amber |
| Cloudflare, Anthropic, OpenAI, GitHub, Akamai | Statuspage `/api/v2/summary.json` | an open major or critical incident is red, a minor one amber; a major or critical page status with no incident is amber; scheduled maintenance alone stays green |
| Meta, Okta, Zscaler, Fastly | StatusGator's free public page for each (`statusgator.com/services/NAME`) | "is up" is green, "down" red, anything else amber |
| Verizon, AT&T, T-Mobile | IODA alerts for their main networks (AS701, AS6167, AS22394; AS7018, AS20057; AS21928) over the last 6 hours | any warning or critical alert is amber; never red, because a dip in IODA's signals alone isn't a confirmed outage |

The wider-internet box takes, in order of weight:

1. Cloudflare Radar's outage annotations, if you give it a free Cloudflare API token with **Account: Radar: Read** (My Profile > API Tokens > Create Token > Custom token). Without one this source is skipped.
2. IODA's country-level outage events, ranked by IODA's score.
3. Subjects posted to the [outages mailing list](https://puck.nether.net/mailman/listinfo/outages) in the last 24 hours. Message dates are cached in `~/.cache/outages-tile/`.

Ongoing outages come first, and a place reported by two sources gets one row.

Limits: it reads status pages and measurements, not news, so a carrier outage only reported in the press won't show, and Microsoft 365 isn't read separately from Azure. If a StatusGator page name changes, set it in the config.

## Config (optional)

`~/.config/outages-tile.conf`; `chmod 600` it if it holds the Radar token:

```ini
[outages]
timeout = 15
ioda_timeout = 45     # IODA is slow: it gets a longer timeout plus one retry
timezone = America/New_York   # times on the tile; default is the host's own
radar_token = PASTE_TOKEN
outages_list = yes
aws_stale_days = 14
statusgator_meta = meta
statusgator_okta = okta
statusgator_zscaler = zscaler-cloud
statusgator_fastly = fastly
```

The token can also come from the `RADAR_TOKEN` environment variable.

## Run it

```bash
./outages-tile.py --report > /tmp/outages.html
```

`--report` prints one line per pill on stderr, with its colour, the incident title and any error, so you can see which sources your host can reach.

Every 15 minutes from your own crontab:

```text
*/15 * * * * $HOME/bin/outages-tile.py | chartbeat item set internet-outages --html - --title "Internet outages" --theme dark --stale-after 1h --quiet
```

## Testing without the network

`--fixtures DIR` reads saved responses from files in DIR instead of fetching (for example `cloudflare.json`, `aws.json`, `apple.js`, `ioda-as701.json`, `statusgator-okta.html`; the file name for each source is the first argument to `fetch` in the script). A missing file shows that source as grey.

## Sample report

From saved, made-up responses, with no Radar token:

```text
Microsoft   green
Amazon      green
Apple       green
Google      amber  Gmail: Some users can't load Gmail
Cloudflare  green
Anthropic   amber  Elevated errors on Claude.ai
OpenAI      grey     [not JSON]
Meta        grey     [no fixture statusgator-meta.html]
GitHub      green
Akamai      green
Fastly      green
Okta        green
Zscaler     green
Verizon     green
AT&T        green
T-Mobile    amber  IODA saw 2 drop alerts on AS21928 (bgp/ping-slash24)
wider: 3 rows from IODA, list
  note: Cloudflare Radar skipped (no radar_token)
```
