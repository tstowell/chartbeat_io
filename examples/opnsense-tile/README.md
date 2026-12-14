# opnsense-tile

Three tiles for an OPNsense firewall, read from another host over the firewall's REST API:

- `opnsense-tile.py`: firewall status. Version, pending updates (as of the firewall's last update check), system alerts, uptime and load, last config change, memory, root disk, and optionally gateway status and stopped services. The heading reads OK or WARNING, or UNREACHABLE if the firewall can't be reached.
- `traffic-tile.py`: the top 5 internal and top 5 external hosts by bytes over the last hour, day or week, with bytes sent and received, from OPNsense Insight.
- `leases-tile.py`: current IPv4 DHCP leases from Dnsmasq, grouped by interface, with devices seen for the first time marked **new** for 24 hours.

All three send GET requests only. They need Python 3.6 or later, standard library only, and share one config file. Keep them in the same folder: the traffic and leases tiles load the API client from `opnsense-tile.py`.

## Setup on the firewall

1. **System > Access > Users**: add a user just for this (for example `chartbeat`), with a long random password and no shell.
2. Give it only the privileges the tiles you want need:
   - **Lobby: Dashboard** (version, uptime, memory, disk)
   - **System: Status** (alerts)
   - Optional, **System: Gateways** for gateway status. This privilege also allows changing gateway settings.
   - Optional, **Status: Services** for stopped services. This privilege also allows starting and stopping services.
   - For the traffic tile, **Diagnostics: Network Insight** (read-only; also allows the reverse DNS lookups used for host names).
   - For the leases tile, or `traffic-tile.py --leases`, **Services: Dnsmasq DNS/DHCP: Settings**. It's the only privilege that opens the lease table, and it also allows changing Dnsmasq settings.
3. In the user list, use the key button on that user to create an API key. The browser downloads a file with the key and secret.
4. If the host running the scripts isn't already allowed to reach the web interface, add a firewall rule for just that host and the web UI port.
5. For the traffic tile, turn on Insight: **Reporting > NetFlow**, turn on **Capture local**, and set the listening interfaces (for example LAN) and the WAN interface.

## Setup on the host that runs them

1. Decide how to trust the firewall's certificate:
   - **Self-signed (the OPNsense default):** pin it by fingerprint. On the host, run
     `openssl s_client -connect firewall.example.com:443 </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256`,
     check it against the certificate shown under System > Trust > Certificates, and put it in `fingerprint`. If the certificate is replaced, the tiles report a mismatch until you update the value.
   - **Signed by your own or a public CA:** set `cafile` to that CA (or leave it out for a public one). The name in `url` must match the certificate.
2. Write `~/.config/opnsense-tile.conf` and `chmod 600` it:

   ```ini
   [opnsense]
   url = https://firewall.example.com
   key = PASTE_KEY
   secret = PASTE_SECRET
   fingerprint = AB:CD:EF:...   # or: cafile = /path/to/ca.pem
   gateways = yes
   services = yes
   ```

3. Try each one by hand first: `./opnsense-tile.py`

## Run it

From cron:

```text
*/15 * * * * $HOME/bin/opnsense-tile.py | chartbeat item set firewall --md - --title "Firewall" --stale-after 1h --quiet
*/5 * * * *  $HOME/bin/leases-tile.py | chartbeat item set dhcp-leases --md - --title "DHCP leases" --stale-after 1h --quiet
*/10 * * * * $HOME/bin/traffic-tile.py --window hour --leases | chartbeat item set traffic-hour --md - --title "Traffic, last hour" --stale-after 1h --quiet
7 * * * *    $HOME/bin/traffic-tile.py --window day --leases | chartbeat item set traffic-day --md - --title "Traffic, last day" --stale-after 3h --quiet
23 */6 * * * $HOME/bin/traffic-tile.py --window week --leases | chartbeat item set traffic-week --md - --title "Traffic, last week" --stale-after 1d --quiet
```

`--stale-after` marks the item stale on the screen if the cron job stops updating it.

## Sample output

`opnsense-tile.py`:

```markdown
## fw: WARNING

**Version:** OPNsense 26.7.2-amd64
**Updates: pending** (as of the firewall's last check)
**Uptime:** 12 days, 03:14:00, **load** 0.20, 0.15, 0.10
**Memory:** 23% of 8192 MB
**Disk:** 21% used of 30G
**Alerts:** none

| Gateway | State | Delay | Loss |
|---|---|---|---|
| WAN_DHCP | Online | 12.1 ms | 0.0 % |
```

`traffic-tile.py --window hour`:

```markdown
## Traffic, last hour

| Internal | Sent | Received |
|---|---|---|
| nas (192.0.2.10) | 1.2 GB | 85.3 MB |
| laptop (192.0.2.21) | 40.1 MB | 612.0 MB |

| External | Owner | Sent | Received |
|---|---|---|---|
| 198.51.100.7 | Example Hosting | 80.2 MB | 1.1 GB |
| host.example.net (203.0.113.40) | Example CDN | 3.4 MB | 520.6 MB |

*Updated Sun 20:10*
```

`leases-tile.py`:

```markdown
## DHCP leases: 3 (1 static, 2 dynamic), 1 new

| LAN | Address | Vendor | Type | Left |
|---|---|---|---|---|
| nas | 192.0.2.10 | Example Corp | static | never |
| laptop | 192.0.2.21 | Example Inc | dynamic | 11h 42m |
| **(no name) 00:00:5e:00:53:01** new | 192.0.2.55 |  | dynamic | 23h 5m |

*Updated Sun 20:10*
```

## Notes

- Insight keeps 5-minute data for an hour, hourly data for a day and daily data for a year, so "day" covers about the last 23 hours and "week" the last 7 calendar days in UTC. Totals are approximate.
- Host names come from reverse DNS on the firewall's own resolver. With `--leases`, internal hosts are named from the Dnsmasq lease table where it has a name. `--no-names` skips reverse DNS.
- External hosts also get their network owner from RDAP (ARIN's service, which redirects to the right registry), cached for a week in `~/.cache/traffic-tile/`. That sends those public addresses to the registries and needs outbound HTTPS from the host running the script. `--no-owners` turns it off.
- The leases tile remembers MAC addresses in `~/.cache/leases-tile/seen.json`. Its first run just learns what's there, so nothing is marked new.
- The time in the footer is the machine's local time.
