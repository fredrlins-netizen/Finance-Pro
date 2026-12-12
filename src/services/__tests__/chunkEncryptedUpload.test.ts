/**
 * Upload em streaming cifrado por bloco (r2-enc-v1:// via Multipart Upload no R2 e fallback local)
 * contra um servidor R2 S3 simulado.
 * Rodar: npm run test:chunk-upload
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();
const multipartUploads = new Map<string, { objectPath: string; parts: Map<number, { etag: string; body: Buffer }> }>();

let putObjectCalls = 0;
let initiateCalls = 0;
let completeCalls = 0;
let abortCalls = 0;
let uploadedParts: Array<{ partNumber: number; size: number }> = [];
let failOnPartNumber: number | null = null;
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
  const keyPath = decodeURIComponent(url.pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end('missing sigv4');
  }

  // HeadBucket
  if (req.method === 'HEAD' && keyPath === `/${BUCKET}`) {
    res.writeHead(200);
    return res.end();
  }

  // InitiateMultipartUpload: POST /{bucket}/{key}?uploads=
  if (req.method === 'POST' && url.searchParams.has('uploads')) {
    initiateCalls++;
    const uploadId = `up-${++uploadSeq}`;
    multipartUploads.set(uploadId, { objectPath: keyPath, parts: new Map() });
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }

  // UploadPart: PUT /{bucket}/{key}?partNumber=N&uploadId=ID
  if (req.method === 'PUT' && url.searchParams.has('uploadId') && url.searchParams.has('partNumber')) {
    const uploadId = url.searchParams.get('uploadId')!;
    const partNumber = Number(url.searchParams.get('partNumber'));
    const body = await readReqBody(req);
    const session = multipartUploads.get(uploadId);
    if (!session || session.objectPath !== keyPath) {
      res.statusCode = 404;
      return res.end('no such upload');
    }
    if (failOnPartNumber === partNumber) {
      res.statusCode = 500;
      return res.end('simulated part failure');
    }
    const etag = `"etag-${uploadId}-${partNumber}"`;
    session.parts.set(partNumber, { etag, body });
    uploadedParts.push({ partNumber, size: body.length });
    res.writeHead(200, { ETag: etag });
    return res.end();
  }

  // CompleteMultipartUpload: POST /{bucket}/{key}?uploadId=ID
  if (req.method === 'POST' && url.searchParams.has('uploadId')) {
    const uploadId = url.searchParams.get('uploadId')!;
    const xml = (await readReqBody(req)).toString('utf8');
    const session = multipartUploads.get(uploadId);
    if (!session || session.objectPath !== keyPath) {
      res.statusCode = 404;
      return res.end('no such upload');
    }
    const ordered: Buffer[] = [];
    for (const m of xml.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)) {
      const pn = Number(m[1]);
      const etag = m[2];
      const stored = session.parts.get(pn);
      if (!stored || stored.etag !== etag) {
        res.statusCode = 400;
        return res.end('<Error><Code>InvalidPart</Code></Error>');
      }
      ordered.push(stored.body);
    }
    objects.set(keyPath, Buffer.concat(ordered));
    multipartUploads.delete(uploadId);
    completeCalls++;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end('<CompleteMultipartUploadResult/>');
  }

  // AbortMultipartUpload: DELETE /{bucket}/{key}?uploadId=ID
  if (req.method === 'DELETE' && url.searchParams.has('uploadId')) {
    const uploadId = url.searchParams.get('uploadId')!;
    multipartUploads.delete(uploadId);
    abortCalls++;
    res.writeHead(204);
    return res.end();
  }

  // Single PutObject: PUT /{bucket}/{key}
  if (req.method === 'PUT') {
    const body = await readReqBody(req);
    objects.set(keyPath, body);
    putObjectCalls++;
    res.writeHead(200, { ETag: '"single-put"' });
    return res.end();
  }

  // HeadObject
  if (req.method === 'HEAD') {
    const obj = objects.get(keyPath);
    if (!obj) {
      res.statusCode = 404;
      return res.end();
    }
    res.writeHead(200, { 'Content-Length': String(obj.length) });
    return res.end();
  }

  // GetObject (with Range)
  if (req.method === 'GET') {
    const obj = objects.get(keyPath);
    if (!obj) {
      res.statusCode = 404;
      return res.end();
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!m) {
        res.statusCode = 400;
        return res.end();
      }
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), obj.length - 1);
      const slice = obj.subarray(start, end + 1);
      res.writeHead(206, { 'Content-Length': String(slice.length), 'Content-Range': `bytes ${start}-${end}/${obj.length}` });
      return res.end(slice);
    }
    res.writeHead(200, { 'Content-Length': String(obj.length) });
    return res.end(obj);
  }

  res.statusCode = 405;
  res.end();
});

await new Promise<void>((resolve) => r2Server.listen(0, '127.0.0.1', () => resolve()));
const r2Endpoint = `http://127.0.0.1:${(r2Server.address() as AddressInfo).port}`;

for (const k of ['R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'R2_BUCKET_NAME', 'BUCKET_DA_INVICTA']) delete process.env[k];
process.env.R2_ENDPOINT = r2Endpoint;
process.env.R2_ACCESS_KEY_ID = 'teste';
process.env.R2_SECRET_ACCESS_KEY = 'teste';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const express = (await import('express')).default;
const { putBucketObjectFromFile, getBucketObjectBuffer, deletePhysicalBucketObjectIfUnreferenced } = await import('../bucketStorage.ts');
const { streamBucketObject } = await import('../bucketObjectStream.ts');
const { R2_MIGRATION_PART_BYTES: P } = await import('../r2MigrationSecurity.ts');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-chunk-upload-test-'));
const tempFiles: string[] = [];
const localHashesToClean: string[] = [];
const docs = new Map<string, { sha256Hash: string; storageUri: string }>();
const integrityFailures: string[] = [];

function writeTemp(buf: Buffer, name: string): string {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, buf);
  tempFiles.push(filePath);
  return filePath;
}

let appServer: http.Server;
let baseUrl = '';

before(async () => {
  const app = express();
  app.all('/dl/:id', async (req, res) => {
    const d = docs.get(req.params.id);
    if (!d) return res.status(404).json({ error: 'not found' });
    const ok = await streamBucketObject(req, res, {
      sha256Hash: d.sha256Hash,
      storageUri: d.storageUri,
      headers: { 'Content-Type': 'application/octet-stream' },
      onIntegrityFailure: (detail) => {
        integrityFailures.push(detail);
      },
    });
    if (!ok) res.status(404).json({ error: 'missing' });
  });
  await new Promise<void>((resolve) => {
    appServer = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

after(async () => {
  appServer?.close();
  r2Server.close();
  for (const h of localHashesToClean) {
    await deletePhysicalBucketObjectIfUnreferenced(h, `bucket://bucketdainvicta/objects/${h.slice(0, 2)}/${h}`).catch(() => {});
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  putObjectCalls = 0;
  initiateCalls = 0;
  completeCalls = 0;
  abortCalls = 0;
  uploadedParts = [];
  failOnPartNumber = null;
  integrityFailures.length = 0;
});

test('arquivo pequeno (<= 8 MB) sobe em r2-enc-v1:// com PUT único e chave opaca, e baixa via stream + Range', async () => {
  const plain = crypto.randomBytes(512 * 1024 + 333);
  const filePath = writeTemp(plain, 'small.bin');
  const expectedSha = crypto.createHash('sha256').update(plain).digest('hex');

  const stored = await putBucketObjectFromFile(filePath, {
    folderPath: 'acompanhamento-juridico',
    mimeType: 'application/pdf',
    originalName: 'contrato.pdf',
  });

  assert.equal(stored.backend, 'cloudflare_r2');
  assert.equal(stored.deduplicated, false);
  assert.equal(stored.sha256Hash, expectedSha);
  assert.equal(stored.sizeBytes, plain.length);
  assert.ok(stored.storageUri.startsWith(`r2-enc-v1://${BUCKET}/bucketdainvicta/objects/`));
  assert.ok(!stored.storageUri.includes(expectedSha), 'URI no R2 deve usar chave opaca HMAC (sem expor SHA-256)');
  assert.equal(putObjectCalls, 1);
  assert.equal(initiateCalls, 0);

  docs.set('small', stored);
  const full = await fetch(`${baseUrl}/dl/small`);
  assert.equal(full.status, 200);
  assert.ok(Buffer.from(await full.arrayBuffer()).equals(plain));

  const partial = await fetch(`${baseUrl}/dl/small`, { headers: { Range: 'bytes=100-999' } });
  assert.equal(partial.status, 206);
  assert.ok(Buffer.from(await partial.arrayBuffer()).equals(plain.subarray(100, 1000)));
  assert.deepEqual(integrityFailures, []);
});

test('arquivo grande (> 16 MB, 3 blocos) sobe via Multipart Upload cifrado por bloco e autentica Range por bloco', async () => {
  const plain = crypto.randomBytes(2 * P + 12345);
  const filePath = writeTemp(plain, 'large.bin');
  const expectedSha = crypto.createHash('sha256').update(plain).digest('hex');

  const stored = await putBucketObjectFromFile(filePath, {
    folderPath: 'bucketdainvicta/U1/COORDENACAO/TAREFAS/T99',
    mimeType: 'application/pdf',
    originalName: 'processo-grande.pdf',
  });

  assert.equal(stored.backend, 'cloudflare_r2');
  assert.equal(stored.deduplicated, false);
  assert.equal(stored.sha256Hash, expectedSha);
  assert.equal(stored.sizeBytes, plain.length);
  assert.ok(stored.storageUri.startsWith(`r2-enc-v1://${BUCKET}/`));
  assert.equal(putObjectCalls, 0);
  assert.equal(initiateCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(abortCalls, 0);
  assert.deepEqual(uploadedParts, [
    { partNumber: 1, size: P + 16 },
    { partNumber: 2, size: P + 16 },
    { partNumber: 3, size: 12345 + 16 },
  ]);

  // Deduplicação no segundo envio: nenhum PUT/Multipart adicional
  putObjectCalls = 0;
  initiateCalls = 0;
  completeCalls = 0;
  uploadedParts = [];
  const dup = await putBucketObjectFromFile(filePath, {
    folderPath: 'bucketdainvicta/U1/COORDENACAO/TAREFAS/T99',
    mimeType: 'application/pdf',
    originalName: 'processo-grande.pdf',
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.storageUri, stored.storageUri);
  assert.equal(putObjectCalls, 0);
  assert.equal(initiateCalls, 0);

  // Download completo + Range cruzando fronteira bloco 1 -> 2
  docs.set('large', stored);
  const full = await fetch(`${baseUrl}/dl/large`);
  assert.equal(full.status, 200);
  assert.ok(Buffer.from(await full.arrayBuffer()).equals(plain));

  const crossRange = await fetch(`${baseUrl}/dl/large`, { headers: { Range: `bytes=${P - 64}-${P + 63}` } });
  assert.equal(crossRange.status, 206);
  assert.ok(Buffer.from(await crossRange.arrayBuffer()).equals(plain.subarray(P - 64, P + 64)));
  assert.deepEqual(integrityFailures, []);

  // Adultera 1 byte no bloco 2 no R2: Range no bloco 2 falha na autenticação GCM, bloco 1 segue íntegro
  const objectPath = `/${stored.storageUri.slice('r2-enc-v1://'.length)}`;
  const rawCipher = objects.get(objectPath)!;
  rawCipher[(P + 16) + 50] ^= 0x55;

  const badRange = await fetch(`${baseUrl}/dl/large`, { headers: { Range: `bytes=${P + 10}-${P + 100}` } });
  assert.equal(badRange.status, 502);
  assert.equal(integrityFailures.length, 1);

  const okBlock1 = await fetch(`${baseUrl}/dl/large`, { headers: { Range: 'bytes=0-127' } });
  assert.equal(okBlock1.status, 206);
  assert.ok(Buffer.from(await okBlock1.arrayBuffer()).equals(plain.subarray(0, 128)));
});

test('falha na parte 2 do Multipart aborta o upload no R2 e cai para fallback local em streaming', async () => {
  const plain = crypto.randomBytes(P + 4096);
  const filePath = writeTemp(plain, 'abort-fallback.bin');
  failOnPartNumber = 2;

  const stored = await putBucketObjectFromFile(filePath, {
    folderPath: 'acompanhamento-juridico',
    mimeType: 'application/octet-stream',
    originalName: 'falha-r2.bin',
  });

  localHashesToClean.push(stored.sha256Hash);
  assert.equal(initiateCalls, 1);
  assert.equal(completeCalls, 0);
  assert.equal(abortCalls, 1, 'Multipart interrompido precisa ser abortado no R2');
  assert.equal(stored.backend, 'local_encrypted_bucket');
  assert.ok(stored.storageUri.startsWith('bucket://'));

  // Leitura de volta (buffer + streaming) confere byte a byte
  const roundTrip = await getBucketObjectBuffer(stored.sha256Hash, stored.storageUri);
  assert.ok(roundTrip && roundTrip.equals(plain));

  docs.set('fallback', stored);
  const res = await fetch(`${baseUrl}/dl/fallback`);
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(plain));
});
