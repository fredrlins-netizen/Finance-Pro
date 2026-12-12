/**
 * Teste de integração do endpoint agendado POST /api/migration/legacy-storage/reencrypt/cron.
 * Sobe um servidor Express real com registerMigrationRoutes e um R2 simulado em memória, usando
 * uma chave própria em system_settings e uma unidade de teste isolada (ambos removidos no after).
 *
 * Rodar: npm run test:reencrypt-cron
 */
import 'dotenv/config';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();

const r2Server = http.createServer((req, res) => {
  const reqPath = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end();
  }
  if (reqPath === `/${BUCKET}` && req.method === 'HEAD') {
    res.statusCode = 200;
    return res.end();
  }
  if (req.method === 'PUT') {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      objects.set(reqPath, Buffer.concat(chunks));
      res.statusCode = 200;
      res.end();
    });
    return;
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
const { registerMigrationRoutes } = await import('../migrationRoutes.ts');
const { securityFirewallMiddleware, REENCRYPT_CRON_RATE_LIMIT } = await import('../../middleware/securityFirewall.ts');
const { __testing, getReencryptJobState, releaseReencryptLeaseOnShutdown, REENCRYPT_CRON_SECRET_ENV } = await import(
  '../../services/r2LegacyReencryptJob.ts'
);

const KEY = `r2_legacy_reencrypt_job__cron_test_${process.pid}`;
const TAG = `tst-cron-${process.pid}`;
const TEST_SECRET = `cron-secret-${crypto.randomBytes(16).toString('hex')}`;
const ORIGINAL_CRON_SECRET = process.env[REENCRYPT_CRON_SECRET_ENV];
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

const createdUnitIds: number[] = [];
let apiServer: http.Server;
let baseUrl = '';

async function quiet<T>(fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    return fn(tx);
  });
}

async function setJob(patch: Record<string, unknown>) {
  await __testing.mutateJob((cur, nowMs) => ({
    next: {
      ...cur,
      ...patch,
      heartbeatAt: patch.heartbeatAt === 'now' ? nowMs : (patch.heartbeatAt as number | null) ?? cur.heartbeatAt,
    },
    result: null,
  }));
}

async function createTestUnitWithDocs(suffix: string, sizes: number[]): Promise<{ unitId: number; docIds: number[] }> {
  const code = `${TAG}-${suffix}`;
  const docIds: number[] = [];
  let unitId = 0;
  await quiet(async (tx) => {
    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state)
      VALUES (${code}, ${code}, 'Teste', 'SP')
      RETURNING id`);
    unitId = Number((u.rows[0] as { id: number }).id);
    createdUnitIds.push(unitId);

    for (let i = 0; i < sizes.length; i++) {
      const name = `cron-doc-${i + 1}.pdf`;
      const plain = crypto.randomBytes(sizes[i]);
      const hash = sha(plain);
      const legacyPath = `/${BUCKET}/legado/${code}/${name}`;
      const legacyUri = `r2-s3://${BUCKET}/legado/${code}/${name}`;
      objects.set(legacyPath, plain);

      const ins = await tx.execute(sql`
        INSERT INTO document_objects
          (scope, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
        VALUES
          ('unit', '/teste', ${name}, 'arquivo_unidade', 'application/pdf', ${plain.length}, ${hash}, ${legacyUri}, ${unitId})
        RETURNING id`);
      docIds.push(Number((ins.rows[0] as { id: number }).id));
    }
  });
  return { unitId, docIds };
}

before(async () => {
  __testing.setStateKey(KEY);
  const app = express();
  app.use(securityFirewallMiddleware);
  app.use(express.json());
  registerMigrationRoutes(app, { broadcast: () => {} });
  apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
});

after(async () => {
  if (ORIGINAL_CRON_SECRET === undefined) {
    delete process.env[REENCRYPT_CRON_SECRET_ENV];
  } else {
    process.env[REENCRYPT_CRON_SECRET_ENV] = ORIGINAL_CRON_SECRET;
  }
  await quiet(async (tx) => {
    for (const unitId of createdUnitIds) {
      await tx.execute(sql`DELETE FROM document_objects WHERE unit_id = ${unitId}`);
      await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${unitId}`);
      await tx.execute(sql`DELETE FROM units WHERE id = ${unitId}`);
    }
    await tx.execute(sql`DELETE FROM system_settings WHERE key = ${KEY}`);
  });
  __testing.resetInstanceId();
  __testing.resetStateKey();
  apiServer?.close();
  r2Server.close();
  await pool.end().catch(() => {});
});

test('rejeita com 403 quando R2_REENCRYPT_CRON_SECRET não está configurado no servidor', async () => {
  delete process.env[REENCRYPT_CRON_SECRET_ENV];
  const res = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_SECRET}` },
  });
  assert.equal(res.status, 403);
  const body = (await res.json()) as { error?: string };
  assert.match(String(body.error || ''), /R2_REENCRYPT_CRON_SECRET/);
});

