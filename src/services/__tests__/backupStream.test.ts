/**
 * Testes de validação e restauração de backups em streaming (openBucketObjectReader + gunzip + parser JSON incremental).
 * Rodar: npm run test:backup-stream
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { and, eq, inArray } from 'drizzle-orm';
import { Pool } from 'pg';

// Isola o bucket local numa pasta temporária sem R2 e com chave efêmera
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-stream-test-'));
const originalCwd = process.cwd();
process.chdir(tmpDir);
for (const k of ['R2_ACCOUNT_ID', 'R2_ENDPOINT', 'CLOUDFLARE_ACCOUNT_ID']) delete process.env[k];
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { db, pool } = await import('../../db/index.ts');
const { auditLogs, backupExecutions, users } = await import('../../db/schema.ts');
const { signCorporateToken } = await import('../../middleware/auth.ts');
const { registerBackupRoutes } = await import('../../routes/backupRoutes.ts');
const { openDecodedBackupStream, parseBackupJsonStream } = await import('../backupJsonStream.ts');
const { putBucketObject } = await import('../bucketStorage.ts');
const {
  cleanupStaleBackupTempFiles,
  createBucketBackupSource,
  createBufferBackupSource,
  createFileBackupSource,
  createFullDatabaseBackup,
  inspectBackupBuffer,
  inspectBackupStream,
  restoreFullDatabaseBackupFromStream,
} = await import('../databaseBackup.ts');

function buildSyntheticPayload(opts?: {
  tablesBeforeOrder?: boolean;
  tamperChecksum?: boolean;
  rowCount?: number;
}) {
  const rowCount = opts?.rowCount ?? 25;
  const tableOrder = ['units', 'user_groups', 'users', 'tabela_inexistente_teste'];
  const units = Array.from({ length: rowCount }, (_, i) => ({
    id: i + 1,
    name: `Unidade "São Paulo" \\ Centro #${i + 1} — ação & café 🚀`,
    active: i % 2 === 0,
    meta: { nested: [1, 2, { tag: 'a"b\\c' }], ratio: 0.75, empty: null },
  }));
  const userGroups = [{ id: 1, name: 'Administradores', permissions: ['all'] }];
  const users = [
    {
      id: 1,
      name: 'Admin Teste',
      group_id: 1,
      avatar: { __fpByteaBase64: Buffer.from('bytes-binarios-teste').toString('base64') },
    },
  ];
  const tables: Record<string, Array<Record<string, unknown>>> = {
    units,
    user_groups: userGroups,
    users,
    tabela_inexistente_teste: [],
  };

  const canonicalData = JSON.stringify({ tableOrder, tables });
  let checksumSha256 = crypto.createHash('sha256').update(canonicalData, 'utf8').digest('hex');
  if (opts?.tamperChecksum) {
    checksumSha256 = '0'.repeat(64);
  }

  const base = {
    format: 'financepro-full-db-backup',
    version: '1.0',
    createdAt: '2026-12-12T10:00:00.000Z',
    createdBy: 'Teste Automatizado',
    databaseName: 'financepro_test',
    includesUsersAndGroups: true,
    includesAuditLogs: false,
    sequences: [],
    tableRowCounts: {
      units: units.length,
      user_groups: userGroups.length,
      users: users.length,
      tabela_inexistente_teste: 0,
    },
    columnTypes: {},
    checksumSha256,
  };

  if (opts?.tablesBeforeOrder) {
    return {
      format: base.format,
      version: base.version,
      createdAt: base.createdAt,
      createdBy: base.createdBy,
      databaseName: base.databaseName,
      includesUsersAndGroups: base.includesUsersAndGroups,
      includesAuditLogs: base.includesAuditLogs,
      tables,
      tableOrder,
      sequences: base.sequences,
      tableRowCounts: base.tableRowCounts,
      columnTypes: base.columnTypes,
      checksumSha256: base.checksumSha256,
    };
  }

  return {
    ...base,
    tableOrder,
    tables,
  };
}

async function* chunkBuffer(buf: Buffer, chunkSize: number): AsyncGenerator<Buffer> {
  for (let i = 0; i < buf.length; i += chunkSize) {
    yield buf.subarray(i, Math.min(buf.length, i + chunkSize));
  }
}

before(() => {
  // diretório temporário já criado
});

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('parser JSON incremental processa UTF-8 multi-byte, escapes e chunks de 1 e 7 bytes (JSON puro e gzip)', async () => {
  const payload = buildSyntheticPayload({ rowCount: 15 });
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const gzBuf = zlib.gzipSync(jsonBuf);

  for (const [label, buf, step] of [
    ['json-1byte', jsonBuf, 1],
    ['json-7bytes', jsonBuf, 7],
    ['gzip-3bytes', gzBuf, 3],
    ['gzip-64bytes', gzBuf, 64],
  ] as const) {
    const rootFields: Record<string, unknown> = {};
    const collectedRows: Record<string, unknown[]> = {};
    let tablesStarted = false;
    let tablesEnded = false;

    await parseBackupJsonStream(openDecodedBackupStream(chunkBuffer(buf, step)), {
      onRootField(key, value) {
        rootFields[key] = value;
      },
      onTablesStart() {
        tablesStarted = true;
      },
      onTableStart(name) {
        collectedRows[name] = [];
      },
      onTableRow(name, row) {
        collectedRows[name].push(row);
      },
      onTablesEnd() {
        tablesEnded = true;
      },
    });

    assert.equal(tablesStarted, true, label);
    assert.equal(tablesEnded, true, label);
    assert.equal(rootFields.format, 'financepro-full-db-backup', label);
    assert.equal(rootFields.checksumSha256, payload.checksumSha256, label);
    assert.deepEqual(rootFields.tableOrder, payload.tableOrder, label);
    assert.deepEqual(collectedRows, payload.tables, label);
  }
});

test('inspectBackupStream via openBucketObjectReader coincide exatamente com inspectBackupBuffer (gzip e json)', async () => {
  const payload = buildSyntheticPayload({ rowCount: 40 });
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const gzBuf = zlib.gzipSync(jsonBuf);

  for (const [ext, rawBuf] of [
    ['fpbackup.json.gz', gzBuf],
    ['fpbackup.json', jsonBuf],
  ] as const) {
    const stored = await putBucketObject(rawBuf, {
      folderPath: 'bucketdainvicta/GOVERNANCE/BACKUPS',
      mimeType: ext.endsWith('.gz') ? 'application/gzip' : 'application/json',
      originalName: `test.${ext}`,
    });

    const source = await createBucketBackupSource(stored.sha256Hash, stored.storageUri);
    assert.ok(source, `source deveria existir para ${ext}`);
    assert.equal(source.sizeBytes, rawBuf.length);

    const streamInspection = await inspectBackupStream(source);
    const { inspection: bufferInspection } = await inspectBackupBuffer(rawBuf);

    assert.deepEqual(streamInspection, bufferInspection, `divergência entre stream e buffer para ${ext}`);
    assert.equal(streamInspection.valid, true);
    assert.equal(streamInspection.checksumValid, true);
    assert.equal(streamInspection.totalRows, 42);
    assert.equal(streamInspection.usersCount, 1);
    assert.equal(streamInspection.userGroupsCount, 1);
    assert.deepEqual(streamInspection.missingInTargetSchema, ['tabela_inexistente_teste']);
  }
});

test('inspectBackupStream detecta checksum adulterado e também suporta tables antes de tableOrder', async () => {
  const tamperedBuf = zlib.gzipSync(Buffer.from(JSON.stringify(buildSyntheticPayload({ tamperChecksum: true })), 'utf8'));
  const tamperedRes = await inspectBackupStream(createBufferBackupSource(tamperedBuf));
  assert.equal(tamperedRes.checksumValid, false);
  assert.equal(tamperedRes.valid, false);
  assert.ok(tamperedRes.warnings.some((w) => w.includes('checksum SHA-256')));

  const reversedBuf = zlib.gzipSync(
    Buffer.from(JSON.stringify(buildSyntheticPayload({ tablesBeforeOrder: true })), 'utf8')
  );
  const reversedRes = await inspectBackupStream(createBufferBackupSource(reversedBuf));
  assert.equal(reversedRes.checksumValid, true);
  assert.equal(reversedRes.valid, true);
});

test('createBucketBackupSource rejeita objeto adulterado no bucket (autenticação GCM / SHA-256)', async () => {
  const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(buildSyntheticPayload({ rowCount: 10 })), 'utf8'));
  const stored = await putBucketObject(gzBuf, {
    folderPath: 'bucketdainvicta/GOVERNANCE/BACKUPS',
    mimeType: 'application/gzip',
    originalName: 'tamper.fpbackup.json.gz',
  });

  const encPath = path.join(
    tmpDir,
    'vault_storage',
    'bucketdainvicta',
    'objects',
    stored.sha256Hash.slice(0, 2),
    `${stored.sha256Hash}.enc`
  );
  const original = fs.readFileSync(encPath);
  const corrupted = Buffer.from(original);
  corrupted[corrupted.length - 5] ^= 0xff;
  fs.writeFileSync(encPath, corrupted);

  try {
    const source = await createBucketBackupSource(stored.sha256Hash, stored.storageUri);
    assert.ok(source);
    await assert.rejects(() => inspectBackupStream(source));
  } finally {
    fs.writeFileSync(encPath, original);
  }
});

test('erros em streams inválidos (gzip corrompido, JSON truncado, arquivo vazio, formato errado) são rejeitados', async () => {
  // Gzip com magic bytes mas corpo inválido
  const badGzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  await assert.rejects(() => inspectBackupStream(createBufferBackupSource(badGzip)));

  // JSON truncado no meio
  const truncated = Buffer.from('{"format":"financepro-full-db-backup","tableOrder":["units"],"tables":{"units":[{"id":1', 'utf8');
  await assert.rejects(() => inspectBackupStream(createBufferBackupSource(truncated)));

  // Arquivo vazio
  await assert.rejects(() => inspectBackupStream(createBufferBackupSource(Buffer.alloc(0))));

  // Formato inválido
  const wrongFormat = Buffer.from('{"format":"outro","tableOrder":[],"tables":{}}', 'utf8');
  await assert.rejects(
    () => inspectBackupStream(createBufferBackupSource(wrongFormat)),
    /inválido ou incompatível/i
  );
});

test('restoreFullDatabaseBackupFromStream aborta antes de tocar no banco quando checksum falha e limpa staging', async () => {
  const tamperedBuf = zlib.gzipSync(
    Buffer.from(JSON.stringify(buildSyntheticPayload({ tamperChecksum: true, rowCount: 30 })), 'utf8')
  );
  const uploadPath = path.join(tmpDir, 'tampered_upload.fpbackup.json.gz');
  fs.writeFileSync(uploadPath, tamperedBuf);

  const beforeDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('fp-backup-restore-'));

  await assert.rejects(
    () =>
      restoreFullDatabaseBackupFromStream(createFileBackupSource(uploadPath), {
        actorName: 'Teste',
        restoreUsersAndGroups: true,
        preserveBackupConfig: true,
      }),
    /falha na verificação de integridade SHA-256/i
  );

  const afterDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('fp-backup-restore-'));
  assert.deepEqual(afterDirs, beforeDirs, 'diretório temporário de staging não deve vazar após erro');
});

test('inspectBackupStream processa backup grande (~15 MB descompactado) em streaming via arquivo em disco', async () => {
  // ~15 MB de JSON descompactado, comprimido em gzip
  const bigRowText = 'X'.repeat(4096);
  const rowCount = 3500;
  const tableOrder = ['units'];
  const units = Array.from({ length: rowCount }, (_, i) => ({
    id: i + 1,
    name: `Registro ${i + 1}`,
    payload: bigRowText,
  }));
  const canonical = JSON.stringify({ tableOrder, tables: { units } });
  const checksumSha256 = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  const fullJson = JSON.stringify({
    format: 'financepro-full-db-backup',
    version: '1.0',
    createdAt: '2026-12-12T10:00:00.000Z',
    createdBy: 'Stress Test',
    databaseName: 'financepro',
    includesUsersAndGroups: false,
    includesAuditLogs: false,
    tableOrder,
    sequences: [],
    tableRowCounts: { units: rowCount },
    columnTypes: {},
    tables: { units },
    checksumSha256,
  });

  const gzPath = path.join(tmpDir, 'large.fpbackup.json.gz');
  fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(fullJson, 'utf8'), { level: 1 }));

  const inspection = await inspectBackupStream(createFileBackupSource(gzPath));
  assert.equal(inspection.valid, true);
  assert.equal(inspection.checksumValid, true);
  assert.equal(inspection.totalRows, rowCount);
  assert.equal(inspection.tableRowCounts.units, rowCount);
});

test('createFullDatabaseBackup gera backup em streaming com cursor em lotes pequenos (gzip e json) compatível com v1.0', async () => {
  for (const compressGzip of [true, false]) {
    const beforeTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));

    const artifact = await createFullDatabaseBackup({
      createdBy: 'Teste Streaming Export',
      includeUsersAndGroups: true,
      includeAuditLogs: false,
      compressGzip,
      saveToLocalVault: true,
      keepTempFile: true,
      batchSize: 2,
      fileNamePrefix: 'test_stream_export',
    });

    try {
      assert.ok(artifact.filePath, 'keepTempFile=true deve expor filePath');
      assert.equal(fs.existsSync(artifact.filePath), true);
      assert.equal(artifact.compressed, compressGzip);

      const diskBytes = fs.readFileSync(artifact.filePath);
      assert.equal(diskBytes.length, artifact.sizeBytes);
      assert.equal(crypto.createHash('sha256').update(diskBytes).digest('hex'), artifact.sha256Hash);
      assert.equal(artifact.localVaultSha256, artifact.sha256Hash);
      assert.ok(artifact.localVaultUri.startsWith('bucket://'));

      // Valida via streaming em disco E via buffer legado (compatibilidade v1.0)
      const streamInspection = await inspectBackupStream(createFileBackupSource(artifact.filePath, artifact.sizeBytes));
      const { payload, inspection: bufferInspection } = await inspectBackupBuffer(diskBytes);

      assert.deepEqual(streamInspection, bufferInspection);
      assert.equal(streamInspection.valid, true);
      assert.equal(streamInspection.checksumValid, true);
      assert.equal(streamInspection.format, 'financepro-full-db-backup');
      assert.equal(streamInspection.version, '1.0');
      assert.equal(streamInspection.totalTables, artifact.totalTables);
      assert.equal(streamInspection.totalRows, artifact.totalRows);
      assert.deepEqual(streamInspection.tableRowCounts, artifact.tableRowCounts);
      assert.equal(payload.tableRowCounts.audit_logs ?? 0, 0);
      assert.ok(Array.isArray(payload.sequences));

      // Valida também o snapshot armazenado no bucket em streaming
      const vaultSource = await createBucketBackupSource(artifact.localVaultSha256, artifact.localVaultUri);
      assert.ok(vaultSource);
      const vaultInspection = await inspectBackupStream(vaultSource);
      assert.deepEqual(vaultInspection, streamInspection);
    } finally {
      await artifact.cleanup();
      await artifact.cleanup(); // idempotente
    }

    const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));
    assert.deepEqual(afterTmp, beforeTmp, 'arquivo temporário deve ser removido após cleanup');
  }
});

test('createFullDatabaseBackup com keepTempFile=false (padrão) salva no bucket e remove o temporário automaticamente', async () => {
  const beforeTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));

  const artifact = await createFullDatabaseBackup({
    createdBy: 'Teste Auto Cleanup',
    includeUsersAndGroups: false,
    includeAuditLogs: false,
    compressGzip: true,
    saveToLocalVault: true,
    batchSize: 5,
  });

  assert.equal(artifact.filePath, null);
  assert.equal(artifact.usersCount, 0);
  assert.equal(artifact.userGroupsCount, 0);
  assert.ok(artifact.localVaultSha256.length === 64);

  const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));
  assert.deepEqual(afterTmp, beforeTmp, 'não deve vazar arquivo temporário quando keepTempFile=false');

  const vaultSource = await createBucketBackupSource(artifact.localVaultSha256, artifact.localVaultUri);
  assert.ok(vaultSource);
  const inspection = await inspectBackupStream(vaultSource);
  assert.equal(inspection.valid, true);
  assert.equal(inspection.checksumValid, true);
  assert.equal(inspection.usersCount, 0);
  assert.equal(inspection.userGroupsCount, 0);
});

function createPoolForDatabase(dbName: string): Pool {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (connectionString) {
    const url = new URL(connectionString);
    url.pathname = `/${dbName}`;
    return new Pool({ connectionString: url.toString(), max: 5 });
  }
  return new Pool({
    host: process.env.SQL_HOST,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: dbName,
    max: 5,
  });
}

async function withIsolatedTempDatabase(fn: (tempPool: Pool, dbName: string) => Promise<void>): Promise<void> {
  const dbName = `fp_restore_test_${crypto.randomBytes(6).toString('hex')}`;
  await pool.query(`CREATE DATABASE "${dbName}"`);
  const tempPool = createPoolForDatabase(dbName);
  try {
    await fn(tempPool, dbName);
  } finally {
    await tempPool.end().catch(() => {});
    await pool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
  }
}

async function setupIsolatedRestoreSchema(tempPool: Pool): Promise<void> {
  await tempPool.query(`
    CREATE TABLE units (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      settings JSONB NOT NULL DEFAULT '{}'::jsonb
    );

    CREATE TABLE user_groups (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      module_permissions JSONB NOT NULL DEFAULT '{}'::jsonb
    );

    CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      group_id INTEGER REFERENCES user_groups(id),
      default_unit_id INTEGER REFERENCES units(id)
    );

    CREATE TABLE clients (
      id SERIAL PRIMARY KEY,
      unit_id INTEGER NOT NULL REFERENCES units(id),
      name TEXT NOT NULL,
      metadata JSONB
    );

    CREATE TABLE client_documents (
      id SERIAL PRIMARY KEY,
      client_id INTEGER NOT NULL REFERENCES clients(id),
      title TEXT NOT NULL,
      file_bytes BYTEA,
      tags JSONB NOT NULL DEFAULT '[]'::jsonb
    );

    CREATE TABLE empty_notes (
      id SERIAL PRIMARY KEY,
      note TEXT NOT NULL
    );

    CREATE TABLE backup_schedules (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      days_of_week JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE backup_executions (
      id SERIAL PRIMARY KEY,
      schedule_id INTEGER REFERENCES backup_schedules(id) ON DELETE SET NULL,
      file_name TEXT NOT NULL,
      tables_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      executed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
  `);
}

async function seedIsolatedInitialData(tempPool: Pool): Promise<{ initialBinary: Buffer }> {
  const initialBinary = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42]);
  await tempPool.query(
    `INSERT INTO units (id, name, settings) VALUES
      (10, 'Unidade Mantida Pré-Restore', '{"region":"sudeste"}'::jsonb),
      (99, 'Unidade Antiga Removida', '{"region":"norte"}'::jsonb)`
  );
  await tempPool.query(
    `INSERT INTO user_groups (id, name, module_permissions) VALUES
      (7, 'Grupo Preservado', '{"backup":true,"admin":true}'::jsonb)`
  );
  await tempPool.query(
    `INSERT INTO users (id, email, name, group_id, default_unit_id) VALUES
      (50, 'admin@preservado.local', 'Admin Preservado', 7, 10),
      (51, 'operador@preservado.local', 'Operador Unidade Antiga', 7, 99)`
  );
  await tempPool.query(
    `INSERT INTO clients (id, unit_id, name, metadata) VALUES
      (1, 99, 'Cliente Original Pré-Restore', '{"origin":"pre_restore"}'::jsonb)`
  );
  await tempPool.query(
    `INSERT INTO client_documents (id, client_id, title, file_bytes, tags) VALUES
      (1, 1, 'Documento Original', $1, '["original"]'::jsonb)`,
    [initialBinary]
  );
  await tempPool.query(`INSERT INTO empty_notes (id, note) VALUES (15, 'Nota que será limpa')`);
  await tempPool.query(`SELECT setval(pg_get_serial_sequence('public.empty_notes', 'id'), 15, true)`);
  await tempPool.query(
    `INSERT INTO backup_schedules (id, name, days_of_week, created_by_user_id) VALUES
      (30, 'Agendamento Diário Preservado', '[1,3,5]'::jsonb, 50)`
  );
  await tempPool.query(
    `INSERT INTO backup_executions (id, schedule_id, file_name, tables_summary_json, executed_by_user_id) VALUES
      (40, 30, 'snapshot_anterior.fpbackup.json.gz', '{"units":2,"clients":1}'::jsonb, 50)`
  );
  return { initialBinary };
}

function buildGzBackupFile(
  filePath: string,
  tableOrder: string[],
  tables: Record<string, Array<Record<string, unknown>>>
): void {
  const canonical = JSON.stringify({ tableOrder, tables });
  const checksumSha256 = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  const tableRowCounts: Record<string, number> = {};
  for (const t of tableOrder) {
    tableRowCounts[t] = Array.isArray(tables[t]) ? tables[t].length : 0;
  }

  const payload = {
    format: 'financepro-full-db-backup',
    version: '1.0',
    createdAt: '2026-12-12T12:00:00.000Z',
    createdBy: 'Teste Integração Isolado',
    databaseName: 'isolated_test_db',
    includesUsersAndGroups: true,
    includesAuditLogs: false,
    tableOrder,
    sequences: [],
    tableRowCounts,
    columnTypes: {},
    tables,
    checksumSha256,
  };

  fs.writeFileSync(filePath, zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')));
}

test('restoreFullDatabaseBackupFromStream executa COMMIT em banco temporário isolado com FKs fora de ordem, lotes, bytea/jsonb, preservação e sequences', async () => {
  await withIsolatedTempDatabase(async (tempPool) => {
    await setupIsolatedRestoreSchema(tempPool);
    await seedIsolatedInitialData(tempPool);

    // 225 clientes (> 200) para forçar múltiplos lotes em insertStagedTableFromNdjson,
    // com o último ID em 500 para validar o reajuste de sequence acima de lacunas.
    const restoredClients = Array.from({ length: 225 }, (_, i) => {
      const id = i === 224 ? 500 : i + 1;
      return {
        id,
        unit_id: i % 2 === 0 ? 10 : 20,
        name: `Cliente Restaurado #${id}`,
        metadata:
          i === 0
            ? null
            : {
                tier: i % 3 === 0 ? 'ouro' : 'prata',
                scores: [i, i + 1],
                note: `ação "especial" \\ #${id}`,
              },
      };
    });

    const expectedBinary = Buffer.concat([
      Buffer.from([0x00, 0x01, 0x02, 0x7f, 0x80, 0xfe, 0xff]),
      Buffer.from('conteudo-binario-com-acento-çãé', 'utf8'),
    ]);

    // Chaves em `tables` deliberadamente fora da ordem topológica (filhas e netas antes dos pais)
    const tables: Record<string, Array<Record<string, unknown>>> = {
      client_documents: [
        {
          id: 77,
          client_id: 500,
          title: 'Contrato Assinado PDF',
          file_bytes: { __fpByteaBase64: expectedBinary.toString('base64') },
          tags: ['contrato', 'assinado', 'café "2026" \\ ok'],
        },
        {
          id: 12,
          client_id: 1,
          title: 'Ficha Sem Anexo',
          file_bytes: null,
          tags: [],
        },
      ],
      clients: restoredClients,
      backup_executions: [
        {
          id: 999,
          schedule_id: 888,
          file_name: 'nao_deve_sobrescrever.fpbackup.json.gz',
          tables_summary_json: { units: 999 },
          executed_by_user_id: 777,
        },
      ],
      backup_schedules: [
        {
          id: 888,
          name: 'Agendamento do Backup (Ignorado)',
          days_of_week: [0],
          created_by_user_id: 777,
        },
      ],
      users: [
        {
          id: 777,
          email: 'backup@ignorado.local',
          name: 'Usuário do Backup (Ignorado)',
          group_id: 666,
          default_unit_id: 20,
        },
      ],
      user_groups: [
        {
          id: 666,
          name: 'Grupo do Backup (Ignorado)',
          module_permissions: { all: false },
        },
      ],
      empty_notes: [],
      units: [
        {
          id: 10,
          name: 'Unidade São Paulo — Restaurada',
          settings: { timezone: 'America/Sao_Paulo', quotas: { maxDocs: 500 } },
        },
        {
          id: 20,
          name: 'Unidade Curitiba — Restaurada',
          settings: { timezone: 'America/Sao_Paulo', active: true },
        },
      ],
    };

    const tableOrder = Object.keys(tables);
    const gzPath = path.join(tmpDir, 'isolated_e2e_restore.fpbackup.json.gz');
    buildGzBackupFile(gzPath, tableOrder, tables);

    const beforeStaging = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('fp-backup-restore-'));

    const result = await restoreFullDatabaseBackupFromStream(createFileBackupSource(gzPath), {
      actorName: 'Teste E2E Isolado',
      restoreUsersAndGroups: false,
      preserveBackupConfig: true,
      dbPool: tempPool,
    });

    const afterStaging = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('fp-backup-restore-'));
    assert.deepEqual(afterStaging, beforeStaging, 'diretório de staging deve ser limpo após COMMIT');

    // Contagens retornadas
    assert.equal(result.restoredTables, 4); // units, clients, client_documents, empty_notes
    assert.equal(result.restoredRows, 2 + 225 + 2);
    assert.equal(result.usersRestored, 2);
    assert.equal(result.userGroupsRestored, 1);
    assert.ok(result.preRestoreSnapshotSha256.length === 64);
    assert.ok(result.preRestoreSnapshotUri.startsWith('bucket://'));

    // Snapshot pré-restore automático está salvo no cofre e válido
    const preRestoreSource = await createBucketBackupSource(
      result.preRestoreSnapshotSha256,
      result.preRestoreSnapshotUri
    );
    assert.ok(preRestoreSource);
    const preRestoreInspection = await inspectBackupStream(preRestoreSource, { dbPool: tempPool });
    assert.equal(preRestoreInspection.valid, true);
    assert.equal(preRestoreInspection.checksumValid, true);
    assert.equal(preRestoreInspection.tableRowCounts.units, 2);
    assert.equal(preRestoreInspection.tableRowCounts.clients, 1);

    // Verifica dados restaurados (units, clients, client_documents, empty_notes)
    const unitsRes = await tempPool.query('SELECT id, name, settings FROM units ORDER BY id ASC');
    assert.deepEqual(unitsRes.rows, [
      {
        id: 10,
        name: 'Unidade São Paulo — Restaurada',
        settings: { timezone: 'America/Sao_Paulo', quotas: { maxDocs: 500 } },
      },
      {
        id: 20,
        name: 'Unidade Curitiba — Restaurada',
        settings: { timezone: 'America/Sao_Paulo', active: true },
      },
    ]);

    const clientsCountRes = await tempPool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM clients');
    assert.equal(Number(clientsCountRes.rows[0].cnt), 225);

    const sampleClientsRes = await tempPool.query(
      'SELECT id, unit_id, name, metadata FROM clients WHERE id IN (1, 2, 500) ORDER BY id ASC'
    );
    assert.equal(sampleClientsRes.rows[0].metadata, null);
    assert.deepEqual(sampleClientsRes.rows[1].metadata, {
      tier: 'prata',
      scores: [1, 2],
      note: 'ação "especial" \\ #2',
    });
    assert.equal(sampleClientsRes.rows[2].id, 500);
    assert.equal(sampleClientsRes.rows[2].unit_id, 10);

    const docsRes = await tempPool.query(
      'SELECT id, client_id, title, file_bytes, tags FROM client_documents ORDER BY id ASC'
    );
    assert.equal(docsRes.rows.length, 2);
    assert.equal(docsRes.rows[0].id, 12);
    assert.equal(docsRes.rows[0].file_bytes, null);
    assert.deepEqual(docsRes.rows[0].tags, []);
    assert.equal(docsRes.rows[1].id, 77);
    assert.equal(docsRes.rows[1].client_id, 500);
    assert.ok(Buffer.isBuffer(docsRes.rows[1].file_bytes));
    assert.equal(Buffer.compare(docsRes.rows[1].file_bytes, expectedBinary), 0);
    assert.deepEqual(docsRes.rows[1].tags, ['contrato', 'assinado', 'café "2026" \\ ok']);

    const emptyNotesRes = await tempPool.query('SELECT * FROM empty_notes');
    assert.equal(emptyNotesRes.rows.length, 0);

    // Verifica preservação de user_groups, users, backup_schedules e backup_executions
    const groupsRes = await tempPool.query('SELECT id, name, module_permissions FROM user_groups ORDER BY id ASC');
    assert.deepEqual(groupsRes.rows, [
      { id: 7, name: 'Grupo Preservado', module_permissions: { backup: true, admin: true } },
    ]);

    const usersRes = await tempPool.query(
      'SELECT id, email, name, group_id, default_unit_id FROM users ORDER BY id ASC'
    );
    assert.deepEqual(usersRes.rows, [
      { id: 50, email: 'admin@preservado.local', name: 'Admin Preservado', group_id: 7, default_unit_id: 10 },
      // default_unit_id=99 (unidade removida) deve ter feito fallback para a primeira unidade restaurada (10)
      { id: 51, email: 'operador@preservado.local', name: 'Operador Unidade Antiga', group_id: 7, default_unit_id: 10 },
    ]);

    const schedRes = await tempPool.query(
      'SELECT id, name, days_of_week, created_by_user_id FROM backup_schedules ORDER BY id ASC'
    );
    assert.deepEqual(schedRes.rows, [
      { id: 30, name: 'Agendamento Diário Preservado', days_of_week: [1, 3, 5], created_by_user_id: 50 },
    ]);

    const execRes = await tempPool.query(
      'SELECT id, schedule_id, file_name, tables_summary_json, executed_by_user_id FROM backup_executions ORDER BY id ASC'
    );
    assert.deepEqual(execRes.rows, [
      {
        id: 40,
        schedule_id: 30,
        file_name: 'snapshot_anterior.fpbackup.json.gz',
        tables_summary_json: { units: 2, clients: 1 },
        executed_by_user_id: 50,
      },
    ]);

    // Verifica reajuste de sequences (populada com lacuna e tabela vazia)
    const nextClient = await tempPool.query<{ id: number }>(
      `INSERT INTO clients (unit_id, name) VALUES (10, 'Novo Pós-Restore') RETURNING id`
    );
    assert.equal(nextClient.rows[0].id, 501);

    const nextDoc = await tempPool.query<{ id: number }>(
      `INSERT INTO client_documents (client_id, title) VALUES (501, 'Doc Pós-Restore') RETURNING id`
    );
    assert.equal(nextDoc.rows[0].id, 78);

    const nextEmptyNote = await tempPool.query<{ id: number }>(
      `INSERT INTO empty_notes (note) VALUES ('Primeira Nota Após Limpeza') RETURNING id`
    );
    assert.equal(nextEmptyNote.rows[0].id, 1);
  });
});

test('restoreFullDatabaseBackupFromStream executa ROLLBACK limpo quando ocorre erro no meio da transação', async () => {
  await withIsolatedTempDatabase(async (tempPool) => {
    await setupIsolatedRestoreSchema(tempPool);
    const { initialBinary } = await seedIsolatedInitialData(tempPool);

    // Backup com checksum válido, onde units e clients inserem normalmente,
    // mas client_documents referencia client_id inexistente (violação de FK no meio da transação).
    const tables: Record<string, Array<Record<string, unknown>>> = {
      units: [{ id: 10, name: 'Unidade Que Não Deve Persistir', settings: { temp: true } }],
      clients: [{ id: 100, unit_id: 10, name: 'Cliente Que Não Deve Persistir', metadata: null }],
      client_documents: [
        {
          id: 200,
          client_id: 999999, // FK inexistente -> erro 23503 no meio da transação
          title: 'Documento Órfão',
          file_bytes: null,
          tags: [],
        },
      ],
      empty_notes: [],
      user_groups: [],
      users: [],
      backup_schedules: [],
      backup_executions: [],
    };

    const gzPath = path.join(tmpDir, 'isolated_rollback_restore.fpbackup.json.gz');
    buildGzBackupFile(gzPath, Object.keys(tables), tables);

    const beforeStaging = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('fp-backup-restore-'));

    await assert.rejects(
      () =>
        restoreFullDatabaseBackupFromStream(createFileBackupSource(gzPath), {
          actorName: 'Teste Rollback',
          restoreUsersAndGroups: false,
          preserveBackupConfig: true,
          dbPool: tempPool,
        }),
      (err: unknown) => {
        const pgErr = err as { code?: string; message?: string };
        return pgErr?.code === '23503' || /foreign key/i.test(String(pgErr?.message || ''));
      }
    );

    const afterStaging = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('fp-backup-restore-'));
    assert.deepEqual(afterStaging, beforeStaging, 'diretório de staging deve ser limpo após ROLLBACK');

    // Todos os dados originais devem continuar intactos após o rollback
    const unitsRes = await tempPool.query('SELECT id, name FROM units ORDER BY id ASC');
    assert.deepEqual(unitsRes.rows, [
      { id: 10, name: 'Unidade Mantida Pré-Restore' },
      { id: 99, name: 'Unidade Antiga Removida' },
    ]);

    const clientsRes = await tempPool.query('SELECT id, unit_id, name, metadata FROM clients ORDER BY id ASC');
    assert.deepEqual(clientsRes.rows, [
      { id: 1, unit_id: 99, name: 'Cliente Original Pré-Restore', metadata: { origin: 'pre_restore' } },
    ]);

    const docsRes = await tempPool.query('SELECT id, client_id, title, file_bytes, tags FROM client_documents ORDER BY id ASC');
    assert.equal(docsRes.rows.length, 1);
    assert.equal(docsRes.rows[0].id, 1);
    assert.equal(docsRes.rows[0].title, 'Documento Original');
    assert.equal(Buffer.compare(docsRes.rows[0].file_bytes, initialBinary), 0);
    assert.deepEqual(docsRes.rows[0].tags, ['original']);

    const notesRes = await tempPool.query('SELECT id, note FROM empty_notes ORDER BY id ASC');
    assert.deepEqual(notesRes.rows, [{ id: 15, note: 'Nota que será limpa' }]);

    const usersRes = await tempPool.query('SELECT id, default_unit_id FROM users ORDER BY id ASC');
    assert.deepEqual(usersRes.rows, [
      { id: 50, default_unit_id: 10 },
      { id: 51, default_unit_id: 99 },
    ]);

    const schedRes = await tempPool.query('SELECT id, name FROM backup_schedules ORDER BY id ASC');
    assert.deepEqual(schedRes.rows, [{ id: 30, name: 'Agendamento Diário Preservado' }]);

    const execRes = await tempPool.query('SELECT id, file_name FROM backup_executions ORDER BY id ASC');
    assert.deepEqual(execRes.rows, [{ id: 40, file_name: 'snapshot_anterior.fpbackup.json.gz' }]);
  });
});

async function withBackupExportServer<T>(
  fn: (ctx: { baseUrl: string; adminToken: string; adminUserId: number }) => Promise<T>
): Promise<T> {
  const app = express();
  app.use(express.json());
  registerBackupRoutes(app, () => {});

  const server = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const suffix = `${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  const [admin] = await db
    .insert(users)
    .values({
      uid: `backup-export-test-${suffix}`,
      name: `Admin Export Test ${suffix}`,
      email: `backup-export-test-${suffix}@local.test`,
      passwordHash: 'not-used-jwt-test',
      role: 'admin',
      active: true,
    })
    .returning();

  const adminToken = signCorporateToken({
    userId: admin.id,
    uid: admin.uid,
    email: admin.email,
    role: admin.role,
    sessionVersion: admin.sessionVersion,
  });

  try {
    return await fn({ baseUrl, adminToken, adminUserId: admin.id });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const createdExecs = await db
      .select({ id: backupExecutions.id })
      .from(backupExecutions)
      .where(eq(backupExecutions.executedByUserId, admin.id));
    const execIds = createdExecs.map((e) => e.id);
    if (execIds.length > 0) {
      await db.delete(backupExecutions).where(inArray(backupExecutions.id, execIds));
    }
    await db
      .delete(auditLogs)
      .where(and(eq(auditLogs.userId, admin.id), eq(auditLogs.entityType, 'backup_execution')));
    await db.delete(users).where(eq(users.id, admin.id));
  }
}

test('POST /api/admin/backup/export envia backup em streaming (gzip e json) com Content-Length, X-Backup-Sha256 válidos e sem vazar temporários', async () => {
  await withBackupExportServer(async ({ baseUrl, adminToken }) => {
    for (const compressGzip of [true, false]) {
      const beforeTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));

      const res = await fetch(`${baseUrl}/api/admin/backup/export`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          includeUsersAndGroups: true,
          includeAuditLogs: false,
          compressGzip,
          saveToLocalVault: true,
        }),
      });

      assert.equal(res.status, 200, `status esperado 200 (compressGzip=${compressGzip})`);
      const receivedBuf = Buffer.from(await res.arrayBuffer());

      const contentLengthHeader = res.headers.get('content-length');
      const sha256Header = res.headers.get('x-backup-sha256');
      const executionIdHeader = res.headers.get('x-backup-execution-id');
      const fileNameHeader = res.headers.get('x-backup-file-name');
      const tablesHeader = res.headers.get('x-backup-tables');
      const rowsHeader = res.headers.get('x-backup-rows');
      const contentTypeHeader = res.headers.get('content-type') || '';
      const dispositionHeader = res.headers.get('content-disposition') || '';

      assert.equal(Number(contentLengthHeader), receivedBuf.length, 'Content-Length deve bater com bytes recebidos');
      assert.ok(sha256Header && sha256Header.length === 64, 'X-Backup-Sha256 deve ser SHA-256 hex de 64 caracteres');
      assert.equal(
        crypto.createHash('sha256').update(receivedBuf).digest('hex'),
        sha256Header,
        'SHA-256 do corpo recebido deve coincidir com X-Backup-Sha256'
      );
      assert.ok(Number(executionIdHeader) > 0, 'X-Backup-Execution-Id deve ser válido');
      assert.ok(fileNameHeader && dispositionHeader.includes(fileNameHeader), 'Content-Disposition deve conter o nome do arquivo');
      if (compressGzip) {
        assert.ok(contentTypeHeader.includes('gzip'));
        assert.ok(fileNameHeader.endsWith('.gz'));
      } else {
        assert.ok(contentTypeHeader.includes('json'));
        assert.ok(fileNameHeader.endsWith('.json'));
      }

      const inspection = await inspectBackupStream(createBufferBackupSource(receivedBuf));
      assert.equal(inspection.valid, true);
      assert.equal(inspection.checksumValid, true);
      assert.equal(inspection.totalTables, Number(tablesHeader));
      assert.equal(inspection.totalRows, Number(rowsHeader));

      const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));
      assert.deepEqual(afterTmp, beforeTmp, `nenhum fp-backup-export-* deve permanecer após download (gzip=${compressGzip})`);
    }
  });
});

test('POST /api/admin/backup/export remove o arquivo temporário mesmo quando o cliente interrompe a conexão no meio do download', async () => {
  await withBackupExportServer(async ({ baseUrl, adminToken }) => {
    const beforeTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));
    const url = new URL(`${baseUrl}/api/admin/backup/export`);
    const payload = JSON.stringify({
      includeUsersAndGroups: true,
      includeAuditLogs: false,
      compressGzip: false,
      saveToLocalVault: false,
    });

    await new Promise<void>((resolve, reject) => {
      let aborted = false;
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.once('data', () => {
            aborted = true;
            req.destroy();
            res.destroy();
            resolve();
          });
          res.once('end', () => {
            if (!aborted) resolve();
          });
        }
      );

      req.on('error', (err) => {
        if (aborted) return resolve();
        reject(err);
      });

      req.write(payload);
      req.end();
    });

    // Aguarda brevemente o bloco finally no servidor concluir o unlink do temporário
    const deadline = Date.now() + 5000;
    let afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));
    while (afterTmp.length !== beforeTmp.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fp-backup-export-'));
    }

    assert.deepEqual(
      afterTmp,
      beforeTmp,
      'nenhum arquivo fp-backup-export-* deve permanecer em os.tmpdir() após interrupção antecipada da conexão'
    );
  });
});

test('cleanupStaleBackupTempFiles remove sobras antigas de backup (export, upload e restore) e preserva recentes e alheios', async () => {
  const sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-backup-sweep-test-'));
  try {
    const nowMs = Date.now();
    const maxAgeMs = 6 * 60 * 60 * 1000;
    const oldTime = new Date(nowMs - 8 * 60 * 60 * 1000);
    const recentTime = new Date(nowMs - 5 * 60 * 1000);
    const veryOldTime = new Date(nowMs - 48 * 60 * 60 * 1000);

    // Entradas antigas (órfãs) — devem ser removidas
    const oldExport = path.join(sweepDir, 'fp-backup-export-stale.fpbackup.json.gz');
    const oldUpload = path.join(sweepDir, 'fp-backup-upload-stale');
    const oldRestoreDir = path.join(sweepDir, 'fp-backup-restore-stale');
    fs.writeFileSync(oldExport, 'old-export');
    fs.writeFileSync(oldUpload, 'old-upload');
    fs.mkdirSync(oldRestoreDir);
    fs.writeFileSync(path.join(oldRestoreDir, 'units.ndjson'), '{"id":1}\n');
    fs.utimesSync(oldExport, oldTime, oldTime);
    fs.utimesSync(oldUpload, oldTime, oldTime);
    fs.utimesSync(oldRestoreDir, oldTime, oldTime);

    // Entradas recentes (em uso) — devem ser preservadas
    const recentExport = path.join(sweepDir, 'fp-backup-export-active.fpbackup.json.gz');
    const recentUpload = path.join(sweepDir, 'fp-backup-upload-active');
    const recentRestoreDir = path.join(sweepDir, 'fp-backup-restore-active');
    fs.writeFileSync(recentExport, 'active-export');
    fs.writeFileSync(recentUpload, 'active-upload');
    fs.mkdirSync(recentRestoreDir);
    fs.utimesSync(recentExport, recentTime, recentTime);
    fs.utimesSync(recentUpload, recentTime, recentTime);
    fs.utimesSync(recentRestoreDir, recentTime, recentTime);

    // Arquivo antigo alheio — nunca pode ser tocado
    const unrelatedFile = path.join(sweepDir, 'unrelated-temp-file.txt');
    fs.writeFileSync(unrelatedFile, 'keep-me');
    fs.utimesSync(unrelatedFile, veryOldTime, veryOldTime);

    const result = await cleanupStaleBackupTempFiles({
      tmpDir: sweepDir,
      maxAgeMs,
      nowMs,
    });

    assert.equal(result.scanned, 6);
    assert.equal(result.errors, 0);
    assert.deepEqual(
      result.removed.sort(),
      ['fp-backup-export-stale.fpbackup.json.gz', 'fp-backup-restore-stale', 'fp-backup-upload-stale']
    );
    assert.deepEqual(
      result.kept.sort(),
      ['fp-backup-export-active.fpbackup.json.gz', 'fp-backup-restore-active', 'fp-backup-upload-active']
    );

    assert.equal(fs.existsSync(oldExport), false);
    assert.equal(fs.existsSync(oldUpload), false);
    assert.equal(fs.existsSync(oldRestoreDir), false);

    assert.equal(fs.existsSync(recentExport), true);
    assert.equal(fs.existsSync(recentUpload), true);
    assert.equal(fs.existsSync(recentRestoreDir), true);
    assert.equal(fs.existsSync(unrelatedFile), true);
  } finally {
    fs.rmSync(sweepDir, { recursive: true, force: true });
  }
});
