import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@apollo/server/express4';
import { ApolloServerPluginLandingPageDisabled } from '@apollo/server/plugin/disabled';
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer';
import { makeExecutableSchema } from '@graphql-tools/schema';
import cors from 'cors';
import express from 'express';
import compression from 'compression';
import { readFileSync } from 'fs';
import { createServer } from 'http';
import { join } from 'path';
import { Pool } from 'pg';
import { GraphQLError } from 'graphql';
import { useServer } from 'graphql-ws/lib/use/ws';
import { WebSocketServer } from 'ws';
import { to as copyTo } from 'pg-copy-streams';
import { createContext, resolvers, type BaseContext } from './resolvers';
import { latestLedgerCache } from './latestLedgerCache';
import { buildCsvExportStatement } from './export';
import { getNetworks, networkEnumValue } from './networks';
import { persistedQueryOption } from './persistedQueries';
import { LedgerNotifier, SubscriberLimitError } from './pubsub';
import { subsystem } from './logger';
import {
  DEFAULT_API_KEY_HEADER,
  apiKeyAuthMiddleware,
  callerFromLocals,
  parseAllowAnonymous,
} from './auth';
import { parseAnonymousRateLimit, rateLimitMiddleware } from './rateLimit';
import { buildServerHealth, metricsPlugin, samplePool, serverHealthStatusCode } from './observability';
import { handlePoolErrors } from './db';
import {
  dbPoolErrors,
  listenerConnected,
  metricsContentType,
  renderMetrics,
  subscriptionsActive,
  subscriptionsRejected,
} from './metrics';
import { initTracing, shutdownTracing } from './tracing';
import { initErrorTracking, shutdownErrorTracking } from './errorTracking';
import {
  corsOptions,
  formatTimeoutError,
  loadSecurityConfig,
  poolTimeoutOptions,
  queryLimitsPlugin,
  requestTimeoutMiddleware,
} from './security';
import { createErrorMasker, shouldMaskErrors } from './errorMasking';
import { ERROR_CODES, errorWithStableCode, withStableErrorCode } from './errorCodes';
import { loadSlowOperationThresholdMs, slowOperationPlugin } from './slowOperations';
import { scheduledExportOptions, startScheduledExports } from './scheduledExport';
import { loadMigrations, runMigrations } from './migrations';
import { createWebhooksRouter, dispatchWebhookEvent, startWebhookRetryWorker } from './webhooks';
import { resolveDatabaseUrl } from '@lumina/shared';

interface Context extends BaseContext {
  correlationId?: string;
  requestLogger?: ReturnType<typeof subsystem>;
}

const log = subsystem('server');
const startedAt = Date.now();

// Read version from package.json for logging and API reporting
const packageJson = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8'));
const VERSION = packageJson.version;

const typeDefs = readFileSync(join(__dirname, 'schema.graphql'), 'utf-8');

// Each URL may instead come from a file (`DATABASE_URL_FILE`), or have its
// password come from one (`DATABASE_PASSWORD_FILE`), so a secret store never
// has to put the credential in the environment. See docs/SECRETS.md.
const DATABASE_URL = databaseUrlOrExit('DATABASE_URL') ?? 'postgresql://localhost:5432/lumina';
// Optional read-only connection string. When set, HTTP queries are served from
// the replica; writes, migrations, health/metrics sampling, the export COPY
// stream and LISTEN all stay on the primary below. See
// docs/DATABASE_OPERATIONS.md for the replication-lag caveats.
const READ_DATABASE_URL = databaseUrlOrExit('READ_DATABASE_URL')?.trim() || null;
const PORT = parseInt(process.env['PORT'] ?? '4000', 10);
const MAX_SUBSCRIPTIONS = parseInt(process.env['MAX_SUBSCRIPTIONS'] ?? '500', 10);
const SUBSCRIPTION_QUEUE_LIMIT = parseInt(process.env['SUBSCRIPTION_QUEUE_LIMIT'] ?? '64', 10);
const API_KEY_HEADER = (process.env['API_KEY_HEADER'] ?? DEFAULT_API_KEY_HEADER).toLowerCase();
const ALLOW_ANONYMOUS_ACCESS = parseAllowAnonymous(process.env['ALLOW_ANONYMOUS_ACCESS']);
const ANONYMOUS_RATE_LIMIT = parseAnonymousRateLimit(process.env['ANONYMOUS_RATE_LIMIT']);
const DB_POOL_MAX = parseInt(process.env['DB_POOL_MAX'] ?? '10', 10);
const DB_POOL_IDLE_TIMEOUT = parseInt(process.env['DB_POOL_IDLE_TIMEOUT'] ?? '10000', 10);
const DB_POOL_CONNECTION_TIMEOUT = parseInt(process.env['DB_POOL_CONNECTION_TIMEOUT'] ?? '0', 10);

