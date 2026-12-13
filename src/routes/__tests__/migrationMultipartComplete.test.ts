/**
 * Testes de integração das rotas de sessão e conclusão multipart R2 da migração:
 * - POST /api/migration/batches/:id/items/:itemId/upload-session
 * - POST /api/migration/batches/:id/multipart/complete
 *
 * Confere: conclusão com ETags confirmados via ListParts, idempotência, sessão expirada (409),
 * partes incompletas/tamanho divergente (409), erro InvalidPart do R2 (409) e recuperação de
 * objeto antigo com tamanho divergente em upload-session (sem retornar 500 opaco).
 *
 * Rodar: npm run test:migration-multipart
 */
import 'dotenv/config';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();
const multipartUploads = new Map<
  string,
  { key: string; parts: Map<number, { etag: string; body: Buffer }> }
>();
let forceCompleteXmlError: { status: number; code: string; message: string } | null = null;
let forceCompleteTruncatedBytes: number | null = null;
let uploadSeq = 0;

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const r2Server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const reqPath = decodeURIComponent(url.pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end();
  }

  // HeadBucket
  if (reqPath === `/${BUCKET}` && req.method === 'HEAD') {
    res.statusCode = 200;
    return res.end();
  }

  // InitiateMultipartUpload
  if (req.method === 'POST' && url.searchParams.has('uploads')) {
    const uploadId = `mp-test-${++uploadSeq}`;
    multipartUploads.set(uploadId, { key: reqPath, parts: new Map() });
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end(
      `<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${reqPath}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
    );
  }

  // ListParts
  if (req.method === 'GET' && url.searchParams.has('uploadId')) {
    const uploadId = url.searchParams.get('uploadId') || '';
    const mp = multipartUploads.get(uploadId);
    if (!mp || mp.key !== reqPath) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      return res.end('<Error><Code>NoSuchUpload</Code><Message>Upload not found</Message></Error>');
    }
    const partsXml = [...mp.parts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(
        ([pn, p]) =>
          `<Part><PartNumber>${pn}</PartNumber><ETag>${p.etag.replace(/"/g, '&quot;')}</ETag><Size>${p.body.length}</Size></Part>`
      )
      .join('');
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end(`<ListPartsResult><IsTruncated>false</IsTruncated>${partsXml}</ListPartsResult>`);
  }

  // CompleteMultipartUpload
  if (req.method === 'POST' && url.searchParams.has('uploadId')) {
    const uploadId = url.searchParams.get('uploadId') || '';
    const xml = (await readBody(req)).toString('utf8');
    if (forceCompleteXmlError) {
      const e = forceCompleteXmlError;
      forceCompleteXmlError = null;
      res.writeHead(e.status, { 'Content-Type': 'application/xml' });
      return res.end(`<Error><Code>${e.code}</Code><Message>${e.message}</Message></Error>`);
    }
    const mp = multipartUploads.get(uploadId);
    if (!mp || mp.key !== reqPath) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      return res.end('<Error><Code>NoSuchUpload</Code><Message>Upload expired</Message></Error>');
    }
    const ordered: Buffer[] = [];
    for (const m of xml.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)) {
      const pn = Number(m[1]);
      const etag = m[2];
      const stored = mp.parts.get(pn);
      if (!stored || stored.etag !== etag) {
        res.writeHead(400, { 'Content-Type': 'application/xml' });
        return res.end('<Error><Code>InvalidPart</Code><Message>ETag mismatch</Message></Error>');
      }
      ordered.push(stored.body);
    }
    let combined = Buffer.concat(ordered);
    if (forceCompleteTruncatedBytes !== null) {
      combined = combined.subarray(0, forceCompleteTruncatedBytes);
      forceCompleteTruncatedBytes = null;
    }
    objects.set(reqPath, combined);
    multipartUploads.delete(uploadId);
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end('<CompleteMultipartUploadResult><ETag>"combined"</ETag></CompleteMultipartUploadResult>');
  }

  // UploadPart
  if (req.method === 'PUT' && url.searchParams.has('uploadId') && url.searchParams.has('partNumber')) {
    const uploadId = url.searchParams.get('uploadId') || '';
    const pn = Number(url.searchParams.get('partNumber'));
    const body = await readBody(req);
    const mp = multipartUploads.get(uploadId);
    if (!mp || mp.key !== reqPath) {
      res.statusCode = 404;
      return res.end();
    }
    const etag = `"etag-r2-${uploadId}-${pn}"`;
    mp.parts.set(pn, { etag, body });
    res.writeHead(200, { ETag: etag });
    return res.end();
  }

  // HeadObject
  if (req.method === 'HEAD') {
    const obj = objects.get(reqPath);
    if (!obj) {
      res.statusCode = 404;
      return res.end();
    }
    res.writeHead(200, { 'Content-Length': String(obj.length) });
    return res.end();
  }

  res.statusCode = 405;
  res.end();
});

