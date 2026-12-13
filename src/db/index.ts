import { AsyncResource } from 'node:async_hooks';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool, type PoolClient, type QueryConfig, type QueryResult } from 'pg';
import * as schema from './schema.ts';
import { auditContextStorage } from '../utils/auditContext.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

const MUTATING_SQL_RE = /^\s*(INSERT|UPDATE|DELETE|WITH|MERGE)\b/i;
const CONTROL_OR_AUDIT_SQL_RE =
  /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET\b|SELECT\s+set_config|SHOW\b|RESET\b|DISCARD\b)/i;
const AUDIT_TABLE_TARGET_RE = /\bINTO\s+(?:"?public"?\.)?"?audit_logs"?\b/i;
const BEGIN_SQL_RE = /^\s*(BEGIN|START\s+TRANSACTION)\b/i;
const END_TX_SQL_RE = /^\s*(COMMIT|ROLLBACK)\b/i;
const RESET_SESSION_SQL_RE = /^\s*(RESET\s+ALL|DISCARD\s+ALL)\b/i;

const SET_CONFIG_LOCAL_SQL = `SELECT
  set_config('app.audit_user_id', $1, true),
  set_config('app.audit_user_name', $2, true),
  set_config('app.audit_unit_id', $3, true),
  set_config('app.audit_route', $4, true)`;

const SET_CONFIG_SESSION_SQL = `SELECT
  set_config('app.audit_user_id', $1, false),
  set_config('app.audit_user_name', $2, false),
  set_config('app.audit_unit_id', $3, false),
  set_config('app.audit_route', $4, false)`;

const CLEAR_CONFIG_LOCAL_LITERAL_SQL =
  `SELECT set_config('app.audit_user_id', '', true), set_config('app.audit_user_name', '', true), set_config('app.audit_unit_id', '', true), set_config('app.audit_route', '', true)`;

const CLEAR_CONFIG_SESSION_LITERAL_SQL =
  `SELECT set_config('app.audit_user_id', '', false), set_config('app.audit_user_name', '', false), set_config('app.audit_unit_id', '', false), set_config('app.audit_route', '', false)`;

export interface AuditPoolHookStats {
  totalPhysicalQueries: number;
  trackedMutations: number;
  combinedBeginConfigCount: number;
  sessionCacheHits: number;
  sessionConfigWrites: number;
  implicitTxWrapped: number;
}

const auditPoolHookStats: AuditPoolHookStats = {
  totalPhysicalQueries: 0,
  trackedMutations: 0,
  combinedBeginConfigCount: 0,
  sessionCacheHits: 0,
  sessionConfigWrites: 0,
  implicitTxWrapped: 0,
};

export function getAuditPoolHookStats(): AuditPoolHookStats {
  return { ...auditPoolHookStats };
}

export function resetAuditPoolHookStats(): void {
  auditPoolHookStats.totalPhysicalQueries = 0;
  auditPoolHookStats.trackedMutations = 0;
  auditPoolHookStats.combinedBeginConfigCount = 0;
  auditPoolHookStats.sessionCacheHits = 0;
  auditPoolHookStats.sessionConfigWrites = 0;
  auditPoolHookStats.implicitTxWrapped = 0;
}

