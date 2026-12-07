# ADR-0001: Toolchain Pinning and TypeScript 7.0.2 Compatibility

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Aerisar requires reproducible local and CI builds across Windows and Linux, strict static type checking, fast bundling to CommonJS compatible with embedded Electron, and minimal external dependencies.

Inspection of `typescript@7.0.2` (native compiler package) reveals two key architectural properties:

1. The native `tsc` CLI (`tsgo` via platform binary) supports all required strict compiler options: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `useUnknownInCatchVariables`, `noImplicitReturns`, `verbatimModuleSyntax`, and `erasableSyntaxOnly`.
2. `typescript@7.0.2`'s `package.json` `exports` field exposes only `.` (version metadata) and `./unstable/*` experimental APIs—not the legacy `typescript` JS Compiler API (`ts.createProgram`). Tooling that relies on importing the legacy compiler API (such as `typescript-eslint`, `ts-node`, or `vitest` typecheck plugins) cannot consume `typescript@7.0.2` directly.

## Decision

1. Pin exact toolchain versions without semver ranges:
   - Node.js `24.22.3` (`.node-version`)
   - `pnpm@12.26.0` (`packageManager` + `pnpm-lock.yaml`, `allowBuilds: { esbuild: true }` in `pnpm-workspace.yaml`)
   - `typescript@7.0.2` (typecheck via `tsc --noEmit` CLI only)
   - `esbuild@0.28.2` (CJS bundle generation for embedded Electron runtime target)
   - `oxlint@1.96.0` and `oxfmt@0.81.0` (Rust-native linting and formatting without legacy TS API coupling)
   - Node.js built-in test runner (`node --test`) executing `.ts` test modules natively via Node 24 type stripping, enforced by `erasableSyntaxOnly: true`.
2. Target CommonJS output (`dist/bundle/index.cjs`) for the Electron bootstrap bundle while keeping repository tooling/tests in native Node 24 ESM + TypeScript.

## Consequences

- Type checking, linting, formatting, bundling, and test execution operate with zero dependency on legacy `require('typescript')` compiler internals.
- Source code must obey `erasableSyntaxOnly: true` (for example, `as const` objects and discriminated unions instead of runtime `enum` declarations or constructor parameter properties), ensuring identical semantics across `tsc`, `esbuild`, and Node 24 native execution.
- If a future subsystem requires programmatic TypeScript AST/type services beyond `./unstable/*` stability, that tooling change must be proposed in a separate ADR rather than silently downgrading TypeScript.
