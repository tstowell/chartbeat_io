# Install

From an empty AWS account to a working screen, and how to remove it all again.

## Before you start

Three things are easier to sort out before the walkthrough: DNS for your domain in Route 53, the tools on the machine you deploy from, and a short-lived admin sign-in. Skip any part you already have.

### Move your domain's DNS to Route 53 (optional, but simplest)

chartbeat works with DNS anywhere, but with Route 53 the deploy creates and validates the four records itself. The domain can stay registered where it is; only the name servers change.

1. **DNSSEC.** If it's on at your current DNS host, remove the DS record at your registrar, wait about a day, then turn DNSSEC off at the old host. Skipping this can take the domain offline when the name servers change.
2. **Export your records** from the current DNS host (most have an export to a zone file). Note any MX and TXT records if the domain receives mail.
3. **Create the hosted zone:**

```bash
aws route53 create-hosted-zone --name example.com --caller-reference $(date +%s) --query '[HostedZone.Id,DelegationSet.NameServers]'
```

   The zone ID (the part after `/hostedzone/`) is `ZONE` in step 1.
4. **Import the records:** in the Route 53 console, open the zone, Import zone file, and paste the export with its NS and SOA lines removed.
5. **Switch name servers:** at your registrar, replace the name servers with the four `awsdns` ones from step 3.
6. **Check:** `dig NS example.com +short` shows the awsdns servers. That can take hours (up to 48). Then delete the zone at the old host. A hosted zone costs $0.50 a month.

### Set up your workstation (Debian or Ubuntu)

```bash
sudo apt install -y curl unzip git python3 podman podman-docker qemu-user-binfmt
```

`podman-docker` makes the `docker` commands in this guide run on Podman; it prints an "Emulate Docker CLI" line each time, which is harmless (`sudo touch /etc/containers/nodocker` hides it). `qemu-user-binfmt` (or `qemu-user-static`) lets an x86 machine run the arm64 build container. Check it with `docker run --rm --platform linux/arm64 node:22 uname -m`, which should print `aarch64`. Without it, the build in step 12 fails with "Exec format error".

Then install the AWS CLI v2 and the AWS SAM CLI from AWS's official zip files (`awscli-exe-linux-x86_64.zip` and `aws-sam-cli-linux-x86_64.zip`, or the `aarch64`/`arm64` ones on an ARM machine): unzip each and run its `sudo ./install` (for SAM, `sudo ./sam-installation/install` from the folder you unzipped into, per AWS's instructions). Check with `aws --version` and `sam --version`. Set `SAM_CLI_TELEMETRY=0` if you'd rather SAM didn't send usage data. Then `git clone` this repo.

On a Mac, Homebrew has `awscli`, `aws-sam-cli` and `podman` (or use Docker Desktop, which runs arm64 containers already).

### Get a short-lived admin sign-in with IAM Identity Center

The setup steps need admin rights. Rather than an admin access key on disk, use IAM Identity Center, which hands out sessions that expire. All of this is in **US East (N. Virginia)**.

1. **Enable it.** In the console, IAM Identity Center, Enable, and choose the option **with AWS Organizations**. An account-only instance can't give access to AWS accounts. This makes your account the management account of a new organization. Enabling can take several minutes, so this is a good moment to get a coffee. If it seems stuck, check AWS Organizations in another tab, refresh, and confirm you're still in us-east-1.
2. **Add a user.** Users, Add user, with an email invite. Note the **Username** field: that's what you sign in with, not the email address. Accept the invite, set a password and register an MFA device.
   - Passwords must be 8 to 64 characters. If a password manager's generated password is refused, keep it at 64 characters or fewer and leave out `|`, `<`, `>` and similar symbols.
3. **Create a permission set.** Permission sets, Create, Predefined, AdministratorAccess, with the 1-hour session.
4. **Assign it.** Permission sets are assigned from the **AWS accounts** page (under Multi-account permissions), not from the permission set itself: tick your account, Assign users or groups, pick the user, pick AdministratorAccess, Submit. If there's no AWS accounts page, the instance was created as account-only: delete it and enable again with Organizations.
5. **Copy the access portal URL** from the Identity Center dashboard (it ends in `awsapps.com/start`).
6. **Set up the CLI profile:**

```bash
aws configure sso --profile chartbeat-admin
```

   Give a session name (for example `chartbeat`), the portal URL, region `us-east-1` and the default scopes, then pick the account and the AdministratorAccess role, region `us-east-1` and output `json`. On a machine without a browser, add `--use-device-code`.
7. **Sign in and check:**

```bash
aws sso login --profile chartbeat-admin
export AWS_PROFILE=chartbeat-admin
aws sts get-caller-identity
```

   Expect an `AWSReservedSSO_AdministratorAccess` role. Set `AWS_PROFILE` in the terminal you're working in, not in your shell's startup file, so admin isn't your default.

If the portal says "We couldn't verify your credentials":

- Sign in at the access portal URL, not the AWS console sign-in page.
- Use the Identity Center **username**, not your email address.
- Reset the password with **Send an email to the user** (Users, the user, Reset password). The one-time password option may not work.
- Look in your spam folder for mail from `no-reply@signin.aws` and `no-reply@login.awsapps.com`.

## Setup walkthrough

Steps 0 to 17 take you from an AWS account to working screens. Steps 1 to 11, 13 and 14 are run once, signed in as an admin in your account, with the AWS CLI v2. Step 12 runs with the `chartbeat-deploy` profile, by you or your agent. Steps 15 to 17 need no admin rights except the spend-stop test.