await new Promise<void>((resolve) => r2Server.listen(0, '127.0.0.1', () => resolve()));

for (const k of ['R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'R2_BUCKET_NAME', 'BUCKET_DA_INVICTA']) {
  delete process.env[k];
}
process.env.R2_ENDPOINT = `http://127.0.0.1:${(r2Server.address() as AddressInfo).port}`;
process.env.R2_ACCESS_KEY_ID = 'teste';
process.env.R2_SECRET_ACCESS_KEY = 'teste';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const { sql } = await import('drizzle-orm');
const { db, pool } = await import('../../db/index.ts');
const { vaultMigrationBatches, vaultMigrationItems } = await import('../../db/schema.ts');
const { registerMigrationRoutes } = await import('../migrationRoutes.ts');
const { encryptR2MigrationPart, migrationObjectKey } = await import('../../services/r2MigrationSecurity.ts');

let appServer: http.Server;
let baseUrl = '';
let batchId = 0;
let agentToken = '';
const createdItemIds: number[] = [];

async function seedMigrationItem(plain: Buffer): Promise<{ itemId: number; sha256Hash: string; objectKey: string }> {
  const sha256Hash = crypto.createHash('sha256').update(plain).digest('hex');
  const objectKey = migrationObjectKey(sha256Hash);
  let itemId = 0;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    const [row] = await tx
      .insert(vaultMigrationItems)
      .values({
        batchId,
        relativeSubpath: `teste/${sha256Hash.slice(0, 8)}.pdf`,
        fileName: `${sha256Hash.slice(0, 8)}.pdf`,
        sizeBytes: plain.length,
        sha256Hash,
        action: 'create',
        status: 'awaiting_upload',
      })
      .returning({ id: vaultMigrationItems.id });
    itemId = row.id;
  });
  createdItemIds.push(itemId);
  return { itemId, sha256Hash, objectKey };
}

async function apiJson(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-migration-agent-token': agentToken,
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

before(async () => {
  agentToken = `mig_test_${crypto.randomBytes(24).toString('hex')}`;
  const tokenHash = crypto.createHash('sha256').update(agentToken).digest('hex');
  const batchCode = `TEST-MP-${Date.now()}`;

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    const [batch] = await tx
      .insert(vaultMigrationBatches)
      .values({
        batchCode,
        title: 'Lote Teste Multipart Complete',
        status: 'em_andamento',
        agentSessionTokenHash: tokenHash,
        tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })
      .returning({ id: vaultMigrationBatches.id });
    batchId = batch.id;
  });

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  registerMigrationRoutes(app, { broadcast: () => {} });
  await new Promise<void>((resolve) => {
    appServer = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

after(async () => {
  appServer?.close();
  r2Server.close();
  if (batchId) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
      await tx.execute(sql`DELETE FROM vault_migration_batches WHERE id = ${batchId}`);
    });
  }
  await pool.end().catch(() => {});
});

beforeEach(() => {
  objects.clear();
  multipartUploads.clear();
  forceCompleteXmlError = null;
  forceCompleteTruncatedBytes = null;
});

