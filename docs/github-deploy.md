# Deploy on merge with GitHub Actions (draft)

**Draft, and optional.** This sets up `.github/workflows/deploy.yml`, which deploys chartbeat whenever a change reaches `main`, with no AWS key stored in GitHub. Until you do the setup below, the workflow can't sign in to AWS and every run fails at that step, harmlessly. Deploying by hand (step 12 of the [install guide](install.md)) keeps working either way.

## How it works

The workflow has two jobs:

1. **build** runs on an arm64 runner with no AWS credentials. In a throwaway node:22 container it installs, typechecks, runs the tests, builds the functions and the screen page, and passes the result on.
2. **deploy** waits in a GitHub environment called `chartbeat-deploy`, which by default needs your approval and only accepts `main`. Once approved, it asks GitHub for a short-lived OIDC token, signs in to AWS as `chartbeat-github`, assumes `chartbeat-deployer`, and runs the same `sam deploy` and screen-page commands as step 12.

The sign-in chain is the one you already have, with GitHub in the launcher's place:

- **`chartbeat-github`** (new) can be assumed only with a token from your repository's `chartbeat-deploy` environment, and its only permission is to assume `chartbeat-deployer`. It's the launcher policy, reused.
- **`chartbeat-deployer`** (unchanged permissions) now trusts both the launcher and `chartbeat-github`.
- **`chartbeat-cfn-exec`** (unchanged) does the actual changes, limited to chartbeat's own resources and to roles that carry the boundary.

So a run can upload build files, update the `chartbeat-*` stack through the exec role, and publish the screen page. It can't change its own role or trust (both sit under `/chartbeat-admin/`, which the exec role is denied), the boundary, the budget, the spend stop, the alert rules or the key hashes. Each session lasts at most an hour. Every deploy still sends the code-change email, and the spend stop still applies.

## Setup

Run these as admin, with `ACCT` and `LAUNCHER` set as in step 1 of the install.

### 1. Fill in the two new policy files

From this repository's folder:

```bash
export GITHUB_REPO=your-user/your-repo   # the repository that holds the workflow
cp policies/chartbeat-github-trust.json policies/chartbeat-deployer-trust-github.json ~/chartbeat-iam/ && cd ~/chartbeat-iam
sed -i "s|<ACCOUNT_ID>|$ACCT|g; s|<LAUNCHER_ARN>|$LAUNCHER|g; s|<GITHUB_REPO>|$GITHUB_REPO|g" chartbeat-github-trust.json chartbeat-deployer-trust-github.json
grep -l '<' chartbeat-github-trust.json chartbeat-deployer-trust-github.json
for f in chartbeat-github-trust.json chartbeat-deployer-trust-github.json; do echo $f; aws accessanalyzer validate-policy --policy-type RESOURCE_POLICY --validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument --policy-document file://$f --query 'findings[].[findingType,issueCode]' --output text; done
```

The repository name is case-sensitive and must match GitHub's exactly. Check: grep prints nothing, and no ERROR or SECURITY_WARNING lines appear.

### 2. Add GitHub as an identity provider

```bash
aws iam list-open-id-connect-providers
aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com --tags Key=project,Value=chartbeat
```

Skip the second line if the first already lists `token.actions.githubusercontent.com`; one provider per account serves every repository.

### 3. Create the GitHub role and let it assume the deployer

```bash
aws iam create-role --role-name chartbeat-github --path /chartbeat-admin/ --assume-role-policy-document file://chartbeat-github-trust.json --max-session-duration 3600 --tags Key=project,Value=chartbeat
aws iam put-role-policy --role-name chartbeat-github --policy-name assume-deployer-only --policy-document file://chartbeat-launcher-policy.json
sleep 10
aws iam update-assume-role-policy --role-name chartbeat-deployer --policy-document file://chartbeat-deployer-trust-github.json
```

The wait lets the new role exist before the deployer's trust names it. You'll get IAM change emails for these; that's step 10's alert working.

### 4. Create the environment in GitHub

In the repository: Settings, Environments, New environment, named exactly `chartbeat-deploy`.

- **Required reviewers:** add yourself. This is the approval step: each deploy waits until you approve it in the Actions tab. Leave it on unless you've decided otherwise.
- **Deployment branches and tags:** Selected branches and tags, add `main`. The AWS trust accepts any run in this environment, so this rule is what keeps other branches out.

### 5. Add the settings as variables

Settings, Secrets and variables, Actions, Variables, New repository variable. None of these is a secret, but use variables rather than putting them in the code:

| Variable | Value |
| --- | --- |
| `AWS_ACCOUNT_ID` | your 12-digit account ID |
| `CHARTBEAT_DOMAIN` | your domain, e.g. `example.com` |
| `CHARTBEAT_HOSTED_ZONE_ID` | your hosted zone ID; leave unset if DNS isn't in Route 53 |
| `CHARTBEAT_ALERTS_TOPIC_ARN` | the TOPIC ARN from step 10 |
| `CHARTBEAT_SCREEN_WEB_ACL_ARN` | the WEBACL ARN from step 13, once you have it |

### 6. Try it

Actions, deploy, Run workflow, on `main`. Approve the deploy job when it asks. Expect both jobs to pass and a code-change email. After that, every merge to `main` deploys the same way.

## Turning it off

Any one of these stops it: disable the workflow in the Actions tab, delete the `chartbeat-deploy` environment, or remove AWS's side:

```bash
aws iam update-assume-role-policy --role-name chartbeat-deployer --policy-document file://chartbeat-deployer-trust.json
aws iam delete-role-policy --role-name chartbeat-github --policy-name assume-deployer-only
aws iam delete-role --role-name chartbeat-github
```

Delete the identity provider too if nothing else uses it: `aws iam delete-open-id-connect-provider --open-id-connect-provider-arn arn:aws:iam::$ACCT:oidc-provider/token.actions.githubusercontent.com`.

## Things to know

- Anyone who can merge to `main` can change the workflow itself. The required reviewer and the branch rule are what stand between a merge and your AWS account, so keep `main` protected.
- Pull requests, forks and other branches never get a session: the workflow runs on pushes to `main` or by hand, the environment accepts only `main`, and AWS accepts only tokens from that environment in your repository.
- Each third-party action is pinned to a commit hash. When you update one, check the new hash against the action's release.
- A failed first deploy still needs the cleanup in step 12 by hand.
