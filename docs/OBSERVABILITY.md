# Observability Environment Variables

Lumina exposes opt-in OpenTelemetry tracing and Sentry error reporting in both
`graphql-server` and `indexer`. Both integrations are disabled by default so
local development and tests incur zero overhead when unconfigured.

## OpenTelemetry (`OTEL_*`)

Read in `graphql-server/src/tracing.ts` and `indexer/src/tracing.ts`:

| Variable | Default | Behavior & Effect |
| --- | --- | --- |
| `OTEL_ENABLED` | unset (`false`) | Enables the OpenTelemetry SDK only when set to the exact string `"true"`. When unset or any other value, `initTracing()` and span helpers are no-ops. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | Base OTLP/HTTP collector URL used by `OTLPTraceExporter` when `OTEL_ENABLED=true`. |
| `OTEL_SERVICE_NAME` | `lumina-graphql` (GraphQL server) / `lumina-indexer` (indexer) | Service name resource attribute reported to the collector. |
| `OTEL_SERVICE_VERSION` | `0.1.0` | Service version resource attribute reported to the collector. |

## Sentry (`SENTRY_*`)

Read in `graphql-server/src/errorTracking.ts` and `indexer/src/errorTracking.ts`:

| Variable | Default | Behavior & Effect |
| --- | --- | --- |
| `SENTRY_DSN` | unset | Opt-in Sentry Data Source Name. When unset, Sentry is never initialized and all `captureException` / `captureMessage` / flush calls are no-ops. |
| `SENTRY_ENVIRONMENT` | `development` | Environment name attached to Sentry events (e.g. `staging`, `production`). |
| `SENTRY_RELEASE` | `0.1.0` | Release identifier and `version` tag attached to Sentry events. |
