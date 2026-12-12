import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import type { Pool } from 'pg';
import { pool } from '../db/index.ts';
import { openDecodedBackupStream, parseBackupJsonStream } from './backupJsonStream.ts';
import {
  isChunkEncryptedStorageUri,
  openBucketObjectReader,
  openChunkEncryptedObject,
  putBucketObjectFromFile,
  readChunkEncryptedRange,
} from './bucketStorage.ts';

export interface BackupByteSource {
  sizeBytes: number;
  openStream: (signal?: AbortSignal) => AsyncIterable<Buffer>;
}

/**
 * Abre um snapshot de backup armazenado no bucket (R2 ou disco local cifrado) para leitura
 * autenticada em streaming (valida tag GCM e SHA-256 antes do último pedaço), sem carregar
 * o objeto inteiro na memória. Retorna null se o objeto não existir.
 */
export async function createBucketBackupSource(
  sha256Hash: string,
  storageUri?: string | null
): Promise<BackupByteSource | null> {
  if (isChunkEncryptedStorageUri(storageUri)) {
    const handle = await openChunkEncryptedObject(sha256Hash, String(storageUri));
    if (!handle) return null;
    return {
      sizeBytes: handle.plainSize,
      openStream: (signal?: AbortSignal) =>
        (async function* () {
          if (handle.plainSize === 0) {
            for await (const _ of readChunkEncryptedRange(handle, 0, 0, signal)) {
              /* autentica tag do bloco vazio */
            }
            return;
          }
          const hasher = crypto.createHash('sha256');
          for await (const { data, isLast } of readChunkEncryptedRange(handle, 0, handle.plainSize - 1, signal)) {
            hasher.update(data);
            if (isLast && hasher.digest('hex') !== handle.sha256Hash) {
              throw new Error('Integridade do arquivo de backup não confirmada (SHA-256 divergente).');
            }
            if (data.length > 0) yield data;
          }
        })(),
    };
  }

  const reader = await openBucketObjectReader(sha256Hash, storageUri);
  if (!reader) return null;
  return {
    sizeBytes: reader.plainSize,
    openStream: (signal?: AbortSignal) =>
      (async function* () {
        if (reader.plainSize === 0) return;
        const hasher = crypto.createHash('sha256');
        for await (const { data, isLast } of reader.readRange(0, reader.plainSize - 1, {
          signal,
          authenticate: true,
        })) {
          hasher.update(data);
          if (isLast && hasher.digest('hex') !== reader.sha256Hash) {
            throw new Error('Integridade do arquivo de backup não confirmada (SHA-256 divergente).');
          }
          if (data.length > 0) yield data;
        }
      })(),
  };
}

/** Cria uma fonte de leitura em streaming a partir de um arquivo em disco (ex.: upload temporário). */
export function createFileBackupSource(filePath: string, sizeBytes?: number): BackupByteSource {
  const resolvedSize = sizeBytes ?? fs.statSync(filePath).size;
  return {
    sizeBytes: resolvedSize,
    openStream: (signal?: AbortSignal) =>
      (async function* () {
        const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
        try {
          for await (const chunk of stream) {
            if (signal?.aborted) return;
            yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          }
        } finally {
          stream.destroy();
        }
      })(),
  };
}

/** Cria uma fonte de leitura em streaming a partir de um Buffer em memória (compatibilidade). */
export function createBufferBackupSource(rawBuffer: Buffer): BackupByteSource {
  return {
    sizeBytes: rawBuffer.length,
    openStream: () =>
      (async function* () {
        const CHUNK = 256 * 1024;
        for (let offset = 0; offset < rawBuffer.length; offset += CHUNK) {
          yield rawBuffer.subarray(offset, Math.min(rawBuffer.length, offset + CHUNK));
        }
      })(),
  };
}

export interface ColumnTypeMeta {
  dataType: string;
  udtName: string;
}

export interface BackupSequenceMeta {
  tableName: string;
  columnName: string;
  sequenceName: string;
  lastValue: number;
}

export interface FullDatabaseBackupPayload {
  format: 'financepro-full-db-backup';
  version: '1.0';
  createdAt: string;
  createdBy: string;
  databaseName: string;
  includesUsersAndGroups: boolean;
  includesAuditLogs: boolean;
  tableOrder: string[];
  sequences: BackupSequenceMeta[];
  tableRowCounts: Record<string, number>;
  columnTypes: Record<string, Record<string, ColumnTypeMeta>>;
  tables: Record<string, Array<Record<string, unknown>>>;
  checksumSha256: string;
}

export interface BackupInspectionResult {
  valid: boolean;
  format: string;
  version: string;
  createdAt: string;
  createdBy: string;
  databaseName: string;
  includesUsersAndGroups: boolean;
  includesAuditLogs: boolean;
  checksumValid: boolean;
  checksumSha256: string;
  totalTables: number;
  totalRows: number;
  usersCount: number;
  userGroupsCount: number;
  tableRowCounts: Record<string, number>;
  missingInTargetSchema: string[];
  warnings: string[];
}

export interface CreatedBackupArtifact {
  fileName: string;
  mimeType: string;
  compressed: boolean;
  /** Caminho do arquivo temporário em disco quando `keepTempFile: true`; caso contrário `null`. */
  filePath: string | null;
  /** Remove o arquivo temporário (idempotente). */
  cleanup: () => Promise<void>;
  sizeBytes: number;
  sha256Hash: string;
  totalTables: number;
  totalRows: number;
  usersCount: number;
  userGroupsCount: number;
  tableRowCounts: Record<string, number>;
  localVaultSha256: string;
  localVaultUri: string;
}

type SqlQueryRunner = { query: typeof pool.query };

function quoteIdent(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Identificador SQL inválido: ${name}`);
  }
  return `"${name}"`;
}

async function getPublicBaseTables(runner: SqlQueryRunner = pool): Promise<string[]> {
  const res = await runner.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name ASC;`
  );
  return res.rows.map((r) => r.table_name);
}

