/**
 * Testes de integração dos endpoints HTTP de backup para snapshots armazenados em r2-enc-v1://:
 * - GET /api/admin/backup/executions/:id/download (resposta completa, cabeçalhos, Range, HEAD e detecção de adulteração)
 * - POST /api/admin/backup/inspect com executionId apontando para backups migrados para r2-enc-v1:// (JSON e Gzip)
 *
 * Executa contra um servidor R2 simulado em memória e registros isolados (removidos ao final),
 * sem alterar dados reais da base de desenvolvimento.
 *
 * Rodar: npm run test:backup-encrypted-endpoints
 */
import 'dotenv/config';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import express from 'express';

const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();
const multipartUploads = new Map<string, { objectPath: string; parts: Map<number, { etag: string; body: Buffer }> }>();
let uploadSeq = 0;

function readReqBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const r2Server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const reqPath = decodeURIComponent(url.pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end();
  }
  if (reqPath === `/${BUCKET}` && req.method === 'HEAD') {
    res.statusCode = 200;
    return res.end();
  }
  if (req.method === 'POST' && url.searchParams.has('uploads')) {
    const uploadId = `up-${++uploadSeq}`;
    multipartUploads.set(uploadId, { objectPath: reqPath, parts: new Map() });
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }
  if (req.method === 'PUT' && url.searchParams.has('uploadId') && url.searchParams.has('partNumber')) {
    const uploadId = url.searchParams.get('uploadId')!;
    const partNumber = Number(url.searchParams.get('partNumber'));
    const body = await readReqBody(req);
    const session = multipartUploads.get(uploadId);
    if (!session || session.objectPath !== reqPath) {
      res.statusCode = 404;
      return res.end();
    }
    const etag = `"etag-${uploadId}-${partNumber}"`;
    session.parts.set(partNumber, { etag, body });
    res.writeHead(200, { ETag: etag });
    return res.end();
  }
  if (req.method === 'POST' && url.searchParams.has('uploadId')) {
    const uploadId = url.searchParams.get('uploadId')!;
    const xml = (await readReqBody(req)).toString('utf8');
    const session = multipartUploads.get(uploadId);
    if (!session || session.objectPath !== reqPath) {
      res.statusCode = 404;
      return res.end();
    }
    const ordered: Buffer[] = [];
    for (const m of xml.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)) {
      const pn = Number(m[1]);
      const etag = m[2];
      const stored = session.parts.get(pn);
      if (!stored || stored.etag !== etag) {
        res.statusCode = 400;
        return res.end();
      }
      ordered.push(stored.body);
    }
    objects.set(reqPath, Buffer.concat(ordered));
    multipartUploads.delete(uploadId);
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end('<CompleteMultipartUploadResult/>');
  }
  if (req.method === 'DELETE' && url.searchParams.has('uploadId')) {
    multipartUploads.delete(url.searchParams.get('uploadId')!);
    res.statusCode = 204;
    return res.end();
  }
  if (req.method === 'PUT') {
    const body = await readReqBody(req);
    objects.set(reqPath, body);
    res.writeHead(200, { ETag: '"single-etag"' });
    return res.end();
  }
  if (req.method === 'DELETE') {
    objects.delete(reqPath);
    res.statusCode = 204;
    return res.end();
  }
  const obj = objects.get(reqPath);
  if (!obj) {
    res.statusCode = 404;
    return res.end();
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Length': String(obj.length) });
    return res.end();
  }
  const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''));
  if (m) {
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), obj.length - 1);
    const body = obj.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Length': String(body.length),
      'Content-Range': `bytes ${start}-${end}/${obj.length}`,
    });
    return res.end(body);
  }
  res.writeHead(200, { 'Content-Length': String(obj.length) });
  res.end(obj);
});

await new Promise<void>((resolve) => r2Server.listen(0, '127.0.0.1', resolve));