// Parsed before anything starts, so a bad value is a startup failure rather
// than a request that behaves differently from what the operator configured.
const persistedQueries = persistedQueryOption();

const security = loadSecurityConfig();
const maskError = createErrorMasker({ enabled: shouldMaskErrors() });
const slowOperationThresholdMs = loadSlowOperationThresholdMs();

const pool = new Pool({
  connectionString: DATABASE_URL,
  ...poolTimeoutOptions(security),
  max: DB_POOL_MAX,
  idleTimeoutMillis: DB_POOL_IDLE_TIMEOUT,
  connectionTimeoutMillis: DB_POOL_CONNECTION_TIMEOUT,
});
// Falls back to the primary pool when no replica is configured, so the single
// connection string keeps working exactly as before.
const readPool = READ_DATABASE_URL && READ_DATABASE_URL !== DATABASE_URL
  ? new Pool({
      connectionString: READ_DATABASE_URL,
      max: DB_POOL_MAX,
      idleTimeoutMillis: DB_POOL_IDLE_TIMEOUT,
      connectionTimeoutMillis: DB_POOL_CONNECTION_TIMEOUT,
    })
  : pool;
for (const p of new Set([pool, readPool])) {
  handlePoolErrors(p, err => {
    dbPoolErrors.inc();
    log.error({ err: err.message }, 'unexpected PostgreSQL pool client error; pool will replace the client');
  });
}
const schema = makeExecutableSchema({ typeDefs, resolvers });

const notifier = new LedgerNotifier({
  connectionString: DATABASE_URL,
  maxSubscribers: MAX_SUBSCRIPTIONS,
  queueLimit: SUBSCRIPTION_QUEUE_LIMIT,
  log: (message, detail) => subsystem('pubsub').info({ detail }, message),
});
notifier.onNotification(notification => {
  if (notification.kind === 'ledger') latestLedgerCache.invalidate(notification.network);
  void dispatchWebhookEvent(pool, {
    type: notification.kind,
    network: notification.network,
    data: notification,
    timestamp: new Date(),
  }).catch(err => {
    log.warn({ err: err instanceof Error ? err.message : err }, 'webhook dispatch failed');
  });
});
let stopScheduledExports: () => Promise<void> = async () => {};
let stopWebhookRetries: () => Promise<void> = async () => {};