async function resolveTopologicalTableOrder(
  tableNames: string[],
  runner: SqlQueryRunner = pool
): Promise<string[]> {
  const tableSet = new Set(tableNames);
  const fkRes = await runner.query<{ child_table: string; parent_table: string }>(
    `SELECT DISTINCT
       c_child.relname AS child_table,
       c_parent.relname AS parent_table
     FROM pg_constraint con
     JOIN pg_class c_child ON c_child.oid = con.conrelid
     JOIN pg_class c_parent ON c_parent.oid = con.confrelid
     WHERE con.contype = 'f'
       AND con.connamespace = 'public'::regnamespace
       AND c_child.relkind = 'r'
       AND c_parent.relkind = 'r';`
  );

  // parent -> children adjacency list
  const childrenMap = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();

  for (const t of tableNames) {
    childrenMap.set(t, new Set());
    inDegree.set(t, 0);
  }

  for (const edge of fkRes.rows) {
    const parent = edge.parent_table;
    const child = edge.child_table;
    if (!tableSet.has(parent) || !tableSet.has(child) || parent === child) continue;
    const set = childrenMap.get(parent)!;
    if (!set.has(child)) {
      set.add(child);
      inDegree.set(child, (inDegree.get(child) || 0) + 1);
    }
  }

  // Prefer core identity tables first among 0-indegree roots
  const priorityWeight = (t: string): number => {
    if (t === 'units') return 0;
    if (t === 'user_groups') return 1;
    if (t === 'users') return 2;
    if (t === 'roles_catalog' || t === 'departments') return 3;
    return 10;
  };

  const queue = tableNames
    .filter((t) => (inDegree.get(t) || 0) === 0)
    .sort((a, b) => priorityWeight(a) - priorityWeight(b) || a.localeCompare(b));

  const ordered: string[] = [];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    ordered.push(current);

    const kids = Array.from(childrenMap.get(current) || []).sort();
    for (const child of kids) {
      const nextDeg = (inDegree.get(child) || 0) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg <= 0 && !visited.has(child)) {
        queue.push(child);
        queue.sort((a, b) => priorityWeight(a) - priorityWeight(b) || a.localeCompare(b));
      }
    }
  }

  // Fallback for any cyclic edges
  for (const t of tableNames) {
    if (!visited.has(t)) ordered.push(t);
  }

  return ordered;
}

async function getColumnsMetadataByTable(
  runner: SqlQueryRunner = pool
): Promise<Record<string, Record<string, ColumnTypeMeta>>> {
  const res = await runner.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    udt_name: string;
  }>(
    `SELECT table_name, column_name, data_type, udt_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
     ORDER BY table_name, ordinal_position;`
  );

  const map: Record<string, Record<string, ColumnTypeMeta>> = {};
  for (const row of res.rows) {
    if (!map[row.table_name]) map[row.table_name] = {};
    map[row.table_name][row.column_name] = {
      dataType: row.data_type,
      udtName: row.udt_name,
    };
  }
  return map;
}

async function getAllPublicSerialSequences(
  runner: { query: typeof pool.query } = pool
): Promise<Array<{ tableName: string; columnName: string; sequenceName: string }>> {
  const res = await runner.query<{
    table_name: string;
    column_name: string;
    seq_name: string;
  }>(
    `SELECT
       table_name,
       column_name,
       pg_get_serial_sequence(quote_ident(table_schema) || '.' || quote_ident(table_name), column_name) AS seq_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND pg_get_serial_sequence(quote_ident(table_schema) || '.' || quote_ident(table_name), column_name) IS NOT NULL
     ORDER BY table_name ASC, column_name ASC;`
  );
  return res.rows.map((r) => ({
    tableName: r.table_name,
    columnName: r.column_name,
    sequenceName: r.seq_name,
  }));
}

export async function getDatabaseInventory(): Promise<{
  databaseName: string;
  totalTables: number;
  totalRows: number;
  usersCount: number;
  userGroupsCount: number;
  tables: Array<{ tableName: string; rowCount: number }>;
}> {
  const tableNames = await getPublicBaseTables();
  const dbRes = await pool.query<{ db: string }>('SELECT current_database() AS db;');
  const databaseName = dbRes.rows[0]?.db || 'financepro';

  const countMap = new Map<string, number>();
  if (tableNames.length > 0) {
    const unionSql = tableNames
      .map((t) => `SELECT '${t}'::text AS table_name, COUNT(*)::bigint AS cnt FROM ${quoteIdent(t)}`)
      .join(' UNION ALL ');
    const cntRes = await pool.query<{ table_name: string; cnt: string }>(unionSql);
    for (const row of cntRes.rows) {
      countMap.set(row.table_name, Number(row.cnt || 0));
    }
  }

  const tables: Array<{ tableName: string; rowCount: number }> = [];
  let totalRows = 0;
  let usersCount = 0;
  let userGroupsCount = 0;

  for (const tableName of tableNames) {
    const rowCount = countMap.get(tableName) ?? 0;
    tables.push({ tableName, rowCount });
    totalRows += rowCount;
    if (tableName === 'users') usersCount = rowCount;
    if (tableName === 'user_groups') userGroupsCount = rowCount;
  }

  return {
    databaseName,
    totalTables: tables.length,
    totalRows,
    usersCount,
    userGroupsCount,
    tables,
  };
}

