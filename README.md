# chartbeat

Push pictures, Markdown and HTML to the screens around the house, from the `chartbeat` command, from Claude through MCP, or from anything that can make an HTTPS call. Single user. Built from the design doc "push-to-screen display service" (the final version of Dec 11 to 12).

Nothing here has been deployed. Every AWS step below is yours to run.

## Architecture

Senders (the `chartbeat` command, Claude over MCP, or any HTTPS client) push to an API Gateway HTTP API or the MCP endpoint, Lambda functions store and render the content in DynamoDB and S3, and each screen's browser page gets it over a WebSocket. Alarms, change alerts and a budget with a spend stop send email to the owner.

See [docs/architecture.md](docs/architecture.md) for the diagrams.

## What's in the folder

| Path | What it is |
| --- | --- |
| `template.yaml` | The SAM template: table, two buckets, five functions, three APIs, certificate, CloudFront, DNS records, alarms. Every name starts with `chartbeat-`, everything taggable carries `project=chartbeat`, and the five app roles sit under `/chartbeat-app/` with the `chartbeat-boundary` permissions boundary. |
| `src/functions/{api,ws,authorizer,mcp,render}/handler.ts` | The five Lambda functions. |
| `src/core/`, `src/lib/`, `src/render/` | Shared logic (pairing, pushes, dashboard, rooms, MCP tools), AWS adapters, and the Markdown/HTML to PNG renderer (Satori + resvg, no Chromium). |
| `web/` | The static screen page served at `screen.<domain>`. |
| `chartbeat-cli/` | The `chartbeat` command (`chartbeat.py`, Python 3.8+, standard library only) and its `pyproject.toml`. |
| `policies/` | Every JSON file the walkthrough uses, copied from the design doc, plus `chartbeat-deployer-webfiles.json` (new, see Gaps). |
| `scripts/build.mjs` | `npm run build`: bundles each function with esbuild into `dist/<function>/`. |
| `scripts/build-web.mjs` | `npm run build:web`: writes the screen page into `dist-web/` with your API and WebSocket addresses filled in. |
| `scripts/mock-server.ts` | `npm run mock`: the whole API in memory on localhost, for trying the page and the command without AWS. |
| `test/`, `chartbeat-cli/tests/` | Tests. |

## Working on it locally

Node 22 and Python 3.8+.

```bash
npm ci
npm run typecheck          # tsc, no output means clean
npm test                   # 51 server tests (node --test)
npm run test:cli           # 12 tests of the chartbeat command against the mock server
npm run build              # dist/<function>/ for each function (x64 binaries on an x64 machine: build for real in step 12)
npm run mock               # API on http://localhost:8787/v1, keys tom-test-key-0123456789abcdef and claude-test-key-0123456789abcdef
```

With the mock running, `CHARTBEAT_URL=http://localhost:8787/v1 CHARTBEAT_KEY=tom-test-key-0123456789abcdef python3 chartbeat-cli/chartbeat.py screens` talks to it. `npm run mock -- --render` uses the real renderer instead of a placeholder picture.

To check the template: `pip install cfn-lint && cfn-lint template.yaml` (passes with no findings).

## Setup walkthrough

This follows the design doc's walkthrough, steps 0 to 17. Steps 1 to 11, 13 and 14 are yours as an admin in your existing account, with the AWS CLI v2. Step 12 runs with the `chartbeat-deploy` profile. Steps 15 to 17 need no admin rights except the spend-stop test. Step 2 starts the tag's clock: do steps 3 to 7 and 10 to 12 while it appears and activates (up to 48 hours); only steps 9 and 13 need it active.

Changes from the doc are marked **Differs from the doc**.

### Step 0: What you need

- Admin access to the account, the AWS CLI v2, and AWS SAM CLI for step 12.
- Docker or Podman, for the credential-free build in step 12.
- The region and the email for alerts. **Differs from the doc:** the template only deploys in **us-east-1** (CloudFront needs its certificate there, and the template has one certificate for all four names). It refuses any other region.
- Whether chartbeat.io's DNS is in Route 53, and if so its hosted zone ID. If it isn't, delete the three Dns statements from `chartbeat-cfn-exec-edge.json`.
- Python 3.8 or newer on each machine that will run the chartbeat command.

