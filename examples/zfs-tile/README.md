# zfs-tile

Turns `zfs list` and `zpool status` into a Markdown dashboard item: pool state and fullness, the last scrub, each disk with its read, write and checksum errors, and the ten largest datasets. A pool or disk that isn't ONLINE, or any error count above zero, adds WARNING to the heading.

Needs Python 3.6 or later, standard library only, on a machine with ZFS.

## Run it

```bash
# runs both commands itself
./zfs-tile.py | chartbeat item set zfs --md - --title "ZFS" --stale-after 1h

# or from saved output
./zfs-tile.py zfs-list.txt zpool-status.txt
```

Every 15 minutes from root's crontab:

```text
*/15 * * * * /root/bin/zfs-tile.py | chartbeat item set zfs --md - --title "ZFS" --stale-after 1h --quiet
```

`--stale-after` marks the item stale on the screen if the cron job stops updating it.

## Sample output

```markdown
## tank: ONLINE
**120G used, 330G free (27% full)**

Last scrub Dec 13, 12:45 AM: 0 errors, repaired 0B

| Device | State | Errors (R/W/C) |
|---|---|---|
| **mirror-0** | ONLINE | 0/0/0 |
| sda | ONLINE | 0/0/0 |
| sdb | ONLINE | 0/0/0 |

| Dataset | Used |
|---|---:|
| media | 64.2G |
| backups | 38.9G |
| home | 17.1G |

*Updated Dec 13, 10:36 AM*
```

## Notes

- It parses the normal human-readable output, so sizes are the rounded ones `zfs list` prints. Percent full is worked out from the top-level dataset's USED and AVAIL.
- Several pools each get their own section. Datasets are listed together, largest first.
- The time in the footer is the machine's local time.
- The renderer has no emoji font yet, so the script marks problems with the word WARNING and bold text rather than emoji.
