# Ongoing maintenance

**Under consideration. Nothing on this page is built yet.** Today every deploy is run by hand from the one machine that holds the launcher key (step 12 of the [install guide](install.md)). This page describes the approach being considered for letting new versions deploy without the owner running anything, and the questions still open. No workflow file or extra IAM role is in this repo, and none of the steps below are part of the install.

## The idea

When a change merges to `main`, a GitHub Actions workflow builds it and deploys it to your AWS account. It signs in to AWS with GitHub's OpenID Connect (OIDC) tokens, so no AWS key is stored in GitHub. It gets a short session in a deploy role that can only touch the chartbeat stack, and every resource it creates still sits inside the existing permissions boundary.

The result: the owner (or their agent) opens a pull request, someone merges it, and the deploy happens by itself, with the same limits and the same alert emails as a deploy by hand.

## How it would fit the existing deploy chain

Today a deploy goes through three identities:

1. **`chartbeat-launcher`:** a user whose key lives on the deploy machine. It can do one thing: assume the deployer.
2. **`chartbeat-deployer`:** can upload build files, start CloudFormation only as the exec role, and publish the screen page.
3. **`chartbeat-cfn-exec`:** the role CloudFormation uses. It can create only chartbeat-named or tagged resources, and only roles that carry the `chartbeat-boundary` permissions boundary.

The workflow would replace step 1 only. GitHub's OIDC token would take the launcher's place as the identity that may assume the deployer. Steps 2 and 3 stay exactly as they are. In practice that means:

- An IAM OIDC identity provider for `token.actions.githubusercontent.com` in your account (one per account, shared by any repo that uses it).
- A second statement in the deployer's trust policy that accepts `sts:AssumeRoleWithWebIdentity` from that provider, but only when the token's audience is `sts.amazonaws.com` and its subject names your repository and the `main` branch (or a protected GitHub environment). A token from any other repo, branch, fork or pull request is refused.
- Or, instead of widening the deployer's trust, a separate role with the same permissions as the deployer and only the GitHub trust. That keeps the two ways in apart, so either can be removed without touching the other.

The launcher key could then be kept as a fallback for deploys by hand, or deleted once the workflow has proven itself.

## What the deploy role could and couldn't do

It could:

- Upload the built functions to the `chartbeat-artifacts-ACCOUNT` bucket.
- Create, update or delete stacks named `chartbeat-*`, and only by passing the exec role to CloudFormation.
- Publish the screen page to `chartbeat-web-ACCOUNT` and clear the CloudFront cache of chartbeat-tagged distributions.

It couldn't:

- Create, change or delete anything outside chartbeat's own resources, because the exec role it must use is limited that way.
- Give a function more power than the boundary allows, because the exec role can create roles only with the boundary attached.
- Change its own policies or trust, the boundary, the exec role, the budget, the spend stop or the alert rules. Those stay admin-only.
- Read or change the key hashes in Parameter Store.
- Keep access: each session lasts at most an hour and can't be renewed without a fresh token from a run on `main`.

And the existing guardrails still apply: every deploy sends a code-change email, the budget's spend stop also denies the exec role, and CloudTrail records every call the role makes.

## How the workflow would run

- Build in the arm64 container as step 12 does (an arm64 runner, or emulation on an x64 one), in a job that gets **no** AWS credentials, so a bad npm package can't reach them.
- Deploy in a second job that receives only the build output, requests the OIDC token, assumes the role and runs the same `sam deploy` and screen-page lines as step 12.
- Keep the deploy settings (account ID, domain, hosted zone, web ACL) as repository variables. None of them is a secret, but they needn't be in the code.
- Pin each third-party action to a full commit hash, so a changed action can't run with deploy rights.
- Stop and email on failure; a failed first deploy still needs the cleanup in step 12 by hand.

## Open questions

- **Who merges?** Only the owner, or can the owner's agent merge its own pull requests? If an agent can both open and merge, a change reaches the account with no person reading it first.
- **Does a human approval gate stay?** A GitHub environment with a required reviewer would hold each deploy until the owner approves it, even after a merge. That keeps a person in the loop at the cost of a tap per deploy.
- **One role or two?** Widen the deployer's trust, or add a separate role for GitHub?
- **What about the launcher key?** Keep it as a fallback for deploys by hand, or delete it once the workflow works?
- **Branch protection:** should `main` require a pull request and passing tests before merge, so the workflow only ever deploys reviewed, tested code?
- **Forks:** the repo is public. The trust condition must name the repo and branch exactly, so a fork's workflow can never get a session.
