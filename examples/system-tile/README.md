# system-tile

Status for a Debian or Ubuntu host as a Markdown dashboard item, in the spirit of Cockpit's update notice:

- updates waiting, with security updates counted and named, and how old the package lists are;
- whether a reboot is needed (an update asked for one, or a newer kernel is installed than the one running);
- uptime, load for 1, 5 and 15 minutes against the CPU count, memory, disk space and failed systemd services.

Any problem changes the heading from OK to WARNING and puts the value in bold.

Needs Python 3.6 or later, standard library only. No root needed: the update check only simulates an upgrade (`apt-get -s`), and everything else comes from /proc, /boot and systemctl. It never installs anything and never refreshes the package lists itself; Debian's apt-daily timer does that, and the tile flags lists more than two days old.

## Run it

```bash
./system-tile.py | chartbeat item set host-myserver --md - --title "myserver" --stale-after 1h
```

Every 15 minutes from your own crontab:

```text
*/15 * * * * $HOME/bin/system-tile.py | chartbeat item set host-myserver --md - --title "myserver" --stale-after 1h --quiet
```

Give each machine its own item name. To show more disks, edit the `DISKS` list at the top of the script.

## Sample output

```markdown
## myserver: WARNING
Debian GNU/Linux 13 (trixie)

**2 security updates waiting**, 3 updates in all (lists checked 5h 12m ago)

Security: libssl3t64, openssh-server

| | |
|---|---|
| Uptime | 12d 4h |
| Load 1/5/15 min | 0.42 / 0.35 / 0.30 (8 CPUs) |
| Memory used | 5.1G of 31.2G (16%) |
| Disk / | 71.4G free of 98.0G (27% full) |
| Failed services | none |

*Updated Dec 13, 11:00 AM*
```
