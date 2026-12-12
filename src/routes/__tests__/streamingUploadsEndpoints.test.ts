/**
 * Teste ponta a ponta de upload em streaming (multer.diskStorage + putBucketObjectFromFile)
 * nas rotas de arquivos da unidade, comprovantes de cobrança e anexos de negociações,
 * validando:
 * 1. Upload > 8 MB sobe em r2-enc-v1:// via Multipart Upload;
 * 2. encryptionKeyVersion = 1 registrado em document_objects;
 * 3. Nenhum arquivo temporário restante em os.tmpdir() (sucesso e erro);
 * 4. Download via /api/documents/:id/download com Range autentica cada bloco (GCM)
 *    e rejeita bloco adulterado.
 *
 * Rodar: npm run test:streaming-uploads
 */
import 'dotenv/config';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { eq, inArray, sql } from 'drizzle-orm';

const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();
const multipartUploads = new Map<string, { objectPath: string; parts: Map<number, { etag: string; body: Buffer }> }>();

let initiateCalls = 0;
let completeCalls = 0;
let uploadedParts: Array<{ partNumber: number; size: number }> = [];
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

  // InitiateMultipartUpload
  if (req.method === 'POST' && url.searchParams.has('uploads')) {
    initiateCalls++;
    const uploadId = `up-${++uploadSeq}`;
    multipartUploads.set(uploadId, { objectPath: keyPath, parts: new Map() });
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }

  // UploadPart
  if (req.method === 'PUT' && url.searchParams.has('uploadId') && url.searchParams.has('partNumber')) {
    const uploadId = url.searchParams.get('uploadId')!;
    const partNumber = Number(url.searchParams.get('partNumber'));
    const body = await readReqBody(req);
    const session = multipartUploads.get(uploadId);
    if (!session || session.objectPath !== keyPath) {
      res.statusCode = 404;
      return res.end('no such upload');
    }
    const etag = `"etag-${uploadId}-${partNumber}"`;
    session.parts.set(partNumber, { etag, body });
    uploadedParts.push({ partNumber, size: body.length });
    res.writeHead(200, { ETag: etag });
    return res.end();
  }

  // CompleteMultipartUpload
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

  // AbortMultipartUpload
  if (req.method === 'DELETE' && url.searchParams.has('uploadId')) {
    multipartUploads.delete(url.searchParams.get('uploadId')!);
    res.writeHead(204);
    return res.end();
  }

  // Single PutObject
  if (req.method === 'PUT') {
    const body = await readReqBody(req);
    objects.set(keyPath, body);
    res.writeHead(200, { ETag: '"single-etag"' });
    return res.end();
  }

  // HeadObject
  if (req.method === 'HEAD') {
    const buf = objects.get(keyPath);
    if (!buf) {
      res.statusCode = 404;
      return res.end();
    }
    res.writeHead(200, { 'Content-Length': String(buf.length) });
    return res.end();
  }

  // GetObject (suporte a Range)
  if (req.method === 'GET') {
    const buf = objects.get(keyPath);
    if (!buf) {
      res.statusCode = 404;
      return res.end();
    }
    const rangeHeader = String(req.headers.range || '');
    const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    if (m) {
      const start = Number(m[1]);
      const end = Math.min(buf.length - 1, Number(m[2]));
      const slice = buf.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${end}/${buf.length}`,
      });
      return res.end(slice);
    }
    res.writeHead(200, { 'Content-Length': String(buf.length) });
    return res.end(buf);
  }

  res.statusCode = 404;
  res.end();
});

await new Promise<void>((resolve) => r2Server.listen(0, '127.0.0.1', resolve));
const r2Port = (r2Server.address() as AddressInfo).port;

// Configura R2 simulado e chave mestra antes de importar os módulos do app
process.env.R2_ENDPOINT = `http://127.0.0.1:${r2Port}`;
process.env.R2_BUCKET_NAME = BUCKET;
process.env.R2_ACCESS_KEY_ID = 'test-access-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.R2_ACCOUNT_ID = '';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const { db, pool } = await import('../../db/index.ts');
const {
  auditLogs,
  clients,
  communicationArchives,
  documentObjects,
  financialTitles,
  negotiations,
  units,
  users,
  whatsappMessages,
  whatsappThreads,
} = await import('../../db/schema.ts');
const { signCorporateToken } = await import('../../middleware/auth.ts');
const { registerDocumentDownloadRoutes } = await import('../documentDownloadRoutes.ts');
const { registerUnitFilesRoutes } = await import('../unitFilesRoutes.ts');
const { registerCollectionRoutes } = await import('../collectionRoutes.ts');
const { registerNegotiationsRoutes } = await import('../negotiationsRoutes.ts');
const { R2_MIGRATION_PART_BYTES, R2_MIGRATION_KEY_VERSION } = await import('../../services/r2MigrationSecurity.ts');

const SUFFIX = `${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
const UNIT_CODE = `TSU${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

let appServer: http.Server;
let baseUrl = '';
let testUnitId = 0;
let adminUserId = 0;
let adminToken = '';
let testClientId = 0;
let testTitleId = 0;
let testNegId = 0;
const createdDocIds: number[] = [];
let gotalkSendHandler: (params: {
  phone: string;
  fileBuffer: Buffer;
  fileName: string;
  mimeType: string;
  caption?: string;
  channelId?: string | number | null;
}) => Promise<{ dispatched: boolean; provider: string; externalMessageId?: string | null; detail?: string }> = async () => ({
  dispatched: true,
  provider: 'gotalk_media',
  externalMessageId: `gt-mock-${SUFFIX}`,
  detail: 'mocked',
});

function listTmpByPrefix(prefix: string): string[] {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(prefix));
}

function makeLargePayload(seed: string): Buffer {
  // 8 MB + 256 KB => 2 blocos (aciona Multipart Upload)
  const size = R2_MIGRATION_PART_BYTES + 256 * 1024;
  const buf = Buffer.allocUnsafe(size);
  const block = crypto.createHash('sha256').update(seed).digest();
  for (let i = 0; i < size; i += block.length) {
    block.copy(buf, i, 0, Math.min(block.length, size - i));
  }
  return buf;
}

async function verifyPathRangeDownloadAndTamperDetection(
  downloadPath: string,
  expectedPayload: Buffer,
  storageUri: string
) {
  // Intervalo cruzando a fronteira de 8 MB (bloco 1 -> bloco 2)
  const rangeStart = R2_MIGRATION_PART_BYTES - 4096;
  const rangeEnd = R2_MIGRATION_PART_BYTES + 4095;
  const res = await fetch(`${baseUrl}${downloadPath}`, {
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'x-unit-id': String(testUnitId),
      Range: `bytes=${rangeStart}-${rangeEnd}`,
    },
  });
  assert.equal(res.status, 206, `Download com Range em ${downloadPath} deve retornar 206`);
  const body = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(body, expectedPayload.subarray(rangeStart, rangeEnd + 1));

  // Adultera 1 byte do bloco 2 no R2 simulado e confirma que a autenticação GCM rejeita o Range
  const r2KeyPath = `/${storageUri.slice('r2-enc-v1://'.length)}`;
  const rawCipher = objects.get(r2KeyPath);
  assert.ok(rawCipher, 'Objeto criptografado deve existir no R2 simulado');
  const originalByte = rawCipher[R2_MIGRATION_PART_BYTES + 16 + 100];
  rawCipher[R2_MIGRATION_PART_BYTES + 16 + 100] = originalByte ^ 0xff;
  try {
    const tamperedRes = await fetch(`${baseUrl}${downloadPath}`, {
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(testUnitId),
        Range: `bytes=${R2_MIGRATION_PART_BYTES}-${R2_MIGRATION_PART_BYTES + 1023}`,
      },
    });
    assert.equal(tamperedRes.status, 502, 'Bloco adulterado deve ser rejeitado pela autenticação GCM');
  } finally {
    rawCipher[R2_MIGRATION_PART_BYTES + 16 + 100] = originalByte;
  }
}