for (const k of ['R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'R2_BUCKET_NAME', 'BUCKET_DA_INVICTA']) {
  delete process.env[k];
}
process.env.R2_ENDPOINT = `http://127.0.0.1:${(r2Server.address() as AddressInfo).port}`;
process.env.R2_ACCESS_KEY_ID = 'teste';
process.env.R2_SECRET_ACCESS_KEY = 'teste';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const { sql } = await import('drizzle-orm');
const { db, pool } = await import('../../db/index.ts');
const { signCorporateToken } = await import('../../middleware/auth.ts');
const { registerBackupRoutes } = await import('../backupRoutes.ts');
const { getActiveR2ConfigForMigration, putBucketObject } = await import('../../services/bucketStorage.ts');
const { LEGACY_SOURCES, listLegacyObjects, reencryptLegacyObject } = await import('../../services/r2LegacyReencrypt.ts');

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const TAG = `tst-bk-ep-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

async function quiet<T>(fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    return fn(tx);
  });
}

async function one(q: ReturnType<typeof sql>): Promise<Record<string, unknown>> {
  const r = await db.execute(q);
  return r.rows[0] as Record<string, unknown>;
}

function buildSyntheticBackupPayload(rowCount: number) {
  const tableOrder = ['units', 'user_groups', 'users', 'tabela_ficticia_teste_ep'];
  const units = Array.from({ length: rowCount }, (_, i) => ({
    id: i + 1,
    name: `Unidade "Backup" #${i + 1} — ação & café`,
    active: i % 2 === 0,
  }));
  const userGroups = [{ id: 1, name: 'Administradores', permissions: ['all'] }];
  const users = [{ id: 1, name: 'Admin Backup Teste', group_id: 1 }];
  const tables: Record<string, Array<Record<string, unknown>>> = {
    units,
    user_groups: userGroups,
    users,
    tabela_ficticia_teste_ep: [],
  };
  const canonicalData = JSON.stringify({ tableOrder, tables });
  const checksumSha256 = crypto.createHash('sha256').update(canonicalData, 'utf8').digest('hex');

  return {
    format: 'financepro-full-db-backup',
    version: '1.0',
    createdAt: '2026-12-12T12:00:00.000Z',
    createdBy: 'Admin Backup Teste',
    databaseName: 'financepro_test',
    includesUsersAndGroups: true,
    includesAuditLogs: false,
    sequences: [],
    tableRowCounts: {
      units: units.length,
      user_groups: userGroups.length,
      users: users.length,
      tabela_ficticia_teste_ep: 0,
    },
    columnTypes: {},
    checksumSha256,
    tableOrder,
    tables,
  };
}

const payloadGzip = buildSyntheticBackupPayload(12);
const gzipRawBuf = zlib.gzipSync(Buffer.from(JSON.stringify(payloadGzip), 'utf8'));
const gzipSha = sha(gzipRawBuf);
const gzipFileName = `${TAG}_migrado.fpbackup.json.gz`;
const gzipLegacyPath = `/${BUCKET}/legado/${TAG}/${gzipFileName}`;
const gzipLegacyUri = `r2-s3://${BUCKET}/legado/${TAG}/${gzipFileName}`;

const payloadJson = buildSyntheticBackupPayload(5);
const jsonRawBuf = Buffer.from(JSON.stringify(payloadJson), 'utf8');
const jsonSha = sha(jsonRawBuf);
const jsonFileName = `${TAG}_local_migrado.fpbackup.json`;

let apiServer: http.Server;
let baseUrl = '';
let testUnitId = 0;
let adminUserId = 0;
let regularUserId = 0;
let adminToken = '';
let regularToken = '';
let gzipExecId = 0;
let jsonExecId = 0;
let missingExecId = 0;
let gzipEncryptedUri = '';
let jsonEncryptedUri = '';
let localBackupFilePath: string | null = null;

