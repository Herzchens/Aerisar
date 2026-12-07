# Repository Engineering Rules

These scoped rules apply to all contributions in this repository.

## 1. Mission and Boundaries

- **Official Discord client preservation**: Aerisar targets an `app.asar` distribution artifact for the official Discord Desktop runtime. Never replace the Electron distribution, bypass CSP/fuses, or bundle proprietary Discord files, private user profiles, messages, tokens, or heap snapshots.
- **Correctness and compatibility first**: Unsupported versions, unknown installation topologies, or failed contract checks must fail closed to stock-equivalent behavior. Hardware acceleration and protected client workloads (voice, streaming, video, media, notifications, Gateway heartbeat, QuestUI/OrionQuests) must never be silently degraded.
- **Zero telemetry**: Aerisar collects zero remote telemetry. Local diagnostics must use bounded buffers and redact sensitive tokens, credentials, and personal paths before export.
- **No live client mutations**: Automated development and CI runs must operate solely on isolated fixtures. Never modify a live Discord installation, restart Discord, or publish releases without explicit maintainer approval.

## 2. Toolchain and Code Standards

- **Pinned runtime & tooling**: Node.js `24.x` (`.node-version`), `pnpm@12.26.0`, `typescript@7.0.2`, `esbuild@0.28.2`, `oxlint@1.96.0`, `oxfmt@0.81.0`, `@electron/asar@4.3.4`.
- **Strict TypeScript**: Keep `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `useUnknownInCatchVariables`, `noImplicitReturns`, `verbatimModuleSyntax`, and `erasableSyntaxOnly` enabled.
- **No shortcuts**: Avoid unjustified `any`, double assertions, lint/type suppressions, swallowed errors, floating promises, unbounded retries, or weakening tests/gates to pass CI.
- **Boundary validation**: Validate all untrusted config, manifest, checksum, path, and IPC inputs explicitly. Reject prototype-pollution keys and path traversal.

## 3. Git, Testing, and Review Workflow

- **Conventional Commits & Branching**: Use `feat/`, `fix/`, `refactor/`, `test/`, `docs/`, `ci/`, `chore/`, `security/` + lowercase kebab-case branch names and `type(scope): imperative description` commit subjects.
- **Signed commits**: Commits must be SSH-signed with the contributor's configured signing key. Never push directly to `main`, force-push shared history, or self-merge PRs.
- **Verification**: Run `pnpm run check` (format check, lint, typecheck, hygiene, build, tests, ASAR fixture packaging) locally on the final commit before pushing. All GitHub Actions workflows must pin third-party actions to full commit SHAs with minimal permissions.
