/**
 * Teste de integração HTTP ponta a ponta para uploads/downloads em streaming
 * (multer.diskStorage + putBucketObjectFromFile + streamBucketObject com Range)
 * nos endpoints de processos jurídicos e tarefas da coordenação:
 *
 * 1. POST /api/company-legal/attachments/upload + POST/PUT /api/company-legal/processes
 *    + GET /api/company-legal/attachments/:id/content (completo, Range e adulteração GCM);
 * 2. Validação estrita de storageUri e sha256Hash em POST e PUT /api/company-legal/processes;
 * 3. POST /api/collection/coordinator/tasks/:id/attachments + GET .../file
 *    tanto para tarefa COM clientId (cria document_objects com encryptionKeyVersion=1)
 *    quanto para tarefa SEM clientId (sem document_objects, hash no próprio anexo);
 * 4. Remoção de arquivos temporários em os.tmpdir() em sucesso, 400 (arquivo bloqueado)
 *    e 403 (sem permissão no módulo jurídico ou na tarefa);
 * 5. Limite máximo de 100 MB (multer LIMIT_FILE_SIZE -> 413) sem deixar resíduos em os.tmpdir().
 *
 * Rodar: npm run test:legal-tasks-uploads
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
const ONE_HUNDRED_MB = 100 * 1024 * 1024;
const objects = new Map<string, Buffer>();
const multipartUploads = new Map<string, { objectPath: string; parts: Map<number, { etag: string; body: Buffer }> }>();

let putObjectCalls = 0;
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
    putObjectCalls++;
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
  companyLegalProcessAttachments,
  companyLegalProcesses,
  coordinatorTaskAttachments,
  coordinatorTaskColumns,
  coordinatorTasks,
  coordinatorTaskShares,
  documentObjects,
  units,
  userGroups,
  users,
} = await import('../../db/schema.ts');
const { signCorporateToken } = await import('../../middleware/auth.ts');
const { handleMulterLimitError } = await import('../../middleware/uploadError.ts');
const { registerCompanyLegalRoutes } = await import('../companyLegalRoutes.ts');
const { registerCollectionTasksRoutes } = await import('../collectionTasksRoutes.ts');
const { R2_MIGRATION_PART_BYTES, R2_MIGRATION_KEY_VERSION } = await import('../../services/r2MigrationSecurity.ts');

const SUFFIX = `${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
const UNIT_CODE = `TLT${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

let appServer: http.Server;
let appPort = 0;
let baseUrl = '';
let testUnitId = 0;
let restrictedGroupId = 0;
let adminUserId = 0;
let adminToken = '';
let restrictedUserId = 0;
let restrictedToken = '';
let testClientId = 0;
let taskWithClientId = 0;
let taskWithoutClientId = 0;
const createdProcessIds: number[] = [];
const createdDocIds: number[] = [];

function listTmpByPrefix(prefix: string): string[] {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(prefix));
}

function makeLargePayload(seed: string): Buffer {
  // 8 MB + 256 KB => 2 blocos (aciona Multipart Upload cifrado por bloco)
  const size = R2_MIGRATION_PART_BYTES + 256 * 1024;
  const buf = Buffer.allocUnsafe(size);
  const block = crypto.createHash('sha256').update(seed).digest();
  for (let i = 0; i < size; i += block.length) {
    block.copy(buf, i, 0, Math.min(block.length, size - i));
  }
  return buf;
}

async function verifyDownloadRangeAndTamper(
  downloadUrl: string,
  expectedPayload: Buffer,
  storageUri: string
) {
  // 1. Download completo (200)
  const fullRes = await fetch(downloadUrl, {
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'x-unit-id': String(testUnitId),
    },
  });
  assert.equal(fullRes.status, 200, `Download completo deve retornar 200 (${downloadUrl})`);
  const fullBody = Buffer.from(await fullRes.arrayBuffer());
  assert.ok(fullBody.equals(expectedPayload), 'Download completo deve bater byte a byte');

  // 2. Download parcial com Range cruzando fronteira de bloco (bloco 1 -> bloco 2)
  const rangeStart = R2_MIGRATION_PART_BYTES - 4096;
  const rangeEnd = R2_MIGRATION_PART_BYTES + 4095;
  const rangeRes = await fetch(downloadUrl, {
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'x-unit-id': String(testUnitId),
      Range: `bytes=${rangeStart}-${rangeEnd}`,
    },
  });
  assert.equal(rangeRes.status, 206, `Download com Range deve retornar 206 (${downloadUrl})`);
  const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
  assert.ok(
    rangeBody.equals(expectedPayload.subarray(rangeStart, rangeEnd + 1)),
    'Conteúdo do Range cruzando fronteira de bloco deve bater byte a byte'
  );

  // 3. Adultera 1 byte do bloco 2 no R2 simulado e confirma rejeição GCM (502)
  const r2KeyPath = `/${storageUri.slice('r2-enc-v1://'.length)}`;
  const rawCipher = objects.get(r2KeyPath);
  assert.ok(rawCipher, 'Objeto criptografado deve existir no R2 simulado');
  const tamperOffset = R2_MIGRATION_PART_BYTES + 16 + 100;
  const originalByte = rawCipher[tamperOffset];
  rawCipher[tamperOffset] = originalByte ^ 0xff;
  try {
    const tamperedRes = await fetch(downloadUrl, {
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(testUnitId),
        Range: `bytes=${R2_MIGRATION_PART_BYTES}-${R2_MIGRATION_PART_BYTES + 1023}`,
      },
    });
    assert.equal(tamperedRes.status, 502, 'Bloco adulterado deve ser rejeitado pela autenticação GCM');

    // Bloco 1 continua íntegro
    const okBlock1 = await fetch(downloadUrl, {
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(testUnitId),
        Range: 'bytes=0-1023',
      },
    });
    assert.equal(okBlock1.status, 206, 'Bloco 1 não adulterado deve continuar íntegro');
    assert.ok(Buffer.from(await okBlock1.arrayBuffer()).equals(expectedPayload.subarray(0, 1024)));
  } finally {
    rawCipher[tamperOffset] = originalByte;
  }
}

/**
 * Envia um arquivo grande em streaming multipart/form-data sem alocar > 1 MB em RAM.
 * Lida com fechamento antecipado da conexão quando o multer aborta por LIMIT_FILE_SIZE.
 */