export function isTransactionPooledDatabase(urlOverride?: string): boolean {
  if (urlOverride === undefined && process.env.DB_AUDIT_FORCE_LOCAL_TX === '1') return true;
  const url = (urlOverride !== undefined ? urlOverride : process.env.DATABASE_URL || '').trim();
  return /-pooler\./i.test(url) || /pgbouncer=true/i.test(url);
}

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/\0/g, '').replace(/'/g, "''")}'`;
}

function resolveAuditTuple(ctx: {
  userId: number | null;
  userName: string;
  unitId: number | null;
  method: string;
  route: string;
}): [string, string, string, string] {
  return [
    ctx.userId !== null && ctx.userId !== undefined ? String(ctx.userId) : '',
    ctx.userName || 'Sistema',
    ctx.unitId !== null && ctx.unitId !== undefined ? String(ctx.unitId) : '',
    `${ctx.method || ''} ${ctx.route || ''}`.trim(),
  ];
}

function buildAuditSignature(tuple: [string, string, string, string]): string {
  return `${tuple[0]}\u001f${tuple[1]}\u001f${tuple[2]}\u001f${tuple[3]}`;
}

function buildSetConfigLiteralSql(tuple: [string, string, string, string], isLocal: boolean): string {
  const localFlag = isLocal ? 'true' : 'false';
  return `SELECT set_config('app.audit_user_id', ${escapeSqlLiteral(tuple[0])}, ${localFlag}), set_config('app.audit_user_name', ${escapeSqlLiteral(tuple[1])}, ${localFlag}), set_config('app.audit_unit_id', ${escapeSqlLiteral(tuple[2])}, ${localFlag}), set_config('app.audit_route', ${escapeSqlLiteral(tuple[3])}, ${localFlag})`;
}

function canCombineSimpleBegin(argsWithoutCb: unknown[]): boolean {
  if (argsWithoutCb.length === 0) return false;
  const first = argsWithoutCb[0];
  if (typeof first === 'string') {
    // Only combine when no parameter array was supplied
    return argsWithoutCb.length === 1 || argsWithoutCb[1] === undefined;
  }
  if (first && typeof first === 'object') {
    const cfg = first as QueryConfig & { rowMode?: unknown; name?: unknown };
    return (
      typeof cfg.text === 'string' &&
      (!cfg.values || cfg.values.length === 0) &&
      !cfg.name &&
      !cfg.rowMode
    );
  }
  return false;
}

function extractSqlText(queryTextOrConfig: string | QueryConfig): string {
  if (typeof queryTextOrConfig === 'string') return queryTextOrConfig;
  if (queryTextOrConfig && typeof queryTextOrConfig.text === 'string') return queryTextOrConfig.text;
  return '';
}

function isTrackableMutation(sqlText: string): boolean {
  if (!sqlText) return false;
  if (CONTROL_OR_AUDIT_SQL_RE.test(sqlText)) return false;
  if (AUDIT_TABLE_TARGET_RE.test(sqlText)) return false;
  return MUTATING_SQL_RE.test(sqlText);
}

export function attachAuditPoolHooks(pool: Pool) {
  const txStateMap = new WeakMap<
    PoolClient,
    { inTx: boolean; txConfigured: boolean; txSignature: string | null }
  >();
  // Tracks the session-level app.audit_* signature currently applied on each physical PoolClient
  const sessionAuditMap = new WeakMap<PoolClient, string | null>();
  const hookedClients = new WeakSet<PoolClient>();
  const forceLocalTx = isTransactionPooledDatabase();

  // Preserve the caller's AsyncLocalStorage context across pg-pool's internal wait queue:
  // when all connections are busy, pg-pool invokes queued pool.connect(cb) / pool.query() callbacks
  // synchronously from whichever request called client.release(), which would otherwise inherit
  // the releasing request's auditContextStorage.
  const rawPoolConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    const lastIdx = args.length - 1;
    if (lastIdx >= 0 && typeof args[lastIdx] === 'function') {
      const boundArgs = args.slice();
      boundArgs[lastIdx] = AsyncResource.bind(args[lastIdx] as (...cbArgs: unknown[]) => unknown);
      return rawPoolConnect(...boundArgs);
    }
    return rawPoolConnect(...args);
  };

  const getState = (client: PoolClient) => {
    let st = txStateMap.get(client);
    if (!st) {
      st = { inTx: false, txConfigured: false, txSignature: null };
      txStateMap.set(client, st);
    }
    return st;
  };

  pool.on('acquire', (client: PoolClient) => {
    txStateMap.set(client, { inTx: false, txConfigured: false, txSignature: null });
  });

  pool.on('release', (_err: Error | undefined, client: PoolClient) => {
    txStateMap.set(client, { inTx: false, txConfigured: false, txSignature: null });
  });

  pool.on('connect', (client: PoolClient) => {
    if (hookedClients.has(client)) return;
    hookedClients.add(client);
    sessionAuditMap.set(client, null);

    // Prevent Node.js crash ("Unhandled 'error' event") if backend drops connection while checked out
    client.on('error', (err) => {
      sessionAuditMap.set(client, null);
      console.error('SQL PoolClient error:', err?.message || err);
    });

    const rawClientQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    const origClientQuery = (...args: unknown[]) => {
      auditPoolHookStats.totalPhysicalQueries += 1;
      return rawClientQuery(...args);
    };

    const applyAuditSettings = async (
      tuple: [string, string, string, string],
      isLocal: boolean
    ) => {
      await (origClientQuery(isLocal ? SET_CONFIG_LOCAL_SQL : SET_CONFIG_SESSION_SQL, tuple) as Promise<QueryResult>);
    };

    const runPromised = async (argsWithoutCb: unknown[], sqlText: string): Promise<QueryResult> => {
      const state = getState(client);
      const ctx = auditContextStorage.getStore();

      if (RESET_SESSION_SQL_RE.test(sqlText)) {
        sessionAuditMap.set(client, null);
        return (await origClientQuery(...argsWithoutCb)) as QueryResult;
      }

      if (BEGIN_SQL_RE.test(sqlText)) {
        state.inTx = true;
        state.txConfigured = false;
        state.txSignature = null;

        if (ctx) {
          const tuple = resolveAuditTuple(ctx);
          const sig = buildAuditSignature(tuple);

          // If the session already holds the exact audit tuple (direct PG), BEGIN alone is sufficient
          if (!forceLocalTx && sessionAuditMap.get(client) === sig) {
            auditPoolHookStats.sessionCacheHits += 1;
            const res = (await origClientQuery(...argsWithoutCb)) as QueryResult;
            state.txConfigured = true;
            state.txSignature = sig;
            return res;
          }

          // Combine BEGIN + set_config(..., true) into a single round-trip
          if (canCombineSimpleBegin(argsWithoutCb)) {
            const combinedSql = `${sqlText.replace(/;\s*$/, '')}; ${buildSetConfigLiteralSql(tuple, true)}`;
            auditPoolHookStats.combinedBeginConfigCount += 1;
            const res = (await origClientQuery(combinedSql)) as QueryResult | QueryResult[];
            state.txConfigured = true;
            state.txSignature = sig;
            return Array.isArray(res) ? res[0] : res;
          }

          const res = (await origClientQuery(...argsWithoutCb)) as QueryResult;
          await applyAuditSettings(tuple, true);
          state.txConfigured = true;
          state.txSignature = sig;
          return res;
        }

        // BEGIN without request audit context: ensure any prior session-level context cannot leak into this tx
        if (!forceLocalTx && sessionAuditMap.get(client) !== null) {
          if (canCombineSimpleBegin(argsWithoutCb)) {
            const combinedSql = `${sqlText.replace(/;\s*$/, '')}; ${CLEAR_CONFIG_LOCAL_LITERAL_SQL}`;
            auditPoolHookStats.combinedBeginConfigCount += 1;
            const res = (await origClientQuery(combinedSql)) as QueryResult | QueryResult[];
            return Array.isArray(res) ? res[0] : res;
          }
          const res = (await origClientQuery(...argsWithoutCb)) as QueryResult;
          await (origClientQuery(CLEAR_CONFIG_LOCAL_LITERAL_SQL) as Promise<QueryResult>);
          return res;
        }

        return (await origClientQuery(...argsWithoutCb)) as QueryResult;
      }

      if (END_TX_SQL_RE.test(sqlText)) {
        state.inTx = false;
        state.txConfigured = false;
        state.txSignature = null;
        return (await origClientQuery(...argsWithoutCb)) as QueryResult;
      }

      if (isTrackableMutation(sqlText)) {
        if (ctx) {
          ctx.dbMutationsCount += 1;
          auditPoolHookStats.trackedMutations += 1;
          const tuple = resolveAuditTuple(ctx);
          const sig = buildAuditSignature(tuple);

          if (state.inTx) {
            if (!state.txConfigured || state.txSignature !== sig) {
              await applyAuditSettings(tuple, true);
              state.txConfigured = true;
              state.txSignature = sig;
            }
            return (await origClientQuery(...argsWithoutCb)) as QueryResult;
          }

          if (!forceLocalTx) {
            // Direct PostgreSQL connection: session-level set_config with per-client cache (1-2 RTs instead of 4)
            if (sessionAuditMap.get(client) === sig) {
              auditPoolHookStats.sessionCacheHits += 1;
            } else {
              await applyAuditSettings(tuple, false);
              sessionAuditMap.set(client, sig);
              auditPoolHookStats.sessionConfigWrites += 1;
            }
            return (await origClientQuery(...argsWithoutCb)) as QueryResult;
          }

          // PgBouncer transaction-pooling fallback: combined BEGIN + set_config(..., true) + mutation + COMMIT (3 RTs)
          auditPoolHookStats.implicitTxWrapped += 1;
          auditPoolHookStats.combinedBeginConfigCount += 1;
          await (origClientQuery(`BEGIN; ${buildSetConfigLiteralSql(tuple, true)}`) as Promise<unknown>);
          try {
            const res = (await origClientQuery(...argsWithoutCb)) as QueryResult;
            await (origClientQuery('COMMIT') as Promise<unknown>);
            return res;
          } catch (err) {
            await (origClientQuery('ROLLBACK') as Promise<unknown>).catch(() => {});
            throw err;
          }
        }

        // Mutation without request audit context (background jobs, seeds, cron): clear any lingering session audit state
        if (!forceLocalTx && !state.inTx && sessionAuditMap.get(client) !== null) {
          await (origClientQuery(CLEAR_CONFIG_SESSION_LITERAL_SQL) as Promise<QueryResult>);
          sessionAuditMap.set(client, null);
        } else if (state.inTx && state.txSignature !== null) {
          await (origClientQuery(CLEAR_CONFIG_LOCAL_LITERAL_SQL) as Promise<QueryResult>);
          state.txSignature = null;
          state.txConfigured = false;
        }
      }

      return (await origClientQuery(...argsWithoutCb)) as QueryResult;
    };

    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const firstArg = args[0] as (string | QueryConfig) & { submit?: unknown };
      // Preserve Submittable Query objects directly
      if (firstArg && typeof firstArg === 'object' && typeof firstArg.submit === 'function') {
        return origClientQuery(...args);
      }

      const sqlText = extractSqlText(firstArg);
      const ctx = auditContextStorage.getStore();
      const state = getState(client);
      const isMutation = isTrackableMutation(sqlText);

      const needsAuditHook =
        BEGIN_SQL_RE.test(sqlText) ||
        END_TX_SQL_RE.test(sqlText) ||
        RESET_SESSION_SQL_RE.test(sqlText) ||
        (Boolean(ctx) && isMutation) ||
        (!ctx && isMutation && !forceLocalTx && sessionAuditMap.get(client) !== null);

      if (!needsAuditHook && state.inTx === false) {
        return origClientQuery(...args);
      }

      const lastArg = args[args.length - 1];
      if (typeof lastArg === 'function') {
        const cb = lastArg as (err: unknown, res?: QueryResult) => void;
        const argsWithoutCb = args.slice(0, -1);
        runPromised(argsWithoutCb, sqlText).then(
          (res) => cb(undefined, res),
          (err) => cb(err)
        );
        return;
      }

      return runPromised(args, sqlText);
    };
  });
}

export const createPool = () => {
  if (!global._postgresPool) {
    const connectionString = process.env.DATABASE_URL?.trim();
    const poolMax = Math.min(60, Math.max(10, Number(process.env.DB_POOL_MAX) || 40));
    const statementTimeoutMs = Math.max(5_000, Number(process.env.DB_STATEMENT_TIMEOUT_MS) || 30_000);
    const sharedPoolOpts = {
      max: poolMax,
      idleTimeoutMillis: 15_000,
      connectionTimeoutMillis: 12_000,
      keepAlive: true,
      statement_timeout: statementTimeoutMs,
    };
    const instance = new Pool(
      connectionString
        ? { connectionString, ...sharedPoolOpts }
        : {
            host: process.env.SQL_HOST,
            user: process.env.SQL_USER,
            password: process.env.SQL_PASSWORD,
            database: process.env.SQL_DB_NAME,
            ...sharedPoolOpts,
          }
    );

    instance.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });

    attachAuditPoolHooks(instance);
    global._postgresPool = instance;
  }
  return global._postgresPool;
};

export async function probeDatabaseHealth(timeoutMs = 3500): Promise<boolean> {
  const connectionString = process.env.DATABASE_URL?.trim();
  const client = new Client(connectionString
    ? { connectionString }
    : {
    host: process.env.SQL_HOST,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: process.env.SQL_DB_NAME,
    connectionTimeoutMillis: timeoutMs,
  });
  client.on('error', () => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        await client.connect();
        await client.query('SELECT 1');
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('SQL health probe timeout')), timeoutMs + 500);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    await client.end().catch(() => {});
  }
}

export function isTransientSqlError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const rec = cur as { message?: unknown; code?: unknown; cause?: unknown };
    const text = `${String(rec.message || '')} ${String(rec.code || '')}`;
    if (
      /connection terminated|connection reset|econnreset|timeout expired|econnrefused|enoent|etimedout|epipe|57p01|terminating connection|socket hang up/i.test(
        text
      )
    ) {
      return true;
    }
    cur = rec.cause;
  }
  return false;
}

const pool = createPool();

export const db = drizzle(pool, { schema });
export { pool };