async function verifyRangeDownloadAndTamperDetection(docId: number, expectedPayload: Buffer, storageUri: string) {
  return verifyPathRangeDownloadAndTamperDetection(`/api/documents/${docId}/download`, expectedPayload, storageUri);
}

before(async () => {
  const app = express();
  app.use(express.json());
  registerDocumentDownloadRoutes(app);
  registerUnitFilesRoutes(app, { broadcast: () => {} });
  registerCollectionRoutes(app, { broadcast: () => {} });
  registerNegotiationsRoutes(app, {
    broadcast: () => {},
    sendGotalkFile: async (params) => gotalkSendHandler(params),
    sendUazapiMediaWithFallback: async () => ({
      dispatched: true,
      provider: 'uazapi_mock',
      externalMessageId: `mock-${SUFFIX}`,
      detail: 'mocked',
    }),
  });

  appServer = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

  const [unitRow] = await db
    .insert(units)
    .values({
      code: UNIT_CODE,
      name: `Unidade Teste Stream ${SUFFIX}`,
      city: 'São Paulo',
      state: 'SP',
      active: true,
    })
    .returning();
  testUnitId = unitRow.id;

  const [adminRow] = await db
    .insert(users)
    .values({
      uid: `uid_admin_stream_${SUFFIX}`,
      name: `Admin Stream ${SUFFIX}`,
      email: `admin-stream-${SUFFIX}@teste.local`,
      role: 'admin',
      groupId: null,
      active: true,
      suspended: false,
      sessionVersion: 1,
      allowedUnitIds: [testUnitId],
      defaultUnitId: testUnitId,
    })
    .returning();
  adminUserId = adminRow.id;
  adminToken = signCorporateToken({
    userId: adminRow.id,
    uid: adminRow.uid,
    email: adminRow.email,
    role: adminRow.role,
    sessionVersion: adminRow.sessionVersion,
  });

  const [clientRow] = await db
    .insert(clients)
    .values({
      fullName: `Cliente Stream ${SUFFIX}`,
      cpfCnpj: `999${String(Date.now()).slice(-8)}`,
      phone: '11999998888',
      unitId: testUnitId,
      status: 'ativo',
    })
    .returning();
  testClientId = clientRow.id;

  const [titleRow] = await db
    .insert(financialTitles)
    .values({
      titleCode: `TIT-STR-${SUFFIX}`,
      scope: 'RECEBER',
      clientId: testClientId,
      clientName: clientRow.fullName,
      unitId: testUnitId,
      description: `Titulo Stream ${SUFFIX}`,
      dueDate: new Date('2026-12-31T00:00:00Z'),
      amountCents: 150000,
      status: 'ABERTO',
    })
    .returning();
  testTitleId = titleRow.id;

  const [negRow] = await db
    .insert(negotiations)
    .values({
      clientId: testClientId,
      clientName: clientRow.fullName,
      bankName: 'Banco Teste',
      originalDebtCents: 500000,
      targetReductionPct: 50,
      currentReductionPct: 20,
      targetDeadline: new Date('2026-12-31T00:00:00Z'),
      status: 'em_negociacao',
      negotiationStatus: 'EM_ANDAMENTO',
      unitId: testUnitId,
    })
    .returning();
  testNegId = negRow.id;
});

