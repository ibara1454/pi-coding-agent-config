# Repository Guidelines

This personal [Pi Coding Agent](https://github.com/earendil-works/pi) configuration uses a Bun workspace. `apps/` contains self-contained ESM Pi packages with TypeScript entry points. `libs/` holds shared libraries and development tooling. Pi controls extension discovery and lifecycle. See [README.md](README.md) for placement constraints and installation options.

## Minimal-change gate

Before editing and before delivery, ask: **Which requested behavior, observed failure, or existing contract requires each added hunk?** Remove additions without a concrete answer. Keep optional improvements out of the patch.

- Update documentation or changelogs only when existing documentation becomes incorrect or required usage changes. README edits default to correcting affected instructions; add explanations only when the user must take a new action.
- Preserve existing error protections. Add a catch, error boundary, fallback, retry, or recovery path only when the task or existing contract requires specific failure handling. An operation merely being fallible is not sufficient; otherwise, let errors propagate.
- Never remove security checks, trust-boundary validation, or data-loss protection to reduce scope.

## Rules and Guidance

- For implementation and interface review, use [repo-design](.agents/skills/repo-design/SKILL.md). For test design and review, use [repo-testing](.agents/skills/repo-testing/SKILL.md).
- For code review, apply the file-scoped rules in [CODING_STANDARDS.md](CODING_STANDARDS.md).
- For formatting, follow [.editorconfig](.editorconfig). For linting, [biome.jsonc](biome.jsonc) is authoritative. See [lint policy](docs/lint-policy.md) for rationale and [libs/biome-configs/](libs/biome-configs/) for custom GritQL rules and colocated Bun integration tests.

## Architecture & Data Flow

- Status line: `apps/omp-status-line/src/index.ts` delegates to `src/pi/registration.ts`, which reads settings, aggregates session/context/git state, and wraps the editor and footer. Context, Git, and declarative rendering modules live under `src/{context,git,rendering}`.
- Welcome UI: `apps/omp-welcome/src/index.ts` delegates to `src/pi/registration.ts`. `src/discovery/data.ts` handles discovery/settings snapshots; `src/rendering/welcome.ts` renders; `src/pi/resource-inventory.ts` is a deliberately guarded, fail-open private-host compatibility layer.
- Provider base URL overrides: `apps/provider-base-url-overrides/src/index.ts` delegates to `src/pi/registration.ts`, which validates `PROVIDER_BASE_URL`, wraps effective Pi Providers at `session_start`, routes model base URLs by API type, and delegates original provider behavior; see its scoped README for the mapping.
- OpenShell sandbox: `apps/openshell-sandbox/src/index.ts` registers fail-closed model Bash; scoped modules own session lifecycle, native configuration, SDK resources, and direct-child gateway cleanup. User Bash remains host-side.
- Language servers: `apps/omp-lsp/src/index.ts` delegates to `src/pi/registration.ts`; configuration, host processes, runtime, and workspace operations live under `src/{configuration,host,runtime,workspace}`, with bundled server definitions in `src/configuration/defaults.json`.
- Agent configuration: Outside the workspace packages, `config/pi/settings.json` tracks non-secret defaults, package sources, and resource paths. Pi discovers packages through `extensions: ["../../apps"]`. `PI_CODING_AGENT_DIR` must name the canonical configuration directory, not `settings.json` or an unresolved symlink.
- Local state: See [bin/README.md](config/pi/bin/README.md) for managed binaries and [npm/](config/pi/npm/) for npm package state. Keep dependencies, credentials, sessions, local Pi state, and generated binaries excluded via [.gitignore](.gitignore) and [config/pi/.gitignore](config/pi/.gitignore).

## Development Commands

Run from the repository root. `package.json` defines the workspaces and `bun.lock` pins their dependencies.

```bash
bun install --frozen-lockfile
bun run build  # Build extensions before loading or reloading them.
bun run check  # Run lint, type checking, and Fallow.
bun run test   # Run all workspace tests.
```

For one workspace, pass its path to `bun test`, e.g. `bun test apps/openshell-sandbox` for its colocated unit and integration tests.

## Important Files

- `README.md` — repository purpose and root setup entry point.
- `package.json` and `bun.lock` — root workspace manifest and dependency lockfile.
- `config/pi/settings.json` — tracked, non-secret Pi defaults, package sources, and resource paths.
- `apps/omp-status-line/src/index.ts` — status-line integration entry point.
- `apps/omp-welcome/src/index.ts` — welcome integration entry point.
- `apps/openshell-sandbox/src/index.ts` — OpenShell sandbox Pi factory.
- `apps/provider-base-url-overrides/src/index.ts` — provider base URL override integration entry point.
- `apps/omp-lsp/src/index.ts` — language-server integration entry point.
- `.gitignore` and `config/pi/.gitignore` — exclude dependencies, credentials, local Pi state, sessions, and generated binaries.

## Agent skills

### Issue tracker

Issues and specs live in this repository’s GitHub Issues through `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default five canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

For shared package/extension terminology, package-specific vocabulary, context discovery, and ADR locations, see `docs/agents/domain.md`.