test('conclui multipart usando ETags confirmados pelo R2 (ListParts) mesmo se cliente enviar ETag diferente', async () => {
  const plain = crypto.randomBytes(64 * 1024);
  const { itemId, sha256Hash, objectKey } = await seedMigrationItem(plain);

  const sess = await apiJson(`/api/migration/batches/${batchId}/items/${itemId}/upload-session`, {});
  assert.equal(sess.status, 200);
  assert.equal(sess.json.complete, false);
  const uploadId = String(sess.json.uploadId);

  const sealed = encryptR2MigrationPart(plain, sha256Hash, 1);
  const mp = multipartUploads.get(uploadId)!;
  mp.parts.set(1, { etag: '"etag-confirmado-r2"', body: sealed });

  // Cliente envia ETag sem aspas/divergente; servidor deve usar o ETag confirmado pelo ListParts.
  const done = await apiJson(`/api/migration/batches/${batchId}/multipart/complete`, {
    itemId,
    objectKey,
    uploadId,
    parts: [{ partNumber: 1, etag: 'etag-cliente-divergente' }],
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.ok, true);
  assert.ok(objects.get(`/${BUCKET}/${objectKey}`)?.equals(sealed));
});

test('conclusão é idempotente se o uploadId já expirou mas o objeto final já está íntegro no R2', async () => {
  const plain = crypto.randomBytes(32 * 1024);
  const { itemId, sha256Hash, objectKey } = await seedMigrationItem(plain);
  const sealed = encryptR2MigrationPart(plain, sha256Hash, 1);
  objects.set(`/${BUCKET}/${objectKey}`, sealed);

  const done = await apiJson(`/api/migration/batches/${batchId}/multipart/complete`, {
    itemId,
    objectKey,
    uploadId: 'mp-ja-concluido',
    parts: [{ partNumber: 1, etag: '"etag-antigo"' }],
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.ok, true);
});

test('sessão multipart expirada/inexistente retorna 409 MULTIPART_SESSION_EXPIRED em vez de 500', async () => {
  const plain = crypto.randomBytes(40 * 1024);
  const { itemId, objectKey } = await seedMigrationItem(plain);

  const res = await apiJson(`/api/migration/batches/${batchId}/multipart/complete`, {
    itemId,
    objectKey,
    uploadId: 'mp-expirado-inexistente',
    parts: [{ partNumber: 1, etag: '"etag-1"' }],
  });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'MULTIPART_SESSION_EXPIRED');
});

test('partes incompletas ou com tamanho divergente no R2 retornam 409 MULTIPART_PARTS_INCOMPLETE em vez de 500', async () => {
  const plain = crypto.randomBytes(50 * 1024);
  const { itemId, objectKey } = await seedMigrationItem(plain);

  const sess = await apiJson(`/api/migration/batches/${batchId}/items/${itemId}/upload-session`, {});
  const uploadId = String(sess.json.uploadId);
  // Grava parte com tamanho errado (sem os 16 bytes de tag GCM)
  multipartUploads.get(uploadId)!.parts.set(1, { etag: '"etag-errado"', body: plain });

  const res = await apiJson(`/api/migration/batches/${batchId}/multipart/complete`, {
    itemId,
    objectKey,
    uploadId,
    parts: [{ partNumber: 1, etag: '"etag-errado"' }],
  });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'MULTIPART_PARTS_INCOMPLETE');
});

test('objeto pré-existente com tamanho divergente não derruba upload-session com 500 e permite sobrescrever', async () => {
  const plain = crypto.randomBytes(20 * 1024);
  const { itemId, sha256Hash, objectKey } = await seedMigrationItem(plain);
  // Simula objeto corrompido/antigo com tamanho errado no R2
  objects.set(`/${BUCKET}/${objectKey}`, Buffer.alloc(123));

  const sess = await apiJson(`/api/migration/batches/${batchId}/items/${itemId}/upload-session`, {});
  assert.equal(sess.status, 200);
  assert.equal(sess.json.complete, false);
  const uploadId = String(sess.json.uploadId);

  const sealed = encryptR2MigrationPart(plain, sha256Hash, 1);
  multipartUploads.get(uploadId)!.parts.set(1, { etag: '"etag-novo"', body: sealed });

  const done = await apiJson(`/api/migration/batches/${batchId}/multipart/complete`, {
    itemId,
    objectKey,
    uploadId,
    parts: [{ partNumber: 1, etag: '"etag-novo"' }],
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.ok, true);
  assert.equal(objects.get(`/${BUCKET}/${objectKey}`)?.length, sealed.length);
});

test('rejeição InvalidPart do R2 e divergência de tamanho pós-complete retornam 409 tipado em vez de 500', async () => {
  const plain = crypto.randomBytes(24 * 1024);
  const { itemId, sha256Hash, objectKey } = await seedMigrationItem(plain);
  const sealed = encryptR2MigrationPart(plain, sha256Hash, 1);

  const sess = await apiJson(`/api/migration/batches/${batchId}/items/${itemId}/upload-session`, {});
  const uploadId = String(sess.json.uploadId);
  multipartUploads.get(uploadId)!.parts.set(1, { etag: '"etag-ok"', body: sealed });

  forceCompleteXmlError = { status: 400, code: 'InvalidPart', message: 'One or more parts could not be found' };
  const rInvalid = await apiJson(`/api/migration/batches/${batchId}/multipart/complete`, {
    itemId,
    objectKey,
    uploadId,
    parts: [{ partNumber: 1, etag: '"etag-ok"' }],
  });
  assert.equal(rInvalid.status, 409);
  assert.equal(rInvalid.json.code, 'MULTIPART_INVALID_PART');

  // Agora completa mas R2 armazena tamanho truncado -> 409 OBJECT_SIZE_MISMATCH
  forceCompleteTruncatedBytes = 100;
  const rMismatch = await apiJson(`/api/migration/batches/${batchId}/multipart/complete`, {
    itemId,
    objectKey,
    uploadId,
    parts: [{ partNumber: 1, etag: '"etag-ok"' }],
  });
  assert.equal(rMismatch.status, 409);
  assert.equal(rMismatch.json.code, 'OBJECT_SIZE_MISMATCH');
});