test('rejeita com 401 quando o token está ausente, inválido ou enviado apenas na query string', async () => {
  process.env[REENCRYPT_CRON_SECRET_ENV] = TEST_SECRET;

  const noHeader = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
  });
  assert.equal(noHeader.status, 401);

  const wrongBearer = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: { Authorization: 'Bearer segredo-incorreto' },
  });
  assert.equal(wrongBearer.status, 401);

  const wrongCustomHeader = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: { 'x-cron-secret': 'segredo-incorreto' },
  });
  assert.equal(wrongCustomHeader.status, 401);

  const queryOnly = await fetch(
    `${baseUrl}/api/migration/legacy-storage/reencrypt/cron?token=${encodeURIComponent(TEST_SECRET)}`,
    { method: 'POST' }
  );
  assert.equal(queryOnly.status, 401);

  const stateAfterRejected = await getReencryptJobState();
  assert.equal(stateAfterRejected.lastCronCallAt, null, 'chamadas rejeitadas com 401 não podem gravar lastCronCallAt');
});

test('informa running=true e waitingResume=false sem interferir quando outra instância mantém o heartbeat', async () => {
  process.env[REENCRYPT_CRON_SECRET_ENV] = TEST_SECRET;
  await setJob({
    status: 'running',
    ownerId: 'instancia-ativa',
    heartbeatAt: 'now',
    processed: 12,
    total: 50,
    migrated: 12,
    failed: 0,
    stopRequested: false,
  });

  const res = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_SECRET}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.resumed, false);
  assert.equal(body.status, 'running');
  assert.equal(body.running, true);
  assert.equal(body.waitingResume, false);
  assert.equal(body.done, false);
  assert.equal(body.processed, 12);
  assert.equal(body.total, 50);
  assert.equal(typeof body.lastCronCallAt, 'string');
  assert.equal(Number.isNaN(Date.parse(String(body.lastCronCallAt))), false);
  assert.equal(body.lastCronResumed, false);

  const persisted = await getReencryptJobState();
  assert.equal(persisted.lastCronCallAt, body.lastCronCallAt);
  assert.equal(persisted.lastCronResumed, false);
});