before(async () => {
  // 1. Sobe servidor Express com as rotas reais de backup
  const app = express();
  app.use(express.json());
  registerBackupRoutes(app, () => {});
  apiServer = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  baseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  // 2. Cria unidade e usuários isolados (admin e usuário comum) sem gerar auditoria
  await quiet(async (tx) => {
    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state)
      VALUES (${TAG.slice(0, 24)}, ${`Unidade ${TAG}`}, 'São Paulo', 'SP')
      RETURNING id`);
    testUnitId = Number((u.rows[0] as { id: number }).id);

    const adm = await tx.execute(sql`
      INSERT INTO users (uid, email, name, role, active, suspended, session_version, allowed_unit_ids, default_unit_id)
      VALUES (${`uid_adm_${TAG}`}, ${`adm-${TAG}@teste.local`}, 'Admin Backup EP', 'admin', true, false, 1, ${sql.raw(`'[${testUnitId}]'::jsonb`)}, ${testUnitId})
      RETURNING id, uid, email, role, session_version`);
    const admRow = adm.rows[0] as { id: number; uid: string; email: string; role: string; session_version: number };
    adminUserId = Number(admRow.id);
    adminToken = signCorporateToken({
      userId: adminUserId,
      uid: admRow.uid,
      email: admRow.email,
      role: admRow.role,
      sessionVersion: Number(admRow.session_version),
    });

    const reg = await tx.execute(sql`
      INSERT INTO users (uid, email, name, role, active, suspended, session_version, allowed_unit_ids, default_unit_id)
      VALUES (${`uid_usr_${TAG}`}, ${`usr-${TAG}@teste.local`}, 'Usuario Comum EP', 'user', true, false, 1, ${sql.raw(`'[${testUnitId}]'::jsonb`)}, ${testUnitId})
      RETURNING id, uid, email, role, session_version`);
    const regRow = reg.rows[0] as { id: number; uid: string; email: string; role: string; session_version: number };
    regularUserId = Number(regRow.id);
    regularToken = signCorporateToken({
      userId: regularUserId,
      uid: regRow.uid,
      email: regRow.email,
      role: regRow.role,
      sessionVersion: Number(regRow.session_version),
    });
  });

  // 3. Prepara dois backups legados: um r2-s3:// (gzip) e um bucket:// (json), além de um registro sem objeto físico
  objects.set(gzipLegacyPath, gzipRawBuf);

  let localUri = '';
  const savedEndpoint = process.env.R2_ENDPOINT;
  delete process.env.R2_ENDPOINT;
  try {
    const storedLocal = await putBucketObject(jsonRawBuf, {
      folderPath: 'bucketdainvicta/GOVERNANCE/BACKUPS',
      mimeType: 'application/json',
      originalName: jsonFileName,
    });
    assert.ok(storedLocal.storageUri.startsWith('bucket://'), storedLocal.storageUri);
    assert.equal(storedLocal.sha256Hash, jsonSha);
    localUri = storedLocal.storageUri;
    localBackupFilePath = path.resolve(
      process.cwd(),
      'vault_storage',
      'bucketdainvicta',
      'objects',
      jsonSha.slice(0, 2),
      `${jsonSha}.enc`
    );
  } finally {
    process.env.R2_ENDPOINT = savedEndpoint;
  }

  await quiet(async (tx) => {
    gzipExecId = Number(((await tx.execute(sql`
      INSERT INTO backup_executions (file_name, local_vault_sha256, local_vault_uri, size_bytes, sha256_hash)
      VALUES (${gzipFileName}, ${gzipSha}, ${gzipLegacyUri}, ${gzipRawBuf.length}, ${gzipSha})
      RETURNING id`)).rows[0] as { id: number }).id);

    jsonExecId = Number(((await tx.execute(sql`
      INSERT INTO backup_executions (file_name, local_vault_sha256, local_vault_uri, size_bytes, sha256_hash)
      VALUES (${jsonFileName}, ${jsonSha}, ${localUri}, ${jsonRawBuf.length}, ${jsonSha})
      RETURNING id`)).rows[0] as { id: number }).id);

    missingExecId = Number(((await tx.execute(sql`
      INSERT INTO backup_executions (file_name, local_vault_sha256, local_vault_uri, size_bytes, sha256_hash)
      VALUES (${`${TAG}_ausente.fpbackup.json.gz`}, ${'a'.repeat(64)}, ${`r2-enc-v1://${BUCKET}/objects/inexistente-${TAG}.enc`}, 128, ${'a'.repeat(64)})
      RETURNING id`)).rows[0] as { id: number }).id);
  });

  // 4. Converte ambos os backups legados para r2-enc-v1:// usando o serviço real de reenvio
  const cfg = await getActiveR2ConfigForMigration();
  assert.ok(cfg, 'R2 simulado deveria estar ativo');
  const backupSrc = LEGACY_SOURCES.find((s) => s.key === 'backup_executions');
  assert.ok(backupSrc, 'backup_executions deve constar em LEGACY_SOURCES');

  const listed = await listLegacyObjects(backupSrc, {
    schemes: ['r2-s3', 'bucket'],
    unitId: null,
    afterId: Math.min(gzipExecId, jsonExecId) - 1,
    limit: 20,
  });
  const byId = new Map(listed.map((r) => [r.id, r]));

  const gzipLegacyObj = byId.get(gzipExecId);
  assert.ok(gzipLegacyObj, 'backup gzip legado deve ser listado para reenvio');
  const gzipRes = await reencryptLegacyObject(cfg, gzipLegacyObj);
  assert.equal(gzipRes.status, 'migrated', JSON.stringify(gzipRes));
  assert.equal(objects.has(gzipLegacyPath), false, 'objeto antigo r2-s3:// deveria ter sido removido após reenvio');

  const jsonLegacyObj = byId.get(jsonExecId);
  assert.ok(jsonLegacyObj, 'backup json local deve ser listado para reenvio');
  const jsonRes = await reencryptLegacyObject(cfg, jsonLegacyObj);
  assert.equal(jsonRes.status, 'migrated', JSON.stringify(jsonRes));

  const updatedGzip = await one(sql`SELECT local_vault_uri AS uri FROM backup_executions WHERE id = ${gzipExecId}`);
  const updatedJson = await one(sql`SELECT local_vault_uri AS uri FROM backup_executions WHERE id = ${jsonExecId}`);
  gzipEncryptedUri = String(updatedGzip.uri);
  jsonEncryptedUri = String(updatedJson.uri);
  assert.ok(gzipEncryptedUri.startsWith('r2-enc-v1://'), gzipEncryptedUri);
  assert.ok(jsonEncryptedUri.startsWith('r2-enc-v1://'), jsonEncryptedUri);
});

after(async () => {
  await quiet(async (tx) => {
    for (const id of [gzipExecId, jsonExecId, missingExecId].filter(Boolean)) {
      await tx.execute(sql`DELETE FROM backup_executions WHERE id = ${id}`);
    }
    for (const uid of [adminUserId, regularUserId].filter(Boolean)) {
      await tx.execute(sql`DELETE FROM audit_logs WHERE user_id = ${uid}`);
      await tx.execute(sql`DELETE FROM users WHERE id = ${uid}`);
    }
    if (testUnitId) {
      await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${testUnitId}`);
      await tx.execute(sql`DELETE FROM units WHERE id = ${testUnitId}`);
    }
  });
  if (localBackupFilePath) {
    await fs.promises.unlink(localBackupFilePath).catch(() => {});
  }
  apiServer?.close();
  r2Server.close();
  await pool.end().catch(() => {});
});

