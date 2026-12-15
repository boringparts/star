# @boringparts/star

## 0.1.1

### Patch Changes

- Publish this package independently using npm trusted publishing. Remove the bundled README. No runtime changes.

## 0.1.0

### Minor Changes

- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
- Introduce the `star` CLI, local node daemon, and programmatic Node.js SDK (`@boringparts/star` and `@boringparts/star/client`) for orchestrating local coding-harness sessions (`codex`, `agy`, `opencode`, `mcode`) with standalone local execution by default and optional Star Hub archiving via `star setup`.