test('retoma um reenvio órfão via Bearer e depois informa done=true via x-cron-secret ao concluir', async () => {
  process.env[REENCRYPT_CRON_SECRET_ENV] = TEST_SECRET;
  const { unitId } = await createTestUnitWithDocs('resume', [6_000, 9_500, 7_200]);

  await setJob({
    status: 'running',
    stopRequested: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    startedBy: 'Admin Teste',
    actorId: 0,
    unitId,
    schemes: ['r2-s3'],
    limit: null,
    concurrency: 2,
    sourceIndex: 0,
    cursor: 0,
    total: 3,
    processed: 0,
    migrated: 0,
    failed: 0,
    oldObjectsDeleted: 0,
    oldObjectsKept: 0,
    bytes: 0,
    recentErrors: [],
    lastError: null,
    ownerId: null,
    heartbeatAt: null,
    lastProgressAt: null,
    resumeCount: 0,
    lastResumedAt: null,
    crashCount: 0,
  });

  __testing.setInstanceId('instancia-cron-worker');

  const triggerRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_SECRET}` },
  });
  assert.equal(triggerRes.status, 200);
  const triggerBody = (await triggerRes.json()) as Record<string, unknown>;
  assert.equal(triggerBody.ok, true);
  assert.equal(triggerBody.resumed, true);
  assert.equal(triggerBody.running, true);
  assert.equal(triggerBody.waitingResume, false);
  assert.equal(triggerBody.total, 3);
  assert.equal(typeof triggerBody.lastCronCallAt, 'string');
  assert.equal(triggerBody.lastCronResumed, true);
  const firstCronCallAt = String(triggerBody.lastCronCallAt);

  await __testing.waitForActiveRun();

  const afterRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: { 'x-cron-secret': TEST_SECRET },
  });
  assert.equal(afterRes.status, 200);
  const afterBody = (await afterRes.json()) as Record<string, unknown>;
  assert.equal(afterBody.ok, true);
  assert.equal(afterBody.resumed, false);
  assert.equal(afterBody.status, 'finished');
  assert.equal(afterBody.running, false);
  assert.equal(afterBody.waitingResume, false);
  assert.equal(afterBody.done, true);
  assert.equal(afterBody.processed, 3);
  assert.equal(afterBody.total, 3);
  assert.equal(afterBody.migrated, 3);
  assert.equal(afterBody.failed, 0);
  assert.equal(typeof afterBody.lastCronCallAt, 'string');
  assert.equal(afterBody.lastCronResumed, false);
  assert.ok(
    Date.parse(String(afterBody.lastCronCallAt)) >= Date.parse(firstCronCallAt),
    'segunda chamada agendada deve atualizar lastCronCallAt'
  );

  const finalState = await getReencryptJobState();
  assert.equal(finalState.lastCronCallAt, afterBody.lastCronCallAt);
  assert.equal(finalState.lastCronResumed, false);
});

test('releaseReencryptLeaseOnShutdown preserva lastCronCallAt e lastCronResumed gravados pela chamada agendada', async () => {
  process.env[REENCRYPT_CRON_SECRET_ENV] = TEST_SECRET;
  const { unitId } = await createTestUnitWithDocs('shutdown-preserves-cron', [8_000, 9_000]);

  // Começa com lastCronCallAt=null e status=running órfão (sem dono)
  await setJob({
    status: 'running',
    stopRequested: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    startedBy: 'Admin Teste',
    actorId: 0,
    unitId,
    schemes: ['r2-s3'],
    limit: null,
    concurrency: 1,
    sourceIndex: 0,
    cursor: 0,
    total: 2,
    processed: 0,
    migrated: 0,
    failed: 0,
    oldObjectsDeleted: 0,
    oldObjectsKept: 0,
    bytes: 0,
    recentErrors: [],
    lastError: null,
    ownerId: null,
    heartbeatAt: null,
    lastProgressAt: null,
    resumeCount: 0,
    lastResumedAt: null,
    lastCronCallAt: null,
    lastCronResumed: null,
    crashCount: 0,
  });

  __testing.setInstanceId('instancia-cron-shutdown');

  // Dispara retomada via cron: grava lastCronCallAt e lastCronResumed=true no banco após lançar o worker em memória
  const triggerRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_SECRET}` },
  });
  assert.equal(triggerRes.status, 200);
  const triggerBody = (await triggerRes.json()) as Record<string, unknown>;
  assert.equal(triggerBody.resumed, true);
  assert.equal(typeof triggerBody.lastCronCallAt, 'string');
  assert.equal(triggerBody.lastCronResumed, true);
  const recordedCronCallAt = String(triggerBody.lastCronCallAt);

  // Simula SIGTERM imediato (graceMs curto): libera a concessão (releaseLeaseInDb / finish shuttingDown)
  await releaseReencryptLeaseOnShutdown(25);
  await __testing.waitForActiveRun();

  const stateAfterShutdown = await getReencryptJobState();
  assert.equal(
    stateAfterShutdown.lastCronCallAt,
    recordedCronCallAt,
    'releaseReencryptLeaseOnShutdown não pode apagar nem retroceder lastCronCallAt'
  );
  assert.equal(
    stateAfterShutdown.lastCronResumed,
    true,
    'releaseReencryptLeaseOnShutdown deve preservar lastCronResumed'
  );
});

test('firewall aplica rate limit dedicado em /api/migration/legacy-storage/reencrypt/cron e retorna 429 com Retry-After', async () => {
  process.env[REENCRYPT_CRON_SECRET_ENV] = TEST_SECRET;
  const attackerIp = `198.51.100.${(process.pid % 200) + 10}`;
  const otherIp = `198.51.100.${(process.pid % 200) + 11}`;

  // Até REENCRYPT_CRON_RATE_LIMIT tentativas inválidas retornam 401 (não 429)
  for (let i = 0; i < REENCRYPT_CRON_RATE_LIMIT; i++) {
    const res = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
      method: 'POST',
      headers: {
        'x-forwarded-for': attackerIp,
        Authorization: 'Bearer segredo-invalido',
      },
    });
    assert.equal(res.status, 401, `tentativa ${i + 1} deveria retornar 401 antes do limite`);
  }

  // A tentativa seguinte do mesmo IP é bloqueada pelo firewall com 429 + Retry-After
  const blockedRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: {
      'x-forwarded-for': attackerIp,
      Authorization: 'Bearer segredo-invalido',
    },
  });
  assert.equal(blockedRes.status, 429);
  const retryAfter = Number(blockedRes.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `Retry-After inválido: ${blockedRes.headers.get('retry-after')}`);
  const blockedBody = (await blockedRes.json()) as { error?: string };
  assert.ok(String(blockedBody.error || '').length > 0);

  // Barra final não contorna o limite dedicado
  const trailingSlashRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron/`, {
    method: 'POST',
    headers: {
      'x-forwarded-for': attackerIp,
      Authorization: 'Bearer segredo-invalido',
    },
  });
  assert.equal(trailingSlashRes.status, 429);

  // Outro IP continua sendo atendido normalmente
  const otherIpRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/cron`, {
    method: 'POST',
    headers: {
      'x-forwarded-for': otherIp,
      Authorization: 'Bearer segredo-invalido',
    },
  });
  assert.equal(otherIpRes.status, 401);
});
