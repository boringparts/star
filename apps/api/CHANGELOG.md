# @star/api

## 0.1.1

### Patch Changes

- The Hub image now checks `/healthz` on the configured port. Standalone Docker containers and Compose deployments share the same health check.

## 0.1.0

### Minor Changes

- Introduce the self-hosted Hub Server container image (`ghcr.io/boringparts/star-hub:0.1.0` and `:latest` for `linux/amd64` and `linux/arm64`) with standalone `compose.yaml` deployment, separate `STAR_HUB_INGEST_TOKEN` and `STAR_HUB_READ_TOKEN` bearer tokens, and persistent session archival, query, and offline export APIs.
- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
