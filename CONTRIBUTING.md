# Contributing to Vega

Thanks for considering a contribution. Contributions are accepted under the
project's MIT license: by opening a pull request you agree that your changes
are published under the [MIT license](LICENSE) of this repository.

## Requirements

- Node.js >= 22.16.0 (the workspace `engines` field enforces it)
- A clone of this repository; npm works from the repository root

## Build, test, verify

From the repository root:

```bash
npm ci                          # clean install of all three workspaces
npm run build                   # build the workspaces in dependency order
npm test                        # run every workspace suite, including the hygiene gate
npm run demo -w dsh-vega        # replay the practice scene of the activity panel (fictional data, no account)
npm pack --dry-run -w dsh-vega  # show what the host plugin package would ship
```

Before anything touches a real account, run the isolated drill once:
`node packages/dsh-vega/scripts/isolated-drill.mjs` (the package must be
built first). It proves the closed loop — connector event, pipeline, router,
`[VEGA INBOUND]` frame — on a fresh home with a fake CLI and a fake model,
fictional data only. See the [isolated drill guide](packages/dsh-vega/docs/ISOLATED.md)
and the [harness guide](docs/HARNESS_GUIDE.md).

## Red lines

The suite includes a compliance gate, and the `@vega/core` tests run it
first: [packages/core/test/repo-hygiene.test.ts](packages/core/test/repo-hygiene.test.ts)
audits every file git knows. A change that breaks one of these rules fails
the build:

1. **Layering.** The kernel `@vega/core` depends on nothing but Node
   built-ins — no npm dependency, no host SDK — and its modules carry no
   channel vocabulary: a channel is named by its id at the host, never in
   kernel code. The connectors in `@vega/connectors` import no harness
   package. Everything a host offers enters the kernel as plain JSON over
   `HarnessPorts` (see the [harness guide](docs/HARNESS_GUIDE.md)).
2. **Language.** Comments, strings and prompts under `packages/*/src` are
   English. Text that comes from or goes to a channel (a message body, a
   display name) and the text of the host interface are registered
   exceptions, with a per-file maximum in the gate.
3. **No private or hardcoded material.** No internal host names or
   addresses, no credentials, no concrete MCP server tool names in source,
   no hardcoded keyword lists. A design rule the gate helps to keep: a
   configuration file or an incoming message can never name a module or
   tool implementation to load — the set of connectors and tools is fixed
   in code.
4. **Links.** Every local link in every Markdown file resolves.

## Local sanitisation self-check

One part of the gate cannot run with the public repository alone: the scan
for private identifiers. To run it on your machine:

1. Copy `hygiene.roots.example.json` to `hygiene.roots.json` (git-ignored)
   and list your own private names, internal host names and identifiers
   under `roots`; or set the same list in the `VEGA_HYGIENE_ROOTS`
   environment variable (a JSON array, or entries separated by newlines or
   commas).
2. Run `npm test`. The `roots` subtest of the hygiene gate then scans every
   text file for your entries; one hit fails the build.
3. Without a roots file or variable the gate reports the `roots` subtest as
   *skipped*. Skipped is not a pass: the scan simply did not happen.

Never commit `hygiene.roots.json`. It is git-ignored precisely so that
private material stays out of the repository.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/):
`<type>(<scope>): <description>`. Common types are `feat`, `fix`,
`refactor`, `docs`, `style`, `test`, `chore` and `perf`. The whole suite,
hygiene gate included, must stay green on every commit you push.
