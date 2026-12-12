/**
 * Testes de validação e restauração de backups em streaming (openBucketObjectReader + gunzip + parser JSON incremental).
 * Rodar: npm run test:backup-stream
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// Isola o bucket local numa pasta temporária sem R2 e com chave efêmera
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-stream-test-'));
const originalCwd = process.cwd();
process.chdir(tmpDir);
for (const k of ['R2_ACCOUNT_ID', 'R2_ENDPOINT', 'CLOUDFLARE_ACCOUNT_ID']) delete process.env[k];
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { openDecodedBackupStream, parseBackupJsonStream } = await import('../backupJsonStream.ts');
const { putBucketObject } = await import('../bucketStorage.ts');
const {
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
