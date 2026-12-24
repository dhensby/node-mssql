# ADR-0003: Runtime targets — ESM, TypeScript 6+, Node 22.12+

- **Status:** Accepted
- **Date:** 2026-04-22
- **Deciders:** @dhensby

## Context

v12 targets Node 18+, ships CommonJS, and is authored in JavaScript with JSDoc. None of these choices fit a 2026 greenfield library:

- TypeScript-native source is necessary for the strict compile-time guarantees we want on parameter typing, prepared-statement generics, and stored-procedure output types.
- `AsyncDisposable` (explicit resource management, `await using`) is central to the v13 API.
- `AbortSignal.any()` is used extensively for cancellation and timeout composition.
- `diagnostics_channel.tracingChannel` is our observability spine.
- Publishing dual CommonJS + ESM has a high ongoing cost (build pipeline, subtle interop bugs, doubled instance identity) and a declining benefit.

The principle we are operating under: **do not exclude older Node versions without a concrete benefit.** A Node floor is expensive for adopters and cheap for us to push upward later. We set the floor at the oldest version that supports the API surface we need and the drivers we support, not at the most recent LTS by reflex.

v13 supports only the latest major version of each first-party driver ([ADR-0010](0010-driver-port.md)). `tedious` 20 and `msnodesqlv8` 6 both declare `engines.node: ">=22"`, so a lower floor in our packages would promise an install that cannot work.

## Decision

- **ESM only.** `"type": "module"` in every package, `.js` extensions in import paths. CommonJS consumers use `require()`, which can load ES modules on every supported Node version, or dynamic `import()`.
- **TypeScript 6+ as the source language.** Strict mode enabled; no implicit `any`; `exactOptionalPropertyTypes`; `noUncheckedIndexedAccess`.
- **Node 22.12+ required** at launch. `engines.node: ">=22.12.0"`. Rationale for the specific floor:
  - Both first-party drivers require Node 22.
  - `require()` of an ES module works without a flag from Node 22.12. An ESM-only package is then usable from CommonJS code without a dynamic `import()`.
  - `AbortSignal.any()`, `AbortSignal.timeout()`, `diagnostics_channel.tracingChannel`, `Symbol.asyncDispose` and `Promise.withResolvers()` are all available, so the packages need no runtime polyfills.
- **Target output:** ES2022 (so `using` and `await using` are downleveled to the TS helpers, which use the native `Symbol.asyncDispose`). Module resolution `bundler`.
- **Test matrix at launch:** Node 22 and 24. **Node floor bumps are major-only**: never in a minor, never in a patch.
- Distribution: compiled `.js` + `.d.ts` from TypeScript. No bundler, no transpiler chain, no dual package hazards.

## Consequences

- Consumers on Node 18 or Node 20 cannot use v13 and must stay on v12 until they upgrade their runtime. Both versions are past end-of-life (Node 18 in April 2025, Node 20 in April 2026).
- CommonJS consumers can `require()` the packages. Node returns the module namespace object, so named exports work as usual. The packages must not use top-level `await`, because `require()` cannot load a module that does.
- The TS `await using` downlevel adds a handful of bytes of helper code per file that uses it. Negligible.
- We explicitly commit to not arbitrarily raising the Node floor. Any future bump must be justified by a concrete new capability we want to use, documented in an ADR, and shipped in a **major release** — never a minor, never a patch. A floor bump is a breaking change for consumers still on the dropped Node version (their `npm install` either refuses outright on `engines.node` mismatch or installs without the runtime guarantees the code assumes), so semver treats it as a breaking change.

## Alternatives considered

**Node 20.3 floor.** This was the original decision. It was replaced because the latest major version of each first-party driver requires Node 22. To keep Node 20, v13 would have to support an older major of `tedious` as well, and that is the maintenance cost the latest-only driver policy removes.

**Node 22.0 floor.** Considered because it is the exact floor of both drivers. Rejected: versions before 22.12 need a flag to `require()` an ES module, so CommonJS support would depend on the minor version.

**Node 18 floor.** Considered for maximum reach. Rejected: both drivers need Node 22, and `AbortSignal.any()` needs Node 20.3.

**Dual CJS + ESM publishing.** Considered because some consumers remain on CJS. Rejected: the dual-publish pattern has well-known hazards (double package instances, incompatible `instanceof` checks across the boundary), maintenance cost is permanent, and the value is temporary.

**JavaScript + JSDoc (like v12).** Rejected. The compile-time guarantees we want on parameter types are not expressible in JSDoc without pain.

**Bump the Node floor in minor releases.** Some libraries treat dropping an EOL Node version as additive (the new minimum is always available on supported runtimes) and ship the bump in a minor. Rejected for this library: a floor bump is a breaking change for users still pinned to the dropped version, full stop. `engines.node` enforcement either fails their `npm install` outright (with `engine-strict=true`, common in CI) or — worse — installs silently and surfaces as runtime errors when missing APIs are called. Either failure mode is exactly what semver-major exists to signal. Shipping floor bumps as majors is more expensive for us (we publish majors less often) and that is the point: it disciplines the decision and gives consumers a predictable upgrade path. There is no use case for a "surprise" floor bump in a minor that benefits users.

## References

- [ADR-0010: Driver port](0010-driver-port.md) — the latest-only driver policy that sets this floor.
- [Node.js release schedule](https://nodejs.org/en/about/previous-releases)
- [TC39 Explicit Resource Management proposal](https://github.com/tc39/proposal-explicit-resource-management)
- [ADR-0001: Scope and goals of the v13 rewrite](0001-scope-and-goals.md)