function streamOversizedMultipart(
  reqPath: string,
  totalFileBytes: number,
  fileName: string,
  token: string = adminToken
): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const boundary = `----FpLimitTest${crypto.randomBytes(8).toString('hex')}`;
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
        `Content-Type: application/pdf\r\n\r\n`
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`);
    const contentLength = preamble.length + totalFileBytes + epilogue.length;

    let settled = false;
    let stopWriting = false;

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: appPort,
        path: reqPath,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'x-unit-id': String(testUnitId),
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(contentLength),
        },
      },
      (res) => {
        stopWriting = true;
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          req.destroy();
          if (!settled) {
            settled = true;
            resolve({
              status: res.statusCode || 0,
              bodyText: Buffer.concat(chunks).toString('utf8'),
            });
          }
        });
      }
    );

    req.on('error', (err) => {
      stopWriting = true;
      // Quando o servidor responde 413 e fecha o socket durante o upload, EPIPE/ECONNRESET é esperado
      if (settled) return;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPIPE' || code === 'ECONNRESET') {
        return;
      }
      settled = true;
      reject(err);
    });

    const chunk1Mb = Buffer.alloc(1024 * 1024, 0x41);
    let remaining = totalFileBytes;

    req.write(preamble);
    const pump = () => {
      while (!stopWriting && remaining > 0) {
        const toSend = remaining >= chunk1Mb.length ? chunk1Mb : chunk1Mb.subarray(0, remaining);
        remaining -= toSend.length;
        const ok = req.write(toSend);
        if (!ok) {
          req.once('drain', pump);
          return;
        }
      }
      if (!stopWriting && remaining === 0) {
        req.end(epilogue);
      }
    };
    pump();
  });
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  registerCompanyLegalRoutes(app, { broadcast: () => {} });
  registerCollectionTasksRoutes(app, { broadcast: () => {} });

  // Mesmo tratamento de erro de limite do multer usado em server.ts
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api')) {
      if (res.headersSent) return next(err);
      if (handleMulterLimitError(err, res)) return;
      const errObj = typeof err === 'object' && err !== null ? (err as { status?: number; code?: string }) : {};
      const status = typeof errObj.status === 'number' ? errObj.status : 500;
      return res.status(status).json({ error: 'Erro interno na API de teste.' });
    }
    return next(err);
  });

  appServer = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  appPort = (appServer.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${appPort}`;

  const [unitRow] = await db
    .insert(units)
    .values({
      code: UNIT_CODE,
      name: `Unidade Teste LegalTasks ${SUFFIX}`,
      city: 'São Paulo',
      state: 'SP',
      active: true,
    })
    .returning();
  testUnitId = unitRow.id;

  const [groupRow] = await db
    .insert(userGroups)
    .values({
      name: `Grupo Sem Juridico ${SUFFIX}`,
      description: 'Grupo de teste sem acesso ao módulo jurídico',
      modulePermissions: {
        acomp_juridico: false,
        jur_dashboard: false,
        jur_processos: false,
        jur_prazos: false,
        collection: true,
      },
    })
    .returning();
  restrictedGroupId = groupRow.id;

  const [adminRow] = await db
    .insert(users)
    .values({
      uid: `uid_admin_lt_${SUFFIX}`,
      name: `Admin LegalTasks ${SUFFIX}`,
      email: `admin-lt-${SUFFIX}@teste.local`,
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

  const [restrictedRow] = await db
    .insert(users)
    .values({
      uid: `uid_restr_lt_${SUFFIX}`,
      name: `Usuario Restrito ${SUFFIX}`,
      email: `restr-lt-${SUFFIX}@teste.local`,
      role: 'user',
      groupId: restrictedGroupId,
      active: true,
      suspended: false,
      sessionVersion: 1,
      allowedUnitIds: [testUnitId],
      defaultUnitId: testUnitId,
    })
    .returning();
  restrictedUserId = restrictedRow.id;
  restrictedToken = signCorporateToken({
    userId: restrictedRow.id,
    uid: restrictedRow.uid,
    email: restrictedRow.email,
    role: restrictedRow.role,
    sessionVersion: restrictedRow.sessionVersion,
  });

  const [clientRow] = await db
    .insert(clients)
    .values({
      fullName: `Cliente LegalTasks ${SUFFIX}`,
      cpfCnpj: `888${String(Date.now()).slice(-8)}`,
      phone: '11988887777',
      unitId: testUnitId,
      status: 'ativo',
    })
    .returning();
  testClientId = clientRow.id;

  // Cria duas tarefas da coordenação: uma com clientId e outra sem clientId
  const [taskWith] = await db
    .insert(coordinatorTasks)
    .values({
      ownerUserId: adminUserId,
      ownerName: adminRow.name,
      unitId: testUnitId,
      clientId: testClientId,
      clientName: clientRow.fullName,
      title: `Tarefa Com Cliente ${SUFFIX}`,
      description: 'Teste upload com cliente vinculado',
      statusKey: 'PENDENTE',
      statusLabel: 'Pendente',
      priority: 'media',
      criticality: 'medio',
    })
    .returning();
  taskWithClientId = taskWith.id;

  const [taskWithout] = await db
    .insert(coordinatorTasks)
    .values({
      ownerUserId: adminUserId,
      ownerName: adminRow.name,
      unitId: testUnitId,
      clientId: null,
      clientName: '',
      title: `Tarefa Sem Cliente ${SUFFIX}`,
      description: 'Teste upload sem cliente vinculado',
      statusKey: 'PENDENTE',
      statusLabel: 'Pendente',
      priority: 'media',
      criticality: 'medio',
    })
    .returning();
  taskWithoutClientId = taskWithout.id;

  // Compartilha taskWithClient com restrictedUser em modo somente visualização ('view')
  await db.insert(coordinatorTaskShares).values({
    taskId: taskWithClientId,
    ownerUserId: adminUserId,
    sharedWithUserId: restrictedUserId,
    sharedWithName: restrictedRow.name,
    sharedByName: adminRow.name,
    permission: 'view',
  });
});

