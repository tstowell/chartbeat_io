# How chartbeat works

What chartbeat is made of, how to use it once it's set up, and how to run it day to day. Step numbers refer to the [install guide](install.md).

## Architecture

Senders (the `chartbeat` command, an agent over MCP, or any HTTPS client) push to an API Gateway HTTP API or the MCP endpoint, Lambda functions store and render the content in DynamoDB and S3, and each screen's browser page gets it over a WebSocket. Alarms, change alerts and a budget with a spend stop send email to the owner.

See [architecture.md](architecture.md) for the diagrams.

## What's in the folder

| Path | What it is |
| --- | --- |
| `template.yaml` | The SAM template: table, two buckets, five functions, three APIs, certificate, CloudFront, DNS records, alarms. Every name starts with `chartbeat-`, everything taggable carries `project=chartbeat`, and the five app roles sit under `/chartbeat-app/` with the `chartbeat-boundary` permissions boundary. |
| `src/functions/{api,ws,authorizer,mcp,render}/handler.ts` | The five Lambda functions. |
| `src/core/`, `src/lib/`, `src/render/` | Shared logic (pairing, pushes, dashboard, rooms, MCP tools), AWS adapters, and the Markdown/HTML/SVG to PNG renderer (Satori + resvg, no Chromium). |
| `web/` | The static screen page served at `screen.<domain>`. |
| `chartbeat-cli/` | The `chartbeat` command (`chartbeat.py`, Python 3.8+, standard library only) and its `pyproject.toml`. |
| `policies/` | Every JSON file the walkthrough uses: the boundary, the deploy roles, the budget, the spend stop and the alert rules. |
| `scripts/build.mjs` | `npm run build`: bundles each function with esbuild into `dist/<function>/`. |
| `scripts/build-web.mjs` | `npm run build:web`: writes the screen page into `dist-web/` with your API and WebSocket addresses filled in. |
| `scripts/mock-server.ts` | `npm run mock`: the whole API in memory on localhost, for trying the page and the command without AWS. |
| `examples/` | Small scripts that turn everyday command output into Markdown for `chartbeat item set`, such as `zfs-tile`. |
| `test/`, `chartbeat-cli/tests/` | Tests. |

## Working on it locally

Node 22 and Python 3.8+.

```bash
npm ci
npm run typecheck          # tsc, no output means clean
npm test                   # 90 server tests (node --test)
npm run test:cli           # 14 tests of the chartbeat command against the mock server
npm run build              # dist/<function>/ for each function (x64 binaries on an x64 machine: build for real in step 12)
npm run mock               # API on http://localhost:8787/v1, keys owner-test-key-0123456789abcdef and agent-test-key-0123456789abcdef
```

With the mock running, `CHARTBEAT_URL=http://localhost:8787/v1 CHARTBEAT_KEY=owner-test-key-0123456789abcdef python3 chartbeat-cli/chartbeat.py screens` talks to it. `npm run mock -- --render` uses the real renderer instead of a placeholder picture.

To check the template: `pip install cfn-lint && cfn-lint template.yaml` (passes with no findings).

## Using chartbeat

### Setting up a screen

Each screen is a browser showing `https://screen.example.com`. Nothing is typed on the screen except that address, once.

- **Raspberry Pi:** Chromium in kiosk mode with its own profile folder, so the token survives reboots, opening the page at login, with screen blanking turned off. For example: `chromium-browser --kiosk --noerrdialogs --disable-infobars --user-data-dir=/home/pi/.chartbeat-chromium https://screen.example.com`. A profile in a temporary folder, or `--incognito`, loses the token on every reboot.
- **Smart TV:** type the address into the TV's browser once, then pair. Built-in TV browsers are often old, sleep aggressively, and some clear their storage on a firmware update or reset; a Fire TV stick (Silk) or a Pi on the HDMI input is the reliable fallback.
- **Desktop monitor:** open the address in a normal browser window, pair it, then F11 for full screen.
- **iPad or Mac with Safari:** Safari can clear a site's storage after 7 days with no visit; if the screen ever asks to pair again, that's the likely cause.
- **Never** use a private or incognito window for a screen; it keeps nothing after it closes.

The first tap makes the page full screen. It keeps the display awake where the browser allows it, hides the cursor, and shows a small connection dot in a corner.

### Pairing a screen