test('endpoints exigem autenticação e permissão de administrador', async () => {
  const noAuthDl = await fetch(`${baseUrl}/api/admin/backup/executions/${gzipExecId}/download`);
  assert.equal(noAuthDl.status, 401);

  const nonAdminDl = await fetch(`${baseUrl}/api/admin/backup/executions/${gzipExecId}/download`, {
    headers: { Authorization: `Bearer ${regularToken}` },
  });
  assert.equal(nonAdminDl.status, 403);

  const noAuthInspect = await fetch(`${baseUrl}/api/admin/backup/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ executionId: gzipExecId }),
  });
  assert.equal(noAuthInspect.status, 401);

  const nonAdminInspect = await fetch(`${baseUrl}/api/admin/backup/inspect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${regularToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ executionId: gzipExecId }),
  });
  assert.equal(nonAdminInspect.status, 403);
});

test('GET /api/admin/backup/executions/:id/download entrega backup gzip r2-enc-v1:// completo com cabeçalhos corretos', async () => {
  const res = await fetch(`${baseUrl}/api/admin/backup/executions/${gzipExecId}/download`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  assert.equal(res.headers.get('content-disposition'), `attachment; filename="${gzipFileName}"`);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('etag'), `"${gzipSha}"`);
  assert.equal(res.headers.get('content-length'), String(gzipRawBuf.length));

  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(body.length, gzipRawBuf.length);
  assert.deepEqual(body, gzipRawBuf);
  assert.equal(sha(body), gzipSha);

  // Confirma que o conteúdo descomprimido corresponde exatamente ao payload original
  const decoded = JSON.parse(zlib.gunzipSync(body).toString('utf8'));
  assert.equal(decoded.checksumSha256, payloadGzip.checksumSha256);
  assert.equal(decoded.tables.units.length, 12);
});

