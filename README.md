# chartbeat

Push pictures, Markdown and HTML to the screens around you (a TV, a Raspberry Pi on a spare monitor, a browser window) from a command, from an AI agent over MCP, or from anything that can make an HTTPS call. It runs serverless in your own AWS account, under your own domain, for a few dollars a month or less.

It's built for one owner and their own agent, and it's built to be safe to drop into an AWS account you already use: everything it creates is fenced in, and a runaway bill stops itself. If you'd like to run your own, the [install guide](docs/install.md) takes you from an empty account to a working screen.

## How it works

Senders push to an API in your AWS account, Lambda functions store and render the content, and each screen's browser page gets it over a WebSocket. Pushes can be one-off alerts that take over a screen for a while, or dashboard items that rotate. [docs/overview.md](docs/overview.md) covers the parts, the `chartbeat` command, the agent tools, rooms, pairing, day-to-day running and the known limits. [docs/architecture.md](docs/architecture.md) has the diagrams.

## Security

Everything chartbeat creates is fenced in: app roles carry a permissions boundary, deploys run through a role that can only touch chartbeat's own resources, keys are stored only as hashes, screens can read but never push, and a budget stops the app if spend runs away. [docs/security.md](docs/security.md) lists each protection and what it guards against.

## Install

Setup takes two sittings, because AWS needs a day or so before the cost tag can be used. [docs/install.md](docs/install.md) starts with moving DNS to Route 53, the workstation tools and a short-lived admin sign-in, then walks through steps 0 to 17, and ends with how to remove it all. A draft workflow for deploying on merge to `main`, with no stored AWS keys, is in [docs/github-deploy.md](docs/github-deploy.md).

## Ongoing maintenance

Still under consideration and not built: new versions deploying by themselves when a change merges to `main`, through GitHub Actions and a short-lived AWS sign-in with no stored keys, inside the same limits as a deploy by hand. [docs/maintenance.md](docs/maintenance.md) describes the approach and the open questions.

## Working on it locally

Node 22 and Python 3.8+. `npm ci`, then `npm run typecheck`, `npm test`, `npm run test:cli`, and `npm run mock` for the whole API on localhost. See [docs/overview.md](docs/overview.md#working-on-it-locally).

## License

chartbeat is a personal, not-for-profit project, shared in case others find it useful. The code is released under the [Zero-Clause BSD license](LICENSE) (0BSD): use, copy and change it for any purpose, with no credit required.

The license covers the code only. It grants no rights to use the author's name or the project's name to endorse or promote anything built from it.