1. Open the screen page. With no saved token, it shows an eight-digit code in two groups (like `4821-0937`), a two-digit number beside it, both ways to pair it, and a bar counting down 10 minutes. You'll approve it with the agent (step 15) or the chartbeat command (step 16), so set up one of those first. Don't reload the page over and over: each load starts a new pairing, and after 5 in 10 minutes from one network the page says "Too many pairing tries from this network" and waits a minute before it tries again.
2. Pair it in one step, with either key:
   - Tell Claude: "pair screen 4821 0937, number 42, as living room TV in the home room". Claude asks before it runs pair_screen.
   - Or run: `chartbeat pair approve 4821-0937 42 --name living-room-tv --title "Living room TV" --room home`
3. The screen picks up its token within 5 seconds, shows "Paired as Living room TV" and its room for 10 seconds, then starts that room's rotation. You get an email naming the screen, its room, size, browser, the address it asked from and which key paired it.

Rules:

- Names use lowercase letters, digits and hyphens, up to 32 characters; the title is free text and is what the screen shows. A name that already exists is refused (exit 8) unless you add `--replace`, which unpairs the old screen first.
- A new screen goes in the room `main` unless you name another. The room must already exist; an unknown room is refused with the list of rooms.
- If the number is wrong, nothing is paired. Three wrong numbers end that pairing; the screen shows a new code and you get an email.
- If nobody approves within 10 minutes, the screen starts over with a new code by itself. If a pairing is approved but the screen never collects its token within 10 minutes, nothing is paired and you get an email.
- Five unknown or expired codes in 10 minutes lock approval for 10 minutes (exit 8, HTTP 423).
- One network can start 5 pairings in 10 minutes, and at most 20 screens can wait to pair at once. Either limit answers 429, and the page says which and tries again in a minute.
- `chartbeat pair list` shows screens waiting to be paired. `chartbeat screens` lists every screen with when it was paired; unpair any you don't know.

**How long it stays paired.** By default, for good: through reboots, power cuts and network changes, until you unpair it. The token lives in the page's local storage; the server keeps only its hash. Unpairing (`chartbeat screen unpair NAME`, or asking Claude) sends the screen back to a new pairing code at once; a screen that was off finds out on its next request. If a device clears its storage, it shows a new code: pair it again with `--replace` and the same name. To make tokens expire instead, deploy with `ScreenTokenMaxAgeDays` set; a screen then swaps its token silently at half that age, and one that's off longer than the full age has to pair again.

### Rooms

A room is a named group of screens. Each screen is in exactly one room; there's one room to start with, `main`. Every push, alert and dashboard item goes to the rooms you name, or to all rooms if you name none. A screen shows the items aimed at its own room plus those aimed at all rooms.

```bash
chartbeat room set office --title "Office" --rotate 20     # create or change a room
chartbeat screen move lobby-tv office                       # switches at once, no re-pairing
chartbeat item set builds board.md --room office
chartbeat item set weather weather.md --room home --room office
chartbeat alert --text "Fire drill at 2" --priority critical   # all rooms
chartbeat rooms
chartbeat room rm office --yes
```

`main` can't be deleted and `all` is reserved. Deleting a room moves its screens back to `main` and takes the room off any item or push that named it; an item left with no rooms is turned off. Each room has its own rotation speed (default 30 seconds); `chartbeat screen set NAME --rotate N` overrides it for one screen, and `--rotate 0` goes back to the room's speed.

### Pushes, alerts and dashboard items

- **A push** shows full screen for its seconds (default 60, at most 300), then the screen goes back to its rotation. `push` defaults to priority `info`, which waits its turn; `immediate` shows at once without a frame; `warning` and `critical` show as alerts with a frame. `alert` is `push` with priority `warning`. A push that hasn't started by its expiry (default 10 minutes) is dropped. Each key can push once every 2 seconds.
- **Dashboard items** rotate on the screens. `item set` creates one or changes it in place; without content it changes only settings. `--stale-after 2h` puts a "stale" badge on the item if no update arrives in that time, so a stopped job isn't silent. Nothing on the server refreshes items: they change only when something pushes a new version (your cron job, a Task Scheduler entry, or a Claude routine).
- **Content:** PNG or JPEG (about 4 MB at most), or an SVG (2 MB at most), Markdown or simple HTML, which the server renders to a PNG at each screen's size. Markdown and HTML are capped at 20 KB. In Markdown, `![](img:ID)` embeds a picture you pushed earlier. See [Sizing content for every screen](#sizing-content-for-every-screen) before writing HTML with inline styles.

