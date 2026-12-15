# Examples

Small scripts that turn the output of everyday commands into something a screen can show. Each one prints Markdown or HTML to standard output, so you pipe it into the `chartbeat` command. None of them needs the chartbeat key itself; the `chartbeat` command reads that from its own config.

| Example | What it shows |
|---|---|
| [zfs-tile](zfs-tile/) | ZFS pool health, scrub results, disk errors and the largest datasets, from `zfs list` and `zpool status` |
| [system-tile](system-tile/) | A Debian or Ubuntu host: security updates waiting (like Cockpit's notice), reboot needed, uptime, load, memory, disk and failed services |
| [opnsense-tile](opnsense-tile/) | An OPNsense firewall over its REST API: status and alerts, top internal and external hosts by traffic, and DHCP leases with new devices marked |
| [outages-tile](outages-tile/) | Big cloud, AI and network providers and US carriers as coloured pills, from their public status feeds and IODA, plus the day's larger internet outages |
| [simplefin-tile](simplefin-tile/) | Bank and brokerage balances against a baseline you set, and spending against your usual rate, as percentages only, from SimpleFIN Bridge synced into SQLite |
| [weather-tile](weather-tile/) | Current conditions, alerts, the next four forecast periods and a 12-hour temperature and precipitation strip for a US location, from the National Weather Service API |

To add one: give it its own folder with the script and a short README that says what it needs, how to run it, and a sample of what it prints.