async function main() {
  // Resolved before the first request and before the listener binds: a
  // deployment with a network it cannot serve must not come up looking healthy.
  const networks = getNetworks();

  if (process.env['RUN_MIGRATIONS_ON_STARTUP'] === 'true') {
    const status = await runMigrations(pool, loadMigrations());
    log.info({ applied: status.applied, pending: status.pending }, 'database migrations ready');
  }
  initErrorTracking();
  initTracing();

  const app = express();
  const httpServer = createServer(app);

  // Subscriptions need a real HTTP server to upgrade from, which
  // `startStandaloneServer` does not expose — hence Express here. The GraphQL
  // endpoint is mounted at both paths the previous standalone server answered
  // on, so no existing client has to change its URL.
  const wsServer = new WebSocketServer({ server: httpServer, path: '/graphql' });

  const wsCleanup = useServer(
    {
      schema,
      // Subscriptions connect over a websocket and cannot present an HTTP
      // header, so they are always the anonymous caller. They are deliberately
      // not authenticated yet; when `ALLOW_ANONYMOUS_ACCESS=false` this is the
      // path that will need a key, and it is why that switch is documented as
      // covering queries only until then.
      // Subscriptions replay the ledger the primary just notified us about, so
      // they must read the primary — a lagging replica might not have the rows
      // yet and the notification would be silently dropped.
      context: async (): Promise<Context> => createContext(pool, { notifier }),
      onError: (_ctx: unknown, _message: unknown, errors: readonly Error[]) => {
        for (const error of errors) {
          log.error({ err: error.message }, 'subscription error');
        }
        // graphql-ws serialises these itself, so they never reach Apollo's
        // formatError; give each one a stable code before it goes on the wire.
        return errors.filter((error): error is GraphQLError => error instanceof GraphQLError).map(errorWithStableCode);
      },
      // Execution errors (a resolver failing while the subscription is set up)
      // arrive as a `next` payload rather than through onError, so they are
      // coded here as well.
      onNext: (_ctx, _message, _args, result) => {
        if (!result.errors?.length) return undefined;
        return { ...result, errors: result.errors.map(errorWithStableCode) };
      },
      // A subscription refused for being over the cap should close cleanly with
      // a reason, not surface as an unhandled server error.
      onComplete: () => {
        subscriptionsActive.set(notifier.subscriberCount);
      },
      onSubscribe: () => {
        subscriptionsActive.set(notifier.subscriberCount);
        if (notifier.subscriberCount >= MAX_SUBSCRIPTIONS) {
          subscriptionsRejected.inc();
          log.warn({ limit: MAX_SUBSCRIPTIONS }, 'subscription refused at concurrency ceiling');
          // Returned as a GraphQLError so graphql-ws sends the client a proper
          // `error` message and closes the operation, rather than the
          // subscription failing later as an unhandled server error.
          return [new GraphQLError(new SubscriberLimitError(MAX_SUBSCRIPTIONS).message, {
            extensions: { code: ERROR_CODES.RATE_LIMITED },
          })];
        }
        return undefined;
      },
    },
    wsServer
  );

  const server = new ApolloServer<Context>({
    schema,
    // Introspection and the landing page are development conveniences: off in
    // production unless GRAPHQL_INTROSPECTION=true.
    introspection: security.introspection,
    // Database timeouts are reported as a coded, actionable message rather
    // than a generic internal error; deliberate errors get their own code;
    // then anything unexpected is masked behind a correlation id in production.
    formatError: (formatted, error) =>
      maskError(withStableErrorCode(formatTimeoutError(formatted, error), error), error),
    persistedQueries,
    plugins: [
      queryLimitsPlugin(security),
      ...(security.introspection ? [] : [ApolloServerPluginLandingPageDisabled()]),
      metricsPlugin(),
      slowOperationPlugin({ thresholdMs: slowOperationThresholdMs }),
      ApolloServerPluginDrainHttpServer({ httpServer }),
      {
        // Draining the websocket layer on shutdown as well, so a deploy does
        // not leave sockets hanging.
        async serverWillStart() {
          return {
            async drainServer() {
              await stopScheduledExports();
              await stopWebhookRetries();
              await wsCleanup.dispose();
              await notifier.stop();
            },
          };
        },
      },
    ],
  });

  await server.start();
  await notifier.start();
  const exportOptions = scheduledExportOptions();
  if (exportOptions) {
    stopScheduledExports = startScheduledExports(pool, exportOptions);
    log.info({ bucket: exportOptions.bucket, intervalMs: exportOptions.intervalMs }, 'scheduled exports enabled');
  }
  stopWebhookRetries = startWebhookRetryWorker(pool);
  log.info('webhook retry worker enabled');

  // Ahead of the GraphQL middleware so an operator can always reach them, even
  // while the schema layer is unhappy.
  //
  // `/live` is the liveness probe: answering at all is the whole check. It
  // deliberately ignores the database, which `/health` (the readiness probe)
  // covers — a database outage should take replicas out of rotation, not
  // restart every one of them at once.
  app.get('/live', (_req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) });
  });

  app.get('/health', (_req, res) => {
    buildServerHealth({
      pool,
      startedAt,
      version: VERSION,
      listenerConnected: notifier.connected,
      subscriptionCount: notifier.subscriberCount,
    })
      .then(report => {
        listenerConnected.set(notifier.connected ? 1 : 0);
        res.status(serverHealthStatusCode(report)).json(report);
      })
      .catch(err => {
        log.error({ err: err instanceof Error ? err.message : err }, 'health check failed');
        res.status(500).json({ status: 'degraded', error: 'health check failed' });
      });
  });

  app.get('/metrics', (_req, res) => {
    // Sampled at scrape time so the numbers describe this instant rather than
    // whenever a background timer last fired.
    samplePool(pool);
    subscriptionsActive.set(notifier.subscriberCount);
    listenerConnected.set(notifier.connected ? 1 : 0);

    renderMetrics()
      .then(body => res.set('Content-Type', metricsContentType()).send(body))
      .catch(err => {
        log.error({ err: err instanceof Error ? err.message : err }, 'failed to render metrics');
        res.status(500).send('metrics unavailable');
      });
  });

  app.get('/export/:table', async (req, res) => {
    const table = req.params.table;
    const { min_ledger, max_ledger, min_date, max_date } = req.query;

    // The statement is built in export.ts, which owns both the table
    // allow-list and the canonicalisation of the values it interpolates — see
    // the docblock there and docs/SQL_CONSTRUCTION.md.
    const query = buildCsvExportStatement(table, {
      minLedger: min_ledger,
      maxLedger: max_ledger,
      minDate: min_date,
      maxDate: max_date,
    });
    if (!query) {
      res.status(400).send('Invalid table');
      return;
    }

    try {
      const client = await pool.connect();
      const stream = client.query(copyTo(query));
      
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${table}.csv"`);
      
      stream.pipe(res);
      stream.on('end', () => {
        client.release();
      });
      stream.on('error', (err) => {
        client.release();
        log.error({ err }, 'export stream error');
        if (!res.headersSent) res.status(500).send('export failed');
      });
    } catch (err) {
      log.error({ err }, 'export setup error');
      res.status(500).send('export failed');
    }
  });

  const middleware = [
    // CORS first so a 401 from the auth layer still carries the headers a
    // browser needs to read the error body.
    cors(corsOptions(security)),
    compression({ threshold: '1kb' }),
    requestTimeoutMiddleware(security.requestTimeoutMs),
    // Ahead of the body parser and the GraphQL layer both. The parser is
    // skipped for an unauthenticated request, so an anonymous caller cannot
    // make the server buffer an arbitrary payload, and a request that cannot be
    // attributed to a caller never reaches a resolver.
    apiKeyAuthMiddleware({ pool, allowAnonymous: ALLOW_ANONYMOUS_ACCESS, headerName: API_KEY_HEADER }),
    rateLimitMiddleware({ anonymousRateLimit: ANONYMOUS_RATE_LIMIT }),
    express.json(),
    expressMiddleware(server, {
      context: async ({ res }): Promise<Context> => {
        const caller = callerFromLocals(res.locals);
        if (!caller) {
          // The auth middleware always publishes a caller — anonymous included.
          // Absent here means it was not mounted on this route, and falling
          // back to the anonymous identity would quietly serve an API that was
          // configured to require keys.
          throw new Error('API key auth middleware did not run for this route');
        }
        // Every resolver behind this context is a read, so HTTP queries use the
        // replica when one is configured; the primary remains in use for auth,
        // health, metrics, exports and LISTEN.
        return createContext(readPool, { caller });
      },
    }),
  ];
  app.use(
    '/webhooks',
    cors(corsOptions(security)),
    requestTimeoutMiddleware(security.requestTimeoutMs),
    apiKeyAuthMiddleware({ pool, allowAnonymous: ALLOW_ANONYMOUS_ACCESS, headerName: API_KEY_HEADER }),
    rateLimitMiddleware({ anonymousRateLimit: ANONYMOUS_RATE_LIMIT }),
    express.json(),
    createWebhooksRouter(pool)
  );
  app.use('/graphql', ...middleware);
  app.use('/', ...middleware);

  await new Promise<void>(resolve => httpServer.listen({ port: PORT }, resolve));

  log.info(
    {
      version: VERSION,
      graphql: `http://localhost:${PORT}/graphql`,
      subscriptions: `ws://localhost:${PORT}/graphql`,
      health: `http://localhost:${PORT}/health`,
      metrics: `http://localhost:${PORT}/metrics`,
      apiKeyHeader: API_KEY_HEADER,
      anonymousAccess: ALLOW_ANONYMOUS_ACCESS,
      database: redactUrl(DATABASE_URL),
      readReplica: READ_DATABASE_URL ? redactUrl(READ_DATABASE_URL) : 'primary',
      dbPoolMax: DB_POOL_MAX,
      dbPoolIdleTimeout: DB_POOL_IDLE_TIMEOUT,
      dbPoolConnectionTimeout: DB_POOL_CONNECTION_TIMEOUT,
      networks: networks.networks.map(network => networkEnumValue(network.name)),
      primaryNetwork: networkEnumValue(networks.primary.name),
      persistedQueries: persistedQueries === false ? 'disabled' : `enabled, ttl ${persistedQueries.ttl}s`,
    },
    'lumina graphql server listening'
  );

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      log.info({ signal }, 'shutting down');
      void server.stop()
        .then(() => shutdownTracing())
        .then(() => shutdownErrorTracking())
        // Only the replica pool is closed explicitly; the primary pool is left
        // to the process exit that follows, matching the previous behaviour.
        .then(() => (readPool === pool ? undefined : readPool.end()))
        .then(() => process.exit(0));
    });
  }
}

main().catch(err => {
  log.fatal({ err: err instanceof Error ? err.message : err }, 'failed to start graphql server');
  process.exit(1);
});

/** A misconfigured secret is a startup failure, reported without the value. */
function databaseUrlOrExit(name: string): string | undefined {
  try {
    return resolveDatabaseUrl(name);
  } catch (err) {
    log.fatal({ err: err instanceof Error ? err.message : err }, 'invalid database configuration');
    process.exit(1);
  }
}

/** Never log a database URL with its password in it. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return '(unparseable)';
  }
}