function serializeRowForBackup(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (Buffer.isBuffer(v)) {
      out[k] = { __fpByteaBase64: v.toString('base64') };
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function writeTextToStream(
  stream: Writable,
  text: string,
  getPipelineError: () => Error | null
): Promise<void> {
  const existingErr = getPipelineError();
  if (existingErr) throw existingErr;
  if (stream.write(text, 'utf8')) return;

  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      const err = getPipelineError();
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      const err = getPipelineError();
      reject(err ?? new Error('Stream de gravação do backup foi encerrado inesperadamente.'));
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

const DEFAULT_BACKUP_CURSOR_BATCH_SIZE = 250;

export async function createFullDatabaseBackup(options?: {
  createdBy?: string;
  includeUsersAndGroups?: boolean;
  includeAuditLogs?: boolean;
  compressGzip?: boolean;
  saveToLocalVault?: boolean;
  fileNamePrefix?: string;
  /** Mantém o arquivo temporário em disco para streaming HTTP (o chamador deve invocar `artifact.cleanup()`). */
  keepTempFile?: boolean;
  /** Quantidade de linhas lidas por lote via cursor PostgreSQL (padrão: 250). */
  batchSize?: number;
  /** Pool PostgreSQL alternativo (usado em testes isolados; padrão: pool da aplicação). */
  dbPool?: Pool;
}): Promise<CreatedBackupArtifact> {
  const activePool = options?.dbPool ?? pool;
  const createdBy = options?.createdBy || 'Sistema';
  const includeUsersAndGroups = options?.includeUsersAndGroups !== false;
  const includeAuditLogs = options?.includeAuditLogs !== false;
  const compressGzip = options?.compressGzip !== false;
  const saveToLocalVault = options?.saveToLocalVault !== false;
  const keepTempFile = options?.keepTempFile === true;
  const batchSize = Math.max(1, Math.min(5000, Math.floor(options?.batchSize ?? DEFAULT_BACKUP_CURSOR_BATCH_SIZE)));

  const createdAt = new Date().toISOString();
  const stamp = createdAt
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .slice(0, 19);
  const prefix = (options?.fileNamePrefix || 'financepro_full_backup').replace(/[^a-zA-Z0-9_-]/g, '_');
  const ext = compressGzip ? 'fpbackup.json.gz' : 'fpbackup.json';
  const fileName = `${prefix}_${stamp}.${ext}`;
  const mimeType = compressGzip ? 'application/gzip' : 'application/json';
  const tempFilePath = path.join(os.tmpdir(), `fp-backup-export-${crypto.randomUUID()}.${ext}`);

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fs.promises.unlink(tempFilePath).catch(() => {});
  };

  const fileHasher = crypto.createHash('sha256');
  let sizeBytes = 0;

  const countAndHash = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      fileHasher.update(chunk);
      sizeBytes += chunk.length;
      callback(null, chunk);
    },
  });

  const fileOut = fs.createWriteStream(tempFilePath);
  const writerStream: Writable = compressGzip ? zlib.createGzip({ level: 6 }) : countAndHash;

  let pipelineError: Error | null = null;
  const pipelineDone = (
    compressGzip
      ? pipeline(writerStream as zlib.Gzip, countAndHash, fileOut)
      : pipeline(countAndHash, fileOut)
  ).catch((err) => {
    pipelineError = err instanceof Error ? err : new Error(String(err));
  });

  const getPipelineError = () => pipelineError;
  const writeText = (text: string) => writeTextToStream(writerStream, text, getPipelineError);

  const tableRowCounts: Record<string, number> = {};
  const sequences: BackupSequenceMeta[] = [];
  let tableOrder: string[] = [];
  let totalRows = 0;
  let usersCount = 0;
  let userGroupsCount = 0;

  let writerEnded = false;

  try {
    const client = await activePool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const allTables = await getPublicBaseTables(client);
      const columnTypes = await getColumnsMetadataByTable(client);
      const dbRes = await client.query<{ db: string }>('SELECT current_database() AS db;');
      const serialSequences = await getAllPublicSerialSequences(client);
      tableOrder = await resolveTopologicalTableOrder(allTables, client);
      const databaseName = dbRes.rows[0]?.db || 'financepro';

      const seqByTable = new Map<string, Array<{ columnName: string; sequenceName: string }>>();
      for (const seq of serialSequences) {
        const arr = seqByTable.get(seq.tableName) || [];
        arr.push({ columnName: seq.columnName, sequenceName: seq.sequenceName });
        seqByTable.set(seq.tableName, arr);
      }

      // Emite tableOrder antes de tables para que scanBackupStream valide o checksum em 1 passagem.
      const headerPrefix =
        `{"format":"financepro-full-db-backup","version":"1.0"` +
        `,"createdAt":${JSON.stringify(createdAt)}` +
        `,"createdBy":${JSON.stringify(createdBy)}` +
        `,"databaseName":${JSON.stringify(databaseName)}` +
        `,"includesUsersAndGroups":${JSON.stringify(includeUsersAndGroups)}` +
        `,"includesAuditLogs":${JSON.stringify(includeAuditLogs)}` +
        `,"tableOrder":${JSON.stringify(tableOrder)}` +
        `,"columnTypes":${JSON.stringify(columnTypes)}` +
        `,"tables":{`;
      await writeText(headerPrefix);

      const canonicalHasher = crypto.createHash('sha256');
      canonicalHasher.update(`{"tableOrder":${JSON.stringify(tableOrder)},"tables":{`, 'utf8');

      for (let tIdx = 0; tIdx < tableOrder.length; tIdx++) {
        const tableName = tableOrder[tIdx];
        const skipRows =
          (!includeUsersAndGroups && (tableName === 'users' || tableName === 'user_groups')) ||
          (!includeAuditLogs && tableName === 'audit_logs');

        const cols = Object.keys(columnTypes[tableName] || {});
        const tableSeqs = seqByTable.get(tableName) || [];

        const tableOpen = `${tIdx > 0 ? ',' : ''}${JSON.stringify(tableName)}:[`;
        canonicalHasher.update(tableOpen, 'utf8');
        await writeText(tableOpen);

        if (skipRows) {
          tableRowCounts[tableName] = 0;
          for (const seq of tableSeqs) {
            const maxRes = await client.query<{ max_val: string | null }>(
              `SELECT COALESCE(MAX(${quoteIdent(seq.columnName)}), 0)::text AS max_val FROM ${quoteIdent(tableName)};`
            );
            sequences.push({
              tableName,
              columnName: seq.columnName,
              sequenceName: seq.sequenceName,
              lastValue: Number(maxRes.rows[0]?.max_val || 0),
            });
          }
        } else {
          const orderCol = cols.includes('id') ? ' ORDER BY "id" ASC' : '';
          const tableSeqMax = tableSeqs.map(() => 0);
          let rowCount = 0;

          await client.query(
            `DECLARE fp_backup_cursor NO SCROLL CURSOR FOR SELECT * FROM ${quoteIdent(tableName)}${orderCol};`
          );
          try {
            while (true) {
              const fetchRes = await client.query<Record<string, unknown>>(
                `FETCH FORWARD ${batchSize} FROM fp_backup_cursor;`
              );
              if (fetchRes.rows.length === 0) break;

              for (const rawRow of fetchRes.rows) {
                const row = serializeRowForBackup(rawRow);
                const serializedRow = JSON.stringify(row);
                const rowPiece = rowCount > 0 ? `,${serializedRow}` : serializedRow;
                canonicalHasher.update(rowPiece, 'utf8');
                await writeText(rowPiece);

                rowCount++;
                for (let sIdx = 0; sIdx < tableSeqs.length; sIdx++) {
                  const num = Number(row[tableSeqs[sIdx].columnName] || 0);
                  if (Number.isFinite(num) && num > tableSeqMax[sIdx]) {
                    tableSeqMax[sIdx] = num;
                  }
                }
              }
            }
          } finally {
            await client.query('CLOSE fp_backup_cursor;').catch(() => {});
          }

          tableRowCounts[tableName] = rowCount;
          totalRows += rowCount;
          if (tableName === 'users') usersCount = rowCount;
          if (tableName === 'user_groups') userGroupsCount = rowCount;

          for (let sIdx = 0; sIdx < tableSeqs.length; sIdx++) {
            sequences.push({
              tableName,
              columnName: tableSeqs[sIdx].columnName,
              sequenceName: tableSeqs[sIdx].sequenceName,
              lastValue: tableSeqMax[sIdx],
            });
          }
        }

        canonicalHasher.update(']', 'utf8');
        await writeText(']');
      }

      await client.query('COMMIT');
      inTx = false;

      canonicalHasher.update('}}', 'utf8');
      const checksumSha256 = canonicalHasher.digest('hex');

      const footer =
        `}` +
        `,"tableRowCounts":${JSON.stringify(tableRowCounts)}` +
        `,"sequences":${JSON.stringify(sequences)}` +
        `,"checksumSha256":${JSON.stringify(checksumSha256)}` +
        `}`;
      await writeText(footer);

      writerEnded = true;
      writerStream.end();
      await pipelineDone;
      if (pipelineError) throw pipelineError;
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }

    const sha256Hash = fileHasher.digest('hex');

    let localVaultSha256 = '';
    let localVaultUri = '';
    if (saveToLocalVault) {
      const stored = await putBucketObjectFromFile(tempFilePath, {
        folderPath: 'bucketdainvicta/GOVERNANCE/BACKUPS',
        mimeType,
        originalName: fileName,
      });
      localVaultSha256 = stored.sha256Hash;
      localVaultUri = stored.storageUri;
    }

    if (!keepTempFile) {
      await cleanup();
    }

    return {
      fileName,
      mimeType,
      compressed: compressGzip,
      filePath: keepTempFile ? tempFilePath : null,
      cleanup,
      sizeBytes,
      sha256Hash,
      totalTables: tableOrder.length,
      totalRows,
      usersCount,
      userGroupsCount,
      tableRowCounts,
      localVaultSha256,
      localVaultUri,
    };
  } catch (err) {
    if (!writerEnded) {
      writerStream.destroy(err instanceof Error ? err : new Error(String(err)));
      await pipelineDone;
    }
    await cleanup();
    throw err;
  }
}