### Sizing content for every screen

The server renders Markdown, HTML and SVG separately for each screen, at that screen's real pixel size, so a 4K TV gets a 4K picture.

- **What scales by itself:** body text is 1/30 of the screen height and the margins are 5% of the width, sized to read across a room. Headings, lists, tables, code and quotes in Markdown, and the built-in look of HTML tags like `h1`, `p`, `table` and `pre`, are all sized from that base, so they look the same on a laptop and a TV.
- **When it's too long:** the whole page shrinks to 85%, 70%, then 60% of that size, and only then is cut, with a "more" marker at the bottom. The push or item reports `truncated`.
- **Inline styles don't scale.** A `style="..."` value is used exactly as written. `font-size: 14px` reads fine at 1080p but is tiny on a 4K screen, and it doesn't shrink with the rest of the page either. Give font sizes, padding and margins in `em` (relative to the base size) or `%` instead: `font-size: 0.8em` is always 80% of the body text. Don't add your own outer background or padding; the renderer already adds the margins and the theme's background.
- **SVG is drawn sharp at any size.** See [SVG drawings](#svg-drawings).
- **Pictures aren't redrawn.** A PNG or JPEG you push is only scaled to fit the screen, so a small one looks soft on a large screen. Send it at the screen's size: `chartbeat screens` and the agent's `list_screens` show each screen's width and height.

### SVG drawings

Push an `.svg` file like any other: `chartbeat push plan.svg`, `chartbeat item set plan plan.svg`, `Content-Type: image/svg+xml` in the API, or `svg` in the agent's tools. It's drawn as large as fits each screen, centered, at that screen's real pixel size.

- **Size:** the file needs a `viewBox`, or a `width` and `height`. Only their ratio matters.
- **Background:** most drawings have none and expect a white page, so that's what they get, on dark screens too. `--theme dark` puts one on the dark page color instead, which suits light lines; black lines would vanish there. A drawing that paints its own background keeps it, and the bars beside it take the same color. `currentColor` becomes the text color of the theme.
- **Text** uses the two built-in fonts: JetBrains Mono for monospace families, Inter for all others. They cover Western European letters and signs like ± ° Ø µ, but not ≤ ⌀ → or Greek. Inter may be a little wider than the font the file asks for. For exact lettering, export the text as paths.
- **Left out:** linked pictures (embedded PNG and JPEG are drawn), scripts, animation, and HTML labels (`foreignObject`, which Mermaid uses unless `htmlLabels` is off). When a linked picture, a label or a character is missing, the answer lists it in `warnings` and the command prints a note.
- **Refused, with the reason:** files over 2 MB, compressed `.svgz`, text that isn't UTF-8, broken XML, a DOCTYPE that defines its own entities, more than 20 embedded pictures or 50 megapixels of them, a drawing that takes longer than 10 seconds, and a finished PNG over 4 MB (a photo filling a 4K screen; push that as a JPEG).
- **Inside HTML,** an inline `<svg>` is drawn where it stands, so a tile can hold a sparkline or an icon. Give it a size in `em` or `%`; with only a `viewBox` it grows to the width of the page or 60% of its height. An SVG as a `data:` picture works in HTML and Markdown.

### How the server learns a screen's size

The screen page reports its own size: the browser window's width and height times the device pixel ratio, which gives physical pixels rather than the smaller size browsers report to pages. A TV browser that says 1920 by 960 at a ratio of 2 is a 3840 by 1920 screen. The size is clamped between 320 by 240 and 7680 by 4320.

The page sends it when it asks to pair, and again each time it opens its connection: at least every 110 minutes (it reconnects just before API Gateway's 2-hour limit), and after any dropped connection or reload. The server keeps the latest size on the screen's record. The page doesn't watch for resizes, so after you resize a browser window or change a TV's display setting, the new size is only used from the next connection. Reload the page, or run `chartbeat screen reload NAME`, to apply it at once.

If text looks tiny or a picture looks blurry on one screen, check that screen's size in `chartbeat screens`, reload it if the size is out of date, and check any inline styles for `px` values.

### The chartbeat command

Config, first match wins: the `CHARTBEAT_KEY`, `CHARTBEAT_URL` and `CHARTBEAT_ROOM` environment variables, then `~/.config/chartbeat/config.ini` (Mac, Linux, Pi) or `%APPDATA%\chartbeat\config.ini` (Windows). `CHARTBEAT_CONFIG` points at another file. The command refuses a config file that others can read, and never takes the key as an argument. A `room = NAME` line (or `CHARTBEAT_ROOM`) sets a default room for that machine; `--room all` overrides it.

```text
chartbeat push [FILE|-] [--text T] [--md|--html|--svg|--code] [--title T] [--priority info|immediate|warning|critical] [--seconds N] [--expires 10m] [--theme light|dark|auto] [--room R ...]
chartbeat alert [the same options as push; --priority defaults to warning]
chartbeat dismiss [ID] [--room R ...]
chartbeat item set NAME [FILE|-] [--text T] [--md|--html|--svg|--code] [--title T] [--order N] [--enable|--disable] [--stale-after 2h] [--theme light|dark|auto] [--room R ...] [--must-exist]
chartbeat item list [--room R] [--json]
chartbeat item rm NAME [--yes]
chartbeat screens [--room R] [--json]
chartbeat pair list [--json]
chartbeat pair approve CODE NUMBER --name NAME [--title T] [--room R] [--replace]
chartbeat screen move SCREEN ROOM
chartbeat screen set SCREEN [--title T] [--theme light|dark] [--rotate N]
chartbeat screen next|reload|identify [SCREEN] [--room R ...]
chartbeat screen unpair SCREEN [--yes]
chartbeat rooms [--json]
chartbeat room set NAME [--title T] [--rotate 30]
chartbeat room rm NAME [--yes]
chartbeat render [FILE|-] -o OUT.png [--size 1920x1080] [--theme light|dark|auto]
```

The content type comes from the file's extension (.png, .jpg, .svg, .md, .html). For stdin (`-`) use `--md`, `--html`, `--svg` or `--code` (`--code` wraps the text in a code block). `--text` is a short line of Markdown. `dismiss` with no ID clears whatever is showing or waiting in the rooms named, or everywhere. The screen commands with no SCREEN and no `--room` go to every screen; `identify` shows each screen's name and room in large type for 10 seconds. `item rm`, `room rm` and `screen unpair` ask first unless you add `--yes`. `render` previews Markdown, HTML or SVG as a PNG without showing it anywhere.

Examples:

```bash
chartbeat push --text "Deploy finished" --expires 5m
chartbeat alert incident.md --priority critical
chartbeat dismiss --room office
chartbeat push chart.png --title "Q4 numbers" --seconds 120
chartbeat item set plan floorplan.svg --title "Floor plan"
chartbeat item set weather weather.md --title Weather
df -h | chartbeat item set disk --code --title "Disk space"
./status-report.sh | chartbeat item set status --md -
chartbeat item set weather --disable --must-exist
chartbeat screen reload --room office
chartbeat render notes.md -o notes.png --size 3840x2160 --theme light
```

From scripts and cron: every command prints one line on success (the id or name), errors go to stderr, `--json` prints the full answer and `--quiet` prints nothing. It retries a network or server error twice (after 2 and 5 seconds) and waits once for a 429's Retry-After, up to 30 seconds. For example, in a Pi's crontab every 15 minutes (cron reads the key from the config file, not the crontab):

```text
*/15 * * * * /home/pi/bin/disk-report | /home/pi/.local/bin/chartbeat item set disk --code --quiet
```

Exit codes: 0 done, 1 anything else (a file that can't be read or written, or a cancelled confirmation), 2 wrong command or options, 3 no key, bad key or unsafe config, 4 not found, 5 content refused, 6 still rate limited, 7 network or server error after retries (including the spend stop), 8 conflict or locked (existing screen name without `--replace`, unknown room, deleting main, pairing lockout).

### From an agent (Claude)

With the connector from step 15, Claude has these tools: push_alert, dismiss_alert, set_dashboard_item, list_dashboard_items, remove_dashboard_item, list_screens, list_rooms, move_screen, pair_screen and unpair_screen. Each takes an image (base64 PNG or JPEG), SVG, Markdown or small HTML where content is needed. Claude asks before pair_screen, unpair_screen and remove_dashboard_item. The screen commands (next, reload, identify), screen settings, creating and deleting rooms and render previews are only in the API and the chartbeat command.

Claude can also call the API directly with the agent key, kept as a secret in its session's or routine's environment, never in a prompt or a file in chat:

```bash
# one-off push
curl -X POST "https://api.$DOMAIN/v1/push?seconds=120&title=Build%20failed" \
  -H "Authorization: Bearer $CHARTBEAT_KEY" -H "Content-Type: image/png" --data-binary @chart.png

# create or refresh a dashboard item
curl -X PUT "https://api.$DOMAIN/v1/dashboard/weather" \
  -H "Authorization: Bearer $CHARTBEAT_KEY" -H "Content-Type: image/png" --data-binary @weather.png
```

## Running it

### Alerts you'll get

All go to the chartbeat-alerts email:

- **Pairing:** every pairing, unpairing, replaced screen, approval lockout, pairing ended by wrong numbers, and approved pairing never collected by its screen.
- **Changes:** any write to `/chartbeat/keys/`, any change to a chartbeat function's code, configuration or invoke rights (every deploy sends one), any change to a chartbeat role or `/chartbeat-admin/` policy, and any tag added to a CloudFront distribution or certificate.
- **Alarms:** Lambda throttles for 15 minutes, Lambda errors above 10 in 5 minutes, HTTP API over 5,000 requests or 200 4xx in an hour, MCP over 100 4xx in an hour, over 50 WebSocket connects in an hour, CloudFront over 20,000 requests in an hour.
- **Spend:** budget alerts at 50%, 80%, 100% and 100% forecast, the budget action's email, and the daily anomaly summary.

A change email you didn't cause is the warning. To see what the deploy roles did, use CloudTrail Event history filtered on User name chartbeat-cfn-exec or chartbeat-deployer.

### Replacing or revoking a key

Keys are rotated by replacing the hash in Parameter Store; each change emails you. To replace the agent key (the owner key is the same with `owner`):

```bash
NEW=$(openssl rand -hex 32); echo "$NEW"   # save it in your password manager
aws ssm put-parameter --name /chartbeat/keys/agent --type String --overwrite --value "$(printf %s "$NEW" | sha256sum | cut -d' ' -f1)"
unset NEW; clear
```

Then update the key wherever it's used (the claude.ai connector has to be removed and added again; `claude mcp` and config.ini files). The MCP server checks keys on every call, so the old key stops there at once; the HTTP API caches each answer for up to 5 minutes.

If the launcher key may have leaked (a deploy nobody asked for), delete its access key and make a new one: `aws iam list-access-keys --user-name chartbeat-launcher`, `aws iam delete-access-key --user-name chartbeat-launcher --access-key-id ID`, then `aws iam create-access-key --user-name chartbeat-launcher` and update `~/.aws/credentials`.

### When the spend stop fires

At 150% of the $10 budget, AWS Budgets attaches chartbeat-spend-stop to the five app roles and the exec role and emails you. The app stops storing, rendering and pushing, the MCP server stops working, and nothing can be deployed; screens keep showing what they have. API Gateway still accepts (and bills) requests; the throttles keep that small.

To undo it, find out why first (CloudWatch metrics, Cost Explorer filtered to the tag). Then reverse the action in the console (Billing and Cost Management, Budgets, chartbeat-monthly, Actions, select it, Reverse), or detach the policy as admin:

```bash
for r in chartbeat-api-fn chartbeat-ws-fn chartbeat-authorizer-fn chartbeat-mcp-fn chartbeat-render-fn chartbeat-cfn-exec; do aws iam detach-role-policy --role-name $r --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-spend-stop; done
```

If spend is still over 150% when you reverse it, raise the budget first, or the action may not fire again until next month.

### Limits worth knowing

- HTTP API 5 requests a second (burst 10), MCP 2 (burst 5), WebSocket 5 messages a second (burst 10). At the HTTP throttle nonstop, API Gateway alone would be about $13 a month; lower the throttle in the template if that's too much.
- Reserved concurrency: 5 for each function (API, WebSocket, authorizer, MCP, render). This needs at least 100 unreserved Lambda concurrency left in the account. Render runs once per screen for every tile update, so a burst of updates across a few screens needs several renders at once; with MCP and render at 2, three screens and about 18 tiles tripped the throttle alarm.
- To change a cap without a deploy, sign in with your admin account and run `aws lambda put-function-concurrency --function-name chartbeat-render --reserved-concurrent-executions 5` (or `chartbeat-mcp`, and any number). `aws lambda get-function-concurrency --function-name chartbeat-render` shows the current cap. It takes effect at once, but the next deploy sets it back to the value in `template.yaml`, so change the template too. The code-change alert doesn't cover this call, so no email goes out for it.
- To see which function the throttle alarm is about (it sums all five), look at the `Throttles` metric for each `chartbeat-*` function in CloudWatch, or run `aws cloudwatch get-metric-statistics --namespace AWS/Lambda --metric-name Throttles --dimensions Name=FunctionName,Value=chartbeat-render --statistics Sum --period 300 --start-time $(date -u -d '-1 day' +%FT%TZ) --end-time $(date -u +%FT%TZ)`.
- At most 3 live connections per screen. Pushed images are deleted after 7 days, replaced dashboard images 7 days after replacement, logs after 14 days.
- Expected cost is about $1 to $3 a month.

### Caveats

- **Billing lags.** Budget data updates about once a day, so the budget catches a slow leak, not a spike; the throttles and concurrency limits handle spikes.
- **Not every cost carries the tag.** Some charges (parts of data transfer, CloudTrail, KMS) may not be counted as chartbeat's. That's what the account-wide backstop budget is for.
- **The budget action makes things fail; it doesn't switch them off.**
- **Admins aren't limited.** Everything here limits only the chartbeat roles. You, any other admin and the root user can still change or delete all of it.
- **The tag is a key.** Anything tagged project=chartbeat falls inside the exec role's reach, so use that tag on nothing else. An untagged CloudFront distribution or certificate can be claimed by tagging it chartbeat, which is why step 5 gives every other one a tag of its own.
- **The MCP endpoint is public.** claude.ai connects from Anthropic's cloud (160.79.104.0/21), so mcp.example.com has to be reachable from the internet on port 443. Its keys, throttle and lockout are what protect it.

## Design notes and known limits

Each picks the simplest option.

1. **Region:** one certificate serves CloudFront and the three APIs, so the template only deploys in us-east-1.
2. **Boundary ARN** is built into the template from the account ID, not a parameter, so a deploy can't point it elsewhere.
3. **CSP** is set in a meta tag in the page, since the Free CloudFront plan has no response-headers policy.
4. **MCP** is a small stateless JSON-RPC handler (no SDK). It checks the key itself; GET answers 405. There's no OAuth sign-in; clients send the key as a header.
5. **Screen tokens** look like `name.secret`, so the authorizer can find the screen's hash in one read. With `ScreenTokenMaxAgeDays` set, a rotated token's old value keeps working for 5 minutes so a page mid-reload isn't cut off, but it can only read, never rotate again. A replaced or unpaired screen's token stops at once, even while the authorizer's cached answer lasts.
6. **IPv6:** api, ws and mcp get A records only (their API Gateway domains are IPv4 here); screen gets A and AAAA.
7. **Uncollected approvals** are cleaned up lazily on the next pairing call, with an email.
8. **A wrong pairing number** answers 409; the third ends the pairing. Unknown codes count toward the 10-minute lockout (five, then 423).
9. **Size limits** per push or item are 20 KB for Markdown and HTML, and 2 MB for SVG.
10. **WebSocket ping** gets no reply; it only keeps the connection open.
11. **The alert frame** is drawn by the page, not baked into the PNG.
12. **Lambda throttle and error alarms** are one alarm each, summing all five functions.
13. **Full-table scans.** Listing screens, pairings and dashboard items scans the whole table. That's fine at the size this is built for (a household's worth of screens), but the table is capped at 25 read units, so with many thousands of rows the screen-state and pairing calls would be throttled first. A per-type key or a secondary index would fix it; it isn't built because it can't be tested without real DynamoDB.

## What's tested and what isn't

Tested here: typecheck; 90 server tests (pairing, pushes and priorities, dashboard, rooms, WebSocket tickets and caps, MCP protocol and tools, authorizer routing, handler wiring, the real renderer at 1080p and 4K in both themes, SVG drawing and hostile SVG files, and races between parallel calls); 14 tests of the command against the mock server; the bundles load and answer (MCP 405 and 401, render returns a PNG); an arm64 build copies the arm64 sharp and resvg binaries; `cfn-lint` passes on the template.

Only checkable after deploy: that the exec role's policies really allow every resource in the template, certificate validation and DNS, CloudFront and the web page in a real browser and on the TV and Pi, SNS emails, alarms, the budget and spend stop, throttling, and the MCP connector in claude.ai.
