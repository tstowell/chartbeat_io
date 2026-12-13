# Examples

Small scripts that turn the output of everyday commands into something a screen can show. Each one prints Markdown or HTML to standard output, so you pipe it into the `chartbeat` command. None of them needs the chartbeat key itself; the `chartbeat` command reads that from its own config.

| Example | What it shows |
|---|---|
| [zfs-tile](zfs-tile/) | ZFS pool health, scrub results, disk errors and the largest datasets, from `zfs list` and `zpool status` |

To add one: give it its own folder with the script and a short README that says what it needs, how to run it, and a sample of what it prints.