export function decodeBackupBuffer(rawBuffer: Buffer): FullDatabaseBackupPayload {
  let text: string;
  // Check gzip magic bytes 0x1f 0x8b
  if (rawBuffer.length >= 2 && rawBuffer[0] === 0x1f && rawBuffer[1] === 0x8b) {
    text = zlib.gunzipSync(rawBuffer).toString('utf8');
  } else {
    text = rawBuffer.toString('utf8');
  }

  const parsed = JSON.parse(text) as FullDatabaseBackupPayload;
  if (!parsed || parsed.format !== 'financepro-full-db-backup' || !parsed.tables || !Array.isArray(parsed.tableOrder)) {
    throw new Error('Arquivo de backup inválido ou incompatível com o formato FinancePro.');
  }
  return parsed;
}

interface ScannedBackupMetadata {
  format: string;
  version: string;
  createdAt: string;
  createdBy: string;
  databaseName: string;
  includesUsersAndGroups: boolean;
  includesAuditLogs: boolean;
  tableOrder: string[];
  checksumSha256: string;
  computedChecksum: string;
  observedRowCounts: Map<string, number>;
  stagedTables: Map<string, { filePath: string; rowCount: number }>;
}

async function closeWriteStream(ws: fs.WriteStream): Promise<void> {
  if (ws.closed) return;
  await new Promise<void>((resolve, reject) => {
    const onFinish = () => {
      ws.off('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      ws.off('finish', onFinish);
      reject(err);
    };
    ws.once('finish', onFinish);
    ws.once('error', onError);
    ws.end();
  });
}

/**
 * Percorre o backup em streaming (gunzip + parser JSON incremental) calculando o checksum SHA-256
 * canônico e contagens por tabela sem manter `tables` em memória. Opcionalmente grava cada tabela
 * elegível em arquivos NDJSON temporários (1 arquivo aberto por vez) para restauração em ordem topológica.
 */
async function scanBackupStream(
  source: BackupByteSource,
  opts?: {
    stagingDir?: string;
    stageableTables?: Set<string>;
    knownTableOrder?: string[];
  }
): Promise<ScannedBackupMetadata> {
  let format = '';
  let version = '';
  let createdAt = '';
  let createdBy = '';
  let databaseName = '';
  let includesUsersAndGroups = false;
  let includesAuditLogs = false;
  let tableOrder: string[] | null = opts?.knownTableOrder ?? null;
  let checksumSha256 = '';
  let hasTablesObject = false;

  const observedRowCounts = new Map<string, number>();
  const stagedTables = new Map<string, { filePath: string; rowCount: number }>();

  let hasher: crypto.Hash | null = null;
  let needsChecksumSecondPass = false;
  let tableIndexInJson = 0;
  let rowIndexInTable = 0;

  let activeWriteStream: fs.WriteStream | null = null;
  let activeStagePath = '';
  let activeStageCount = 0;

  const stageable = opts?.stagingDir && opts?.stageableTables ? opts.stageableTables : null;

  try {
    await parseBackupJsonStream(openDecodedBackupStream(source.openStream()), {
      onRootField(key, value) {
        switch (key) {
          case 'format':
            format = typeof value === 'string' ? value : '';
            break;
          case 'version':
            version = typeof value === 'string' ? value : '';
            break;
          case 'createdAt':
            createdAt = typeof value === 'string' ? value : '';
            break;
          case 'createdBy':
            createdBy = typeof value === 'string' ? value : '';
            break;
          case 'databaseName':
            databaseName = typeof value === 'string' ? value : '';
            break;
          case 'includesUsersAndGroups':
            includesUsersAndGroups = Boolean(value);
            break;
          case 'includesAuditLogs':
            includesAuditLogs = Boolean(value);
            break;
          case 'tableOrder':
            if (Array.isArray(value)) {
              tableOrder = value.map((v) => String(v));
            }
            break;
          case 'checksumSha256':
            checksumSha256 = typeof value === 'string' ? value : '';
            break;
        }
      },
      onTablesStart() {
        hasTablesObject = true;
        tableIndexInJson = 0;
        if (tableOrder !== null) {
          hasher = crypto.createHash('sha256');
          hasher.update(`{"tableOrder":${JSON.stringify(tableOrder)},"tables":{`, 'utf8');
        } else {
          // Caso raro em que `tables` aparece antes de `tableOrder` no JSON.
          needsChecksumSecondPass = true;
        }
      },
      onTableStart(tableName) {
        observedRowCounts.set(tableName, 0);
        rowIndexInTable = 0;
        if (hasher) {
          if (tableIndexInJson > 0) hasher.update(',', 'utf8');
          hasher.update(`${JSON.stringify(tableName)}:[`, 'utf8');
        }
        tableIndexInJson++;

        if (stageable && opts?.stagingDir && stageable.has(tableName) && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) {
          activeStagePath = path.join(opts.stagingDir, `${tableName}.ndjson`);
          activeStageCount = 0;
          activeWriteStream = fs.createWriteStream(activeStagePath, { encoding: 'utf8' });
        }
      },
      async onTableRow(tableName, row) {
        observedRowCounts.set(tableName, (observedRowCounts.get(tableName) || 0) + 1);
        const serialized = JSON.stringify(row);
        if (hasher) {
          if (rowIndexInTable > 0) hasher.update(',', 'utf8');
          hasher.update(serialized, 'utf8');
        }
        rowIndexInTable++;

        if (activeWriteStream) {
          activeStageCount++;
          if (!activeWriteStream.write(`${serialized}\n`)) {
            await once(activeWriteStream, 'drain');
          }
        }
      },
      async onTableEnd(tableName) {
        if (hasher) {
          hasher.update(']', 'utf8');
        }
        if (activeWriteStream) {
          const ws = activeWriteStream;
          const stagePath = activeStagePath;
          const count = activeStageCount;
          activeWriteStream = null;
          activeStagePath = '';
          activeStageCount = 0;
          await closeWriteStream(ws);
          if (count > 0) {
            stagedTables.set(tableName, { filePath: stagePath, rowCount: count });
          } else {
            await fs.promises.unlink(stagePath).catch(() => {});
          }
        }
      },
      onTableNonArray(tableName, value) {
        if (hasher) {
          if (tableIndexInJson > 0) hasher.update(',', 'utf8');
          hasher.update(`${JSON.stringify(tableName)}:${JSON.stringify(value)}`, 'utf8');
        }
        tableIndexInJson++;
      },
      onTablesEnd() {
        if (hasher) {
          hasher.update('}}', 'utf8');
        }
      },
    });
  } catch (err) {
    const ws = activeWriteStream as fs.WriteStream | null;
    if (ws) {
      ws.destroy();
      activeWriteStream = null;
    }
    throw err;
  }

  if (format !== 'financepro-full-db-backup' || !hasTablesObject || !Array.isArray(tableOrder)) {
    throw new Error('Arquivo de backup inválido ou incompatível com o formato FinancePro.');
  }

  const finalHasher = hasher as crypto.Hash | null;
  let computedChecksum = finalHasher ? finalHasher.digest('hex') : '';
  if (needsChecksumSecondPass) {
    const second = await scanBackupStream(source, { knownTableOrder: tableOrder });
    computedChecksum = second.computedChecksum;
  }

  return {
    format,
    version,
    createdAt,
    createdBy,
    databaseName,
    includesUsersAndGroups,
    includesAuditLogs,
    tableOrder,
    checksumSha256,
    computedChecksum,
    observedRowCounts,
    stagedTables,
  };
}

function buildInspectionResult(
  scanned: ScannedBackupMetadata,
  existingTables: Set<string>
): BackupInspectionResult {
  const checksumValid = Boolean(scanned.checksumSha256 && scanned.checksumSha256 === scanned.computedChecksum);
  const missingInTargetSchema = scanned.tableOrder.filter((t) => !existingTables.has(t));

  const tableRowCounts: Record<string, number> = {};
  let totalRows = 0;
  for (const t of scanned.tableOrder) {
    const count = scanned.observedRowCounts.get(t) ?? 0;
    tableRowCounts[t] = count;
    totalRows += count;
  }

  const usersCount = tableRowCounts.users || 0;
  const userGroupsCount = tableRowCounts.user_groups || 0;

  const warnings: string[] = [];
  if (!checksumValid) {
    warnings.push('O checksum SHA-256 interno do backup não confere. O arquivo pode ter sido alterado.');
  }
  if (missingInTargetSchema.length > 0) {
    warnings.push(`Tabelas ausentes no schema atual (serão ignoradas): ${missingInTargetSchema.join(', ')}`);
  }
  if (!scanned.includesUsersAndGroups || (usersCount === 0 && userGroupsCount === 0)) {
    warnings.push('Este backup não contém registros de usuários ou grupos RBAC.');
  }

  return {
    valid: checksumValid && scanned.tableOrder.length > 0,
    format: scanned.format,
    version: scanned.version,
    createdAt: scanned.createdAt,
    createdBy: scanned.createdBy,
    databaseName: scanned.databaseName,
    includesUsersAndGroups: scanned.includesUsersAndGroups,
    includesAuditLogs: scanned.includesAuditLogs,
    checksumValid,
    checksumSha256: scanned.checksumSha256,
    totalTables: scanned.tableOrder.length,
    totalRows,
    usersCount,
    userGroupsCount,
    tableRowCounts,
    missingInTargetSchema,
    warnings,
  };
}

/**
 * Valida um arquivo de backup em streaming (gunzip + parser JSON incremental),
 * calculando o checksum SHA-256 canônico e o resumo por tabela com memória constante.
 */
export async function inspectBackupStream(
  source: BackupByteSource,
  options?: { dbPool?: Pool }
): Promise<BackupInspectionResult> {
  const activePool = options?.dbPool ?? pool;
  const [scanned, existingTableList] = await Promise.all([
    scanBackupStream(source),
    getPublicBaseTables(activePool),
  ]);
  return buildInspectionResult(scanned, new Set(existingTableList));
}

export async function inspectBackupBuffer(rawBuffer: Buffer): Promise<{
  payload: FullDatabaseBackupPayload;
  inspection: BackupInspectionResult;
}> {
  const payload = decodeBackupBuffer(rawBuffer);
  const canonicalData = JSON.stringify({ tableOrder: payload.tableOrder, tables: payload.tables });
  const computedChecksum = crypto.createHash('sha256').update(canonicalData, 'utf8').digest('hex');
  const checksumValid = Boolean(payload.checksumSha256 && payload.checksumSha256 === computedChecksum);

  const existingTables = new Set(await getPublicBaseTables());
  const missingInTargetSchema = payload.tableOrder.filter((t) => !existingTables.has(t));

  const tableRowCounts: Record<string, number> = {};
  let totalRows = 0;
  for (const t of payload.tableOrder) {
    const count = Array.isArray(payload.tables[t]) ? payload.tables[t].length : 0;
    tableRowCounts[t] = count;
    totalRows += count;
  }

  const usersCount = tableRowCounts.users || 0;
  const userGroupsCount = tableRowCounts.user_groups || 0;

  const warnings: string[] = [];
  if (!checksumValid) {
    warnings.push('O checksum SHA-256 interno do backup não confere. O arquivo pode ter sido alterado.');
  }
  if (missingInTargetSchema.length > 0) {
    warnings.push(`Tabelas ausentes no schema atual (serão ignoradas): ${missingInTargetSchema.join(', ')}`);
  }
  if (!payload.includesUsersAndGroups || (usersCount === 0 && userGroupsCount === 0)) {
    warnings.push('Este backup não contém registros de usuários ou grupos RBAC.');
  }

  return {
    payload,
    inspection: {
      valid: checksumValid && payload.tableOrder.length > 0,
      format: payload.format,
      version: payload.version,
      createdAt: payload.createdAt,
      createdBy: payload.createdBy,
      databaseName: payload.databaseName,
      includesUsersAndGroups: payload.includesUsersAndGroups,
      includesAuditLogs: payload.includesAuditLogs,
      checksumValid,
      checksumSha256: payload.checksumSha256,
      totalTables: payload.tableOrder.length,
      totalRows,
      usersCount,
      userGroupsCount,
      tableRowCounts,
      missingInTargetSchema,
      warnings,
    },
  };
}

function buildInsertSqlAndParams(
  tableName: string,
  cols: string[],
  rows: Array<Record<string, unknown>>,
  colMeta: Record<string, ColumnTypeMeta>
): { sql: string; values: unknown[] } {
  const values: unknown[] = [];
  const rowPlaceholders: string[] = [];
  let paramIdx = 1;

  for (const row of rows) {
    const colPlaceholders: string[] = [];
    for (const col of cols) {
      const meta = colMeta[col];
      const rawVal = row[col] === undefined ? null : row[col];

      if (rawVal !== null && typeof rawVal === 'object' && '__fpByteaBase64' in (rawVal as Record<string, unknown>)) {
        const b64 = String((rawVal as { __fpByteaBase64: string }).__fpByteaBase64 || '');
        values.push(Buffer.from(b64, 'base64'));
        colPlaceholders.push(`$${paramIdx++}`);
      } else if (meta && (meta.udtName === 'jsonb' || meta.udtName === 'json')) {
        values.push(rawVal === null ? null : JSON.stringify(rawVal));
        colPlaceholders.push(`$${paramIdx++}::${meta.udtName}`);
      } else {
        values.push(rawVal);
        colPlaceholders.push(`$${paramIdx++}`);
      }
    }
    rowPlaceholders.push(`(${colPlaceholders.join(', ')})`);
  }

  const colList = cols.map(quoteIdent).join(', ');
  const sql = `INSERT INTO ${quoteIdent(tableName)} (${colList}) VALUES ${rowPlaceholders.join(', ')};`;
  return { sql, values };
}

async function insertRowsInBatches(
  client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  tableName: string,
  cols: string[],
  rows: Array<Record<string, unknown>>,
  colMeta: Record<string, ColumnTypeMeta>
): Promise<void> {
  if (rows.length === 0 || cols.length === 0) return;
  const maxRowsPerBatch = Math.max(1, Math.min(200, Math.floor(25000 / cols.length)));
  for (let i = 0; i < rows.length; i += maxRowsPerBatch) {
    const chunk = rows.slice(i, i + maxRowsPerBatch);
    const { sql, values } = buildInsertSqlAndParams(tableName, cols, chunk, colMeta);
    await client.query(sql, values);
  }
}

async function insertStagedTableFromNdjson(
  client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  tableName: string,
  filePath: string,
  colMeta: Record<string, ColumnTypeMeta>
): Promise<number> {
  const rs = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input: rs, crlfDelay: Infinity });

  let cols: string[] | null = null;
  let maxRowsPerBatch = 100;
  let batch: Array<Record<string, unknown>> = [];
  let inserted = 0;

  try {
    for await (const line of rl) {
      if (!line) continue;
      const row = JSON.parse(line) as Record<string, unknown>;
      if (cols === null) {
        const sampleKeys = Object.keys(row || {});
        cols = sampleKeys.filter((c) => c in colMeta);
        if (cols.length === 0) return 0;
        maxRowsPerBatch = Math.max(1, Math.min(200, Math.floor(25000 / cols.length)));
      }
      batch.push(row);
      if (batch.length >= maxRowsPerBatch) {
        const { sql, values } = buildInsertSqlAndParams(tableName, cols, batch, colMeta);
        await client.query(sql, values);
        inserted += batch.length;
        batch = [];
      }
    }

    if (batch.length > 0 && cols && cols.length > 0) {
      const { sql, values } = buildInsertSqlAndParams(tableName, cols, batch, colMeta);
      await client.query(sql, values);
      inserted += batch.length;
    }

    return inserted;
  } finally {
    rl.close();
    rs.destroy();
  }
}

