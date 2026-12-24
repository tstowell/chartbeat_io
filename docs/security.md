# Security

How chartbeat limits what a leaked key, a bug or a bad deploy could do in your AWS account. Step numbers refer to the [install guide](install.md).

## How it keeps your AWS account safe

chartbeat goes into an AWS account that may hold other things. The design assumes that any part of it could be misused, by a leaked key, a bug or a bad deploy, and limits how far that can reach.

**Inside AWS**

- **A permissions boundary on every app role.** The five Lambda roles live under `/chartbeat-app/` and carry the `chartbeat-boundary` policy, which caps what they can ever do, whatever policy is attached later. Even a template change can't hand a function more power than the boundary allows.
- **Roles scoped to chartbeat's own resources.** Each function can reach only the `chartbeat-*` table, buckets and topic and the key hashes under `/chartbeat/keys/`, never the rest of the account.
- **A deploy that can't escape its lane.** Deploys run as `chartbeat-deployer`, which can only start CloudFormation with the `chartbeat-cfn-exec` role. That role can create only resources named or tagged `chartbeat`, can create roles only with the boundary attached, and can't touch DNS records outside its four names, or other CloudFront distributions and certificates once they carry their own project tag (step 5). The key that starts a deploy (`chartbeat-launcher`) can do nothing but assume the deployer.
- **The build never sees credentials.** The code is bundled inside a throwaway container that sees only the project folder, so a compromised npm package can't read your AWS keys.
- **Throttles and reserved concurrency.** Every API has a request-rate limit and every function a fixed concurrency cap, so a flood of requests costs little and can't starve other Lambda functions in the account.
- **A spend stop.** A $10 monthly budget filtered to the `project=chartbeat` tag emails you at 50%, 80% and 100%, and at 150% attaches a deny-all policy to the five app roles and the deploy execution role. The app stops, but nothing is deleted, and you lift it in one step.
- **A cost cap on the screen site.** The screen page sits behind a WAF rate rule and, where your account can use it, CloudFront's flat-rate Free plan, so with the plan traffic to it can't run up a bill.
- **Alerts for every change that matters.** Email goes out for every pairing and unpairing, any change to the keys, code, roles or policies, alarms on errors and traffic, and daily cost anomalies. A change you didn't make is the warning sign.

**In the app**

- **Keys stored only as hashes.** Parameter Store holds the SHA-256 of each sender key, never the key, and comparisons are constant-time. There are two keys, `owner` and `agent`, so either can be revoked without the other.
- **Keys and screen tokens can't be swapped.** Sender keys work only on sender routes and screen tokens only on screen routes, checked by the authorizer and again in the handlers. A screen can read what it shows but can never push.
- **Pairing that needs the screen in front of you.** A screen shows an 8-digit code and a two-digit number; both are needed, three wrong numbers end the pairing, and five unknown codes lock approval for 10 minutes.
- **One-time WebSocket tickets.** A screen opens its socket with a ticket that lasts 60 seconds and works once, never with its long-lived token, so the token never appears in a URL or a log.
- **A strict page.** The screen page has a tight Content-Security-Policy, sets only text and never HTML, and loads pictures only from short-lived presigned links to its own bucket.
- **A renderer that stays offline.** Markdown and HTML are rendered without a browser and never fetch outside URLs. Uploaded pictures are fully decoded under a pixel cap and re-encoded, so a crafted file doesn't reach the screens.
- **SVG treated as untrusted.** An SVG can name files, web addresses, scripts and definitions that expand without end. chartbeat never hands the file it got to the drawing library: it reads it with a small strict parser and writes out a new one holding only what may be drawn. Linked pictures and files, scripts, HTML and animation are left out, files that define their own entities are refused, and the screens only ever get the finished PNG. A drawing that is built to be slow runs in `chartbeat-render`, which can write only its own logs and is stopped after 10 seconds.