beforeEach(() => {
  initiateCalls = 0;
  completeCalls = 0;
  uploadedParts = [];
});

after(async () => {
  await new Promise<void>((resolve) => appServer?.close(() => resolve()));
  await new Promise<void>((resolve) => r2Server?.close(() => resolve()));

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
      if (testTitleId) {
        await tx.update(financialTitles).set({ receiptDocId: null }).where(eq(financialTitles.id, testTitleId));
      }
      if (testUnitId) {
        await tx.delete(communicationArchives).where(eq(communicationArchives.unitId, testUnitId));
        const unitThreads = await tx
          .select({ id: whatsappThreads.id })
          .from(whatsappThreads)
          .where(eq(whatsappThreads.unitId, testUnitId));
        if (unitThreads.length > 0) {
          const tIds = unitThreads.map((t) => t.id);
          await tx.delete(whatsappMessages).where(inArray(whatsappMessages.threadId, tIds));
          await tx.delete(whatsappThreads).where(inArray(whatsappThreads.id, tIds));
        }
      }
      if (testUnitId) {
        await tx.delete(documentObjects).where(eq(documentObjects.unitId, testUnitId));
      }
      if (createdDocIds.length > 0) {
        await tx.delete(documentObjects).where(inArray(documentObjects.id, createdDocIds));
      }
      if (testNegId) await tx.delete(negotiations).where(eq(negotiations.id, testNegId));
      if (testTitleId) await tx.delete(financialTitles).where(eq(financialTitles.id, testTitleId));
      if (testClientId) await tx.delete(clients).where(eq(clients.id, testClientId));
      if (testUnitId) await tx.delete(auditLogs).where(eq(auditLogs.unitId, testUnitId));
      if (adminUserId) {
        await tx
          .update(whatsappThreads)
          .set({ assignedOperatorId: null })
          .where(eq(whatsappThreads.assignedOperatorId, adminUserId));
        await tx.delete(auditLogs).where(eq(auditLogs.userId, adminUserId));
        await tx.delete(users).where(eq(users.id, adminUserId));
      }
      if (testUnitId) await tx.delete(units).where(eq(units.id, testUnitId));
    });
  } finally {
    await pool.end();
  }
});