beforeEach(() => {
  putObjectCalls = 0;
  initiateCalls = 0;
  completeCalls = 0;
  uploadedParts = [];
});

after(async () => {
  appServer?.closeAllConnections?.();
  r2Server?.closeAllConnections?.();
  await new Promise<void>((resolve) => appServer?.close(() => resolve()));
  await new Promise<void>((resolve) => r2Server?.close(() => resolve()));

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);

      const taskIds = [taskWithClientId, taskWithoutClientId].filter(Boolean);
      if (taskIds.length > 0) {
        await tx.delete(coordinatorTaskAttachments).where(inArray(coordinatorTaskAttachments.taskId, taskIds));
        await tx.delete(coordinatorTaskShares).where(inArray(coordinatorTaskShares.taskId, taskIds));
        await tx.delete(coordinatorTasks).where(inArray(coordinatorTasks.id, taskIds));
      }
      if (adminUserId) {
        await tx.delete(coordinatorTaskColumns).where(eq(coordinatorTaskColumns.ownerUserId, adminUserId));
      }

      if (createdProcessIds.length > 0) {
        await tx
          .delete(companyLegalProcessAttachments)
          .where(inArray(companyLegalProcessAttachments.processId, createdProcessIds));
        await tx.delete(companyLegalProcesses).where(inArray(companyLegalProcesses.id, createdProcessIds));
      }

      if (createdDocIds.length > 0) {
        await tx.delete(documentObjects).where(inArray(documentObjects.id, createdDocIds));
      }
      if (testClientId) {
        await tx.delete(documentObjects).where(eq(documentObjects.clientId, testClientId));
        await tx.delete(clients).where(eq(clients.id, testClientId));
      }
      if (testUnitId) {
        await tx.delete(auditLogs).where(eq(auditLogs.unitId, testUnitId));
      }
      const userIds = [adminUserId, restrictedUserId].filter(Boolean);
      if (userIds.length > 0) {
        await tx.delete(users).where(inArray(users.id, userIds));
      }
      if (restrictedGroupId) {
        await tx.delete(userGroups).where(eq(userGroups.id, restrictedGroupId));
      }
      if (testUnitId) {
        await tx.delete(units).where(eq(units.id, testUnitId));
      }
    });
  } finally {
    await pool.end();
  }
});