### Step 1: Set variables and fill in the policy files

```bash
export ACCT=$(aws sts get-caller-identity --query Account --output text)
export REGION=us-east-1
export EMAIL=you@example.com
aws sts get-caller-identity --query Arn --output text
export LAUNCHER=arn:aws:iam::$ACCT:user/chartbeat-admin/chartbeat-launcher
export ZONE=Z0123456789ABC
mkdir -p ~/chartbeat-iam && cp policies/*.json ~/chartbeat-iam/ && cd ~/chartbeat-iam
sed -i "s|<ACCOUNT_ID>|$ACCT|g; s|<REGION>|$REGION|g; s|<LAUNCHER_ARN>|$LAUNCHER|g; s|<ZONE_ID>|$ZONE|g; s|<EMAIL>|$EMAIL|g" *.json
grep -l '<' *.json
for f in chartbeat-boundary.json chartbeat-cfn-exec-app.json chartbeat-cfn-exec-edge.json chartbeat-cfn-exec-iam.json chartbeat-deployer-policy.json chartbeat-deployer-webfiles.json chartbeat-launcher-policy.json chartbeat-spend-stop.json chartbeat-budget-action-policy.json; do echo $f; aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document file://$f --query 'findings[].[findingType,issueCode]' --output text; done
```

The JSON files are already saved for you in `policies/`. On a Mac, use `sed -i ''`. Check: grep prints only topic-policy.json (filled in at step 10), and no ERROR or SECURITY_WARNING lines appear.

### Step 2: Create the artifacts bucket, which also starts the tag

```bash
aws s3api create-bucket --bucket chartbeat-artifacts-$ACCT --region $REGION
aws s3api put-public-access-block --bucket chartbeat-artifacts-$ACCT --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-tagging --bucket chartbeat-artifacts-$ACCT --tagging 'TagSet=[{Key=project,Value=chartbeat}]'
echo hello > hello.txt && aws s3 cp hello.txt s3://chartbeat-artifacts-$ACCT/hello.txt
```

Check: `aws s3api get-bucket-tagging --bucket chartbeat-artifacts-$ACCT` shows project = chartbeat.

### Step 3: Check account-wide S3 Block Public Access

```bash
aws s3control get-public-access-block --account-id $ACCT
```

All four should be true. If not, and nothing of yours needs a public bucket:

