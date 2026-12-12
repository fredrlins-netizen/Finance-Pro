/**
 * Estado persistido, trava entre instâncias e retomada ponta a ponta do reenvio criptografado
 * (r2LegacyReencryptJob) contra um R2 simulado em memória e o banco de desenvolvimento (em chave
 * própria de system_settings e unidade de teste isolada, ambos apagados ao final).
 * Rodar: npm run test:reencrypt-lease
 *
 * Confere:
 * - só uma instância assume o reenvio enquanto a outra mantém o heartbeat;
 * - reenvio sem heartbeat recente é assumido (retomada) e conta como retomada;
 * - interromper um reenvio sem dono o encerra na hora; com dono vivo só marca o pedido;
 * - reenvio parado não é assumido;
 * - queda no meio de uma página com concorrência retoma do cursor salvo (sem pular documento em
 *   andamento, sem repetir os já concluídos, sem apagar objetos antigos antes da conferência do
 *   SHA-256) e termina com todos os documentos em r2-enc-v1:// e contadores batendo com o total;
 * - falha na conferência do SHA-256 nunca apaga o objeto antigo no R2.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';

// ---------------------------------------------------------------------------
// R2 simulado em memória: HEAD/GET (com Range)/PUT/DELETE + registro de operações
// e interceptação opcional para simular queda no meio de uma página.
// ---------------------------------------------------------------------------
const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();
interface R2LogEntry {
  method: string;
  path: string;
  range?: string;
}
const r2Log: R2LogEntry[] = [];
type R2Interceptor = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string
) => boolean | void;
let r2Interceptor: R2Interceptor | null = null;

const r2Server = http.createServer((req, res) => {
  const reqPath = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end();
  }
  r2Log.push({
    method: req.method || 'GET',
    path: reqPath,
    range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
  });
  if (r2Interceptor && r2Interceptor(req, res, reqPath) === true) {
    return;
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

// Isola o teste: aponta o R2 para o simulador e usa uma chave mestra gerada na hora.
for (const k of ['R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'R2_BUCKET_NAME', 'BUCKET_DA_INVICTA']) {
  delete process.env[k];
}
process.env.R2_ENDPOINT = `http://127.0.0.1:${(r2Server.address() as AddressInfo).port}`;
process.env.R2_ACCESS_KEY_ID = 'teste';
process.env.R2_SECRET_ACCESS_KEY = 'teste';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const { sql } = await import('drizzle-orm');
const { db, pool } = await import('../../db/index.ts');
const { users } = await import('../../db/schema.ts');
const { signCorporateToken } = await import('../../middleware/auth.ts');
const { registerMigrationRoutes } = await import('../../routes/migrationRoutes.ts');
const { getBucketObjectBuffer, putBucketObject } = await import('../bucketStorage.ts');
const { migrationObjectKey } = await import('../r2MigrationSecurity.ts');
const { LEGACY_SOURCES } = await import('../r2LegacyReencrypt.ts');
const {
  __testing,
  claimReencryptLease,
  getReencryptJobState,
  releaseReencryptLeaseOnShutdown,
  requestReencryptJobStop,
  resumeReencryptJobIfOrphaned,
  startReencryptJob,
} = await import('../r2LegacyReencryptJob.ts');

const KEY = `r2_legacy_reencrypt_job__test_${process.pid}`;
const TAG = `tst-resume-${process.pid}`;
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

const createdUnitIds: number[] = [];
const createdUserIds: number[] = [];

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

interface TestDoc {
  id: number;
  name: string;
  plain: Buffer;
  sha256: string;
  legacyUri: string;
  legacyPath: string;
  encryptedPath: string;
}

async function createTestUnitWithDocs(suffix: string, sizes: number[]): Promise<{ unitId: number; docs: TestDoc[] }> {
  const code = `${TAG}-${suffix}`;
  const docs: TestDoc[] = [];
  let unitId = 0;
  await quiet(async (tx) => {
    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state)
      VALUES (${code}, ${code}, 'Teste', 'SP')
      RETURNING id`);
    unitId = Number((u.rows[0] as { id: number }).id);
    createdUnitIds.push(unitId);

    for (let i = 0; i < sizes.length; i++) {
      const name = `doc-${i + 1}.pdf`;
      const plain = crypto.randomBytes(sizes[i]);
      const hash = sha(plain);
      const legacyPath = `/${BUCKET}/legado/${code}/${name}`;
      const legacyUri = `r2-s3://${BUCKET}/legado/${code}/${name}`;
      const encryptedPath = `/${BUCKET}/${migrationObjectKey(hash)}`;
      objects.set(legacyPath, plain);

      const ins = await tx.execute(sql`
        INSERT INTO document_objects
          (scope, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
        VALUES
          ('unit', '/teste', ${name}, 'arquivo_unidade', 'application/pdf', ${plain.length}, ${hash}, ${legacyUri}, ${unitId})
        RETURNING id`);
      const id = Number((ins.rows[0] as { id: number }).id);
      docs.push({ id, name, plain, sha256: hash, legacyUri, legacyPath, encryptedPath });
    }
  });
  return { unitId, docs };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000, label = 'condição'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Tempo esgotado aguardando: ${label}`);
}

before(() => __testing.setStateKey(KEY));
after(async () => {
  r2Interceptor = null;
  await quiet(async (tx) => {
    for (const userId of createdUserIds) {
      await tx.execute(sql`DELETE FROM audit_logs WHERE user_id = ${userId}`);
      await tx.execute(sql`DELETE FROM users WHERE id = ${userId}`);
    }
    for (const unitId of createdUnitIds) {
      await tx.execute(sql`
        DELETE FROM company_legal_process_attachments
         WHERE process_id IN (SELECT id FROM company_legal_processes WHERE unit_id = ${unitId})`);
      await tx.execute(sql`DELETE FROM company_legal_processes WHERE unit_id = ${unitId}`);
      await tx.execute(sql`
        DELETE FROM whatsapp_messages
         WHERE thread_id IN (SELECT id FROM whatsapp_threads WHERE unit_id = ${unitId})`);
      await tx.execute(sql`DELETE FROM whatsapp_call_logs WHERE unit_id = ${unitId}`);
      await tx.execute(sql`DELETE FROM communication_archives WHERE unit_id = ${unitId}`);
      await tx.execute(sql`DELETE FROM whatsapp_threads WHERE unit_id = ${unitId}`);
      await tx.execute(sql`DELETE FROM document_objects WHERE unit_id = ${unitId}`);
      await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${unitId}`);
      await tx.execute(sql`DELETE FROM units WHERE id = ${unitId}`);
    }
    await tx.execute(sql`DELETE FROM audit_logs WHERE user_name LIKE ${`${TAG}%`}`);
    await tx.execute(sql`DELETE FROM system_settings WHERE key = ${KEY}`);
  });
  __testing.resetInstanceId();
  __testing.resetStateKey();
  await pool.end().catch(() => {});
  r2Server.close();
});

test('outra instância não assume enquanto a dona mantém o heartbeat', async () => {
  await setJob({ status: 'running', ownerId: 'instancia-A', heartbeatAt: 'now', processed: 10, total: 100, cursor: 55 });
  assert.equal(await claimReencryptLease('instancia-B'), null);
  const state = await getReencryptJobState();
  assert.equal(state.running, true);
  assert.equal(state.waitingResume, false);
  // A própria dona renova normalmente.
  const renewed = await claimReencryptLease('instancia-A');
  assert.equal(renewed?.ownerId, 'instancia-A');
  assert.equal(renewed?.resumeCount, 0);
});

test('reenvio sem heartbeat recente é assumido e continua do mesmo cursor', async () => {
  const { nowMs } = await __testing.readJob();
  await setJob({ status: 'running', ownerId: 'instancia-A', heartbeatAt: nowMs - __testing.LEASE_MS - 1000 });
  const before = await getReencryptJobState();
  assert.equal(before.waitingResume, true);

  const claimed = await claimReencryptLease('instancia-B');
  assert.ok(claimed);
  assert.equal(claimed.ownerId, 'instancia-B');
  assert.equal(claimed.cursor, 55);
  assert.equal(claimed.processed, 10);
  assert.equal(claimed.resumeCount, 1);
  assert.ok(claimed.lastResumedAt);

  // A antiga dona, se voltar, não consegue retomar por cima.
  assert.equal(await claimReencryptLease('instancia-A'), null);
});

test('duas instâncias disputando ao mesmo tempo: só uma assume', async () => {
  await setJob({ status: 'running', ownerId: null, heartbeatAt: null });
  const results = await Promise.all(['X', 'Y', 'Z'].map((id) => claimReencryptLease(`instancia-${id}`)));
  assert.equal(results.filter(Boolean).length, 1);
});

test('interromper com dona viva só marca o pedido', async () => {
  await setJob({ status: 'running', ownerId: 'instancia-A', heartbeatAt: 'now', stopRequested: false });
  assert.equal(await requestReencryptJobStop(), true);
  const state = await getReencryptJobState();
  assert.equal(state.status, 'running');
  assert.equal(state.stopRequested, true);
});

test('interromper reenvio sem dona encerra na hora, grava audit_logs e ele não é mais retomado', async () => {
  const { unitId } = await createTestUnitWithDocs('orphan-stop-audit', []);
  const { nowMs } = await __testing.readJob();
  await setJob({
    status: 'running',
    ownerId: 'instancia-A',
    heartbeatAt: nowMs - __testing.LEASE_MS - 1000,
    stopRequested: false,
    unitId,
    startedBy: `${TAG}-Admin-Orfao`,
    actorId: 0,
    schemes: ['r2-s3'],
    total: 5,
    processed: 2,
    migrated: 2,
    failed: 0,
    oldObjectsDeleted: 2,
    oldObjectsKept: 0,
    bytes: 12_345,
    resumeCount: 1,
  });

  const beforeStop = await getReencryptJobState();
  assert.equal(beforeStop.waitingResume, true);

  assert.equal(await requestReencryptJobStop(), true);
  const state = await getReencryptJobState();
  assert.equal(state.status, 'stopped');
  assert.equal(state.running, false);
  assert.equal(state.waitingResume, false);
  assert.equal(state.heartbeatAt, null);
  assert.ok(state.finishedAt);
  assert.equal(await claimReencryptLease('instancia-B'), null);
  assert.equal(await requestReencryptJobStop(), false);

  const auditRows = (
    await db.execute(sql`
      SELECT action, entity_type, entity_id, user_name, details
        FROM audit_logs
       WHERE unit_id = ${unitId}
         AND action = 'R2_LEGACY_REENCRYPT'
       ORDER BY id DESC`)
  ).rows as Array<{
    action: string;
    entity_type: string;
    entity_id: string;
    user_name: string;
    details: Record<string, unknown>;
  }>;
  assert.equal(auditRows.length, 1, 'deve gravar exatamente um registro em audit_logs ao encerrar reenvio órfão');
  assert.equal(auditRows[0].entity_type, 'document_object');
  assert.equal(auditRows[0].entity_id, `unit:${unitId}`);
  assert.equal(auditRows[0].user_name, `${TAG}-Admin-Orfao`);
  assert.equal(auditRows[0].details.status, 'stopped');
  assert.equal(auditRows[0].details.stopped, true);
  assert.equal(auditRows[0].details.processed, 2);
  assert.equal(auditRows[0].details.migrated, 2);
});

test('queda no meio da página retoma do cursor salvo sem pular nem repetir documentos e sem apagar antes do SHA-256', async () => {
  r2Log.length = 0;
  const sizes = [11_000, 17_500, 23_000, 9_500, 14_200, 19_800];
  const expectedTotalBytes = sizes.reduce((acc, n) => acc + n, 0);
  const { unitId, docs } = await createTestUnitWithDocs('e2e-resume', sizes);
  const [d1, d2, d3, d4, d5, d6] = docs;

  // Garante estado inicial idle na chave de teste.
  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false });
  __testing.setInstanceId('instancia-A');

  // Intercepta o R2 durante a execução da instância A (concorrência 3):
  // - d1 e d3 concluem normalmente;
  // - d2 fica retido no GET de conferência (já fez PUT, mas ainda não conferiu o SHA-256 nem apagou o antigo);
  // - d4 e d5 (pegos pelos dois workers livres após d1 e d3) ficam retidos no GET legado, deixando d6 na fila.
  const heldResponses: http.ServerResponse[] = [];
  let d2HeldAtVerify = false;
  let d4HeldAtLegacyGet = false;
  let d5HeldAtLegacyGet = false;
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === d2.encryptedPath) {
      d2HeldAtVerify = true;
      heldResponses.push(res);
      return true;
    }
    if (req.method === 'GET' && reqPath === d4.legacyPath) {
      d4HeldAtLegacyGet = true;
      heldResponses.push(res);
      return true;
    }
    if (req.method === 'GET' && reqPath === d5.legacyPath) {
      d5HeldAtLegacyGet = true;
      heldResponses.push(res);
      return true;
    }
    return false;
  };

  try {
    const started = await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      concurrency: 3,
      actor: { id: 0, name: 'Teste' },
    });
    assert.equal(started.total, 6);

    // Espera d1 e d3 terminarem e os 3 workers estacionarem em d2, d4 e d5.
    await waitFor(
      () =>
        d2HeldAtVerify &&
        d4HeldAtLegacyGet &&
        d5HeldAtLegacyGet &&
        !objects.has(d1.legacyPath) &&
        !objects.has(d3.legacyPath),
      10_000,
      'd1 e d3 concluírem enquanto os 3 workers ficam retidos em d2, d4 e d5'
    );

    // Aguarda um ciclo curto para os workers de d1 e d3 atualizarem contadores/markDone antes do heartbeat.
    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return s.processed === 2 && s.migrated === 2 && s.oldObjectsDeleted === 2;
      },
      5_000,
      'contadores em memória refletirem d1 e d3'
    );

    // Simula um tick de heartbeat gravando o progresso no meio da página.
    await __testing.flushActiveRun();

    const mid = (await __testing.readJob()).job;
    assert.equal(mid.status, 'running');
    assert.equal(mid.ownerId, 'instancia-A');
    // d3 já terminou, mas d2 ainda está em andamento: o cursor NÃO pode passar de d1.id.
    assert.equal(mid.cursor, d1.id, 'cursor não pode pular d2 enquanto d2 estiver em andamento');
    assert.equal(mid.processed, 2);
    assert.equal(mid.migrated, 2);
    assert.equal(mid.oldObjectsDeleted, 2);
    // d2 já fez PUT do objeto criptografado, mas NÃO apagou o legado porque a conferência SHA-256 não concluiu.
    assert.equal(objects.has(d2.encryptedPath), true);
    assert.equal(objects.has(d2.legacyPath), true, 'objeto antigo de d2 não pode ser apagado antes da conferência SHA-256');
    assert.equal(objects.has(d4.legacyPath), true);
    assert.equal(objects.has(d5.legacyPath), true);
    assert.equal(objects.has(d6.legacyPath), true);

    // "Mata" a instância A abruptamente (sem chamar finish) e derruba as conexões pendentes.
    const dying = __testing.killActiveRun();
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    await dying;

    // Estado persistido continua exatamente no ponto do último heartbeat (sem finish gravado).
    const afterCrash = (await __testing.readJob()).job;
    assert.equal(afterCrash.status, 'running');
    assert.equal(afterCrash.ownerId, 'instancia-A');
    assert.equal(afterCrash.cursor, d1.id);
    assert.equal(afterCrash.processed, 2);
    assert.equal(afterCrash.failed, 0);

    // Instância B entra em cena: enquanto o heartbeat da A é recente, não assume.
    __testing.setInstanceId('instancia-B');
    assert.equal(await resumeReencryptJobIfOrphaned(), false);

    // Envelhece o heartbeat da instância A (simula instância A morta há > LEASE_MS).
    const { nowMs } = await __testing.readJob();
    await setJob({ heartbeatAt: nowMs - __testing.LEASE_MS - 1000 });

    // Instância B retoma automaticamente (usa claimReencryptLease internamente).
    assert.equal(await resumeReencryptJobIfOrphaned(), true);
    await __testing.waitForActiveRun();
    // Congela o log do R2 produzido exclusivamente pelo job (antes das leituras de conferência do teste).
    const jobLog = [...r2Log];

    const finalState = await getReencryptJobState();
    assert.equal(finalState.status, 'finished', JSON.stringify(finalState));
    assert.equal(finalState.running, false);
    assert.equal(finalState.resumeCount, 1);
    assert.equal(finalState.total, 6);
    assert.equal(finalState.processed, 6);
    assert.equal(finalState.migrated, 6);
    assert.equal(finalState.failed, 0);
    assert.equal(finalState.oldObjectsDeleted, 6);
    assert.equal(finalState.oldObjectsKept, 0);
    assert.equal(finalState.bytes, expectedTotalBytes);

    // Todos os 6 documentos terminam em r2-enc-v1://, descriptografam byte a byte e os antigos sumiram.
    const rows = (
      await db.execute(sql`
        SELECT id, storage_uri, encryption_key_version
          FROM document_objects
         WHERE unit_id = ${unitId}
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string; encryption_key_version: number }>;
    assert.equal(rows.length, 6);
    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      const row = rows[i];
      assert.equal(row.id, doc.id);
      assert.ok(row.storage_uri.startsWith('r2-enc-v1://'), `doc ${doc.name}: ${row.storage_uri}`);
      assert.equal(row.encryption_key_version, 1);
      assert.equal(objects.has(doc.legacyPath), false, `objeto antigo de ${doc.name} deveria ter sido apagado`);
      const decrypted = await getBucketObjectBuffer(doc.sha256, row.storage_uri);
      assert.ok(decrypted && decrypted.equals(doc.plain), `conteúdo descriptografado de ${doc.name} diverge`);
    }

    // Documentos já concluídos antes da queda (d1 e d3) nunca foram repetidos na retomada.
    for (const doneDoc of [d1, d3]) {
      const legacyGets = jobLog.filter((e) => e.method === 'GET' && e.path === doneDoc.legacyPath);
      const encPuts = jobLog.filter((e) => e.method === 'PUT' && e.path === doneDoc.encryptedPath);
      assert.equal(legacyGets.length, 1, `${doneDoc.name} não deveria ter sido relido na retomada`);
      assert.equal(encPuts.length, 1, `${doneDoc.name} não deveria ter sido reenviado na retomada`);
    }

    // d2 reaproveitou o objeto criptografado já gravado (1 único PUT), mas só apagou o antigo depois do GET de conferência na retomada.
    const d2Puts = jobLog.filter((e) => e.method === 'PUT' && e.path === d2.encryptedPath);
    assert.equal(d2Puts.length, 1, 'd2 deveria reaproveitar o objeto criptografado já enviado antes da queda');

    // Para TODOS os documentos, DELETE do legado só ocorreu depois do PUT e do GET de conferência SHA-256.
    for (const doc of docs) {
      const putIdx = jobLog.findIndex((e) => e.method === 'PUT' && e.path === doc.encryptedPath);
      let lastVerifyGetIdx = -1;
      for (let i = 0; i < jobLog.length; i++) {
        if (jobLog[i].method === 'GET' && jobLog[i].path === doc.encryptedPath && jobLog[i].range) {
          lastVerifyGetIdx = i;
        }
      }
      const delIdx = jobLog.findIndex((e) => e.method === 'DELETE' && e.path === doc.legacyPath);
      assert.ok(putIdx >= 0, `PUT ausente para ${doc.name}`);
      assert.ok(lastVerifyGetIdx > putIdx, `GET de conferência SHA-256 deve ocorrer após PUT para ${doc.name}`);
      assert.ok(delIdx > lastVerifyGetIdx, `DELETE do legado só pode ocorrer após conferência SHA-256 para ${doc.name}`);
    }
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
  }
});

test('falha na conferência do SHA-256 mantém o cadastro em r2-s3:// e nunca apaga o objeto antigo', async () => {
  r2Log.length = 0;
  const { unitId, docs } = await createTestUnitWithDocs('e2e-sha-fail', [12_345]);
  const [doc] = docs;

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false });
  __testing.setInstanceId('instancia-C');

  // Corrompe 1 byte do objeto criptografado quando o job tenta relê-lo para conferir o SHA-256.
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === doc.encryptedPath && req.headers.range) {
      const obj = objects.get(reqPath);
      if (!obj) return false;
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range));
      if (!m) return false;
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), obj.length - 1);
      const corrupted = Buffer.from(obj.subarray(start, end + 1));
      corrupted[0] ^= 0xff;
      res.writeHead(206, {
        'Content-Length': String(corrupted.length),
        'Content-Range': `bytes ${start}-${end}/${obj.length}`,
      });
      res.end(corrupted);
      return true;
    }
    return false;
  };

  try {
    await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      concurrency: 1,
      actor: { id: 0, name: 'Teste' },
    });
    await __testing.waitForActiveRun();

    const state = await getReencryptJobState();
    assert.equal(state.status, 'finished');
    assert.equal(state.processed, 1);
    assert.equal(state.migrated, 0);
    assert.equal(state.failed, 1);
    assert.equal(state.oldObjectsDeleted, 0);

    const row = (
      await db.execute(sql`SELECT storage_uri FROM document_objects WHERE id = ${doc.id}`)
    ).rows[0] as { storage_uri: string };
    assert.equal(row.storage_uri, doc.legacyUri, 'cadastro não pode ser alterado quando a conferência falha');
    assert.equal(objects.has(doc.legacyPath), true, 'objeto antigo não pode ser apagado quando a conferência falha');
    assert.equal(
      r2Log.some((e) => e.method === 'DELETE' && e.path === doc.legacyPath),
      false,
      'nenhum DELETE pode ser enviado ao R2 para o objeto antigo'
    );
  } finally {
    r2Interceptor = null;
    __testing.resetInstanceId();
  }
});

test('releaseReencryptLeaseOnShutdown libera a concessão na hora e permite retomada imediata sem esperar LEASE_MS', async () => {
  r2Log.length = 0;
  const { unitId, docs } = await createTestUnitWithDocs('e2e-sigterm-release', [8_000, 10_000, 12_000, 9_000]);
  const [, d2] = docs;

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false, lastProgressAt: null });
  __testing.setInstanceId('instancia-SIGTERM-A');

  // Retém d2 no GET legado para simular uma transferência em andamento quando o SIGTERM chega.
  const heldResponses: http.ServerResponse[] = [];
  let d2Held = false;
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === d2.legacyPath) {
      d2Held = true;
      heldResponses.push(res);
      return true;
    }
    return false;
  };

  try {
    await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      concurrency: 1,
      actor: { id: 0, name: 'Teste' },
    });

    // Aguarda d1 concluir (lastProgressAt preenchido) e o worker estacionar em d2.
    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return d2Held && s.processed === 1 && Boolean(s.lastProgressAt);
      },
      5_000,
      'd1 concluir e d2 ficar retido'
    );

    // Simula SIGTERM com prazo curto (100 ms): d2 ainda está retido, então a concessão é liberada à força.
    const released = await releaseReencryptLeaseOnShutdown(100);
    assert.equal(released, true);

    // Libera a conexão retida da instância A (que já marcou leaseLost = true) e aguarda o encerramento local.
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    await __testing.waitForActiveRun();

    // Estado no banco: ainda running, sem dono, aguardando retomada e com lastProgressAt salvo.
    const afterShutdown = await getReencryptJobState();
    assert.equal(afterShutdown.status, 'running');
    assert.equal(afterShutdown.running, true);
    assert.equal(afterShutdown.waitingResume, true);
    assert.equal(afterShutdown.heartbeatAt, null);
    assert.ok(afterShutdown.lastProgressAt, 'lastProgressAt deve ficar salvo para o painel exibir');
    assert.equal(afterShutdown.processed, 1);

    // Instância B assume IMEDIATAMENTE (sem envelhecer heartbeatAt por LEASE_MS) e conclui todos os 4 documentos.
    __testing.setInstanceId('instancia-SIGTERM-B');
    const resumed = await resumeReencryptJobIfOrphaned();
    assert.equal(resumed, true, 'outra instância deve retomar imediatamente após liberação no shutdown');
    await __testing.waitForActiveRun();

    const finalState = await getReencryptJobState();
    assert.equal(finalState.status, 'finished');
    assert.equal(finalState.running, false);
    assert.equal(finalState.waitingResume, false);
    assert.equal(finalState.resumeCount, 1);
    assert.equal(finalState.processed, 4);
    assert.equal(finalState.migrated, 4);
    assert.equal(finalState.failed, 0);
    assert.equal(finalState.oldObjectsDeleted, 4);
    assert.ok(finalState.lastProgressAt);
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
  }
});

test('queda com objetos compartilhados na mesma página não infla processed nem desrespeita limit', async () => {
  r2Log.length = 0;
  const code = `${TAG}-e2e-shared-dup`;
  let unitId = 0;
  const docs: TestDoc[] = [];

  await quiet(async (tx) => {
    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state)
      VALUES (${code}, ${code}, 'Teste', 'SP')
      RETURNING id`);
    unitId = Number((u.rows[0] as { id: number }).id);
    createdUnitIds.push(unitId);

    const insertDoc = async (name: string, plain: Buffer, sharedKeyName?: string): Promise<TestDoc> => {
      const hash = sha(plain);
      const objectName = sharedKeyName || name;
      const legacyPath = `/${BUCKET}/legado/${code}/${objectName}`;
      const legacyUri = `r2-s3://${BUCKET}/legado/${code}/${objectName}`;
      const encryptedPath = `/${BUCKET}/${migrationObjectKey(hash)}`;
      if (!objects.has(legacyPath)) objects.set(legacyPath, plain);

      const ins = await tx.execute(sql`
        INSERT INTO document_objects
          (scope, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
        VALUES
          ('unit', '/teste', ${name}, 'arquivo_unidade', 'application/pdf', ${plain.length}, ${hash}, ${legacyUri}, ${unitId})
        RETURNING id`);
      const id = Number((ins.rows[0] as { id: number }).id);
      return { id, name, plain, sha256: hash, legacyUri, legacyPath, encryptedPath };
    };

    const sharedPlain = crypto.randomBytes(15_000);
    // d1 próprio, d2 e d3 compartilhando o mesmo storage_uri, d4 próprio (dentro do limit=4), d5 fora do limit=4.
    docs.push(await insertDoc('doc-1.pdf', crypto.randomBytes(10_500)));
    docs.push(await insertDoc('doc-2-shared-a.pdf', sharedPlain, 'shared.pdf'));
    docs.push(await insertDoc('doc-3-shared-b.pdf', sharedPlain, 'shared.pdf'));
    docs.push(await insertDoc('doc-4.pdf', crypto.randomBytes(12_000)));
    docs.push(await insertDoc('doc-5-extra.pdf', crypto.randomBytes(8_500)));
  });

  const [d1, d2, d3, d4, d5] = docs;
  assert.equal(d2.legacyUri, d3.legacyUri);

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false });
  __testing.setInstanceId('instancia-DUP-A');

  // Concorrência 2:
  // - d1 conclui normalmente;
  // - objeto compartilhado (d2/d3) fica retido no GET de conferência (ainda não atualizou o banco);
  // - d4 (pego pelo worker que liberou após d1) fica retido no GET legado.
  const heldResponses: http.ServerResponse[] = [];
  let sharedHeldAtVerify = false;
  let d4HeldAtLegacyGet = false;
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === d2.encryptedPath) {
      sharedHeldAtVerify = true;
      heldResponses.push(res);
      return true;
    }
    if (req.method === 'GET' && reqPath === d4.legacyPath) {
      d4HeldAtLegacyGet = true;
      heldResponses.push(res);
      return true;
    }
    return false;
  };

  try {
    const started = await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      limit: 4,
      concurrency: 2,
      actor: { id: 0, name: 'Teste' },
    });
    assert.equal(started.total, 4);

    await waitFor(
      () => sharedHeldAtVerify && d4HeldAtLegacyGet && !objects.has(d1.legacyPath),
      10_000,
      'd1 concluir enquanto objeto compartilhado (d2/d3) e d4 ficam retidos'
    );

    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return s.migrated === 1 && s.oldObjectsDeleted === 1;
      },
      5_000,
      'contadores em memória refletirem d1'
    );

    await __testing.flushActiveRun();

    const mid = (await __testing.readJob()).job;
    assert.equal(mid.status, 'running');
    assert.equal(mid.cursor, d1.id);
    // d3 compartilha storage_uri com d2, que ainda não concluiu: processed NÃO pode incluir d3.
    assert.equal(mid.processed, 1, 'registro duplicado na página não pode incrementar processed antes do objeto concluir');
    assert.equal(mid.migrated, 1);
    assert.equal(objects.has(d2.legacyPath), true);

    // Derruba a instância A abruptamente e solta as conexões retidas.
    const dying = __testing.killActiveRun();
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    await dying;

    // Instância B retoma após o vencimento do heartbeat.
    __testing.setInstanceId('instancia-DUP-B');
    const { nowMs } = await __testing.readJob();
    await setJob({ heartbeatAt: nowMs - __testing.LEASE_MS - 1000 });

    assert.equal(await resumeReencryptJobIfOrphaned(), true);
    await __testing.waitForActiveRun();

    const finalState = await getReencryptJobState();
    assert.equal(finalState.status, 'finished', JSON.stringify(finalState));
    assert.equal(finalState.resumeCount, 1);
    assert.equal(finalState.limit, 4);
    assert.equal(finalState.total, 4);
    assert.equal(finalState.processed, 4, 'processed não deve inflar após retomada com duplicados');
    assert.equal(finalState.migrated, 4, 'todos os 4 registros dentro do limit (d1..d4) devem migrar');
    assert.equal(finalState.failed, 0);
    assert.equal(finalState.oldObjectsDeleted, 3, '3 objetos físicos (d1, shared, d4) devem ser apagados');
    assert.equal(finalState.bytes, d1.plain.length + d2.plain.length + d4.plain.length);

    const rows = (
      await db.execute(sql`
        SELECT id, storage_uri, encryption_key_version
          FROM document_objects
         WHERE unit_id = ${unitId}
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string; encryption_key_version: number | null }>;
    assert.equal(rows.length, 5);

    // d1..d4 migrados e íntegros.
    for (let i = 0; i < 4; i++) {
      const doc = docs[i];
      const row = rows[i];
      assert.equal(row.id, doc.id);
      assert.ok(row.storage_uri.startsWith('r2-enc-v1://'), `doc ${doc.name}: ${row.storage_uri}`);
      assert.equal(row.encryption_key_version, 1);
      assert.equal(objects.has(doc.legacyPath), false, `objeto antigo de ${doc.name} deveria ter sido apagado`);
      const decrypted = await getBucketObjectBuffer(doc.sha256, row.storage_uri);
      assert.ok(decrypted && decrypted.equals(doc.plain), `conteúdo descriptografado de ${doc.name} diverge`);
    }

    // d5 ficou fora de limit=4: permanece intacto em r2-s3://.
    assert.equal(rows[4].id, d5.id);
    assert.equal(rows[4].storage_uri, d5.legacyUri, 'd5 não deveria ter sido migrado porque ultrapassa limit=4');
    assert.equal(objects.has(d5.legacyPath), true, 'objeto antigo de d5 deve permanecer no R2');
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
  }
});

test('queda após concluir document_objects (dentro de communication_archives) preserva sourceIndex e retoma sem reprocessar a primeira fonte nem pular anexos', async () => {
  r2Log.length = 0;
  const code = `${TAG}-e2e-multi-source`;
  let unitId = 0;
  let processId = 0;
  let threadId = 0;

  const makeLegacyObj = (name: string, size: number) => {
    const plain = crypto.randomBytes(size);
    const hash = sha(plain);
    const legacyPath = `/${BUCKET}/legado/${code}/${name}`;
    const legacyUri = `r2-s3://${BUCKET}/legado/${code}/${name}`;
    const encryptedPath = `/${BUCKET}/${migrationObjectKey(hash)}`;
    objects.set(legacyPath, plain);
    return { name, plain, sha256: hash, legacyUri, legacyPath, encryptedPath };
  };

  const docItems: TestDoc[] = [];
  const archiveItems: TestDoc[] = [];
  const legalItems: TestDoc[] = [];
  const whatsappItems: TestDoc[] = [];

  await quiet(async (tx) => {
    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state)
      VALUES (${code}, ${code}, 'Teste', 'SP')
      RETURNING id`);
    unitId = Number((u.rows[0] as { id: number }).id);
    createdUnitIds.push(unitId);

    const p = await tx.execute(sql`
      INSERT INTO company_legal_processes (process_number, unit_id)
      VALUES (${code}, ${unitId})
      RETURNING id`);
    processId = Number((p.rows[0] as { id: number }).id);

    const th = await tx.execute(sql`
      INSERT INTO whatsapp_threads (unit_id, contact_name, contact_phone)
      VALUES (${unitId}, 'Contato Retomada', '5511999990001')
      RETURNING id`);
    threadId = Number((th.rows[0] as { id: number }).id);

    for (const [idx, size] of [9_200, 11_400].entries()) {
      const obj = makeLegacyObj(`doc-${idx + 1}.pdf`, size);
      const ins = await tx.execute(sql`
        INSERT INTO document_objects
          (scope, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
        VALUES
          ('unit', '/teste', ${obj.name}, 'arquivo_unidade', 'application/pdf', ${obj.plain.length}, ${obj.sha256}, ${obj.legacyUri}, ${unitId})
        RETURNING id`);
      docItems.push({ id: Number((ins.rows[0] as { id: number }).id), ...obj });
    }

    for (const [idx, size] of [13_100, 15_600, 8_700].entries()) {
      const obj = makeLegacyObj(`archive-${idx + 1}.pdf`, size);
      const ins = await tx.execute(sql`
        INSERT INTO communication_archives
          (unit_id, file_name, mime_type, size_bytes, sha256_hash, storage_uri)
        VALUES
          (${unitId}, ${obj.name}, 'application/pdf', ${obj.plain.length}, ${obj.sha256}, ${obj.legacyUri})
        RETURNING id`);
      archiveItems.push({ id: Number((ins.rows[0] as { id: number }).id), ...obj });
    }

    for (const [idx, size] of [10_300, 12_800].entries()) {
      const obj = makeLegacyObj(`legal-${idx + 1}.pdf`, size);
      const ins = await tx.execute(sql`
        INSERT INTO company_legal_process_attachments
          (process_id, file_name, size_bytes, sha256_hash, storage_uri)
        VALUES
          (${processId}, ${obj.name}, ${obj.plain.length}, ${obj.sha256}, ${obj.legacyUri})
        RETURNING id`);
      legalItems.push({ id: Number((ins.rows[0] as { id: number }).id), ...obj });
    }

    for (const [idx, size] of [7_400, 14_500].entries()) {
      const obj = makeLegacyObj(`wa-${idx + 1}.ogg`, size);
      const ins = await tx.execute(sql`
        INSERT INTO whatsapp_messages
          (thread_id, body, sender_name, content_type, media_sha256, media_storage_uri)
        VALUES
          (${threadId}, '', 'Teste', 'audio', ${obj.sha256}, ${obj.legacyUri})
        RETURNING id`);
      whatsappItems.push({ id: Number((ins.rows[0] as { id: number }).id), ...obj });
    }
  });

  const allItems = [...docItems, ...archiveItems, ...legalItems, ...whatsappItems];
  const expectedTotalBytes = allItems.reduce((acc, item) => acc + item.plain.length, 0);
  const commSourceIndex = LEGACY_SOURCES.findIndex((s) => s.key === 'communication_archives');
  assert.ok(commSourceIndex > 0, 'communication_archives deve vir depois de document_objects');

  const [arch1, arch2, arch3] = archiveItems;

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false });
  __testing.setInstanceId('instancia-MULTI-A');

  // Concorrência 2:
  // - document_objects (doc1, doc2) conclui por inteiro e avança sourceIndex para communication_archives;
  // - arch1 conclui normalmente;
  // - arch2 fica retido no GET de conferência SHA-256 (PUT feito, legado ainda intacto);
  // - arch3 fica retido no GET legado.
  const heldResponses: http.ServerResponse[] = [];
  let arch2HeldAtVerify = false;
  let arch3HeldAtLegacyGet = false;
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === arch2.encryptedPath) {
      arch2HeldAtVerify = true;
      heldResponses.push(res);
      return true;
    }
    if (req.method === 'GET' && reqPath === arch3.legacyPath) {
      arch3HeldAtLegacyGet = true;
      heldResponses.push(res);
      return true;
    }
    return false;
  };

  try {
    const started = await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      concurrency: 2,
      actor: { id: 0, name: 'Teste' },
    });
    assert.equal(started.total, 9);

    await waitFor(
      () =>
        arch2HeldAtVerify &&
        arch3HeldAtLegacyGet &&
        docItems.every((d) => !objects.has(d.legacyPath)) &&
        !objects.has(arch1.legacyPath),
      10_000,
      'document_objects e arch1 concluírem enquanto arch2 e arch3 ficam retidos'
    );

    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return s.processed === 3 && s.migrated === 3 && s.oldObjectsDeleted === 3;
      },
      5_000,
      'contadores em memória refletirem os 2 documentos + arch1'
    );

    await __testing.flushActiveRun();

    const mid = (await __testing.readJob()).job;
    assert.equal(mid.status, 'running');
    assert.equal(mid.ownerId, 'instancia-MULTI-A');
    assert.equal(mid.sourceIndex, commSourceIndex, 'sourceIndex deve apontar para communication_archives');
    assert.equal(mid.cursor, arch1.id, 'cursor deve parar em arch1 enquanto arch2 está em andamento');
    assert.equal(mid.processed, 3);
    assert.equal(mid.migrated, 3);
    assert.equal(mid.oldObjectsDeleted, 3);
    assert.equal(objects.has(arch2.encryptedPath), true);
    assert.equal(objects.has(arch2.legacyPath), true, 'objeto antigo de arch2 não pode ser apagado antes do SHA-256');
    assert.equal(objects.has(arch3.legacyPath), true);

    // Derruba a instância A abruptamente e descarta as conexões pendentes.
    const dying = __testing.killActiveRun();
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    await dying;

    const afterCrash = (await __testing.readJob()).job;
    assert.equal(afterCrash.status, 'running');
    assert.equal(afterCrash.ownerId, 'instancia-MULTI-A');
    assert.equal(afterCrash.sourceIndex, commSourceIndex);
    assert.equal(afterCrash.cursor, arch1.id);
    assert.equal(afterCrash.processed, 3);

    // Instância B assume após o vencimento do heartbeat.
    // Intercepta brevemente arch2 na retomada para comprovar que sourceIndex e cursor foram preservados
    // sem voltar para sourceIndex=0 nem zerar o cursor.
    __testing.setInstanceId('instancia-MULTI-B');
    const { nowMs } = await __testing.readJob();
    await setJob({ heartbeatAt: nowMs - __testing.LEASE_MS - 1000 });

    const logCountBeforeResume = r2Log.length;
    let arch2PausedOnResume = false;
    const resumeGate: { release: (() => void) | null } = { release: null };
    r2Interceptor = (req, res, reqPath) => {
      if (!arch2PausedOnResume && req.method === 'GET' && reqPath === arch2.encryptedPath) {
        arch2PausedOnResume = true;
        resumeGate.release = () => {
          const obj = objects.get(reqPath);
          if (!obj) {
            res.statusCode = 404;
            res.end();
            return;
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
            res.end(body);
            return;
          }
          res.writeHead(200, { 'Content-Length': String(obj.length) });
          res.end(obj);
        };
        return true;
      }
      return false;
    };

    assert.equal(await resumeReencryptJobIfOrphaned(), true);
    await waitFor(() => arch2PausedOnResume, 5_000, 'instância B retomar diretamente em arch2');

    const resumedJob = (await __testing.readJob()).job;
    assert.equal(resumedJob.ownerId, 'instancia-MULTI-B');
    assert.equal(resumedJob.sourceIndex, commSourceIndex, 'retomada não pode voltar sourceIndex para 0');
    assert.equal(resumedJob.cursor, arch1.id, 'retomada deve preservar o cursor dentro de communication_archives');
    assert.equal(resumedJob.resumeCount, 1);

    r2Interceptor = null;
    resumeGate.release?.();
    await __testing.waitForActiveRun();

    const jobLog = [...r2Log];
    const resumeLog = jobLog.slice(logCountBeforeResume);

    const finalState = await getReencryptJobState();
    assert.equal(finalState.status, 'finished', JSON.stringify(finalState));
    assert.equal(finalState.running, false);
    assert.equal(finalState.resumeCount, 1);
    assert.equal(finalState.total, 9);
    assert.equal(finalState.processed, 9);
    assert.equal(finalState.migrated, 9);
    assert.equal(finalState.failed, 0);
    assert.equal(finalState.oldObjectsDeleted, 9);
    assert.equal(finalState.oldObjectsKept, 0);
    assert.equal(finalState.bytes, expectedTotalBytes);

    const finalPersisted = (await __testing.readJob()).job;
    assert.equal(finalPersisted.sourceIndex, LEGACY_SOURCES.length);

    // Confere todas as 4 tabelas no banco e descriptografia byte a byte.
    const docRows = (
      await db.execute(sql`
        SELECT id, storage_uri, encryption_key_version
          FROM document_objects
         WHERE unit_id = ${unitId}
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string; encryption_key_version: number }>;
    assert.equal(docRows.length, docItems.length);
    for (let i = 0; i < docItems.length; i++) {
      assert.equal(docRows[i].id, docItems[i].id);
      assert.ok(docRows[i].storage_uri.startsWith('r2-enc-v1://'));
      assert.equal(docRows[i].encryption_key_version, 1);
      assert.equal(objects.has(docItems[i].legacyPath), false);
      const decrypted = await getBucketObjectBuffer(docItems[i].sha256, docRows[i].storage_uri);
      assert.ok(decrypted && decrypted.equals(docItems[i].plain), `conteúdo de ${docItems[i].name} diverge`);
    }

    const archiveRows = (
      await db.execute(sql`
        SELECT id, storage_uri
          FROM communication_archives
         WHERE unit_id = ${unitId}
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string }>;
    assert.equal(archiveRows.length, archiveItems.length);
    for (let i = 0; i < archiveItems.length; i++) {
      assert.equal(archiveRows[i].id, archiveItems[i].id);
      assert.ok(archiveRows[i].storage_uri.startsWith('r2-enc-v1://'));
      assert.equal(objects.has(archiveItems[i].legacyPath), false);
      const decrypted = await getBucketObjectBuffer(archiveItems[i].sha256, archiveRows[i].storage_uri);
      assert.ok(decrypted && decrypted.equals(archiveItems[i].plain), `conteúdo de ${archiveItems[i].name} diverge`);
    }

    const legalRows = (
      await db.execute(sql`
        SELECT id, storage_uri
          FROM company_legal_process_attachments
         WHERE process_id = ${processId}
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string }>;
    assert.equal(legalRows.length, legalItems.length);
    for (let i = 0; i < legalItems.length; i++) {
      assert.equal(legalRows[i].id, legalItems[i].id);
      assert.ok(legalRows[i].storage_uri.startsWith('r2-enc-v1://'));
      assert.equal(objects.has(legalItems[i].legacyPath), false);
      const decrypted = await getBucketObjectBuffer(legalItems[i].sha256, legalRows[i].storage_uri);
      assert.ok(decrypted && decrypted.equals(legalItems[i].plain), `conteúdo de ${legalItems[i].name} diverge`);
    }

    const waRows = (
      await db.execute(sql`
        SELECT id, media_storage_uri, media_sha256
          FROM whatsapp_messages
         WHERE thread_id = ${threadId}
         ORDER BY id`)
    ).rows as Array<{ id: number; media_storage_uri: string; media_sha256: string }>;
    assert.equal(waRows.length, whatsappItems.length);
    for (let i = 0; i < whatsappItems.length; i++) {
      assert.equal(waRows[i].id, whatsappItems[i].id);
      assert.ok(waRows[i].media_storage_uri.startsWith('r2-enc-v1://'));
      assert.equal(waRows[i].media_sha256, whatsappItems[i].sha256);
      assert.equal(objects.has(whatsappItems[i].legacyPath), false);
      const decrypted = await getBucketObjectBuffer(whatsappItems[i].sha256, waRows[i].media_storage_uri);
      assert.ok(decrypted && decrypted.equals(whatsappItems[i].plain), `conteúdo de ${whatsappItems[i].name} diverge`);
    }

    // Primeira fonte (document_objects) e arch1 já concluído nunca foram reprocessados na retomada.
    for (const doneItem of [...docItems, arch1]) {
      assert.equal(
        resumeLog.some((e) => e.path === doneItem.legacyPath || e.path === doneItem.encryptedPath),
        false,
        `${doneItem.name} não deveria ser tocado na retomada`
      );
      const legacyGets = jobLog.filter((e) => e.method === 'GET' && e.path === doneItem.legacyPath);
      const encPuts = jobLog.filter((e) => e.method === 'PUT' && e.path === doneItem.encryptedPath);
      assert.equal(legacyGets.length, 1, `${doneItem.name} deveria ter apenas 1 GET legado`);
      assert.equal(encPuts.length, 1, `${doneItem.name} deveria ter apenas 1 PUT criptografado`);
    }

    // arch2 reaproveitou o objeto criptografado enviado antes da queda (1 único PUT).
    const arch2Puts = jobLog.filter((e) => e.method === 'PUT' && e.path === arch2.encryptedPath);
    assert.equal(arch2Puts.length, 1, 'arch2 deveria reaproveitar o objeto criptografado já enviado antes da queda');
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
  }
});

test('queda dentro de whatsapp_messages (após pular fontes vazias) retoma preservando sourceIndex sem revisitar tabelas anteriores', async () => {
  r2Log.length = 0;
  const code = `${TAG}-e2e-skip-empty-sources`;
  let unitId = 0;
  let threadId = 0;

  const makeLegacyObj = (name: string, size: number) => {
    const plain = crypto.randomBytes(size);
    const hash = sha(plain);
    const legacyPath = `/${BUCKET}/legado/${code}/${name}`;
    const legacyUri = `r2-s3://${BUCKET}/legado/${code}/${name}`;
    const encryptedPath = `/${BUCKET}/${migrationObjectKey(hash)}`;
    objects.set(legacyPath, plain);
    return { name, plain, sha256: hash, legacyUri, legacyPath, encryptedPath };
  };

  const docItems: TestDoc[] = [];
  const whatsappItems: TestDoc[] = [];

  await quiet(async (tx) => {
    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state)
      VALUES (${code}, ${code}, 'Teste', 'SP')
      RETURNING id`);
    unitId = Number((u.rows[0] as { id: number }).id);
    createdUnitIds.push(unitId);

    const th = await tx.execute(sql`
      INSERT INTO whatsapp_threads (unit_id, contact_name, contact_phone)
      VALUES (${unitId}, 'Contato WA', '5511999990002')
      RETURNING id`);
    threadId = Number((th.rows[0] as { id: number }).id);

    const docObj = makeLegacyObj('doc-only.pdf', 8_800);
    const docIns = await tx.execute(sql`
      INSERT INTO document_objects
        (scope, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
      VALUES
        ('unit', '/teste', ${docObj.name}, 'arquivo_unidade', 'application/pdf', ${docObj.plain.length}, ${docObj.sha256}, ${docObj.legacyUri}, ${unitId})
      RETURNING id`);
    docItems.push({ id: Number((docIns.rows[0] as { id: number }).id), ...docObj });

    for (const [idx, size] of [6_400, 9_100, 7_700].entries()) {
      const obj = makeLegacyObj(`media-${idx + 1}.ogg`, size);
      const ins = await tx.execute(sql`
        INSERT INTO whatsapp_messages
          (thread_id, body, sender_name, content_type, media_sha256, media_storage_uri)
        VALUES
          (${threadId}, '', 'Teste', 'audio', ${obj.sha256}, ${obj.legacyUri})
        RETURNING id`);
      whatsappItems.push({ id: Number((ins.rows[0] as { id: number }).id), ...obj });
    }
  });

  const waSourceIndex = LEGACY_SOURCES.findIndex((s) => s.key === 'whatsapp_messages');
  assert.ok(waSourceIndex >= 3, 'whatsapp_messages deve vir após fontes intermediárias');
  const [doc1] = docItems;
  const [wa1, wa2] = whatsappItems;
  const expectedTotalBytes = [...docItems, ...whatsappItems].reduce((acc, item) => acc + item.plain.length, 0);

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false });
  __testing.setInstanceId('instancia-WA-A');

  const heldResponses: http.ServerResponse[] = [];
  let wa2Held = false;
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === wa2.legacyPath) {
      wa2Held = true;
      heldResponses.push(res);
      return true;
    }
    return false;
  };

  try {
    const started = await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      concurrency: 1,
      actor: { id: 0, name: 'Teste' },
    });
    assert.equal(started.total, 4);

    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return wa2Held && s.processed === 2 && s.migrated === 2;
      },
      10_000,
      'doc1 e wa1 concluírem e wa2 ficar retido'
    );

    await __testing.flushActiveRun();

    const mid = (await __testing.readJob()).job;
    assert.equal(mid.sourceIndex, waSourceIndex, 'sourceIndex deve estar em whatsapp_messages');
    assert.equal(mid.cursor, wa1.id);
    assert.equal(mid.processed, 2);

    const dying = __testing.killActiveRun();
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    await dying;

    __testing.setInstanceId('instancia-WA-B');
    const { nowMs } = await __testing.readJob();
    await setJob({ heartbeatAt: nowMs - __testing.LEASE_MS - 1000 });

    const logCountBeforeResume = r2Log.length;
    assert.equal(await resumeReencryptJobIfOrphaned(), true);
    await __testing.waitForActiveRun();

    const resumeLog = r2Log.slice(logCountBeforeResume);
    assert.equal(
      resumeLog.some((e) => e.path === doc1.legacyPath || e.path === doc1.encryptedPath),
      false,
      'document_objects não deveria ser reprocessado na retomada'
    );
    assert.equal(
      resumeLog.some((e) => e.path === wa1.legacyPath || e.path === wa1.encryptedPath),
      false,
      'wa1 já concluído não deveria ser reprocessado na retomada'
    );

    const finalState = await getReencryptJobState();
    assert.equal(finalState.status, 'finished', JSON.stringify(finalState));
    assert.equal(finalState.resumeCount, 1);
    assert.equal(finalState.total, 4);
    assert.equal(finalState.processed, 4);
    assert.equal(finalState.migrated, 4);
    assert.equal(finalState.failed, 0);
    assert.equal(finalState.oldObjectsDeleted, 4);
    assert.equal(finalState.bytes, expectedTotalBytes);

    const docRow = (
      await db.execute(sql`SELECT storage_uri FROM document_objects WHERE id = ${doc1.id}`)
    ).rows[0] as { storage_uri: string };
    assert.ok(docRow.storage_uri.startsWith('r2-enc-v1://'));

    const waRows = (
      await db.execute(sql`
        SELECT id, media_storage_uri
          FROM whatsapp_messages
         WHERE thread_id = ${threadId}
         ORDER BY id`)
    ).rows as Array<{ id: number; media_storage_uri: string }>;
    assert.equal(waRows.length, whatsappItems.length);
    for (let i = 0; i < whatsappItems.length; i++) {
      assert.ok(waRows[i].media_storage_uri.startsWith('r2-enc-v1://'));
      assert.equal(objects.has(whatsappItems[i].legacyPath), false);
      const decrypted = await getBucketObjectBuffer(whatsappItems[i].sha256, waRows[i].media_storage_uri);
      assert.ok(decrypted && decrypted.equals(whatsappItems[i].plain));
    }
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
  }
});

test('releaseReencryptLeaseOnShutdown com stopRequested=true (encerramento gracioso) marca stopped, grava audit_logs e bloqueia retomada', async () => {
  r2Log.length = 0;
  const { unitId, docs } = await createTestUnitWithDocs('e2e-sigterm-stop-graceful', [7_000, 8_500, 9_000]);
  const [, d2] = docs;

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false, lastProgressAt: null });
  __testing.setInstanceId('instancia-STOP-GRACEFUL');

  const heldResponses: http.ServerResponse[] = [];
  let d2Held = false;
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === d2.legacyPath) {
      d2Held = true;
      heldResponses.push(res);
      return true;
    }
    return false;
  };

  try {
    await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      concurrency: 1,
      actor: { id: 0, name: 'Admin Shutdown Gracioso' },
    });

    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return d2Held && s.processed === 1;
      },
      5_000,
      'd1 concluir e d2 ficar retido'
    );

    // Usuário pede interrupção enquanto o worker está vivo.
    assert.equal(await requestReencryptJobStop(), true);

    // SIGTERM chega com prazo suficiente para o worker atual concluir após liberarmos a resposta retida.
    const shutdownPromise = releaseReencryptLeaseOnShutdown(5_000);
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) {
      const obj = objects.get(d2.legacyPath);
      if (obj) {
        res.writeHead(200, { 'Content-Length': String(obj.length) });
        res.end(obj);
      } else {
        res.destroy();
      }
    }
    assert.equal(await shutdownPromise, true);

    const state = await getReencryptJobState();
    assert.equal(state.status, 'stopped');
    assert.equal(state.running, false);
    assert.equal(state.waitingResume, false);
    assert.equal(state.stopRequested, true);
    assert.equal(state.heartbeatAt, null);
    assert.ok(state.finishedAt, 'finishedAt deve ser preenchido ao encerrar como stopped');
    assert.equal(state.processed, 2, 'd1 e d2 concluídos; d3 não deve ser iniciado após stopRequested');

    // Registro em audit_logs deve existir com stopped=true e status='stopped'.
    const auditRows = (
      await db.execute(sql`
        SELECT action, entity_type, entity_id, user_name, details
          FROM audit_logs
         WHERE unit_id = ${unitId}
           AND action = 'R2_LEGACY_REENCRYPT'
         ORDER BY id DESC`)
    ).rows as Array<{
      action: string;
      entity_type: string;
      entity_id: string;
      user_name: string;
      details: Record<string, unknown>;
    }>;
    assert.equal(auditRows.length, 1, 'deve gravar exatamente um registro em audit_logs');
    assert.equal(auditRows[0].entity_type, 'document_object');
    assert.equal(auditRows[0].entity_id, `unit:${unitId}`);
    assert.equal(auditRows[0].user_name, 'Admin Shutdown Gracioso');
    assert.equal(auditRows[0].details.stopped, true);
    assert.equal(auditRows[0].details.status, 'stopped');
    assert.equal(auditRows[0].details.processed, 2);

    // Outra instância não pode retomar um reenvio encerrado como stopped.
    __testing.setInstanceId('instancia-STOP-GRACEFUL-B');
    assert.equal(await claimReencryptLease('instancia-STOP-GRACEFUL-B'), null);
    assert.equal(await resumeReencryptJobIfOrphaned(), false);
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
  }
});

test('releaseReencryptLeaseOnShutdown com stopRequested=true (prazo esgotado) marca stopped, grava audit_logs e bloqueia retomada', async () => {
  r2Log.length = 0;
  const { unitId, docs } = await createTestUnitWithDocs('e2e-sigterm-stop-timeout', [7_500, 9_500, 10_000]);
  const [, d2, d3] = docs;

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false, lastProgressAt: null });
  __testing.setInstanceId('instancia-STOP-TIMEOUT');

  const heldResponses: http.ServerResponse[] = [];
  let d2Held = false;
  r2Interceptor = (req, res, reqPath) => {
    if (req.method === 'GET' && reqPath === d2.legacyPath) {
      d2Held = true;
      heldResponses.push(res);
      return true;
    }
    return false;
  };

  try {
    await startReencryptJob({
      unitId,
      schemes: ['r2-s3'],
      concurrency: 1,
      actor: { id: 0, name: 'Admin Shutdown Forcado' },
    });

    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return d2Held && s.processed === 1;
      },
      5_000,
      'd1 concluir e d2 ficar retido'
    );

    // Marca stopRequested antes do SIGTERM.
    assert.equal(await requestReencryptJobStop(), true);

    // SIGTERM chega com prazo curto (100 ms): d2 segue retido, então releaseLeaseInDb encerra à força.
    assert.equal(await releaseReencryptLeaseOnShutdown(100), true);

    // Derruba a conexão retida da instância A (que já marcou leaseLost=true).
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();

    const state = await getReencryptJobState();
    assert.equal(state.status, 'stopped');
    assert.equal(state.running, false);
    assert.equal(state.waitingResume, false);
    assert.equal(state.stopRequested, true);
    assert.equal(state.heartbeatAt, null);
    assert.ok(state.finishedAt);
    assert.equal(state.processed, 1);

    // Registro em audit_logs deve ser gravado mesmo no caminho de timeout do shutdown.
    const auditRows = (
      await db.execute(sql`
        SELECT action, entity_id, user_name, details
          FROM audit_logs
         WHERE unit_id = ${unitId}
           AND action = 'R2_LEGACY_REENCRYPT'
         ORDER BY id DESC`)
    ).rows as Array<{
      action: string;
      entity_id: string;
      user_name: string;
      details: Record<string, unknown>;
    }>;
    assert.equal(auditRows.length, 1, 'deve gravar exatamente um registro em audit_logs no timeout do shutdown');
    assert.equal(auditRows[0].entity_id, `unit:${unitId}`);
    assert.equal(auditRows[0].user_name, 'Admin Shutdown Forcado');
    assert.equal(auditRows[0].details.stopped, true);
    assert.equal(auditRows[0].details.status, 'stopped');
    assert.equal(auditRows[0].details.processed, 1);

    // Não permite nova retomada em outra instância.
    __testing.setInstanceId('instancia-STOP-TIMEOUT-B');
    assert.equal(await claimReencryptLease('instancia-STOP-TIMEOUT-B'), null);
    assert.equal(await resumeReencryptJobIfOrphaned(), false);

    // d2 e d3 permaneceram no formato legado.
    const remainingRows = (
      await db.execute(sql`
        SELECT id, storage_uri
          FROM document_objects
         WHERE id IN (${d2.id}, ${d3.id})
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string }>;
    assert.equal(remainingRows.length, 2);
    assert.equal(remainingRows[0].storage_uri, d2.legacyUri);
    assert.equal(remainingRows[1].storage_uri, d3.legacyUri);
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
  }
});

test('POST /api/migration/legacy-storage/reencrypt/resume exige perfil administrador e retoma reenvio em waitingResume', async () => {
  r2Log.length = 0;
  const { unitId, docs } = await createTestUnitWithDocs('e2e-endpoint-resume', [6_500, 8_200, 7_400]);

  const suffix = `${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  let nonAdminToken = '';
  let adminToken = '';

  await quiet(async (tx) => {
    const [nonAdmin] = await tx
      .insert(users)
      .values({
        uid: `uid_reenc_colab_${suffix}`,
        email: `reenc_colab_${suffix}@teste.local`,
        name: 'Colaborador Teste Resume',
        role: 'consultant',
        groupId: null,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    createdUserIds.push(nonAdmin.id);

    const [admin] = await tx
      .insert(users)
      .values({
        uid: `uid_reenc_admin_${suffix}`,
        email: `reenc_admin_${suffix}@teste.local`,
        name: 'Admin Teste Resume',
        role: 'admin',
        groupId: null,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    createdUserIds.push(admin.id);

    nonAdminToken = signCorporateToken({
      userId: nonAdmin.id,
      uid: nonAdmin.uid,
      email: nonAdmin.email,
      role: nonAdmin.role,
      sessionVersion: nonAdmin.sessionVersion,
    });
    adminToken = signCorporateToken({
      userId: admin.id,
      uid: admin.uid,
      email: admin.email,
      role: admin.role,
      sessionVersion: admin.sessionVersion,
    });
  });

  const app = express();
  app.use(express.json());
  registerMigrationRoutes(app, { broadcast: () => {} });
  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  try {
    // Coloca um reenvio em waitingResume (running sem dono/heartbeat).
    await setJob({
      status: 'running',
      stopRequested: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      startedBy: 'Admin Teste Resume',
      actorId: 0,
      unitId,
      schemes: ['r2-s3'],
      limit: null,
      concurrency: 2,
      sourceIndex: 0,
      cursor: 0,
      total: docs.length,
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

    const initial = await getReencryptJobState();
    assert.equal(initial.running, true);
    assert.equal(initial.waitingResume, true);

    // 1. Sem autenticação -> 401
    const unauthRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/resume`, {
      method: 'POST',
    });
    assert.equal(unauthRes.status, 401);
    assert.equal((await getReencryptJobState()).waitingResume, true);

    // 2. Autenticado sem perfil administrador -> 403 e mantém waitingResume=true
    const forbiddenRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/resume`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${nonAdminToken}`,
        'x-unit-id': String(unitId),
      },
    });
    assert.equal(forbiddenRes.status, 403);
    const forbiddenBody = (await forbiddenRes.json()) as { error?: string };
    assert.match(String(forbiddenBody.error || ''), /administrador/i);
    assert.equal((await getReencryptJobState()).waitingResume, true);

    // 3. Perfil administrador -> 200 e retoma imediatamente
    __testing.setInstanceId('instancia-ENDPOINT-RESUME');
    const resumeRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/resume`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(unitId),
      },
    });
    assert.equal(resumeRes.status, 200);
    const resumeBody = (await resumeRes.json()) as { resumed: boolean; state: Record<string, unknown> };
    assert.equal(resumeBody.resumed, true);
    assert.equal(resumeBody.state.running, true);
    assert.equal(resumeBody.state.waitingResume, false);
    assert.equal(resumeBody.state.total, docs.length);

    await __testing.waitForActiveRun();

    const finalState = await getReencryptJobState();
    assert.equal(finalState.status, 'finished', JSON.stringify(finalState));
    assert.equal(finalState.running, false);
    assert.equal(finalState.waitingResume, false);
    assert.equal(finalState.processed, docs.length);
    assert.equal(finalState.migrated, docs.length);
    assert.equal(finalState.failed, 0);
    assert.equal(finalState.oldObjectsDeleted, docs.length);

    // Confirma todos os documentos em r2-enc-v1:// e íntegros byte a byte.
    const rows = (
      await db.execute(sql`
        SELECT id, storage_uri
          FROM document_objects
         WHERE unit_id = ${unitId}
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string }>;
    assert.equal(rows.length, docs.length);
    for (let i = 0; i < docs.length; i++) {
      assert.ok(rows[i].storage_uri.startsWith('r2-enc-v1://'));
      const decrypted = await getBucketObjectBuffer(docs[i].sha256, rows[i].storage_uri);
      assert.ok(decrypted && decrypted.equals(docs[i].plain));
    }

    // 4. Chamar resume novamente com o reenvio já finalizado retorna resumed=false.
    const alreadyDoneRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/resume`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(unitId),
      },
    });
    assert.equal(alreadyDoneRes.status, 200);
    const alreadyDoneBody = (await alreadyDoneRes.json()) as { resumed: boolean; state: Record<string, unknown> };
    assert.equal(alreadyDoneBody.resumed, false);
    assert.equal(alreadyDoneBody.state.status, 'finished');
    assert.equal(alreadyDoneBody.state.running, false);

    // 5. Reenvio encerrado como stopped também não é retomado pelo endpoint.
    await setJob({ status: 'stopped', stopRequested: true, ownerId: null, heartbeatAt: null });
    const stoppedRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/resume`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(unitId),
      },
    });
    assert.equal(stoppedRes.status, 200);
    const stoppedBody = (await stoppedRes.json()) as { resumed: boolean; state: Record<string, unknown> };
    assert.equal(stoppedBody.resumed, false);
    assert.equal(stoppedBody.state.status, 'stopped');
    assert.equal(stoppedBody.state.running, false);
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    __testing.resetInstanceId();
  }
});

test('retomada com schemes [r2-s3, bucket] preserva arquivos locais em vault_storage, conta só r2-s3 em oldObjectsDeleted e migra tudo para r2-enc-v1://', async () => {
  r2Log.length = 0;
  const code = `${TAG}-e2e-mixed-resume`;
  let unitId = 0;
  const localFilesToCleanup: string[] = [];

  interface MixedDoc {
    id: number;
    name: string;
    scheme: 'r2-s3' | 'bucket';
    plain: Buffer;
    sha256: string;
    legacyUri: string;
    legacyPath: string | null;
    localFilePath: string | null;
    encryptedPath: string;
  }

  const docs: MixedDoc[] = [];

  const createLocalBucketObject = async (name: string, plain: Buffer) => {
    const savedEndpoint = process.env.R2_ENDPOINT;
    delete process.env.R2_ENDPOINT;
    try {
      const stored = await putBucketObject(plain, {
        folderPath: `bucketdainvicta/U0/TESTE/${code}`,
        mimeType: 'application/pdf',
        originalName: name,
      });
      assert.ok(stored.storageUri.startsWith('bucket://'), `Esperado bucket://, veio ${stored.storageUri}`);
      const localFilePath = path.resolve(
        process.cwd(),
        'vault_storage',
        'bucketdainvicta',
        'objects',
        stored.sha256Hash.slice(0, 2),
        `${stored.sha256Hash}.enc`
      );
      assert.equal(fs.existsSync(localFilePath), true, `Arquivo local deveria existir em ${localFilePath}`);
      localFilesToCleanup.push(localFilePath);
      return { sha256: stored.sha256Hash, legacyUri: stored.storageUri, localFilePath };
    } finally {
      process.env.R2_ENDPOINT = savedEndpoint;
    }
  };

  const heldResponses: http.ServerResponse[] = [];
  try {
    // Pré-cria os 2 arquivos locais (bucket://) antes da transação no banco.
    const plain1 = crypto.randomBytes(10_500);
    const plain2 = crypto.randomBytes(12_300);
    const plain3 = crypto.randomBytes(14_100);
    const plain4 = crypto.randomBytes(9_800);
    const expectedTotalBytes = plain1.length + plain2.length + plain3.length + plain4.length;

    const local2 = await createLocalBucketObject('mix-2-local.pdf', plain2);
    const local4 = await createLocalBucketObject('mix-4-local.pdf', plain4);

    await quiet(async (tx) => {
      const u = await tx.execute(sql`
        INSERT INTO units (code, name, city, state)
        VALUES (${code}, ${code}, 'Teste', 'SP')
        RETURNING id`);
      unitId = Number((u.rows[0] as { id: number }).id);
      createdUnitIds.push(unitId);

      const insertRow = async (
        name: string,
        scheme: 'r2-s3' | 'bucket',
        plain: Buffer,
        hash: string,
        legacyUri: string,
        legacyPath: string | null,
        localFilePath: string | null
      ) => {
        const ins = await tx.execute(sql`
          INSERT INTO document_objects
            (scope, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
          VALUES
            ('unit', '/teste', ${name}, 'arquivo_unidade', 'application/pdf', ${plain.length}, ${hash}, ${legacyUri}, ${unitId})
          RETURNING id`);
        const id = Number((ins.rows[0] as { id: number }).id);
        docs.push({
          id,
          name,
          scheme,
          plain,
          sha256: hash,
          legacyUri,
          legacyPath,
          localFilePath,
          encryptedPath: `/${BUCKET}/${migrationObjectKey(hash)}`,
        });
      };

      const hash1 = sha(plain1);
      const legacyPath1 = `/${BUCKET}/legado/${code}/mix-1-r2.pdf`;
      objects.set(legacyPath1, plain1);
      await insertRow('mix-1-r2.pdf', 'r2-s3', plain1, hash1, `r2-s3://${BUCKET}/legado/${code}/mix-1-r2.pdf`, legacyPath1, null);

      await insertRow('mix-2-local.pdf', 'bucket', plain2, local2.sha256, local2.legacyUri, null, local2.localFilePath);

      const hash3 = sha(plain3);
      const legacyPath3 = `/${BUCKET}/legado/${code}/mix-3-r2.pdf`;
      objects.set(legacyPath3, plain3);
      await insertRow('mix-3-r2.pdf', 'r2-s3', plain3, hash3, `r2-s3://${BUCKET}/legado/${code}/mix-3-r2.pdf`, legacyPath3, null);

      await insertRow('mix-4-local.pdf', 'bucket', plain4, local4.sha256, local4.legacyUri, null, local4.localFilePath);
    });

    const [d1, d2, d3, d4] = docs;

    await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false });
    __testing.setInstanceId('instancia-MIX-A');

    // Concorrência 1: d1 (r2-s3) e d2 (bucket) concluem; d3 (r2-s3) fica retido no GET legado simulando queda antes de d3/d4.
    let d3HeldAtLegacyGet = false;
    r2Interceptor = (req, res, reqPath) => {
      if (req.method === 'GET' && reqPath === d3.legacyPath) {
        d3HeldAtLegacyGet = true;
        heldResponses.push(res);
        return true;
      }
      return false;
    };

    const started = await startReencryptJob({
      unitId,
      schemes: ['r2-s3', 'bucket'],
      concurrency: 1,
      actor: { id: 0, name: 'Teste Misto' },
    });
    assert.equal(started.total, 4);

    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return d3HeldAtLegacyGet && s.processed === 2 && s.migrated === 2 && s.oldObjectsDeleted === 1;
      },
      10_000,
      'd1 (r2-s3) e d2 (bucket) concluírem e worker estacionar em d3'
    );

    await __testing.flushActiveRun();

    // Verifica preservação do arquivo local d2 antes mesmo da retomada
    assert.equal(fs.existsSync(d2.localFilePath!), true, 'd2 (bucket://) deve continuar no disco local');
    assert.equal(objects.has(d1.legacyPath!), false, 'd1 (r2-s3://) já deve ter sido removido do R2');

    // Simula queda abrupta da instância A
    const dying = __testing.killActiveRun();
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    await dying;

    // Envelhece heartbeat e retoma pela instância B
    const { nowMs } = await __testing.readJob();
    await setJob({ heartbeatAt: nowMs - __testing.LEASE_MS - 1000 });
    __testing.setInstanceId('instancia-MIX-B');

    assert.equal(await resumeReencryptJobIfOrphaned(), true);
    await __testing.waitForActiveRun();

    const finalState = await getReencryptJobState();
    assert.equal(finalState.status, 'finished', JSON.stringify(finalState));
    assert.equal(finalState.running, false);
    assert.equal(finalState.resumeCount, 1);
    assert.equal(finalState.total, 4);
    assert.equal(finalState.processed, 4);
    assert.equal(finalState.migrated, 4);
    assert.equal(finalState.failed, 0);
    assert.equal(
      finalState.oldObjectsDeleted,
      2,
      'oldObjectsDeleted deve contabilizar apenas os 2 objetos r2-s3:// removidos (nunca bucket://)'
    );
    assert.equal(finalState.oldObjectsKept, 0);
    assert.equal(finalState.bytes, expectedTotalBytes);

    // Todos os 4 registros terminam em r2-enc-v1://, íntegros byte a byte
    const rows = (
      await db.execute(sql`
        SELECT id, storage_uri, encryption_key_version
          FROM document_objects
         WHERE unit_id = ${unitId}
         ORDER BY id`)
    ).rows as Array<{ id: number; storage_uri: string; encryption_key_version: number }>;
    assert.equal(rows.length, 4);

    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      const row = rows[i];
      assert.equal(row.id, doc.id);
      assert.ok(row.storage_uri.startsWith('r2-enc-v1://'), `${doc.name}: ${row.storage_uri}`);
      assert.equal(row.encryption_key_version, 1);
      const decrypted = await getBucketObjectBuffer(doc.sha256, row.storage_uri);
      assert.ok(decrypted && decrypted.equals(doc.plain), `conteúdo descriptografado diverge para ${doc.name}`);
    }

    // Objetos r2-s3:// antigos removidos do R2; arquivos locais bucket:// intactos em vault_storage
    assert.equal(objects.has(d1.legacyPath!), false);
    assert.equal(objects.has(d3.legacyPath!), false);
    assert.equal(fs.existsSync(d2.localFilePath!), true, 'd2 (bucket://) deve permanecer intacto em vault_storage');
    assert.equal(fs.existsSync(d4.localFilePath!), true, 'd4 (bucket://) deve permanecer intacto em vault_storage');
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    __testing.resetInstanceId();
    for (const f of localFilesToCleanup) {
      fs.rmSync(f, { force: true });
    }
  }
});

test('endpoints GET/POST /reencrypt e POST /reencrypt/stop validam autorização (401/403), parâmetros (400), início (202), conflito (409) e interrupção (200)', async () => {
  r2Log.length = 0;
  const { unitId, docs } = await createTestUnitWithDocs('e2e-endpoint-lifecycle', [7_000, 8_500, 9_200]);
  const [, d2, d3] = docs;

  const suffix = `${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  let nonAdminToken = '';
  let adminToken = '';

  await quiet(async (tx) => {
    const [nonAdmin] = await tx
      .insert(users)
      .values({
        uid: `uid_reenc_life_colab_${suffix}`,
        email: `reenc_life_colab_${suffix}@teste.local`,
        name: 'Colaborador Teste Lifecycle',
        role: 'consultant',
        groupId: null,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    createdUserIds.push(nonAdmin.id);

    const [admin] = await tx
      .insert(users)
      .values({
        uid: `uid_reenc_life_admin_${suffix}`,
        email: `reenc_life_admin_${suffix}@teste.local`,
        name: 'Admin Teste Lifecycle',
        role: 'admin',
        groupId: null,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    createdUserIds.push(admin.id);

    nonAdminToken = signCorporateToken({
      userId: nonAdmin.id,
      uid: nonAdmin.uid,
      email: nonAdmin.email,
      role: nonAdmin.role,
      sessionVersion: nonAdmin.sessionVersion,
    });
    adminToken = signCorporateToken({
      userId: admin.id,
      uid: admin.uid,
      email: admin.email,
      role: admin.role,
      sessionVersion: admin.sessionVersion,
    });
  });

  await setJob({ status: 'idle', ownerId: null, heartbeatAt: null, stopRequested: false, finishedAt: null });
  __testing.setInstanceId('instancia-ENDPOINT-LIFECYCLE');

  const app = express();
  app.use(express.json());
  registerMigrationRoutes(app, { broadcast: () => {} });
  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  const adminHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'x-unit-id': String(unitId),
    'Content-Type': 'application/json',
  };
  const nonAdminHeaders = {
    Authorization: `Bearer ${nonAdminToken}`,
    'x-unit-id': String(unitId),
    'Content-Type': 'application/json',
  };

  const heldResponses: http.ServerResponse[] = [];
  let d2Held = false;

  try {
    // 1. Sem autenticação -> 401 nos 3 endpoints
    assert.equal((await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/stop`, { method: 'POST' })).status, 401);

    // 2. Autenticado não-administrador -> 403 nos 3 endpoints
    assert.equal(
      (await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, { headers: nonAdminHeaders })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, {
          method: 'POST',
          headers: nonAdminHeaders,
          body: JSON.stringify({ unitId, schemes: ['r2-s3'] }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/stop`, {
          method: 'POST',
          headers: nonAdminHeaders,
        })
      ).status,
      403
    );

    // 3. Validação de parâmetros em POST /reencrypt -> 400
    for (const invalidPayload of [
      { unitId: 'abc', schemes: ['r2-s3'] },
      { unitId: -3, schemes: ['r2-s3'] },
      { unitId, schemes: [] },
      { unitId, schemes: ['r2-s3', 'ftp'] },
      { unitId, schemes: ['r2-s3'], limit: 0 },
      { unitId, schemes: ['r2-s3'], limit: 2.5 },
      { unitId, schemes: ['r2-s3'], limit: 'invalido' },
    ]) {
      const badRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify(invalidPayload),
      });
      assert.equal(badRes.status, 400, `payload inválido deveria retornar 400: ${JSON.stringify(invalidPayload)}`);
    }

    // 4. GET inicial retorna idle + cronTriggerConfigured booleano
    const initialRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, { headers: adminHeaders });
    assert.equal(initialRes.status, 200);
    const initialBody = (await initialRes.json()) as Record<string, unknown>;
    assert.equal(initialBody.status, 'idle');
    assert.equal(initialBody.running, false);
    assert.equal(typeof initialBody.cronTriggerConfigured, 'boolean');

    // Retém d2 no GET legado para manter o job rodando durante as verificações de acompanhamento, 409 e /stop
    r2Interceptor = (req, res, reqPath) => {
      if (req.method === 'GET' && reqPath === d2.legacyPath) {
        d2Held = true;
        heldResponses.push(res);
        return true;
      }
      return false;
    };

    // 5. POST /reencrypt inicia com 202
    const startRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ unitId, schemes: ['r2-s3'], limit: 3, concurrency: 1 }),
    });
    assert.equal(startRes.status, 202);
    const startBody = (await startRes.json()) as Record<string, unknown>;
    assert.equal(startBody.running, true);
    assert.equal(startBody.status, 'running');
    assert.equal(startBody.total, 3);
    assert.equal(startBody.startedBy, 'Admin Teste Lifecycle');

    // Aguarda d1 concluir e d2 ficar retido
    await waitFor(
      async () => {
        const s = await getReencryptJobState();
        return d2Held && s.processed === 1 && s.migrated === 1;
      },
      10_000,
      'd1 concluir e d2 ficar retido'
    );

    // 6. GET /reencrypt acompanha progresso ao vivo
    const liveRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, { headers: adminHeaders });
    assert.equal(liveRes.status, 200);
    const liveBody = (await liveRes.json()) as Record<string, unknown>;
    assert.equal(liveBody.running, true);
    assert.equal(liveBody.status, 'running');
    assert.equal(liveBody.processed, 1);
    assert.equal(liveBody.total, 3);

    // 7. POST /reencrypt duplicado enquanto já existe execução ativa -> 409
    const dupRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ unitId, schemes: ['r2-s3'] }),
    });
    assert.equal(dupRes.status, 409);
    const dupBody = (await dupRes.json()) as { error?: string };
    assert.ok(String(dupBody.error || '').length > 0);

    // 8. POST /reencrypt/stop solicita interrupção com 200
    const stopRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/stop`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(stopRes.status, 200);
    const stopBody = (await stopRes.json()) as { stopping: boolean; state: Record<string, unknown> };
    assert.equal(stopBody.stopping, true);
    assert.equal(stopBody.state.stopRequested, true);

    // Libera d2 (o worker atual encerra e não avança para d3)
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) {
      const buf = objects.get(d2.legacyPath);
      if (buf) {
        res.writeHead(200, { 'Content-Length': String(buf.length) });
        res.end(buf);
      } else {
        res.destroy();
      }
    }
    await __testing.waitForActiveRun();

    // 9. GET /reencrypt confirma status stopped e d3 não migrado
    const finalRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt`, { headers: adminHeaders });
    assert.equal(finalRes.status, 200);
    const finalBody = (await finalRes.json()) as Record<string, unknown>;
    assert.equal(finalBody.status, 'stopped');
    assert.equal(finalBody.running, false);
    assert.equal(finalBody.stopRequested, true);
    assert.ok(finalBody.finishedAt);

    const d3Row = (
      await db.execute(sql`SELECT storage_uri FROM document_objects WHERE id = ${d3.id}`)
    ).rows[0] as { storage_uri: string };
    assert.equal(d3Row.storage_uri, d3.legacyUri, 'd3 não deve ser migrado após interrupção via POST /stop');

    // 10. POST /reencrypt/stop novamente quando já parado retorna stopping=false
    const stopAgainRes = await fetch(`${baseUrl}/api/migration/legacy-storage/reencrypt/stop`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(stopAgainRes.status, 200);
    const stopAgainBody = (await stopAgainRes.json()) as { stopping: boolean; state: Record<string, unknown> };
    assert.equal(stopAgainBody.stopping, false);
    assert.equal(stopAgainBody.state.status, 'stopped');
  } finally {
    r2Interceptor = null;
    for (const res of heldResponses.splice(0)) res.destroy();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    __testing.resetInstanceId();
  }
});
