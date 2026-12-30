# Pi Coding Agent Configuration
[![codecov](https://codecov.io/gh/ibara1454/pi-coding-agent-config/graph/badge.svg?token=HPIISHJ6TG)](https://codecov.io/gh/ibara1454/pi-coding-agent-config)

This repository contains personal configuration and customized Pi packages for
[pi-coding-agent](https://github.com/earendil-works/pi).

## Repository layout

- `apps/` contains **Pi packages only**. Each package keeps metadata at
  its root, a thin `src/index.ts` factory and domain-owned implementation with
  colocated tests under `src/`, shared test fixtures under each domain's `test/`,
  and static resources under `assets/` when needed.
- `libs/` contains shared libraries and development tooling.
- `config/pi/` contains Pi configuration and local runtime state. It is not an
  application or a Bun workspace package.

## Terminology

The [shared glossary](GLOSSARY.md) defines **package** and **extension**.
Each `apps/<name>/` directory is a package; its `src/index.ts` is an extension
declared by the package's `pi.extensions` manifest.

Pi's upstream `--extension` / `-e` flag and `extensions` settings key accept
package directories as well as extension files. These literal names do not make
the two terms synonyms; see [Pi's package documentation](https://docs.pi.dev/latest/packages#create-a-package).

## Installation

### Install a compatible Pi version

The packages' Pi peer dependencies declare `^1.5.0`:
**`>=1.5.0 <2.0.0`**, excluding prereleases. Install **Pi `1.5.2`** to match
`pi-coding-agent`, `pi-ai`, and `pi-tui` in [`bun.lock`](bun.lock).
The range declares compatibility; it does not guarantee every 1.x release was tested.
Versions outside it are unsupported. Avoid `@latest` and independent Pi upgrades;
recheck the pin when updating this repository.

Install [Bun](https://bun.com/docs/installation) **1.4.4**, matching the root
`packageManager`, for either option.

#### Option 1: Bun-only Pi

No Node.js or npm installation is required:

```sh
export PATH="$(bun pm bin -g):$PATH"
bun install -g --ignore-scripts @earendil-works/pi-coding-agent@1.5.2
bun run --bun pi --version
```

Use `bun run --bun pi` to override Pi's Node shebang.

#### Option 2: Node-based Pi

Install [Node.js](https://nodejs.org/en/download) **22.19.0+**, including npm:

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.5.2
pi --version
```

For either option, the version check must print `1.5.2`. An existing npm
installation reporting this version needs no reinstall.

The CLI examples below use `pi`; replace it with `bun run --bun pi` for the
Bun-only option. Both options use the same repository setup.

On first launch, run `/login` to connect a provider, or configure its API key;
see [Pi's getting-started guide](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/README.md#getting-started).

### Use the entire repository

Before installing dependencies, follow the OpenShell
[prerequisites](apps/openshell-sandbox/README.md#installation-and-prerequisites);
complete its [project-policy setup](apps/openshell-sandbox/README.md#configuration)
before normal model use.

1. Copy or clone the entire repository to local storage and open its root
   directory. Keep `apps/` and `config/pi/` in their existing relative locations.
2. Install the repository's locked dependencies, **even if Pi is already installed
   through npm**. Bun installs the direct and transitive versions from `bun.lock`:

   ```sh
   bun install --frozen-lockfile
   ```

3. Point Pi at the canonical configuration directory:

   ```sh
   export PI_CODING_AGENT_DIR="$(realpath config/pi)"
   ```

4. Start Pi:

   ```sh
   pi
   ```

**`PI_CODING_AGENT_DIR` must name the directory containing `settings.json`, not
the JSON file itself.** The export above selects `config/pi/settings.json` and
makes its `../../apps` discovery path resolve to this repository's `apps/`.

The export lasts for the current shell and its child processes. To make it
persistent, add an equivalent export with the canonical absolute directory to
your own shell startup configuration. No shell files are modified by this
repository.

An existing `~/.pi/agent` symlink may point to `config/pi/`, but pass its resolved
target to Pi rather than the symlink's spelling:

```sh
export PI_CODING_AGENT_DIR="$(realpath "$HOME/.pi/agent")"
```

Using an unresolved symlink as the configuration directory can break relative
discovery paths and dependency lookup. This setup needs neither an `extensions`
symlink nor a `node_modules` symlink inside `config/pi/`.

### Copy packages into your own Pi configuration

Use this option to keep an existing Pi configuration independent of this
repository.

For apps with `workspace:*` development dependencies, install workspace
dependencies and run `bun run build` in the app directory. In step 1, copy the
**contents** of `dist/` in place of the source files. Loading apps directly
from the repository needs no build.

1. Copy each desired **complete package directory** from `apps/` into your Pi
   configuration's `extensions/` directory. For example, copy `apps/omp-status-line/` to
   `~/.pi/agent/extensions/omp-status-line/`. If `PI_CODING_AGENT_DIR` is already set, use
   its `extensions/` directory instead. Include `package.json`, the entrypoint,
   supporting source files, and assets; omit generated `node_modules/` directories.
   For OpenShell, follow the linked prerequisites.
2. Open each copied package directory and install its runtime dependencies there:

   ```sh
   bun install --production --omit=peer
   ```

   Pi provides the peer dependencies. Installing local copies can create separate
   instances of host modules.

3. Restart Pi or run `/reload`. Pi automatically discovers these package
   directories; do not copy this repository's settings or its `../../apps` entry
   into your independent configuration.

Copying only `src/index.ts` is insufficient for packages with supporting modules.

For a one-off run from the repository root after installing workspace dependencies:

```sh
pi -e "$(realpath apps/omp-welcome/src/index.ts)"
```

Direct file references must use `apps/<package>/src/index.ts`; root `index.ts`
entrypoints are no longer provided. The tracked
`../../apps` setting needs no change because Pi discovers each package through
its `pi.extensions` manifest.

See Pi's [extension documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
for other loading options.

Manage enabled resources with `pi config` (`pi config --local` for project
overrides), then run `/reload` in an existing Pi session.

## Key packages

This table highlights the Pi packages in `apps/`.

| Package | Purpose | Scoped guidance and test status |
| --- | --- | --- |
| [`provider-base-url-overrides`](apps/provider-base-url-overrides/README.md) | Routes effective Pi provider model base URLs with `PROVIDER_BASE_URL`. | `bun test apps/provider-base-url-overrides` |
| [`omp-status-line`](apps/omp-status-line/README.md) | Renders Pi's status line and editor chrome. | `bun test apps/omp-status-line` |
| [`omp-welcome`](apps/omp-welcome/README.md) | Renders Pi's startup welcome UI. | `bun test apps/omp-welcome` |
| [`openshell-sandbox`](apps/openshell-sandbox/README.md) | OpenShell-backed model Bash; user `!`/`!!` remains host-side. | [Platform verification limits](apps/openshell-sandbox/README.md#installation-and-prerequisites) |
| [`omp-lsp`](apps/omp-lsp/README.md) | Adds semantic navigation, refactoring, diagnostics, and optional formatting through installed language servers. | `bun test apps/omp-lsp` |

## Preparing npm packages

Run `bun run build` at the repository root for all apps or in one app directory.
Each bundle uses the same `src/index.ts` entry as the source package. Source
installations need no build.

Keep the app's `--external` flags in sync with its `dependencies` and
`peerDependencies`, including packages used by shared code. Declare private
libraries as `workspace:*` development dependencies and let Bun bundle them.

To prepare a tarball, run this from the app directory after building.
It removes development fields and the private flag from the copy in `dist/`.

```sh
cd dist && bun pm pkg delete private scripts devDependencies && bun pm pack
```

## Validation

Run all lint and type-check tasks through Turborepo:

```bash
bun run check
```

Check formatting, import organization, and the [base lint policy](libs/biome-configs/configs/base.jsonc)
([rule policy and explanations](docs/lint-policy.md)):

```bash
bun run lint
```

See [the custom Biome rules guide](libs/biome-configs/README.md) for rule
behavior, implementation, and testing guidance.

Apply safe Biome fixes:

```bash
bun run lint:fix
```

Run strict type checking for every workspace:

```bash
bun run typecheck
```

Run all workspace tests with coverage through Turborepo:

```bash
bun run test
```

Use `bun test` for all Bun suites in one process, or `bun test apps/...` for one package.

## Testing

A direct `bun test` run executes all Bun unit and integration suites together.
`bun run test` additionally enforces workspace-specific per-file coverage floors
in separate workspace processes.

Every tested workspace preloads the shared `test/setup.ts` seam, which restores spies
and clears mock call state after each test. Use real host exports or restorable
per-test spies: `mock.module()` overrides survive that cleanup and can contaminate
other suites in a direct root run.

### Coverage

```bash
bun run test
```

Each workspace writes `coverage/lcov.info`.

CI uploads LCOV to Codecov for per-package PR reports. The required
`codecov/patch` check enforces **95% coverage of changed, instrumented lines**.

### Stress mode

Stress mode re-runs every suite in isolated processes, in randomized order, five times
each, to surface order dependence and leaked shared state:

```bash
bun run test:stress
```

`test` and `test:stress` are uncached Turborepo tasks, so each invocation
re-runs the suites.

### Snapshots

Snapshot updates are always deliberate and manual. Update them locally and review the
resulting diff before committing:

```bash
bun test --update-snapshots
```

CI runs `bun run check` and `bun run test`. It never updates snapshots or
runs stress mode.