```bash
aws s3control put-public-access-block --account-id $ACCT --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

### Step 4: Create the boundary and spend-stop policies

```bash
aws iam create-policy --policy-name chartbeat-boundary --path /chartbeat-admin/ --policy-document file://chartbeat-boundary.json --tags Key=project,Value=chartbeat
aws iam create-policy --policy-name chartbeat-spend-stop --path /chartbeat-admin/ --policy-document file://chartbeat-spend-stop.json --tags Key=project,Value=chartbeat
```

### Step 5: Create the CloudFormation execution role

```bash
aws iam create-role --role-name chartbeat-cfn-exec --path /chartbeat-admin/ --assume-role-policy-document file://chartbeat-cfn-exec-trust.json --tags Key=project,Value=chartbeat
for p in app edge iam; do aws iam create-policy --policy-name chartbeat-cfn-exec-$p --path /chartbeat-admin/ --policy-document file://chartbeat-cfn-exec-$p.json; aws iam attach-role-policy --role-name chartbeat-cfn-exec --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-cfn-exec-$p; done
```

Then run the policy simulator checks and tag your other distributions and certificates `project=other`, exactly as in the doc's step 5.

### Step 6: Create the launcher user, the deployer role and a CLI profile

```bash
aws iam create-user --user-name chartbeat-launcher --path /chartbeat-admin/ --tags Key=project,Value=chartbeat
aws iam put-user-policy --user-name chartbeat-launcher --policy-name assume-deployer-only --policy-document file://chartbeat-launcher-policy.json
aws iam create-access-key --user-name chartbeat-launcher
aws iam create-role --role-name chartbeat-deployer --path /chartbeat-admin/ --assume-role-policy-document file://chartbeat-deployer-trust.json --max-session-duration 3600 --tags Key=project,Value=chartbeat
aws iam create-policy --policy-name chartbeat-deployer --path /chartbeat-admin/ --policy-document file://chartbeat-deployer-policy.json
aws iam attach-role-policy --role-name chartbeat-deployer --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer
aws iam create-policy --policy-name chartbeat-deployer-webfiles --path /chartbeat-admin/ --policy-document file://chartbeat-deployer-webfiles.json
aws iam attach-role-policy --role-name chartbeat-deployer --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer-webfiles
```

**Differs from the doc:** the last two lines are new. The doc never says how the screen page's files reach their bucket, so the deployer gets one more small policy: write files to `chartbeat-web-ACCOUNT` and clear the CloudFront cache of chartbeat-tagged distributions. Nothing else.

Put the access key in `~/.aws/credentials` as profile `chartbeat-launcher`, and add to `~/.aws/config`:

```ini
[profile chartbeat-deploy]
role_arn = arn:aws:iam::ACCOUNT_ID:role/chartbeat-admin/chartbeat-deployer
source_profile = chartbeat-launcher
region = us-east-1
```

Check: `aws sts get-caller-identity --profile chartbeat-deploy` shows assumed-role/chartbeat-deployer; `aws dynamodb list-tables --profile chartbeat-deploy` and `aws s3 ls --profile chartbeat-launcher` both fail with AccessDenied.

### Step 7: Create the budget action's role

```bash
aws iam create-role --role-name chartbeat-budget-action --path /chartbeat-admin/ --assume-role-policy-document file://chartbeat-budget-action-trust.json --tags Key=project,Value=chartbeat
aws iam put-role-policy --role-name chartbeat-budget-action --policy-name attach-spend-stop --policy-document file://chartbeat-budget-action-policy.json
```

### Step 8: Activate the cost allocation tag

```bash
aws ce list-cost-allocation-tags --tag-keys project --type UserDefined
aws ce update-cost-allocation-tags-status --cost-allocation-tags-status TagKey=project,Status=Active
```

### Step 9: Create the budget and its alerts

```bash
aws budgets create-budget --account-id $ACCT --budget file://budget.json --notifications-with-subscribers file://notifications.json
```

### Step 10: Email alerts and change alerts

```bash
TOPIC=$(aws sns create-topic --name chartbeat-alerts --tags Key=project,Value=chartbeat --query TopicArn --output text)
aws sns subscribe --topic-arn $TOPIC --protocol email --notification-endpoint $EMAIL
sed -i "s|<TOPIC_ARN>|$TOPIC|g" topic-policy.json
aws sns set-topic-attributes --topic-arn $TOPIC --attribute-name Policy --attribute-value file://topic-policy.json
for r in iam-changes policy-changes key-changes code-changes tag-changes; do aws events put-rule --name chartbeat-$r --event-pattern file://$r-pattern.json --region us-east-1; aws events put-targets --rule chartbeat-$r --targets Id=email,Arn=$TOPIC --region us-east-1; done
aws accessanalyzer create-analyzer --analyzer-name chartbeat-external --type ACCOUNT --region $REGION
echo $TOPIC
```

Keep `$TOPIC`: step 12 passes it to the template. Click the confirmation link in the email.

### Step 11: Store the API key hashes

```bash
TOM_KEY=$(openssl rand -hex 32); CLAUDE_KEY=$(openssl rand -hex 32)
echo "Tom: $TOM_KEY"; echo "Claude: $CLAUDE_KEY"
# save both in your password manager now
aws ssm put-parameter --name /chartbeat/keys/tom --type String --value "$(printf %s "$TOM_KEY" | sha256sum | cut -d' ' -f1)" --tags Key=project,Value=chartbeat
aws ssm put-parameter --name /chartbeat/keys/claude --type String --value "$(printf %s "$CLAUDE_KEY" | sha256sum | cut -d' ' -f1)" --tags Key=project,Value=chartbeat
unset TOM_KEY CLAUDE_KEY; clear
```

The functions read exactly these two names (`KEY_NAMES` is `tom,claude`). Keys must be 16 to 512 characters; the 64 hex characters above are fine.

### Step 12: Deploy

From this folder:

```bash
docker run --rm --platform linux/arm64 -v "$PWD":/src -w /src node:22 sh -c 'npm ci --ignore-scripts && CHARTBEAT_REQUIRE_ARM64=1 npm run build'
sam deploy --template-file template.yaml --stack-name chartbeat-app --region us-east-1 --s3-bucket chartbeat-artifacts-$ACCT --role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-cfn-exec --capabilities CAPABILITY_NAMED_IAM --parameter-overrides AlertsTopicArn=$TOPIC HostedZoneId=$ZONE --tags project=chartbeat --profile chartbeat-deploy
```

`CHARTBEAT_REQUIRE_ARM64=1` makes the build fail if the arm64 binaries for sharp and resvg aren't there, so an x64 build can't reach Lambda by mistake. Leave out `HostedZoneId=$ZONE` if the DNS isn't in Route 53; then copy the certificate's validation records from Certificate Manager into your DNS host while the deploy waits, and afterwards point api, ws, mcp and screen at the `*DnsTarget` outputs.

Optional parameters: `DomainName` (default chartbeat.io), `PairNumberMaxTries` (default 3), `ScreenTokenMaxAgeDays` (default 0, never expire), `ScreenWebAclArn` (step 13).

**Differs from the doc:** then publish the screen page (the doc has no command for it):

```bash
npm run build:web -- --account $ACCT --region us-east-1 --domain chartbeat.io
DIST=$(aws cloudformation describe-stacks --stack-name chartbeat-app --query "Stacks[0].Outputs[?OutputKey=='ScreenDistributionId'].OutputValue" --output text --profile chartbeat-deploy)
aws s3 sync dist-web/ s3://chartbeat-web-$ACCT/ --delete --profile chartbeat-deploy
aws cloudfront create-invalidation --distribution-id $DIST --paths '/*' --profile chartbeat-deploy
```

Checks, as in the doc:

```bash
aws cloudformation describe-stacks --stack-name chartbeat-app --query 'Stacks[0].StackStatus' --profile chartbeat-deploy
aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=chartbeat --query 'ResourceTagMappingList[].ResourceARN'
aws iam list-roles --path-prefix /chartbeat-app/ --query 'Roles[].[RoleName,PermissionsBoundary.PermissionsBoundaryArn]' --output text
curl -s -o /dev/null -w '%{http_code}\n' https://api.chartbeat.io/v1/dashboard
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://mcp.chartbeat.io/mcp
```

Expect CREATE_COMPLETE, every resource tagged, all five roles showing the boundary, and 401 from both curl lines. The doc's `.well-known/oauth-protected-resource` check doesn't apply: OAuth isn't built (see Gaps).

### Step 13: Budget action and the CloudFront cost cap

```bash
aws budgets create-budget-action --account-id $ACCT --budget-name chartbeat-monthly --notification-type ACTUAL --action-type APPLY_IAM_POLICY --action-threshold ActionThresholdValue=150,ActionThresholdType=PERCENTAGE --definition file://action-definition.json --execution-role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-budget-action --approval-model AUTOMATIC --subscribers SubscriptionType=EMAIL,Address=$EMAIL
WEBACL=$(aws wafv2 create-web-acl --name chartbeat-screen --scope CLOUDFRONT --region us-east-1 --default-action Allow={} --rules file://waf-rules.json --visibility-config SampledRequestsEnabled=true,CloudWatchMetricsEnabled=true,MetricName=chartbeat-screen --tags Key=project,Value=chartbeat --query Summary.ARN --output text)
DIST=$(aws cloudfront list-distributions --query "DistributionList.Items[?Aliases.Items[0]=='screen.chartbeat.io'].ARN" --output text)
aws pricing-plan-manager create-subscription --plan-family CloudFront --plan-tier FREE --resource-arns $DIST $WEBACL --region us-east-1
```

Then deploy again (the `sam deploy` line from step 12) with `ScreenWebAclArn=$WEBACL` added to `--parameter-overrides`, so the template keeps the web ACL on the distribution.

### Step 14: Cost anomaly alerts

Console: Billing and Cost Management, Cost Anomaly Detection, Create monitor on the cost allocation tag project = chartbeat, daily summary, 5 dollar threshold, your email.

### Step 15: Connect Claude to the MCP server

- **claude.ai:** Customize, Connectors, Add custom connector, server URL `https://mcp.chartbeat.io/mcp`, sign-in method API key with Claude's key sent as `Authorization: Bearer` (or No sign-in plus an `Authorization: Bearer KEY` header).
- **Claude Code:**

```bash
claude mcp add --transport http chartbeat https://mcp.chartbeat.io/mcp --header "Authorization: Bearer $CHARTBEAT_KEY"
claude mcp list
```

The server has the ten tools from the doc: push_alert, dismiss_alert, set_dashboard_item, list_dashboard_items, remove_dashboard_item, list_screens, list_rooms, move_screen, pair_screen, unpair_screen. The local stdio fallback server is not built (the doc says to build it only if needed).

### Step 16: Install the chartbeat command

**Differs from the doc:** the script is `chartbeat-cli/chartbeat.py`, so the install line names it:

```bash
install -m 755 chartbeat-cli/chartbeat.py ~/.local/bin/chartbeat
mkdir -p ~/.config/chartbeat
printf '[chartbeat]\nkey = PASTE_KEY_HERE\nurl = https://api.chartbeat.io/v1\n' > ~/.config/chartbeat/config.ini
chmod 600 ~/.config/chartbeat/config.ini
```

Or `pipx install ./chartbeat-cli`. On Windows, `py -m pipx install .\chartbeat-cli` and the same config.ini in `%APPDATA%\chartbeat\`. The command refuses a config file that others can read. `CHARTBEAT_KEY` and `CHARTBEAT_URL` override the file. Exit codes: 0 fine, 2 usage, 3 bad key or unsafe config, 4 not found, 5 content refused, 6 rate limited, 7 server or network error, 8 conflict or locked.

Check: `chartbeat screens` exits with 0.

### Step 17: Test the guardrails and the app

Run the doc's twelve tests and the approval lockout test exactly as written there (guardtest.yaml, spend stop, throttle, budget, command, Markdown, MCP, pairing, wrong numbers and timeout, keys versus screen tokens, lockout). The command-line flags they use all exist in `chartbeat.py`.

## Undo it all

The doc's Undo list, plus these two lines before the `chartbeat-deployer` role is deleted:

```bash
aws iam detach-role-policy --role-name chartbeat-deployer --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer-webfiles
aws iam delete-policy --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer-webfiles
```

## Gaps in the doc and the choice made

Each picks the simplest option.

1. **Web page upload:** the doc never uploads the screen page. Added `npm run build:web`, the sync and invalidation in step 12, and the small `chartbeat-deployer-webfiles` policy.
2. **Region:** one certificate serves CloudFront and the three APIs, so the template only deploys in us-east-1.
3. **Boundary ARN** is built into the template from the account ID, not a parameter, so a deploy can't point it elsewhere.
4. **CSP:** set in a meta tag in the page, since the Free CloudFront plan was the doc's choice and a response-headers policy was left out.
5. **MCP** is a small stateless JSON-RPC handler (no SDK). It checks the key itself; GET answers 405. OAuth is not built, so the `.well-known` check in step 12 doesn't apply.
6. **Screen tokens** look like `name.secret`, so the authorizer can find the screen's hash in one read.
7. **IPv6:** api, ws and mcp get A records only (their API Gateway domains are IPv4 here); screen gets A and AAAA.
8. **Uncollected approvals** are cleaned up lazily on the next pairing call, with the email the doc asks for.
9. **A wrong pairing number** answers 409; the third ends the pairing. Unknown codes count toward the 10-minute lockout (five, then 423).
10. **Markdown limit** is 20 KB per push or item.
11. **WebSocket ping** gets no reply; it only keeps the connection open.
12. **The alert frame** is drawn by the page, not baked into the PNG.
13. **Lambda throttle and error alarms** are one alarm each, summing all five functions.

## What's tested and what isn't

Tested here: typecheck; 51 server tests (pairing, pushes and priorities, dashboard, rooms, WebSocket tickets and caps, MCP protocol and tools, authorizer routing, handler wiring, the real renderer at 1080p and 4K in both themes); 12 tests of the command against the mock server; the bundles load and answer (MCP 405 and 401, render returns a PNG); an arm64 build copies the arm64 sharp and resvg binaries; `cfn-lint` passes on the template.

Only checkable after deploy: that the exec role's policies really allow every resource in the template, certificate validation and DNS, CloudFront and the web page in a real browser and on the TV and Pi, SNS emails, alarms, the budget and spend stop, throttling, and the MCP connector in claude.ai.
