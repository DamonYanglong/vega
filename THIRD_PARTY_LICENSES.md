# Third-Party Licenses

Vega is distributed under the MIT license (see [LICENSE](LICENSE)). This file
records every runtime dependency, peer dependency and development dependency
declared in the workspace manifests (`package.json`,
`packages/core/package.json`, `packages/connectors/package.json`,
`packages/dsh-vega/package.json`) together with the license each one declares.
The license values were read from the `license` field of the installed package
metadata (`node_modules/<name>/package.json`, under the workspace root or the
workspace package that declares it) at the versions resolved by
`package-lock.json`. Only direct dependencies are listed; the installed
versions resolve the declared ranges.

## Runtime dependencies

| Package | Requested | Installed | License | Declared in | Inside the `dsh-vega` tarball? |
| --- | --- | --- | --- | --- | --- |
| [zod](https://www.npmjs.com/package/zod) | 4.6.6 | 4.6.6 | MIT | `@vega/connectors`, `dsh-vega` | No — installed from the npm registry by the host's plugin manager when the bundle is installed |

## Peer dependencies (provided by the host at run time)

All twelve peers of `dsh-vega` are packages of the DSH host platform. They are
not installed with the bundle: the host resolves them to its own copies at run
time. The same packages also appear in `devDependencies` of `dsh-vega` for
local development and test runs.

| Package | Requested | Installed | License |
| --- | --- | --- | --- |
| [@deepseek-ai/cordis](https://www.npmjs.com/package/@deepseek-ai/cordis) | ~4.3.0 | 4.3.0 | MIT |
| [@deepseek-ai/schemastery](https://www.npmjs.com/package/@deepseek-ai/schemastery) | ~3.21.0 | 3.21.0 | MIT |
| [@deepseek-ai/dsh-agent](https://www.npmjs.com/package/@deepseek-ai/dsh-agent) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-api-session-controller](https://www.npmjs.com/package/@deepseek-ai/dsh-api-session-controller) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-credentials](https://www.npmjs.com/package/@deepseek-ai/dsh-credentials) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-llm](https://www.npmjs.com/package/@deepseek-ai/dsh-llm) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-session](https://www.npmjs.com/package/@deepseek-ai/dsh-session) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-storage](https://www.npmjs.com/package/@deepseek-ai/dsh-storage) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-storage-domain](https://www.npmjs.com/package/@deepseek-ai/dsh-storage-domain) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-subprocess](https://www.npmjs.com/package/@deepseek-ai/dsh-subprocess) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-tools](https://www.npmjs.com/package/@deepseek-ai/dsh-tools) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |
| [@deepseek-ai/dsh-typert-protocol](https://www.npmjs.com/package/@deepseek-ai/dsh-typert-protocol) | ^0.4.0-rc.1 | 0.4.0-rc.1 | MIT |

## Development and build dependencies

Never shipped in any published artifact.

| Package | Requested | Installed | License | Declared in |
| --- | --- | --- | --- | --- |
| [typescript](https://www.npmjs.com/package/typescript) | 5.8.3 | 5.8.3 | Apache-2.0 | root, `@vega/core`, `@vega/connectors`, `dsh-vega` |
| [@types/node](https://www.npmjs.com/package/@types/node) | 22.15.30 | 22.15.30 | MIT | root, `@vega/core`, `@vega/connectors`, `dsh-vega` |
| [@deepseek-ai/dsh-api-gateway](https://www.npmjs.com/package/@deepseek-ai/dsh-api-gateway) | 0.4.0-rc.1 | 0.4.0-rc.1 | MIT | `dsh-vega` |
| [@deepseek-ai/dsh-session-data](https://www.npmjs.com/package/@deepseek-ai/dsh-session-data) | 0.4.0-rc.1 | 0.4.0-rc.1 | MIT | `dsh-vega` |
| [@deepseek-ai/dsh-session-store](https://www.npmjs.com/package/@deepseek-ai/dsh-session-store) | 0.4.0-rc.1 | 0.4.0-rc.1 | MIT | `dsh-vega` |
| [@deepseek-ai/dsh-typert-registry](https://www.npmjs.com/package/@deepseek-ai/dsh-typert-registry) | 0.4.0-rc.1 | 0.4.0-rc.1 | MIT | `dsh-vega` |

The peer packages listed above additionally appear in `devDependencies` of
`dsh-vega` at the same versions. `dsh-vega` also declares development-time
`file:` links to the workspace packages `@vega/core` and `@vega/connectors`;
both are part of this repository and carry the same MIT license
([packages/core/LICENSE](packages/core/LICENSE),
[packages/connectors/LICENSE](packages/connectors/LICENSE)).

## What the `dsh-vega` tarball contains

The `files` list of `packages/dsh-vega/package.json` ships the package's own
compiled output (`dist/src`), the bundled client entry (`dist/client.js`), the
configuration patch template (`dist/cordis.patch.yml`), locale files,
documentation and the icon, plus `package.json` and a top-level `LICENSE`
(npm always packs a file named `LICENSE`, independently of the `files` list).
At build time `packages/dsh-vega/scripts/bundle-core.mjs` copies the compiled
JavaScript of the workspace packages `@vega/core` and `@vega/connectors` into
`dist/core` and `dist/connectors` and rewrites the `@vega/*` import specifiers
to relative paths, so the first-party code (MIT, this repository) is
self-contained. No third-party npm package is vendored into the tarball: the
bundled code imports `zod` and the `@deepseek-ai/*` modules from outside the
package, and the bundled client resolves every module it uses — including
`react` — through the module loader that the host's web view provides at run
time.

To summarize where each dependency ends up:

- `zod` — fetched from the npm registry by the host's plugin manager at bundle
  install time; not part of the tarball.
- The twelve `@deepseek-ai/*` peers — provided by the host at run time; not
  part of the tarball.
- The `react` module used by the bundled client — served by the host's web
  view runtime through its module loader; not declared in any manifest and not
  part of the tarball.
- `typescript`, `@types/node` and the development-only `@deepseek-ai/*`
  packages — build and test tooling; not part of the tarball.
- The compiled code of `@vega/core` and `@vega/connectors` — first-party
  workspace code embedded into the tarball under `dist/core` and
  `dist/connectors`.

## Conclusion

Every direct dependency read from the installed metadata declares a permissive
license: MIT everywhere except `typescript` (Apache-2.0), which is a build-time
tool that is not distributed with any artifact. MIT and Apache-2.0 are both
permissive licenses; their obligations (retaining copyright and license
notices) are satisfied by keeping each dependency's own license file, and
neither conflicts with distributing Vega under the MIT license. No copyleft
dependency is declared in any of the four manifests.