Plan on two sittings. The cost allocation tag (step 8) can only be turned on once AWS Billing has seen it on a resource, which takes up to a day or two after step 2, and the budget (step 9), the budget action in step 13 and the anomaly alerts (step 14) all depend on it. On day one, do steps 1 to 7, 10 to 12, the CloudFront part of step 13, and 15 to 17 (skipping the spend-stop and budget tests). Come back for steps 8, 9, the budget action and 14.

Keep admin out of your default AWS profile. Sign in as admin for the setup steps with a short session (IAM Identity Center's `aws sso login`, as in Before you start, or a role that needs MFA) and let it expire.

### Step 0: What you need

- Admin access to the account, the AWS CLI v2, and AWS SAM CLI for step 12 (see Before you start).
- Docker or Podman, for the credential-free build in step 12, able to run arm64 containers.
- An email address for alerts.
- A domain you control. chartbeat uses four names under it: `api.`, `ws.`, `mcp.` and `screen.` (the examples below use `example.com`).
- Whether that domain's DNS is in Route 53, and if so its hosted zone ID (Route 53, Hosted zones). If it isn't, delete the three Dns statements from `chartbeat-cfn-exec-edge.json`.
- The region is **us-east-1**: CloudFront needs its certificate there, and the template uses one certificate for all four names, so it refuses any other region.
- A CloudTrail trail that records management events. Most accounts already have one: `aws cloudtrail describe-trails`. The change alerts in step 10 need it.
- Python 3.8 or newer on each machine that will run the chartbeat command (step 16).

### Step 1: Set variables and fill in the policy files

```bash
export ACCT=$(aws sts get-caller-identity --query Account --output text)
export REGION=us-east-1
export EMAIL=you@example.com
export DOMAIN=example.com
aws sts get-caller-identity --query Arn --output text
export LAUNCHER=arn:aws:iam::$ACCT:user/chartbeat-admin/chartbeat-launcher
export ZONE=Z0123456789ABC
mkdir -p ~/chartbeat-iam && cp policies/*.json ~/chartbeat-iam/ && cd ~/chartbeat-iam
sed -i "s|<ACCOUNT_ID>|$ACCT|g; s|<REGION>|$REGION|g; s|<LAUNCHER_ARN>|$LAUNCHER|g; s|<ZONE_ID>|$ZONE|g; s|<EMAIL>|$EMAIL|g; s|<DOMAIN>|$DOMAIN|g" *.json
grep -l '<' *.json
for f in chartbeat-boundary.json chartbeat-cfn-exec-app.json chartbeat-cfn-exec-edge.json chartbeat-cfn-exec-iam.json chartbeat-deployer-policy.json chartbeat-deployer-webfiles.json chartbeat-launcher-policy.json chartbeat-spend-stop.json chartbeat-budget-action-policy.json; do echo $f; aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document file://$f --query 'findings[].[findingType,issueCode]' --output text; done
```

Use your own email, domain and hosted zone ID in place of the examples. The get-caller-identity line shows who you're signed in as; that's your admin identity, not LAUNCHER. LAUNCHER is the identity the deployer role will trust, the `chartbeat-launcher` user that step 6 creates. If you use IAM Identity Center instead, set LAUNCHER to the role ARN of a permission set that can only assume the deployer (`aws iam get-role --role-name ROLE --query Role.Arn` prints it).

The JSON files are already saved for you in `policies/`. On a Mac, use `sed -i ''`. Check: grep prints only topic-policy.json (filled in at step 10) and chartbeat-github-trust.json (used only by the optional [deploy on merge](github-deploy.md)), and no ERROR or SECURITY_WARNING lines appear. SUGGESTION lines are fine.

### Step 2: Create the artifacts bucket, which also starts the tag

```bash
aws s3api create-bucket --bucket chartbeat-artifacts-$ACCT --region $REGION
aws s3api put-public-access-block --bucket chartbeat-artifacts-$ACCT --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-tagging --bucket chartbeat-artifacts-$ACCT --tagging 'TagSet=[{Key=project,Value=chartbeat}]'
echo hello > hello.txt && aws s3 cp hello.txt s3://chartbeat-artifacts-$ACCT/hello.txt
```

The small file gives the tagged bucket a tiny charge, so the tag key shows up in Billing. Check: `aws s3api get-bucket-tagging --bucket chartbeat-artifacts-$ACCT` shows project = chartbeat.

### Step 3: Check account-wide S3 Block Public Access

```bash
aws s3control get-public-access-block --account-id $ACCT
```

Check: all four settings are true. If they aren't, or you get NoSuchPublicAccessBlockConfiguration, first make sure nothing of yours relies on a public bucket, because this applies to every bucket in the account, then turn it on:

```bash
aws s3control put-public-access-block --account-id $ACCT --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

### Step 4: Create the boundary and spend-stop policies

```bash
aws iam create-policy --policy-name chartbeat-boundary --path /chartbeat-admin/ --policy-document file://chartbeat-boundary.json --tags Key=project,Value=chartbeat
aws iam create-policy --policy-name chartbeat-spend-stop --path /chartbeat-admin/ --policy-document file://chartbeat-spend-stop.json --tags Key=project,Value=chartbeat
```

Check: `aws iam list-policies --scope Local --path-prefix /chartbeat-admin/ --query 'Policies[].Arn'` lists both.

### Step 5: Create the CloudFormation execution role

```bash
aws iam create-role --role-name chartbeat-cfn-exec --path /chartbeat-admin/ --assume-role-policy-document file://chartbeat-cfn-exec-trust.json --tags Key=project,Value=chartbeat
for p in app edge iam; do aws iam create-policy --policy-name chartbeat-cfn-exec-$p --path /chartbeat-admin/ --policy-document file://chartbeat-cfn-exec-$p.json; aws iam attach-role-policy --role-name chartbeat-cfn-exec --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-cfn-exec-$p; done
```

Check with the policy simulator:

```bash
EXEC=arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-cfn-exec
BOUNDARY=arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-boundary
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names iam:CreateRole --resource-arns arn:aws:iam::$ACCT:role/chartbeat-app/test --context-entries ContextKeyName=iam:PermissionsBoundary,ContextKeyValues=$BOUNDARY,ContextKeyType=string --query 'EvaluationResults[].EvalDecision'
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names iam:CreateRole --resource-arns arn:aws:iam::$ACCT:role/chartbeat-app/test --query 'EvaluationResults[].EvalDecision'
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names dynamodb:DeleteTable --resource-arns arn:aws:dynamodb:$REGION:$ACCT:table/something-else --query 'EvaluationResults[].EvalDecision'
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names scheduler:CreateSchedule events:PutRule --query 'EvaluationResults[].EvalDecision'
```

Expect allowed (role with the boundary), then implicitDeny (role without it), implicitDeny (a table that isn't chartbeat's), and implicitDeny twice (no scheduling rights).

Then check the two fences on CloudFront and DNS. Tagging someone else's distribution should be refused, and so should a DNS record outside the four names (skip the two Route 53 lines if your DNS isn't in Route 53):

```bash
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names cloudfront:TagResource --resource-arns arn:aws:cloudfront::$ACCT:distribution/EOTHEREXAMPLE --context-entries ContextKeyName=aws:ResourceTag/project,ContextKeyValues=other,ContextKeyType=string ContextKeyName=aws:RequestTag/project,ContextKeyValues=chartbeat,ContextKeyType=string --query 'EvaluationResults[].EvalDecision'
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names cloudfront:TagResource --resource-arns arn:aws:cloudfront::$ACCT:distribution/EUNTAGGEDEXAMPLE --context-entries ContextKeyName=aws:RequestTag/project,ContextKeyValues=chartbeat,ContextKeyType=string --query 'EvaluationResults[].EvalDecision'
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names route53:ChangeResourceRecordSets --resource-arns arn:aws:route53:::hostedzone/$ZONE --context-entries ContextKeyName=route53:ChangeResourceRecordSetsNormalizedRecordNames,ContextKeyValues=www.$DOMAIN,ContextKeyType=stringList ContextKeyName=route53:ChangeResourceRecordSetsRecordTypes,ContextKeyValues=A,ContextKeyType=stringList --query 'EvaluationResults[].EvalDecision'
aws iam simulate-principal-policy --policy-source-arn $EXEC --action-names route53:ChangeResourceRecordSets --resource-arns arn:aws:route53:::hostedzone/$ZONE --context-entries ContextKeyName=route53:ChangeResourceRecordSetsNormalizedRecordNames,ContextKeyValues=api.$DOMAIN,ContextKeyType=stringList ContextKeyName=route53:ChangeResourceRecordSetsRecordTypes,ContextKeyValues=A,ContextKeyType=stringList --query 'EvaluationResults[].EvalDecision'
```

Expect explicitDeny (a distribution tagged as someone else's), allowed (an untagged one, which is the gap the next step closes), implicitDeny (a DNS name outside the four), then allowed.

Last, give every other CloudFront distribution and certificate in the account a project tag of its own. The tag rule only blocks tagging a distribution or certificate that already carries a different project tag, so an untagged one could otherwise be tagged chartbeat and come within the deploy role's reach. This only adds a label: it changes nothing about how they work, though they'll show under project = other in Cost Explorer.

```bash
for d in $(aws cloudfront list-distributions --query 'DistributionList.Items[].ARN' --output text); do aws cloudfront list-tags-for-resource --resource $d --query "Tags.Items[?Key=='project'].Value" --output text | grep -q . || aws cloudfront tag-resource --resource $d --tags 'Items=[{Key=project,Value=other}]'; done
for c in $(aws acm list-certificates --region us-east-1 --query 'CertificateSummaryList[].CertificateArn' --output text); do aws acm list-tags-for-certificate --region us-east-1 --certificate-arn $c --query "Tags[?Key=='project'].Value" --output text | grep -q . || aws acm add-tags-to-certificate --region us-east-1 --certificate-arn $c --tags Key=project,Value=other; done
```

Check: run the two list commands again and every resource shows a project tag. Tag any distribution or certificate you make later the same way. If one is ever missed, the tag-change alert from step 10 emails you whenever anything adds a tag to a distribution or certificate, so a deploy claiming one doesn't go unseen.

### Step 6: Create the launcher user, the deployer role and a CLI profile

```bash
aws iam create-user --user-name chartbeat-launcher --path /chartbeat-admin/ --tags Key=project,Value=chartbeat
aws iam put-user-policy --user-name chartbeat-launcher --policy-name assume-deployer-only --policy-document file://chartbeat-launcher-policy.json
aws iam wait user-exists --user-name chartbeat-launcher && sleep 10
aws iam create-role --role-name chartbeat-deployer --path /chartbeat-admin/ --assume-role-policy-document file://chartbeat-deployer-trust.json --max-session-duration 3600 --tags Key=project,Value=chartbeat
aws iam create-policy --policy-name chartbeat-deployer --path /chartbeat-admin/ --policy-document file://chartbeat-deployer-policy.json
aws iam attach-role-policy --role-name chartbeat-deployer --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer
aws iam create-policy --policy-name chartbeat-deployer-webfiles --path /chartbeat-admin/ --policy-document file://chartbeat-deployer-webfiles.json
aws iam attach-role-policy --role-name chartbeat-deployer --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer-webfiles
```

The wait matters: the deployer role trusts the launcher user, and IAM refuses that trust ("Invalid principal") if the user is only a second old. If create-role fails that way anyway, run it and the attach lines again. The last two lines give the deployer one small extra policy for publishing the screen page: write files to `chartbeat-web-ACCOUNT` and clear the CloudFront cache of chartbeat-tagged distributions. Nothing else.

Now give the launcher an access key and set up the two profiles. These lines write the key straight into `~/.aws/credentials` without showing it. If you ever run `create-access-key` on its own, it prints the secret: never paste that output anywhere, and if you did, delete that key and make a new one.

```bash
read -r AKID SECRET < <(aws iam create-access-key --user-name chartbeat-launcher --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text)
aws configure set aws_access_key_id "$AKID" --profile chartbeat-launcher
aws configure set aws_secret_access_key "$SECRET" --profile chartbeat-launcher
unset AKID SECRET
aws configure set role_arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-deployer --profile chartbeat-deploy
aws configure set source_profile chartbeat-launcher --profile chartbeat-deploy
aws configure set region us-east-1 --profile chartbeat-deploy
chmod 600 ~/.aws/credentials ~/.aws/config
```

Nothing admin goes in the default profile. The launcher needs no MFA code, so its key on disk is enough to deploy, though it can only assume the deployer. Keep it only on the machine you deploy from. Never put it in the project folder (the build container would see it), on the Pi or a screen, in the repo, or in a cloud environment's settings. If an agent deploys for you, it does so from that same machine.

If you use IAM Identity Center instead of the launcher user, skip the user commands and the access key, set LAUNCHER (step 1) to the permission set's role, and point `source_profile` at that permission set's profile.

Check:

```bash
aws sts get-caller-identity --profile chartbeat-deploy
aws dynamodb list-tables --profile chartbeat-deploy
aws s3 ls --profile chartbeat-launcher
```

The first shows assumed-role/chartbeat-deployer. The second and third fail with AccessDenied, which is what you want: the deploy identity can do nothing but deploy.

### Step 7: Create the budget action's role

```bash
aws iam create-role --role-name chartbeat-budget-action --path /chartbeat-admin/ --assume-role-policy-document file://chartbeat-budget-action-trust.json --tags Key=project,Value=chartbeat
aws iam put-role-policy --role-name chartbeat-budget-action --policy-name attach-spend-stop --policy-document file://chartbeat-budget-action-policy.json
```

Check: `aws iam get-role-policy --role-name chartbeat-budget-action --policy-name attach-spend-stop` prints the policy.

### Step 8: Activate the cost allocation tag

In the console: Billing and Cost Management, Cost allocation tags, User-defined cost allocation tags, select project, Activate. Or with the CLI:

```bash
aws ce list-cost-allocation-tags --tag-keys project --type UserDefined
aws ce update-cost-allocation-tags-status --cost-allocation-tags-status TagKey=project,Status=Active
```

**This step has to wait.** Billing only learns about the tag from a tagged resource with a charge, so until a day or so after step 2 the first command returns `[]` and the second fails with "Tag keys not found: project". That error just means come back later; it isn't a problem with your setup. If this account belongs to an AWS Organization, only the management account can activate it. Check: the list command shows Status Active, which can take up to 24 hours more. Steps 9, 14 and the budget action in step 13 wait for this.

### Step 9: Create the budget and its alerts

After step 8, so the tag filter works. `budget.json` is a $10 monthly cost budget filtered to `user:project$chartbeat`; `notifications.json` emails you at 50%, 80% and 100% of actual spend and at 100% of forecast spend.

```bash
aws budgets create-budget --account-id $ACCT --budget file://budget.json --notifications-with-subscribers file://notifications.json
```

No output means it worked. Check: in the console, Budgets, chartbeat-monthly shows a Tag filter of project: chartbeat (user-defined keys show with the user: prefix).

If the account has no account-wide budget yet, add one for everything, alerts only. chartbeat-monthly only sees tagged costs.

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

`topic-policy.json` keeps the account's own access and lets EventBridge and CloudWatch publish, but only for this account's rules and alarms. The API's pairing alerts come in through the account's own access and the PairingAlerts statement on its role. If the account already has an external access analyzer in this region, the create-analyzer line isn't needed.

Keep `$TOPIC`: step 12 passes it to the template. Check: click the confirmation link in the email; `aws sns list-subscriptions-by-topic --topic-arn $TOPIC` no longer says PendingConfirmation, and `aws events list-rules --name-prefix chartbeat- --region us-east-1` lists five rules.

Test the key alert: run `aws ssm put-parameter --name /chartbeat/keys/alert-test --type String --value x` and then `aws ssm delete-parameter --name /chartbeat/keys/alert-test`, and expect two emails within a few minutes. The event names and patterns in the five pattern files are unchecked against live CloudTrail events, so run this test before relying on them.

### Step 11: Store the API key hashes

Run this in two parts, so the keys are saved before anything clears the screen. First make the two keys and show them:

```bash
OWNER_KEY=$(openssl rand -hex 32); AGENT_KEY=$(openssl rand -hex 32)
echo "Owner: $OWNER_KEY"; echo "Agent: $AGENT_KEY"
```

Save both in your password manager now. AWS only ever stores their hashes, so there's no way to see them again. Then store the hashes and clear the keys from the terminal:

```bash
aws ssm put-parameter --name /chartbeat/keys/owner --type String --value "$(printf %s "$OWNER_KEY" | sha256sum | cut -d' ' -f1)" --tags Key=project,Value=chartbeat
aws ssm put-parameter --name /chartbeat/keys/agent --type String --value "$(printf %s "$AGENT_KEY" | sha256sum | cut -d' ' -f1)" --tags Key=project,Value=chartbeat
unset OWNER_KEY AGENT_KEY; clear
```

On a Mac, use `shasum -a 256` instead of `sha256sum`. The owner key is yours; the agent key is for an AI agent such as Claude. The functions read exactly these two names (`KEY_NAMES` is `owner,agent`). Keys must be 16 to 512 characters; the 64 hex characters above are fine. Check: `aws ssm get-parameters-by-path --path /chartbeat/keys --query 'Parameters[].Name'` lists both.

If a key was lost before you saved it, make a new one the same way and store its hash with `--overwrite` in place of `--tags` (AWS refuses tags on an overwrite). Each overwrite sends a key-change email, which also tests step 10's alert.

### Step 12: Deploy

From this folder:

```bash
docker run --rm --platform linux/arm64 -v "$PWD":/src -w /src node:22 sh -c 'npm ci --ignore-scripts && CHARTBEAT_REQUIRE_ARM64=1 npm run build' && \
sam deploy --template-file template.yaml --stack-name chartbeat-app --region us-east-1 --s3-bucket chartbeat-artifacts-$ACCT --role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-cfn-exec --capabilities CAPABILITY_NAMED_IAM --parameter-overrides AlertsTopicArn=$TOPIC DomainName=$DOMAIN HostedZoneId=$ZONE --tags project=chartbeat --profile chartbeat-deploy
```

The first line builds in a throwaway container that sees only the project folder: no AWS credentials, no home folder. Pin the node image by its digest once you've picked a version, and read the lockfile diff whenever it changes. `npm run build` bundles each function with esbuild into its own folder under `dist/`, which the template's `CodeUri` points at, so `sam deploy` only zips and uploads; there's no `sam build` on your machine. `--platform linux/arm64` picks the arm64 binaries for Lambda, and runs slowly under emulation on an Intel machine. `CHARTBEAT_REQUIRE_ARM64=1` makes the build fail if the arm64 binaries for sharp and resvg aren't there, so an x64 build can't reach Lambda by mistake. The `&&` stops the deploy if the build failed.

The deploy then sits quietly for 8 to 10 minutes while the certificate is validated and CloudFront is set up. That's normal.

If the first deploy fails, the stack ends in ROLLBACK_COMPLETE or ROLLBACK_FAILED, and a stack in either state can't be updated. Read the first CREATE_FAILED reason (`aws cloudformation describe-stack-events --stack-name chartbeat-app --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[LogicalResourceId,ResourceStatusReason]' --output text --profile chartbeat-deploy`), fix it, then delete the stack and deploy again:

```bash
aws cloudformation delete-stack --stack-name chartbeat-app --role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-cfn-exec --profile chartbeat-deploy
aws cloudformation wait stack-delete-complete --stack-name chartbeat-app --profile chartbeat-deploy
```

After a rollback, `aws acm list-certificates --region us-east-1` may show a leftover certificate for your four names; delete it if the stack didn't. CloudFormation requests the certificate before it tags it, which is why the exec role may request certificates for your four names and read any certificate, but delete only tagged ones.

Deploy with SAM as above. With CDK, the default bootstrap gives CloudFormation AdministratorAccess, which would undo the exec role's limits.

Leave out `HostedZoneId=$ZONE` if the DNS isn't in Route 53; then copy the certificate's CNAME validation records from Certificate Manager into your DNS host while the deploy waits, and afterwards point api, ws, mcp and screen at the `*DnsTarget` outputs.

Optional parameters: `PairNumberMaxTries` (default 3), `ScreenTokenMaxAgeDays` (default 0, never expire), `ScreenWebAclArn` (step 13).

Then publish the screen page. The page build has no dependencies, so it runs in the same node:22 image at your machine's own platform, with no emulation; with Node 22 installed you can run `npm run build:web` directly instead.

```bash
docker run --rm -v "$PWD":/src -w /src node:22 npm run build:web -- --account $ACCT --region us-east-1 --domain $DOMAIN && \
DIST=$(aws cloudformation describe-stacks --stack-name chartbeat-app --query "Stacks[0].Outputs[?OutputKey=='ScreenDistributionId'].OutputValue" --output text --profile chartbeat-deploy) && \
aws s3 sync dist-web/ s3://chartbeat-web-$ACCT/ --delete --profile chartbeat-deploy && \
aws cloudfront create-invalidation --distribution-id $DIST --paths '/*' --profile chartbeat-deploy
```

Checks:

```bash
aws cloudformation describe-stacks --stack-name chartbeat-app --query 'Stacks[0].StackStatus' --profile chartbeat-deploy
aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=chartbeat --query 'ResourceTagMappingList[].ResourceARN'
for r in api authorizer mcp render ws; do aws iam get-role --role-name chartbeat-$r-fn --query 'Role.[RoleName,PermissionsBoundary.PermissionsBoundaryArn]' --output text; done
curl -s -o /dev/null -w '%{http_code}\n' https://api.$DOMAIN/v1/dashboard
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://mcp.$DOMAIN/mcp
```

Expect CREATE_COMPLETE, every resource tagged (IAM roles never show in the tagging list; that's normal), all five roles showing the boundary, and 401 from both curl lines.

Every later deploy is the same two commands plus the web page lines. Each one sends a code-change email; a code-change email you didn't cause is the warning sign (see [Running it](overview.md#running-it)).

### Step 13: Budget action and the CloudFront cost cap

This comes after the first deploy because the action names the app roles, which only exist once the stack does, and after step 9, because it attaches to the budget.

```bash
aws budgets create-budget-action --account-id $ACCT --budget-name chartbeat-monthly --notification-type ACTUAL --action-type APPLY_IAM_POLICY --action-threshold ActionThresholdValue=150,ActionThresholdType=PERCENTAGE --definition file://action-definition.json --execution-role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-budget-action --approval-model AUTOMATIC --subscribers SubscriptionType=EMAIL,Address=$EMAIL
```

Check: `aws budgets describe-budget-actions-for-budget --account-id $ACCT --budget-name chartbeat-monthly --query 'Actions[].[ActionId,Status]'` shows STANDBY. Note the action ID for undoing it later.

Then the CloudFront cost cap: a web ACL with one rate rule (block any address over 300 requests in 5 minutes), and the screen distribution and web ACL on CloudFront's Free flat-rate plan, which has no overage charges. This part doesn't need the budget, so it can be done on day one. A distribution must already have its web ACL before it can join the plan, so create the web ACL first:

```bash
WEBACL=$(aws wafv2 create-web-acl --name chartbeat-screen --scope CLOUDFRONT --region us-east-1 --default-action Allow={} --rules file://waf-rules.json --visibility-config SampledRequestsEnabled=true,CloudWatchMetricsEnabled=true,MetricName=chartbeat-screen --tags Key=project,Value=chartbeat --query Summary.ARN --output text)
echo $WEBACL
```

Deploy again (the `sam deploy` line from step 12) with `ScreenWebAclArn=$WEBACL` added to `--parameter-overrides`, and keep it on every later deploy, so the template keeps the web ACL on the distribution. Then subscribe the distribution and the web ACL to the Free plan:

```bash
DIST=$(aws cloudfront list-distributions --query "DistributionList.Items[?Aliases.Items[0]=='screen.$DOMAIN'].ARN" --output text)
aws pricing-plan-manager create-subscription --plan-family CloudFront --plan-tier FREE --resource-arns $DIST $WEBACL --region us-east-1
```

If that says the resources aren't eligible, check that the redeploy finished with the web ACL on the distribution. Other causes: an account still on the AWS Free Tier can't use the plan, and an account can have at most 3 Free plans. The CloudFront console (the distribution's pricing plan) is a fallback; its subscription can take a while to finish.

Check: in the CloudFront console, the distribution shows the Free plan and the chartbeat-screen web ACL. If the Free plan isn't available on your account, keep the web ACL and the alarm without it.

### Step 14: Cost anomaly alerts

This needs the cost allocation tag from step 8 to be active, so it usually waits for your second sitting. In the console: Billing and Cost Management, Cost Anomaly Detection, Create monitor. Choose a custom monitor on a cost allocation tag, project = chartbeat, then an alert subscription: daily summary, threshold 5 dollars total impact, your email. Check: the monitor shows as active.

### Step 15: Connect your agent to the MCP server

These steps are for Claude. Any MCP client that can send an `Authorization: Bearer` header works the same way. Use the agent key from step 11.

- **claude.ai** (the connector then also works in the desktop and phone apps): Customize, Connectors, + Add, Add custom connector. Server URL `https://mcp.example.com/mcp` (your domain), then Continue. The form may show "Sign in now" with "Detected" beside it, because the server answers unauthenticated requests with a 401; ignore that. Under Sign-in method, pick **No sign-in**, then under **Request headers** add a header named `Authorization` whose value is exactly `Bearer <agent key>`: the word Bearer, one space, the key, and nothing else. Custom connectors with request headers are a beta feature: if you don't see the option, check that your Claude plan includes custom connectors, and on a Team or Enterprise plan an organization Owner may need to add the connector for you. These settings can't be edited later; to change them, remove the connector and add it again. Then turn the connector on in a chat.
- **Claude Code**, in a terminal where `CHARTBEAT_KEY` holds the agent key (add `--scope user` to make it available in every project; the default is this project only):

```bash
claude mcp add --transport http chartbeat https://mcp.$DOMAIN/mcp --header "Authorization: Bearer $CHARTBEAT_KEY"
claude mcp list
```

Check: `claude mcp list` shows chartbeat as connected. Without the header, Claude Code would try an OAuth sign-in, which this server doesn't offer. To share it through a project's `.mcp.json` instead, write the header as `"Authorization": "Bearer ${CHARTBEAT_KEY}"` and Claude Code fills in the key from the environment, so it stays out of the file. In claude.ai, asking "list my screens" should use list_screens. The very first call after a quiet spell can fail with "Service Unavailable" while the function starts; ask again. If calls keep failing as unauthorized, the MCP function's log (`/aws/lambda/chartbeat-mcp`) says whether the Authorization header arrived and whether it started with `Bearer`, never the key itself.

The server has the ten tools listed under [Using chartbeat](overview.md#using-chartbeat).

### Step 16: Install the chartbeat command

On each machine (Mac, Linux, Raspberry Pi):

```bash
mkdir -p ~/.local/bin ~/.config/chartbeat
install -m 755 chartbeat-cli/chartbeat.py ~/.local/bin/chartbeat
printf '[chartbeat]\nkey = PASTE_KEY_HERE\nurl = https://api.example.com/v1\n' > ~/.config/chartbeat/config.ini
chmod 600 ~/.config/chartbeat/config.ini
```

Then open the file in an editor (for example `nano ~/.config/chartbeat/config.ini`), paste your key and put your own domain in the url. Pasting it in an editor keeps the key out of your shell history. The command has no default address, so a key is never sent anywhere you didn't set. If `chartbeat` isn't found, `~/.local/bin` isn't on your PATH: add `export PATH="$HOME/.local/bin:$PATH"` to your shell's startup file and open a new terminal. On a Mac or Linux machine, `pipx install ./chartbeat-cli` works too. On Windows, `py -m pip install --user pipx`, then `py -m pipx install .\chartbeat-cli` from the repo folder, and put the same config.ini in `%APPDATA%\chartbeat\`. Use the owner key on your machines and the agent key wherever your agent runs the command, so each can be revoked alone.

Check: `chartbeat screens` lists your screens and exits with 0.

### Step 17: Test the guardrails and the app

1. **Wrong name is refused.** Save as guardtest.yaml:

```yaml
Resources:
  T:
    Type: AWS::DynamoDB::Table
    Properties:
      TableName: not-chartbeat-test
      BillingMode: PAY_PER_REQUEST
      AttributeDefinitions: [{AttributeName: pk, AttributeType: S}]
      KeySchema: [{AttributeName: pk, KeyType: HASH}]
```

```bash
aws cloudformation deploy --template-file guardtest.yaml --stack-name chartbeat-guardtest --role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-cfn-exec --tags project=chartbeat --profile chartbeat-deploy
aws cloudformation describe-stack-events --stack-name chartbeat-guardtest --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].ResourceStatusReason' --profile chartbeat-deploy
aws cloudformation delete-stack --stack-name chartbeat-guardtest --role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-cfn-exec --profile chartbeat-deploy
```

Expect CREATE_FAILED with a not-authorized reason.

2. **A role without the boundary is refused.** Replace guardtest.yaml with the role below and run the same three commands. Expect the same failure.

```yaml
Resources:
  R:
    Type: AWS::IAM::Role
    Properties:
      RoleName: chartbeat-guardtest
      Path: /chartbeat-app/
      AssumeRolePolicyDocument:
        Version: "2012-10-17"
        Statement: [{Effect: Allow, Principal: {Service: lambda.amazonaws.com}, Action: "sts:AssumeRole"}]
```

3. **The deployer can't skip the exec role.** Run the first command again without `--role-arn`. Expect AccessDenied on CreateChangeSet.
4. **The spend stop works and can be lifted.** As admin:

```bash
aws iam attach-role-policy --role-name chartbeat-api-fn --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-spend-stop
```

Wait about 30 seconds, then run `chartbeat alert --text "spend stop test"`: expect an error (exit code 7) and an IAM change email. Then detach it and run the same alert again: expect it on your screens.

```bash
aws iam detach-role-policy --role-name chartbeat-api-fn --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-spend-stop
```

5. **The throttle bites.**

```bash
for i in $(seq 1 40); do curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $CHARTBEAT_KEY" https://api.$DOMAIN/v1/dashboard & done; wait
```

Expect some 429s among the 200s.

6. **The budget sees the app.** A day or two after deploying, Budgets shows chartbeat-monthly above zero. If it stays at zero while the app is in use, the tag filter isn't matching: fix it in the console.
7. **The command-line tool.**

```bash
chartbeat screens
chartbeat push --text "CLI test" --expires 2m; echo $?
chartbeat item set cli-test --text "Hello from the CLI"; chartbeat item list
chartbeat item set no-such-item --title x --must-exist; echo $?
CHARTBEAT_KEY=wrong chartbeat screens; echo $?
chartbeat screen reload
chartbeat item rm cli-test --yes
chartbeat dismiss
chartbeat push --text "First" --seconds 60; sleep 3
chartbeat push --text "Second, waits"; sleep 3
chartbeat push --text "Now" --priority immediate --seconds 20
```

Expect the push on every screen, its id printed, and 0; cli-test in the list and in the rotation; 4 for the unknown name; 3 for the wrong key; every screen reloading. In the last four lines, once dismiss has cleared the screens, expect First to stay up when Second arrives, Now to replace First at once with no frame, and Second to show after Now ends.

8. **Markdown.** Save a sample.md with a heading, a short list, a 3-column table, a code block and a pushed image (`![](img:ID)` using the id that `chartbeat push` printed in test 7; ids look like `p_...`), then:

```bash
chartbeat render sample.md -o sample-dark.png --size 1920x1080 --theme dark
chartbeat render sample.md -o sample-light.png --size 3840x2160 --theme light
chartbeat item set md-test sample.md --title "Markdown test"
```

Expect two clean images you can open locally, and md-test on screens at their own sizes. Then `chartbeat item rm md-test --yes`. `test/fixtures/sample.md` is a ready-made sample without the pushed image.

9. **The MCP server.** In claude.ai with the connector on, ask: "Push an alert saying MCP test, then dismiss it." and "Add a dashboard item called mcp-test with a small Markdown table, then remove it." Expect each to show on screens and go away. Claude asks before remove_dashboard_item, since it's marked destructive.
10. **Pairing.** On a desktop browser, open screen.example.com and note the code and the number. Ask Claude to pair it with that code and number as test-screen. Expect Claude to ask first, then the page to say "Paired as test-screen" with "room main" under it and start rotating, and an email naming the agent key. Run `chartbeat screen identify test-screen` and expect its name and room in large type. Ask Claude to "unpair test-screen"; Claude asks first, and the page goes back to a new code. Reload it, and it still shows a code, not the old rotation.
11. **Wrong numbers and the timeout.** Run `chartbeat pair approve CODE NUMBER --name test-screen` with the page's new code and a wrong number three times. Expect the third to end the pairing, an email saying so, and a new code on the page. Then leave the next code alone for 10 minutes; expect the page to start over with a new code, and no screen in `chartbeat screens`.
12. **Keys and screen tokens stay apart.** Pair test-screen again with `chartbeat pair approve CODE NUMBER --name test-screen`. In that browser's developer tools (Application, Local storage, screen.example.com), copy its token into `SCREEN_TOKEN`, then run the two commands below. Expect 403 from both. Then unpair test-screen, and expect an email for each pairing and each unpairing in this test and the one above.

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $SCREEN_TOKEN" -H 'Content-Type: text/markdown' --data '# should fail' https://api.$DOMAIN/v1/push
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $CHARTBEAT_KEY" https://api.$DOMAIN/v1/screen/state
```

**Last, the approval lockout.** Run `chartbeat pair approve 0000-0000 10 --name lock-test` six times and expect the sixth to be refused as locked, with exit code 8. Approval stays locked for 10 minutes, which is why this test comes last.

## Undo it all

Run as admin, in this order; the two stack commands use the deploy profile, as shown. The first line finds the alerts topic, since a new shell won't have TOPIC from step 10. Deleting the stack needs the exec role, so the roles go last. Before you start, cancel the screen distribution's Free plan in the CloudFront console, since a distribution on a plan may not delete otherwise.

```bash
TOPIC=$(aws sns list-topics --query "Topics[?ends_with(TopicArn, ':chartbeat-alerts')].TopicArn" --output text)
aws budgets describe-budget-actions-for-budget --account-id $ACCT --budget-name chartbeat-monthly --query 'Actions[].ActionId' --output text
aws budgets delete-budget-action --account-id $ACCT --budget-name chartbeat-monthly --action-id ACTION_ID
aws budgets delete-budget --account-id $ACCT --budget-name chartbeat-monthly
for r in chartbeat-api-fn chartbeat-ws-fn chartbeat-authorizer-fn chartbeat-mcp-fn chartbeat-render-fn chartbeat-cfn-exec; do aws iam detach-role-policy --role-name $r --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-spend-stop 2>/dev/null; done
aws s3 rm s3://chartbeat-images-$ACCT --recursive
aws s3 rm s3://chartbeat-web-$ACCT --recursive
aws cloudformation delete-stack --stack-name chartbeat-app --role-arn arn:aws:iam::$ACCT:role/chartbeat-admin/chartbeat-cfn-exec --profile chartbeat-deploy
aws cloudformation wait stack-delete-complete --stack-name chartbeat-app --profile chartbeat-deploy
aws ssm delete-parameters --names /chartbeat/keys/owner /chartbeat/keys/agent
aws s3 rb s3://chartbeat-artifacts-$ACCT --force
for r in iam-changes policy-changes key-changes code-changes tag-changes; do aws events remove-targets --rule chartbeat-$r --ids email --region us-east-1; aws events delete-rule --name chartbeat-$r --region us-east-1; done
aws accessanalyzer delete-analyzer --analyzer-name chartbeat-external --region $REGION
aws sns delete-topic --topic-arn $TOPIC
aws iam delete-role-policy --role-name chartbeat-budget-action --policy-name attach-spend-stop
aws iam delete-role --role-name chartbeat-budget-action
aws iam detach-role-policy --role-name chartbeat-deployer --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer
aws iam detach-role-policy --role-name chartbeat-deployer --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-deployer-webfiles
aws iam delete-role --role-name chartbeat-deployer
for k in $(aws iam list-access-keys --user-name chartbeat-launcher --query 'AccessKeyMetadata[].AccessKeyId' --output text); do aws iam delete-access-key --user-name chartbeat-launcher --access-key-id $k; done
aws iam delete-user-policy --user-name chartbeat-launcher --policy-name assume-deployer-only
aws iam delete-user --user-name chartbeat-launcher
for p in app edge iam; do aws iam detach-role-policy --role-name chartbeat-cfn-exec --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/chartbeat-cfn-exec-$p; done
aws iam delete-role --role-name chartbeat-cfn-exec
for p in chartbeat-cfn-exec-app chartbeat-cfn-exec-edge chartbeat-cfn-exec-iam chartbeat-deployer chartbeat-deployer-webfiles chartbeat-boundary chartbeat-spend-stop; do aws iam delete-policy --policy-arn arn:aws:iam::$ACCT:policy/chartbeat-admin/$p; done
aws ce update-cost-allocation-tags-status --cost-allocation-tags-status TagKey=project,Status=Inactive
```

By hand: delete the chartbeat-screen web ACL in the WAF console (scope CloudFront, us-east-1) once the stack is gone; delete the Cost Anomaly Detection monitor and its subscription; remove the chartbeat connector in claude.ai (Customize, Connectors) and run `claude mcp remove chartbeat`; delete the chartbeat-deploy and chartbeat-launcher profiles in `~/.aws/config` and `~/.aws/credentials`, the chartbeat command and its config.ini on each machine, any cron or Task Scheduler jobs that call it, any DNS records you added outside Route 53, and the two keys in your password manager. The project = other tags from step 5 can stay; they're only labels. If a bucket was kept by the stack, empty and delete it too.

Check that nothing is left:

```bash
aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=chartbeat --query 'ResourceTagMappingList[].ResourceARN'
aws iam list-roles --path-prefix /chartbeat --query 'Roles[].RoleName'
aws iam list-users --path-prefix /chartbeat-admin/ --query 'Users[].UserName'
aws iam list-policies --scope Local --path-prefix /chartbeat-admin/ --query 'Policies[].Arn'
```

All four print an empty list.