test('GET /api/admin/backup/executions/:id/download entrega backup JSON r2-enc-v1:// migrado do disco local e suporta HEAD e Range', async () => {
  // Download completo
  const fullRes = await fetch(`${baseUrl}/api/admin/backup/executions/${jsonExecId}/download`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get('content-type'), 'application/json');
  assert.equal(fullRes.headers.get('content-disposition'), `attachment; filename="${jsonFileName}"`);
  assert.equal(fullRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(fullRes.headers.get('etag'), `"${jsonSha}"`);
  assert.equal(fullRes.headers.get('content-length'), String(jsonRawBuf.length));
  const fullBody = Buffer.from(await fullRes.arrayBuffer());
  assert.deepEqual(fullBody, jsonRawBuf);

  // HEAD retorna cabeçalhos sem corpo
  const headRes = await fetch(`${baseUrl}/api/admin/backup/executions/${jsonExecId}/download`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-length'), String(jsonRawBuf.length));
  assert.equal(headRes.headers.get('etag'), `"${jsonSha}"`);
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // Range parcial (206)
  const rangeRes = await fetch(`${baseUrl}/api/admin/backup/executions/${jsonExecId}/download`, {
    headers: {
      Authorization: `Bearer ${adminToken}`,
      Range: 'bytes=0-127',
    },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-127/${jsonRawBuf.length}`);
  assert.equal(rangeRes.headers.get('content-length'), '128');
  const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
  assert.deepEqual(rangeBody, jsonRawBuf.subarray(0, 128));
});

test('POST /api/admin/backup/inspect com executionId valida backups gzip e JSON migrados para r2-enc-v1://', async () => {
  // 1. Backup gzip migrado de r2-s3:// -> r2-enc-v1://
  const gzipRes = await fetch(`${baseUrl}/api/admin/backup/inspect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ executionId: gzipExecId }),
  });
  assert.equal(gzipRes.status, 200);
  const gzipJson = (await gzipRes.json()) as { inspection: Record<string, unknown> };
  assert.ok(gzipJson.inspection, 'resposta deve conter inspection');
  assert.equal(gzipJson.inspection.valid, true);
  assert.equal(gzipJson.inspection.checksumValid, true);
  assert.equal(gzipJson.inspection.checksumSha256, payloadGzip.checksumSha256);
  assert.equal(gzipJson.inspection.format, 'financepro-full-db-backup');
  assert.equal(gzipJson.inspection.version, '1.0');
  assert.equal(gzipJson.inspection.totalTables, 4);
  assert.equal(gzipJson.inspection.totalRows, 14);
  assert.equal(gzipJson.inspection.usersCount, 1);
  assert.equal(gzipJson.inspection.userGroupsCount, 1);
  assert.deepEqual(gzipJson.inspection.tableRowCounts, payloadGzip.tableRowCounts);
  assert.deepEqual(gzipJson.inspection.missingInTargetSchema, ['tabela_ficticia_teste_ep']);

  // 2. Backup JSON puro migrado de bucket:// -> r2-enc-v1://
  const jsonRes = await fetch(`${baseUrl}/api/admin/backup/inspect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ executionId: jsonExecId }),
  });
  assert.equal(jsonRes.status, 200);
  const jsonBody = (await jsonRes.json()) as { inspection: Record<string, unknown> };
  assert.equal(jsonBody.inspection.valid, true);
  assert.equal(jsonBody.inspection.checksumValid, true);
  assert.equal(jsonBody.inspection.checksumSha256, payloadJson.checksumSha256);
  assert.equal(jsonBody.inspection.totalTables, 4);
  assert.equal(jsonBody.inspection.totalRows, 7);
  assert.deepEqual(jsonBody.inspection.tableRowCounts, payloadJson.tableRowCounts);
});

test('download e inspect retornam erro adequado quando o objeto r2-enc-v1:// está ausente ou adulterado', async () => {
  // Objeto ausente no R2 simulado -> 404 em ambos os endpoints
  const missingDl = await fetch(`${baseUrl}/api/admin/backup/executions/${missingExecId}/download`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(missingDl.status, 404);

  const missingInspect = await fetch(`${baseUrl}/api/admin/backup/inspect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ executionId: missingExecId }),
  });
  assert.equal(missingInspect.status, 404);

  // Adultera 1 byte do ciphertext do backup gzip no R2 simulado
  const r2KeyPath = `/${gzipEncryptedUri.slice('r2-enc-v1://'.length)}`;
  const cipher = objects.get(r2KeyPath);
  assert.ok(cipher && cipher.length > 32, 'objeto cifrado deve existir no R2 simulado');
  const tamperIndex = cipher.length - 5;
  const originalByte = cipher[tamperIndex];
  cipher[tamperIndex] = originalByte ^ 0xff;
  try {
    const tamperedDl = await fetch(`${baseUrl}/api/admin/backup/executions/${gzipExecId}/download`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(tamperedDl.status, 502, 'download de bloco adulterado deve falhar com HTTP 502');

    const tamperedInspect = await fetch(`${baseUrl}/api/admin/backup/inspect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ executionId: gzipExecId }),
    });
    assert.equal(tamperedInspect.status, 400, 'inspeção de backup adulterado deve falhar com HTTP 400');
  } finally {
    cipher[tamperIndex] = originalByte;
  }
});