test('POST /api/unit-files/upload envia arquivo > 8 MB em r2-enc-v1://, limpa tmp e autentica Range', async () => {
  const beforeTmp = new Set(listTmpByPrefix('fp-unit-file-'));
  const payload = makeLargePayload(`unit-${SUFFIX}`);

  const form = new FormData();
  form.append('unitId', String(testUnitId));
  form.append('unitFolderPath', 'ADMINISTRAÇÃO');
  form.append('file', new Blob([new Uint8Array(payload)], { type: 'application/pdf' }), 'relatorio-grande.pdf');

  const res = await fetch(`${baseUrl}/api/unit-files/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: form,
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { ok: boolean; document: { id: number; storageUri: string; encryptionKeyVersion: number; sizeBytes: number } };
  assert.equal(json.ok, true);
  createdDocIds.push(json.document.id);

  assert.ok(json.document.storageUri.startsWith('r2-enc-v1://'), `Esperado r2-enc-v1://, veio ${json.document.storageUri}`);
  assert.equal(json.document.encryptionKeyVersion, R2_MIGRATION_KEY_VERSION);
  assert.equal(json.document.sizeBytes, payload.length);
  assert.equal(initiateCalls, 1, 'Arquivo > 8 MB deve usar Multipart Upload');
  assert.equal(completeCalls, 1);
  assert.equal(uploadedParts.length, 2);

  // Confirma limpeza do arquivo temporário em sucesso
  const afterSuccessTmp = listTmpByPrefix('fp-unit-file-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterSuccessTmp, [], 'Arquivo temporário não pode sobrar após upload');

  // Confirma limpeza do arquivo temporário em erro de validação (extensão bloqueada)
  const badForm = new FormData();
  badForm.append('unitId', String(testUnitId));
  badForm.append('unitFolderPath', 'ADMINISTRAÇÃO');
  badForm.append('file', new Blob([Buffer.from('<html>x</html>')], { type: 'text/html' }), 'malicioso.html');
  const badRes = await fetch(`${baseUrl}/api/unit-files/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: badForm,
  });
  assert.equal(badRes.status, 400);
  const afterErrorTmp = listTmpByPrefix('fp-unit-file-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterErrorTmp, [], 'Arquivo temporário não pode sobrar após erro 400');

  await verifyRangeDownloadAndTamperDetection(json.document.id, payload, json.document.storageUri);
});

test('POST /api/financial-titles/:id/receipt envia comprovante > 8 MB em r2-enc-v1://, limpa tmp e autentica Range', async () => {
  const beforeTmp = new Set(listTmpByPrefix('fp-receipt-'));
  const payload = makeLargePayload(`receipt-${SUFFIX}`);

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(payload)], { type: 'application/pdf' }), 'comprovante-grande.pdf');

  const res = await fetch(`${baseUrl}/api/financial-titles/${testTitleId}/receipt`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: form,
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { document: { id: number; storageUri: string; encryptionKeyVersion: number; sizeBytes: number } };
  createdDocIds.push(json.document.id);

  assert.ok(json.document.storageUri.startsWith('r2-enc-v1://'));
  assert.equal(json.document.encryptionKeyVersion, R2_MIGRATION_KEY_VERSION);
  assert.equal(json.document.sizeBytes, payload.length);
  assert.equal(initiateCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(uploadedParts.length, 2);

  const afterSuccessTmp = listTmpByPrefix('fp-receipt-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterSuccessTmp, [], 'Arquivo temporário não pode sobrar após upload de comprovante');

  // Erro 404 (título inexistente) também limpa o arquivo temporário
  const badForm = new FormData();
  badForm.append('file', new Blob([Buffer.from('pdf-data')], { type: 'application/pdf' }), 'comprovante.pdf');
  const notFoundRes = await fetch(`${baseUrl}/api/financial-titles/999999999/receipt`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: badForm,
  });
  assert.equal(notFoundRes.status, 404);
  const afterErrorTmp = listTmpByPrefix('fp-receipt-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterErrorTmp, [], 'Arquivo temporário não pode sobrar após erro 404');

  await verifyRangeDownloadAndTamperDetection(json.document.id, payload, json.document.storageUri);
});

test('POST /api/negotiations/:id/whatsapp/send-file envia anexo > 8 MB em r2-enc-v1://, limpa tmp e autentica Range', async () => {
  const beforeTmp = new Set(listTmpByPrefix('fp-neg-att-'));
  const payload = makeLargePayload(`neg-${SUFFIX}`);

  const form = new FormData();
  form.append('target', 'CLIENTE');
  form.append('provider', 'uazapi');
  form.append('caption', 'Proposta grande');
  form.append('file', new Blob([new Uint8Array(payload)], { type: 'application/pdf' }), 'proposta-grande.pdf');

  const res = await fetch(`${baseUrl}/api/negotiations/${testNegId}/whatsapp/send-file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: form,
  });
  assert.equal(res.status, 201);
  const json = (await res.json()) as { ok: boolean; message: { mediaStorageUri: string; mediaSha256: string; attachmentUrl: string } };
  assert.equal(json.ok, true);
  assert.ok(json.message.mediaStorageUri.startsWith('r2-enc-v1://'));
  assert.equal(initiateCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(uploadedParts.length, 2);

  const [docRow] = await db
    .select()
    .from(documentObjects)
    .where(eq(documentObjects.sha256Hash, json.message.mediaSha256))
    .limit(1);
  assert.ok(docRow, 'Documento deve ter sido gravado em document_objects');
  createdDocIds.push(docRow.id);
  assert.equal(docRow.encryptionKeyVersion, R2_MIGRATION_KEY_VERSION);
  assert.equal(docRow.storageUri, json.message.mediaStorageUri);

  const afterSuccessTmp = listTmpByPrefix('fp-neg-att-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterSuccessTmp, [], 'Arquivo temporário não pode sobrar após envio em negociações');

  // Erro 404 (negociação inexistente) também limpa o arquivo temporário
  const badForm = new FormData();
  badForm.append('file', new Blob([Buffer.from('pdf-data')], { type: 'application/pdf' }), 'proposta.pdf');
  const notFoundRes = await fetch(`${baseUrl}/api/negotiations/999999999/whatsapp/send-file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: badForm,
  });
  assert.equal(notFoundRes.status, 404);
  const afterErrorTmp = listTmpByPrefix('fp-neg-att-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterErrorTmp, [], 'Arquivo temporário não pode sobrar após erro 404 em negociações');

  await verifyRangeDownloadAndTamperDetection(docRow.id, payload, docRow.storageUri);
});

test('POST /api/negotiations/:id/whatsapp/send-file (GoTalk) abre via /api/bucket/objects/:sha256 sem document_objects e limpa tmp em sucesso e falha', async () => {
  const beforeTmp = new Set(listTmpByPrefix('fp-neg-att-'));

  const [gotalkThread] = await db
    .insert(whatsappThreads)
    .values({
      unitId: testUnitId,
      clientId: null,
      provider: 'gotalk',
      contactName: `Contato GoTalk ${SUFFIX}`,
      contactPhone: '5511988887777',
    })
    .returning();

  // 1. GoTalk sucesso (provider padrão = gotalk, payload > 8 MB)
  let gotalkCalledCount = 0;
  gotalkSendHandler = async (params) => {
    gotalkCalledCount += 1;
    assert.equal(params.fileName, 'proposta-gotalk.pdf');
    return {
      dispatched: true,
      provider: 'gotalk_media',
      externalMessageId: `gt-ok-${SUFFIX}`,
      detail: 'sent',
    };
  };

  const payload = makeLargePayload(`neg-gotalk-${SUFFIX}`);
  const okForm = new FormData();
  okForm.append('target', 'CLIENTE');
  okForm.append('threadId', String(gotalkThread.id));
  okForm.append('caption', 'Proposta GoTalk');
  okForm.append('file', new Blob([new Uint8Array(payload)], { type: 'application/pdf' }), 'proposta-gotalk.pdf');

  const okRes = await fetch(`${baseUrl}/api/negotiations/${testNegId}/whatsapp/send-file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: okForm,
  });
  assert.equal(okRes.status, 201);
  assert.equal(gotalkCalledCount, 1);

  const okJson = (await okRes.json()) as {
    ok: boolean;
    delivery: { dispatched: boolean; provider: string };
    message: { mediaStorageUri: string; mediaSha256: string; attachmentUrl: string; deliveryStatus: string };
  };
  assert.equal(okJson.ok, true);
  assert.equal(okJson.delivery.dispatched, true);
  assert.equal(okJson.message.deliveryStatus, 'sent');
  assert.ok(okJson.message.mediaStorageUri.startsWith('r2-enc-v1://'));
  assert.equal(initiateCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(uploadedParts.length, 2);

  const afterOkTmp = listTmpByPrefix('fp-neg-att-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterOkTmp, [], 'Nenhum temporário pode sobrar após sucesso GoTalk');

  // Remove o registro de document_objects para simular anexo sem documento de cliente vinculado
  // (referenciado apenas em whatsapp_messages / communication_archives) e valida GET /api/bucket/objects/:sha256 com Range.
  await db.delete(documentObjects).where(eq(documentObjects.sha256Hash, okJson.message.mediaSha256));
  const remainingDocs = await db
    .select({ id: documentObjects.id })
    .from(documentObjects)
    .where(eq(documentObjects.sha256Hash, okJson.message.mediaSha256));
  assert.equal(remainingDocs.length, 0);

  await verifyPathRangeDownloadAndTamperDetection(
    `/api/bucket/objects/${okJson.message.mediaSha256}?name=${encodeURIComponent('proposta-gotalk.pdf')}`,
    payload,
    okJson.message.mediaStorageUri
  );

  // 2. GoTalk falha HTTP (gotalk_api_error) -> salva histórico como failed e limpa temporário
  gotalkSendHandler = async () => ({
    dispatched: false,
    provider: 'gotalk_api_error',
    detail: 'GoTalk send_file HTTP 502: Bad Gateway',
  });

  const apiErrForm = new FormData();
  apiErrForm.append('target', 'CLIENTE');
  apiErrForm.append('threadId', String(gotalkThread.id));
  apiErrForm.append('file', new Blob([Buffer.from('%PDF-1.4 erro-api')], { type: 'application/pdf' }), 'erro-api.pdf');

  const apiErrRes = await fetch(`${baseUrl}/api/negotiations/${testNegId}/whatsapp/send-file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: apiErrForm,
  });
  assert.equal(apiErrRes.status, 201);
  const apiErrJson = (await apiErrRes.json()) as {
    message: { mediaSha256: string; deliveryStatus: string; deliveryProvider: string };
  };
  assert.equal(apiErrJson.message.deliveryStatus, 'failed');
  assert.equal(apiErrJson.message.deliveryProvider, 'gotalk_api_error');
  await db.delete(documentObjects).where(eq(documentObjects.sha256Hash, apiErrJson.message.mediaSha256));

  const afterApiErrTmp = listTmpByPrefix('fp-neg-att-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterApiErrTmp, [], 'Nenhum temporário pode sobrar após erro HTTP do GoTalk');

  // 3. GoTalk lança exceção de rede -> responde 500 e limpa temporário no finally
  gotalkSendHandler = async () => {
    throw new Error('ECONNRESET simulated GoTalk network failure');
  };

  const throwForm = new FormData();
  throwForm.append('target', 'CLIENTE');
  throwForm.append('threadId', String(gotalkThread.id));
  throwForm.append('file', new Blob([Buffer.from('%PDF-1.4 erro-rede')], { type: 'application/pdf' }), 'erro-rede.pdf');

  const throwRes = await fetch(`${baseUrl}/api/negotiations/${testNegId}/whatsapp/send-file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: throwForm,
  });
  assert.equal(throwRes.status, 500);

  const afterThrowTmp = listTmpByPrefix('fp-neg-att-').filter((f) => !beforeTmp.has(f));
  assert.deepEqual(afterThrowTmp, [], 'Nenhum temporário pode sobrar após exceção no GoTalk');
});