test('Processos jurídicos: upload > 8 MB, download completo + Range + GCM, e limpeza de tmp em sucesso/400/403', async () => {
  const beforeTmp = new Set(listTmpByPrefix('fp-legal-att-'));
  const payload = makeLargePayload(`legal-${SUFFIX}`);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  // 1. Upload em streaming (> 8 MB -> Multipart Upload r2-enc-v1://)
  const form = new FormData();
  form.append('title', 'Petição Inicial Grande');
  form.append('file', new Blob([new Uint8Array(payload)], { type: 'application/pdf' }), 'peticao-grande.pdf');

  const upRes = await fetch(`${baseUrl}/api/company-legal/attachments/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: form,
  });
  assert.equal(upRes.status, 201);
  const upJson = (await upRes.json()) as {
    data: {
      title: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      sha256Hash: string;
      storageUri: string;
    };
  };

  assert.equal(upJson.data.title, 'Petição Inicial Grande');
  assert.equal(upJson.data.sizeBytes, payload.length);
  assert.equal(upJson.data.sha256Hash, expectedSha);
  assert.ok(upJson.data.storageUri.startsWith('r2-enc-v1://'), `Esperado r2-enc-v1://, veio ${upJson.data.storageUri}`);
  assert.equal(initiateCalls, 1, 'Arquivo > 8 MB deve usar Multipart Upload no R2');
  assert.equal(completeCalls, 1);
  assert.equal(uploadedParts.length, 2);

  // Nenhum temporário restante após sucesso
  assert.deepEqual(
    listTmpByPrefix('fp-legal-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após upload de anexo jurídico'
  );

  // 2. Vincula anexo ao processo e baixa via GET /api/company-legal/attachments/:id/content
  const createProcRes = await fetch(`${baseUrl}/api/company-legal/processes`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'x-unit-id': String(testUnitId),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      processNumber: `0001234-56.2026.8.26.${String(process.pid).slice(-4).padStart(4, '0')}`,
      unitId: testUnitId,
      subject: 'Teste integração streaming anexo jurídico',
      attachments: [upJson.data],
    }),
  });
  assert.equal(createProcRes.status, 201);
  const procJson = (await createProcRes.json()) as {
    data: { id: number; attachments: Array<{ id: number; storageUri: string; sha256Hash: string; fileUrl: string }> };
  };
  createdProcessIds.push(procJson.data.id);
  assert.equal(procJson.data.attachments.length, 1);
  const savedAtt = procJson.data.attachments[0];
  assert.equal(savedAtt.storageUri, upJson.data.storageUri);
  assert.equal(savedAtt.sha256Hash, expectedSha);

  await verifyDownloadRangeAndTamper(
    `${baseUrl}/api/company-legal/attachments/${savedAtt.id}/content`,
    payload,
    savedAtt.storageUri
  );

  // 3. Erro 400 (extensão bloqueada .html) também remove o arquivo temporário
  const badForm = new FormData();
  badForm.append('file', new Blob([Buffer.from('<html>x</html>')], { type: 'text/html' }), 'bloqueado.html');
  const badRes = await fetch(`${baseUrl}/api/company-legal/attachments/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: badForm,
  });
  assert.equal(badRes.status, 400);
  assert.deepEqual(
    listTmpByPrefix('fp-legal-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após erro 400 no upload jurídico'
  );

  // 4. Erro 403 (usuário sem acesso ao módulo jurídico) também remove o arquivo temporário
  const forbiddenForm = new FormData();
  forbiddenForm.append('file', new Blob([Buffer.from('%PDF-1.4\nok')], { type: 'application/pdf' }), 'sem-permissao.pdf');
  const forbiddenRes = await fetch(`${baseUrl}/api/company-legal/attachments/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restrictedToken}`, 'x-unit-id': String(testUnitId) },
    body: forbiddenForm,
  });
  assert.equal(forbiddenRes.status, 403);
  assert.deepEqual(
    listTmpByPrefix('fp-legal-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após erro 403 no upload jurídico'
  );
});

test('POST e PUT /api/company-legal/processes validam URI permitida e SHA-256 hex de 64 caracteres', async () => {
  const validHash = crypto.createHash('sha256').update(`valid-${SUFFIX}`).digest('hex');
  const validUri = `r2-enc-v1://${BUCKET}/bucketdainvicta/objects/aa/${'b'.repeat(64)}.enc`;

  const invalidCases = [
    { label: 'SHA-256 curto', sha256Hash: 'abc123', storageUri: validUri },
    { label: 'SHA-256 com caracteres não-hex', sha256Hash: 'g'.repeat(64), storageUri: validUri },
    { label: 'URI https:// externa', sha256Hash: validHash, storageUri: 'https://evil.example/doc.pdf' },
    { label: 'URI file:// local', sha256Hash: validHash, storageUri: 'file:///etc/passwd' },
    { label: 'URI javascript:', sha256Hash: validHash, storageUri: 'javascript:alert(1)' },
  ];

  // Validação no POST /api/company-legal/processes
  for (const c of invalidCases) {
    const res = await fetch(`${baseUrl}/api/company-legal/processes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(testUnitId),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        processNumber: `POST-INV-${SUFFIX}`,
        unitId: testUnitId,
        attachments: [
          {
            fileName: 'anexo.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1234,
            sha256Hash: c.sha256Hash,
            storageUri: c.storageUri,
          },
        ],
      }),
    });
    assert.equal(res.status, 400, `POST deve rejeitar ${c.label} com 400`);
  }

  // Cria processo válido com referência válida (hash em maiúsculas deve ser normalizado para minúsculas)
  const createdRes = await fetch(`${baseUrl}/api/company-legal/processes`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'x-unit-id': String(testUnitId),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      processNumber: `PROC-VAL-${SUFFIX}`,
      unitId: testUnitId,
      attachments: [
        {
          title: 'Inicial',
          fileName: 'inicial.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 2048,
          sha256Hash: validHash.toUpperCase(),
          storageUri: validUri,
        },
      ],
    }),
  });
  assert.equal(createdRes.status, 201);
  const createdJson = (await createdRes.json()) as {
    data: { id: number; attachments: Array<{ sha256Hash: string; storageUri: string }> };
  };
  const procId = createdJson.data.id;
  createdProcessIds.push(procId);
  assert.equal(createdJson.data.attachments.length, 1);
  assert.equal(createdJson.data.attachments[0].sha256Hash, validHash);

  // Validação no PUT /api/company-legal/processes/:id
  for (const c of invalidCases) {
    const res = await fetch(`${baseUrl}/api/company-legal/processes/${procId}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(testUnitId),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        processNumber: `PROC-VAL-${SUFFIX}`,
        attachments: [
          {
            fileName: 'anexo.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1234,
            sha256Hash: c.sha256Hash,
            storageUri: c.storageUri,
          },
        ],
      }),
    });
    assert.equal(res.status, 400, `PUT deve rejeitar ${c.label} com 400`);
  }

  // Confirma que os anexos existentes não foram apagados pelas tentativas 400
  const getAfterInvalid = await fetch(`${baseUrl}/api/company-legal/processes/${procId}`, {
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
  });
  assert.equal(getAfterInvalid.status, 200);
  const afterInvalidJson = (await getAfterInvalid.json()) as {
    data: { attachments: Array<{ sha256Hash: string; storageUri: string }> };
  };
  assert.equal(afterInvalidJson.data.attachments.length, 1);
  assert.equal(afterInvalidJson.data.attachments[0].storageUri, validUri);

  // PUT com referência válida (bucket:// também é esquema aceito) deve atualizar com 200
  const secondHash = crypto.createHash('sha256').update(`valid-2-${SUFFIX}`).digest('hex');
  const secondUri = `bucket://${BUCKET}/objects/${secondHash.slice(0, 2)}/${secondHash}`;
  const validPutRes = await fetch(`${baseUrl}/api/company-legal/processes/${procId}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'x-unit-id': String(testUnitId),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      processNumber: `PROC-VAL-${SUFFIX}`,
      attachments: [
        {
          title: 'Segunda Peça',
          fileName: 'segunda.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 4096,
          sha256Hash: secondHash,
          storageUri: secondUri,
        },
      ],
    }),
  });
  assert.equal(validPutRes.status, 200);
  const validPutJson = (await validPutRes.json()) as {
    data: { attachments: Array<{ sha256Hash: string; storageUri: string }> };
  };
  assert.equal(validPutJson.data.attachments.length, 1);
  assert.equal(validPutJson.data.attachments[0].sha256Hash, secondHash);
  assert.equal(validPutJson.data.attachments[0].storageUri, secondUri);
});

test('Tarefas da coordenação (COM clientId): upload > 8 MB, document_objects v1, Range + GCM e limpeza de tmp em sucesso/400/403', async () => {
  const beforeTmp = new Set(listTmpByPrefix('fp-task-att-'));
  const payload = makeLargePayload(`task-with-client-${SUFFIX}`);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(payload)], { type: 'application/pdf' }), 'dossie-cliente.pdf');

  const res = await fetch(`${baseUrl}/api/collection/coordinator/tasks/${taskWithClientId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: form,
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as {
    attachment: {
      id: number;
      documentObjectId: number | null;
      sha256Hash: string;
      externalUrl: string;
      sizeBytes: number;
    };
  };
  const att = json.attachment;
  assert.ok(att.documentObjectId && att.documentObjectId > 0, 'Tarefa com clientId deve criar registro em document_objects');
  createdDocIds.push(att.documentObjectId);
  assert.equal(att.sha256Hash, expectedSha);
  assert.equal(att.sizeBytes, payload.length);
  assert.ok(att.externalUrl.startsWith('r2-enc-v1://'));
  assert.equal(initiateCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(uploadedParts.length, 2);

  const [docRow] = await db
    .select()
    .from(documentObjects)
    .where(eq(documentObjects.id, att.documentObjectId))
    .limit(1);
  assert.ok(docRow, 'Registro document_objects deve existir no banco');
  assert.equal(docRow.clientId, testClientId);
  assert.equal(docRow.encryptionKeyVersion, R2_MIGRATION_KEY_VERSION);
  assert.equal(docRow.storageUri, att.externalUrl);
  assert.equal(docRow.sha256Hash, expectedSha);

  // Nenhum temporário restante após sucesso
  assert.deepEqual(
    listTmpByPrefix('fp-task-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após upload de anexo em tarefa com cliente'
  );

  await verifyDownloadRangeAndTamper(
    `${baseUrl}/api/collection/coordinator/tasks/${taskWithClientId}/attachments/${att.id}/file`,
    payload,
    att.externalUrl
  );

  // Erro 400 (arquivo bloqueado) remove arquivo temporário
  const badForm = new FormData();
  badForm.append('file', new Blob([Buffer.from('<html>bad</html>')], { type: 'text/html' }), 'malicioso.html');
  const badRes = await fetch(`${baseUrl}/api/collection/coordinator/tasks/${taskWithClientId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: badForm,
  });
  assert.equal(badRes.status, 400);
  assert.deepEqual(
    listTmpByPrefix('fp-task-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após erro 400 em anexo de tarefa'
  );

  // Erro 403 (usuário com compartilhamento somente visualização) remove arquivo temporário
  const viewOnlyForm = new FormData();
  viewOnlyForm.append('file', new Blob([Buffer.from('%PDF-1.4\nviewonly')], { type: 'application/pdf' }), 'viewonly.pdf');
  const viewOnlyRes = await fetch(`${baseUrl}/api/collection/coordinator/tasks/${taskWithClientId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restrictedToken}`, 'x-unit-id': String(testUnitId) },
    body: viewOnlyForm,
  });
  assert.equal(viewOnlyRes.status, 403);
  assert.deepEqual(
    listTmpByPrefix('fp-task-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após erro 403 (somente leitura) em anexo de tarefa'
  );
});

test('Tarefas da coordenação (SEM clientId): upload > 8 MB, download + Range + GCM sem document_objects e limpeza de tmp em sucesso/403', async () => {
  const beforeTmp = new Set(listTmpByPrefix('fp-task-att-'));
  const payload = makeLargePayload(`task-no-client-${SUFFIX}`);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(payload)], { type: 'application/pdf' }), 'relatorio-interno.pdf');

  const res = await fetch(`${baseUrl}/api/collection/coordinator/tasks/${taskWithoutClientId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'x-unit-id': String(testUnitId) },
    body: form,
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as {
    attachment: {
      id: number;
      documentObjectId: number | null;
      sha256Hash: string;
      externalUrl: string;
      sizeBytes: number;
    };
  };
  const att = json.attachment;
  assert.equal(att.documentObjectId, null, 'Tarefa sem clientId não deve criar registro em document_objects');
  assert.equal(att.sha256Hash, expectedSha, 'SHA-256 deve ser salvo na coluna sha256_hash do anexo');
  assert.equal(att.sizeBytes, payload.length);
  assert.ok(att.externalUrl.startsWith('r2-enc-v1://'));
  assert.equal(initiateCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(uploadedParts.length, 2);

  assert.deepEqual(
    listTmpByPrefix('fp-task-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após upload de anexo em tarefa sem cliente'
  );

  // Download completo + Range + detecção de adulteração usando att.sha256Hash (sem document_objects)
  await verifyDownloadRangeAndTamper(
    `${baseUrl}/api/collection/coordinator/tasks/${taskWithoutClientId}/attachments/${att.id}/file`,
    payload,
    att.externalUrl
  );

  // Erro 403 (usuário sem compartilhamento algum na tarefa) também remove arquivo temporário
  const noAccessForm = new FormData();
  noAccessForm.append('file', new Blob([Buffer.from('%PDF-1.4\nnoaccess')], { type: 'application/pdf' }), 'noaccess.pdf');
  const noAccessRes = await fetch(`${baseUrl}/api/collection/coordinator/tasks/${taskWithoutClientId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restrictedToken}`, 'x-unit-id': String(testUnitId) },
    body: noAccessForm,
  });
  assert.equal(noAccessRes.status, 403);
  assert.deepEqual(
    listTmpByPrefix('fp-task-att-').filter((f) => !beforeTmp.has(f)),
    [],
    'Arquivo temporário não pode sobrar após erro 403 (sem acesso) em anexo de tarefa'
  );
});

test('Limite de 100 MB rejeita uploads acima do teto em processos e tarefas sem deixar arquivos temporários', async () => {
  const oversizedBytes = ONE_HUNDRED_MB + 64 * 1024;

  // 1. Processos jurídicos: > 100 MB -> 413 e nenhum tmp restante
  const beforeLegalTmp = new Set(listTmpByPrefix('fp-legal-att-'));
  const legalRes = await streamOversizedMultipart(
    '/api/company-legal/attachments/upload',
    oversizedBytes,
    'acima-100mb.pdf'
  );
  assert.equal(legalRes.status, 413, `Upload > 100 MB em processos deve retornar 413, veio ${legalRes.status}`);
  const legalErrJson = JSON.parse(legalRes.bodyText) as { error?: string; code?: string; maxBytes?: number };
  assert.equal(legalErrJson.code, 'LIMIT_FILE_SIZE');
  assert.equal(legalErrJson.maxBytes, ONE_HUNDRED_MB);
  assert.ok(
    legalErrJson.error?.includes('100 MB') && !legalErrJson.error?.includes('500 MB'),
    `Mensagem 413 em processos deve informar 100 MB, veio: ${legalErrJson.error}`
  );
  assert.equal(putObjectCalls, 0, 'Upload rejeitado por limite não deve enviar nada ao R2');
  assert.equal(initiateCalls, 0);
  assert.deepEqual(
    listTmpByPrefix('fp-legal-att-').filter((f) => !beforeLegalTmp.has(f)),
    [],
    'Arquivo temporário parcial não pode sobrar após rejeição de limite de 100 MB em processos'
  );

  // 2. Tarefas da coordenação: > 100 MB -> 413 e nenhum tmp restante
  const beforeTaskTmp = new Set(listTmpByPrefix('fp-task-att-'));
  const taskRes = await streamOversizedMultipart(
    `/api/collection/coordinator/tasks/${taskWithClientId}/attachments`,
    oversizedBytes,
    'tarefa-acima-100mb.pdf'
  );
  assert.equal(taskRes.status, 413, `Upload > 100 MB em tarefas deve retornar 413, veio ${taskRes.status}`);
  const taskErrJson = JSON.parse(taskRes.bodyText) as { error?: string; code?: string; maxBytes?: number };
  assert.equal(taskErrJson.code, 'LIMIT_FILE_SIZE');
  assert.equal(taskErrJson.maxBytes, ONE_HUNDRED_MB);
  assert.ok(
    taskErrJson.error?.includes('100 MB') && !taskErrJson.error?.includes('500 MB'),
    `Mensagem 413 em tarefas deve informar 100 MB, veio: ${taskErrJson.error}`
  );
  assert.equal(putObjectCalls, 0, 'Upload rejeitado por limite não deve enviar nada ao R2');
  assert.equal(initiateCalls, 0);
  assert.deepEqual(
    listTmpByPrefix('fp-task-att-').filter((f) => !beforeTaskTmp.has(f)),
    [],
    'Arquivo temporário parcial não pode sobrar após rejeição de limite de 100 MB em tarefas'
  );
});

test('Uploads sem permissão em processos e tarefas retornam 403 ANTES do multer sem gravar arquivos em os.tmpdir()', async () => {
  const oversizedBytes = ONE_HUNDRED_MB + 64 * 1024;
  const createdTmpEvents: string[] = [];
  const watcher = fs.watch(os.tmpdir(), (_eventType, filename) => {
    if (filename && (filename.startsWith('fp-legal-att-') || filename.startsWith('fp-task-att-'))) {
      createdTmpEvents.push(filename);
    }
  });

  try {
    // 1. Processos jurídicos: usuário sem módulo jurídico enviando > 100 MB deve receber 403 (não 413), sem criar arquivo em tmp
    const legalRes = await streamOversizedMultipart(
      '/api/company-legal/attachments/upload',
      oversizedBytes,
      'proibido-juridico.pdf',
      restrictedToken
    );
    assert.equal(
      legalRes.status,
      403,
      `Usuário sem módulo jurídico deve ser bloqueado com 403 antes do multer (não 413), veio ${legalRes.status}`
    );

    // 2. Tarefas da coordenação: usuário com permissão apenas view (ou sem acesso) enviando > 100 MB deve receber 403 (não 413)
    const taskViewRes = await streamOversizedMultipart(
      `/api/collection/coordinator/tasks/${taskWithClientId}/attachments`,
      oversizedBytes,
      'proibido-tarefa-view.pdf',
      restrictedToken
    );
    assert.equal(
      taskViewRes.status,
      403,
      `Usuário somente visualização na tarefa deve ser bloqueado com 403 antes do multer (não 413), veio ${taskViewRes.status}`
    );

    const taskNoAccessRes = await streamOversizedMultipart(
      `/api/collection/coordinator/tasks/${taskWithoutClientId}/attachments`,
      oversizedBytes,
      'proibido-tarefa-sem-acesso.pdf',
      restrictedToken
    );
    assert.equal(
      taskNoAccessRes.status,
      403,
      `Usuário sem acesso na tarefa deve ser bloqueado com 403 antes do multer (não 413), veio ${taskNoAccessRes.status}`
    );

    // 3. ID de tarefa inválido também é rejeitado com 400 antes do multer
    const taskBadIdRes = await streamOversizedMultipart(
      '/api/collection/coordinator/tasks/invalido/attachments',
      oversizedBytes,
      'id-invalido.pdf',
      adminToken
    );
    assert.equal(taskBadIdRes.status, 400, `ID inválido deve retornar 400 antes do multer, veio ${taskBadIdRes.status}`);

    assert.deepEqual(
      createdTmpEvents,
      [],
      `Nenhum arquivo temporário pode ser criado em os.tmpdir() em rejeições pré-multer, detectados: ${createdTmpEvents.join(', ')}`
    );
    assert.equal(putObjectCalls, 0);
    assert.equal(initiateCalls, 0);
  } finally {
    watcher.close();
  }
});
