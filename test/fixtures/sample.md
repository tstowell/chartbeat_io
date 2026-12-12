# Build board

Deploys for **Thursday, Dec 11**. Last push from `chartbeat item set builds`.

| Service | Status | Duration | Commit |
| --- | --- | ---: | --- |
| api | Passed | 2m 14s | `a1f9c3e` |
| ws | Passed | 1m 02s | `a1f9c3e` |
| render | *Failed* | 0m 48s | `7be2d10` |

## Next up

1. Fix the render test that times out
2. Re-run the **render** job
3. Push the new screenshot to the lobby

```bash
df -h | chartbeat item set disk --code --title "Disk space"
```

> Nothing runs on a schedule. This board changes only when something is pushed.