export async function restoreFullDatabaseBackupFromStream(
  source: BackupByteSource,
  options: {
    actorName: string;
    actorUserId?: number | null;
    restoreUsersAndGroups?: boolean;
    preserveBackupConfig?: boolean;
    /** Pool PostgreSQL alternativo (usado em testes isolados; padrão: pool da aplicação). */
    dbPool?: Pool;
  }
): Promise<{
  restoredTables: number;
  restoredRows: number;
  usersRestored: number;
  userGroupsRestored: number;
  preRestoreSnapshotFileName: string;
  preRestoreSnapshotSha256: string;
  preRestoreSnapshotUri: string;
  warnings: string[];
}> {
  const activePool = options.dbPool ?? pool;
  const restoreUsersAndGroups = options.restoreUsersAndGroups !== false;
  const preserveBackupConfig = options.preserveBackupConfig !== false;

  const [currentTables, currentColumnsByTable] = await Promise.all([
    getPublicBaseTables(activePool),
    getColumnsMetadataByTable(activePool),
  ]);
  const currentTableSet = new Set(currentTables);
  const currentTopoOrder = await resolveTopologicalTableOrder(currentTables, activePool);

  // Seleciona apenas tabelas que realmente serão restauradas para staging em disco temporário
  const stageableTables = new Set<string>();
  for (const t of currentTables) {
    if (preserveBackupConfig && (t === 'backup_schedules' || t === 'backup_executions')) continue;
    if (!restoreUsersAndGroups && (t === 'users' || t === 'user_groups')) continue;
    stageableTables.add(t);
  }

  const stagingDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fp-backup-restore-'));
  try {
    const scanned = await scanBackupStream(source, { stagingDir, stageableTables });
    const inspection = buildInspectionResult(scanned, currentTableSet);
    if (!inspection.checksumValid) {
      throw new Error('Restauração abortada: falha na verificação de integridade SHA-256 do arquivo de backup.');
    }

    // 1. Automatic pre-restore safety snapshot before altering any table
    const safetySnapshot = await createFullDatabaseBackup({
      createdBy: `${options.actorName} (Pré-Restore Automático)`,
      includeUsersAndGroups: true,
      includeAuditLogs: true,
      compressGzip: true,
      saveToLocalVault: true,
      fileNamePrefix: 'financepro_pre_restore_snapshot',
      dbPool: activePool,
    });

    // Preserve backup_schedules / backup_executions and optionally users/user_groups if requested
    const client = await activePool.connect();
    try {
      let preservedSchedules: Array<Record<string, unknown>> = [];
      let preservedExecutions: Array<Record<string, unknown>> = [];
      let preservedGroups: Array<Record<string, unknown>> = [];
      let preservedUsers: Array<Record<string, unknown>> = [];

      if (preserveBackupConfig) {
        if (currentTableSet.has('backup_schedules')) {
          preservedSchedules = (await client.query('SELECT * FROM "backup_schedules" ORDER BY id ASC')).rows;
        }
        if (currentTableSet.has('backup_executions')) {
          preservedExecutions = (await client.query('SELECT * FROM "backup_executions" ORDER BY id ASC')).rows;
        }
      }

      if (!restoreUsersAndGroups) {
        if (currentTableSet.has('user_groups')) {
          preservedGroups = (await client.query('SELECT * FROM "user_groups" ORDER BY id ASC')).rows;
        }
        if (currentTableSet.has('users')) {
          preservedUsers = (await client.query('SELECT * FROM "users" ORDER BY id ASC')).rows;
        }
      }

      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.audit_skip', '1', true);`);

      // Delete in reverse topological order (children before parents) using DELETE FROM
      // so non-owner Cloud SQL runtime roles (which lack TRUNCATE privilege) can restore cleanly.
      const deleteOrder = [...currentTopoOrder].reverse();
      if (deleteOrder.length > 0) {
        const deleteStatements = deleteOrder.map((t) => `DELETE FROM ${quoteIdent(t)};`).join('\n        ');
        await client.query(`DO $$\n      BEGIN\n        ${deleteStatements}\n      END $$;`);
      }

      // Build insertion order: prefer current DB topological order intersected with backup tables
      const backupTableSet = new Set(scanned.tableOrder);
      const insertOrder = currentTopoOrder.filter((t) => backupTableSet.has(t));

      let restoredTables = 0;
      let restoredRows = 0;
      let usersRestored = 0;
      let userGroupsRestored = 0;

      for (const tableName of insertOrder) {
        if (preserveBackupConfig && (tableName === 'backup_schedules' || tableName === 'backup_executions')) {
          continue;
        }
        if (!restoreUsersAndGroups && (tableName === 'users' || tableName === 'user_groups')) {
          continue;
        }

        const colMeta = currentColumnsByTable[tableName] || {};
        const validCols = Object.keys(colMeta);
        if (validCols.length === 0) continue;

        restoredTables++;
        const staged = scanned.stagedTables.get(tableName);
        if (!staged || staged.rowCount === 0) continue;

        const inserted = await insertStagedTableFromNdjson(client, tableName, staged.filePath, colMeta);
        restoredRows += inserted;
        if (tableName === 'users') usersRestored = inserted;
        if (tableName === 'user_groups') userGroupsRestored = inserted;
      }

      // Re-insert preserved user_groups & users if restoreUsersAndGroups === false
      if (!restoreUsersAndGroups) {
        const restoredUnitsRes = await client.query<{ id: number }>('SELECT id FROM "units" ORDER BY id ASC');
        const unitIds = new Set(restoredUnitsRes.rows.map((r) => r.id));
        const fallbackUnitId = restoredUnitsRes.rows[0]?.id ?? null;

        if (preservedGroups.length > 0 && currentColumnsByTable.user_groups) {
          const cols = Object.keys(currentColumnsByTable.user_groups);
          await insertRowsInBatches(client, 'user_groups', cols, preservedGroups, currentColumnsByTable.user_groups);
          userGroupsRestored = preservedGroups.length;
        }
        if (preservedUsers.length > 0 && currentColumnsByTable.users) {
          const groupIdsRes = await client.query<{ id: number }>('SELECT id FROM "user_groups"');
          const validGroupIds = new Set(groupIdsRes.rows.map((r) => r.id));
          const sanitizedUsers = preservedUsers.map((u) => ({
            ...u,
            group_id: u.group_id && validGroupIds.has(Number(u.group_id)) ? u.group_id : null,
            default_unit_id:
              u.default_unit_id && unitIds.has(Number(u.default_unit_id)) ? u.default_unit_id : fallbackUnitId,
          }));
          const cols = Object.keys(currentColumnsByTable.users);
          await insertRowsInBatches(client, 'users', cols, sanitizedUsers, currentColumnsByTable.users);
          usersRestored = sanitizedUsers.length;
        }
      }

      // Re-insert preserved backup_schedules & backup_executions if preserveBackupConfig === true
      if (preserveBackupConfig) {
        const validUsersRes = await client.query<{ id: number }>('SELECT id FROM "users"');
        const validUserIds = new Set(validUsersRes.rows.map((r) => r.id));

        if (preservedSchedules.length > 0 && currentColumnsByTable.backup_schedules) {
          const sanitizedSchedules = preservedSchedules.map((s) => ({
            ...s,
            created_by_user_id:
              s.created_by_user_id && validUserIds.has(Number(s.created_by_user_id))
                ? s.created_by_user_id
                : null,
          }));
          const cols = Object.keys(currentColumnsByTable.backup_schedules);
          await insertRowsInBatches(
            client,
            'backup_schedules',
            cols,
            sanitizedSchedules,
            currentColumnsByTable.backup_schedules
          );
        }

        if (preservedExecutions.length > 0 && currentColumnsByTable.backup_executions) {
          const validSchedsRes = await client.query<{ id: number }>('SELECT id FROM "backup_schedules"');
          const validSchedIds = new Set(validSchedsRes.rows.map((r) => r.id));
          const sanitizedExecs = preservedExecutions.map((e) => ({
            ...e,
            schedule_id:
              e.schedule_id && validSchedIds.has(Number(e.schedule_id)) ? e.schedule_id : null,
            executed_by_user_id:
              e.executed_by_user_id && validUserIds.has(Number(e.executed_by_user_id))
                ? e.executed_by_user_id
                : null,
          }));
          const cols = Object.keys(currentColumnsByTable.backup_executions);
          await insertRowsInBatches(
            client,
            'backup_executions',
            cols,
            sanitizedExecs,
            currentColumnsByTable.backup_executions
          );
        }
      }

      // Reset all serial/identity sequences across public schema in a single server-side block
      await client.query(`
        DO $$
        DECLARE
          rec RECORD;
          max_val BIGINT;
        BEGIN
          FOR rec IN
            SELECT
              table_name,
              column_name,
              pg_get_serial_sequence(quote_ident(table_schema) || '.' || quote_ident(table_name), column_name) AS seq_name
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND pg_get_serial_sequence(quote_ident(table_schema) || '.' || quote_ident(table_name), column_name) IS NOT NULL
          LOOP
            EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM %I', rec.column_name, rec.table_name) INTO max_val;
            IF max_val > 0 THEN
              PERFORM setval(rec.seq_name, max_val, true);
            ELSE
              PERFORM setval(rec.seq_name, 1, false);
            END IF;
          END LOOP;
        END $$;
      `);

      await client.query('COMMIT');

      return {
        restoredTables,
        restoredRows,
        usersRestored,
        userGroupsRestored,
        preRestoreSnapshotFileName: safetySnapshot.fileName,
        preRestoreSnapshotSha256: safetySnapshot.sha256Hash,
        preRestoreSnapshotUri: safetySnapshot.localVaultUri,
        warnings: inspection.warnings,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function restoreFullDatabaseBackup(
  rawBuffer: Buffer,
  options: {
    actorName: string;
    actorUserId?: number | null;
    restoreUsersAndGroups?: boolean;
    preserveBackupConfig?: boolean;
  }
) {
  return restoreFullDatabaseBackupFromStream(createBufferBackupSource(rawBuffer), options);
}

export const BACKUP_TEMP_PREFIXES = [
  'fp-backup-export-',
  'fp-backup-upload-',
  'fp-backup-restore-',
] as const;

export const DEFAULT_BACKUP_TEMP_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 horas

export interface CleanupStaleBackupTempFilesResult {
  scanned: number;
  removed: string[];
  kept: string[];
  errors: number;
}

/**
 * Remove sobras antigas de exportação, upload e staging de restauração em `os.tmpdir()`
 * deixadas após reinícios abruptos (ex.: SIGKILL), preservando entradas recentes em uso.
 */
export async function cleanupStaleBackupTempFiles(options?: {
  tmpDir?: string;
  maxAgeMs?: number;
  nowMs?: number;
}): Promise<CleanupStaleBackupTempFilesResult> {
  const dir = options?.tmpDir || os.tmpdir();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_BACKUP_TEMP_MAX_AGE_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const cutoffMs = nowMs - Math.max(0, maxAgeMs);

  const result: CleanupStaleBackupTempFilesResult = {
    scanned: 0,
    removed: [],
    kept: [],
    errors: 0,
  };

  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return result;
  }

  for (const name of entries) {
    if (!BACKUP_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    result.scanned += 1;
    const fullPath = path.join(dir, name);
    try {
      const stat = await fs.promises.lstat(fullPath);
      if (stat.mtimeMs < cutoffMs) {
        await fs.promises.rm(fullPath, { recursive: true, force: true });
        result.removed.push(name);
      } else {
        result.kept.push(name);
      }
    } catch {
      result.errors += 1;
    }
  }

  return result;
}
