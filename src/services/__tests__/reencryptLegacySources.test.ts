/**
 * Reenvio criptografado de anexos fora de document_objects (WhatsApp, gravações de chamadas,
 * arquivos de comunicação e anexos de processos) contra um R2 simulado e o banco de desenvolvimento.
 * Rodar: npm run test:reencrypt-sources
 *
 * Cria uma unidade de teste com registros próprios (apagados ao final) e roda o reenvio completo
 * filtrado por essa unidade. Confere: todas as tabelas que apontavam para o mesmo objeto r2-s3://
 * passam a apontar para o mesmo r2-enc-v1://, registros sem hash recebem o hash conferido, o objeto
 * antigo só é apagado quando nada mais o referencia, um registro com hash divergente não é alterado
 * (e mantém o objeto antigo), e o relatório conta essas tabelas.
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
// R2 simulado em memória: HEAD/GET (com Range)/PUT/DELETE.
// ---------------------------------------------------------------------------
const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();
const r2Server = http.createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end();
  }
  if (path === `/${BUCKET}` && req.method === 'HEAD') {
    res.statusCode = 200;
    return res.end();
  }
  if (req.method === 'PUT') {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      objects.set(path, Buffer.concat(chunks));
      res.statusCode = 200;
      res.end();
    });
    return;
  }
  if (req.method === 'DELETE') {
    objects.delete(path);
    res.statusCode = 204;
    return res.end();
  }
  const obj = objects.get(path);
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
    res.writeHead(206, { 'Content-Length': String(body.length), 'Content-Range': `bytes ${start}-${end}/${obj.length}` });
    return res.end(body);
  }
  res.writeHead(200, { 'Content-Length': String(obj.length) });
  res.end(obj);
});
await new Promise<void>((resolve) => r2Server.listen(0, '127.0.0.1', () => resolve()));

for (const k of ['R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'R2_BUCKET_NAME', 'BUCKET_DA_INVICTA']) delete process.env[k];
process.env.R2_ENDPOINT = `http://127.0.0.1:${(r2Server.address() as AddressInfo).port}`;
process.env.R2_ACCESS_KEY_ID = 'teste';
process.env.R2_SECRET_ACCESS_KEY = 'teste';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const { sql } = await import('drizzle-orm');
const { db, pool } = await import('../../db/index.ts');
const { getActiveR2ConfigForMigration, getBucketObjectBuffer, putBucketObject } = await import('../bucketStorage.ts');
const { createBucketBackupSource } = await import('../databaseBackup.ts');
const {
  __reencryptTesting,
  buildLegacyStorageReport,
  countLegacyObjects,
  LEGACY_SOURCES,
  listLegacyObjects,
  reencryptLegacyObject,
} = await import('../r2LegacyReencrypt.ts');
const { __testing, startReencryptJob, getReencryptJobState } = await import('../r2LegacyReencryptJob.ts');
const { signCorporateToken } = await import('../../middleware/auth.ts');
const { registerCollectionTasksRoutes } = await import('../../routes/collectionTasksRoutes.ts');

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const KEY = `r2_legacy_reencrypt_job__sources_${process.pid}`;
const TAG = `tst-reenc-${process.pid}`;

/** Executa SQL de preparação/limpeza sem gerar linhas no log de auditoria. */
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

function legacy(name: string, plain: Buffer) {
  const uri = `r2-s3://${BUCKET}/legado/${TAG}/${name}`;
  objects.set(`/${BUCKET}/legado/${TAG}/${name}`, plain);
  return { uri, path: `/${BUCKET}/legado/${TAG}/${name}`, plain, sha256: sha(plain) };
}

const A = legacy('compartilhado.pdf', crypto.randomBytes(70_000));
const B = legacy('audio.ogg', crypto.randomBytes(5_000));
const C = legacy('gravacao.mp3', crypto.randomBytes(9_000));
const BK_LOCAL = Buffer.from(JSON.stringify({ format: 'financepro-full-db-backup', tag: TAG, kind: 'local' }), 'utf8');
const BK_R2_SOLO = legacy('backup_solo.fpbackup.json', Buffer.from(JSON.stringify({ format: 'financepro-full-db-backup', tag: TAG, kind: 'r2-solo' }), 'utf8'));
const BK_R2_SHARED = legacy('backup_shared.fpbackup.json', Buffer.from(JSON.stringify({ format: 'financepro-full-db-backup', tag: TAG, kind: 'r2-shared' }), 'utf8'));
const TASK_NOTE_R2 = legacy('comprovante_nota_tarefa.pdf', crypto.randomBytes(12_000));
const TASK_DIV_R2 = legacy('divergente_tarefa.pdf', crypto.randomBytes(8_000));
const TASK_NOTE_LOCAL = crypto.randomBytes(6_000);
const CLIENTLESS_TASK_R2 = legacy('anexo_sem_cliente.pdf', crypto.randomBytes(11_000));
const CLIENTLESS_TASK_LOCAL = crypto.randomBytes(7_000);

let unitId = 0;
const ids: Record<string, number> = {};
let localBackupFilePath: string | null = null;
let localBackupSha = '';
let localBackupUri = '';
let localTaskNoteFilePath: string | null = null;
let localClientlessTaskFilePath: string | null = null;

before(async () => {
  __testing.setStateKey(KEY);
  await quiet(async (tx) => {
    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state) VALUES (${TAG}, ${TAG}, 'Teste', 'SP') RETURNING id`);
    unitId = Number((u.rows[0] as { id: number }).id);
    const th = await tx.execute(sql`
      INSERT INTO whatsapp_threads (unit_id, contact_name, contact_phone) VALUES (${unitId}, 'Teste', '5500000000000') RETURNING id`);
    const threadId = Number((th.rows[0] as { id: number }).id);
    const p = await tx.execute(sql`
      INSERT INTO company_legal_processes (process_number, unit_id) VALUES (${TAG}, ${unitId}) RETURNING id`);
    ids.process = Number((p.rows[0] as { id: number }).id);
    ids.thread = threadId;

    // Objeto A: referenciado por quatro tabelas (mensagem sem hash, anexo de processo sem tamanho).
    ids.archiveA = Number(((await tx.execute(sql`
      INSERT INTO communication_archives (unit_id, file_name, mime_type, size_bytes, sha256_hash, storage_uri)
      VALUES (${unitId}, 'a.pdf', 'application/pdf', ${A.plain.length}, ${A.sha256}, ${A.uri}) RETURNING id`)).rows[0] as { id: number }).id);
    ids.msgA = Number(((await tx.execute(sql`
      INSERT INTO whatsapp_messages (thread_id, body, sender_name, content_type, media_sha256, media_storage_uri)
      VALUES (${threadId}, '', 'Teste', 'document', NULL, ${A.uri}) RETURNING id`)).rows[0] as { id: number }).id);
    ids.callA = Number(((await tx.execute(sql`
      INSERT INTO whatsapp_call_logs (unit_id, to_number, recording_sha256, recording_storage_uri)
      VALUES (${unitId}, '5500000000000', ${A.sha256}, ${A.uri}) RETURNING id`)).rows[0] as { id: number }).id);
    ids.legalA = Number(((await tx.execute(sql`
      INSERT INTO company_legal_process_attachments (process_id, file_name, size_bytes, sha256_hash, storage_uri)
      VALUES (${ids.process}, 'a.pdf', 0, ${A.sha256}, ${A.uri}) RETURNING id`)).rows[0] as { id: number }).id);

    // Objeto B: só uma mídia de WhatsApp (tabela sem coluna de tamanho).
    ids.msgB = Number(((await tx.execute(sql`
      INSERT INTO whatsapp_messages (thread_id, body, sender_name, content_type, media_sha256, media_storage_uri)
      VALUES (${threadId}, '', 'Teste', 'audio', ${B.sha256}, ${B.uri}) RETURNING id`)).rows[0] as { id: number }).id);

    // Objeto C: arquivo de comunicação correto + gravação com hash divergente apontando para o mesmo objeto.
    ids.archiveC = Number(((await tx.execute(sql`
      INSERT INTO communication_archives (unit_id, file_name, mime_type, size_bytes, sha256_hash, storage_uri)
      VALUES (${unitId}, 'c.mp3', 'audio/mpeg', ${C.plain.length}, ${C.sha256}, ${C.uri}) RETURNING id`)).rows[0] as { id: number }).id);
    ids.callC = Number(((await tx.execute(sql`
      INSERT INTO whatsapp_call_logs (unit_id, to_number, recording_sha256, recording_storage_uri)
      VALUES (${unitId}, '5500000000000', ${'f'.repeat(64)}, ${C.uri}) RETURNING id`)).rows[0] as { id: number }).id);
  });

  // Grava um backup local (bucket://) sem R2 ativo para testar reenvio do disco local -> r2-enc-v1://.
  const savedEndpoint = process.env.R2_ENDPOINT;
  delete process.env.R2_ENDPOINT;
  try {
    const storedLocal = await putBucketObject(BK_LOCAL, {
      folderPath: 'bucketdainvicta/GOVERNANCE/BACKUPS',
      mimeType: 'application/json',
      originalName: `${TAG}_local.fpbackup.json`,
    });
    assert.ok(storedLocal.storageUri.startsWith('bucket://'), storedLocal.storageUri);
    localBackupSha = storedLocal.sha256Hash;
    localBackupUri = storedLocal.storageUri;
    localBackupFilePath = path.resolve(
      process.cwd(),
      'vault_storage',
      'bucketdainvicta',
      'objects',
      localBackupSha.slice(0, 2),
      `${localBackupSha}.enc`
    );
  } finally {
    process.env.R2_ENDPOINT = savedEndpoint;
  }

  await quiet(async (tx) => {
    ids.bkLocal = Number(((await tx.execute(sql`
      INSERT INTO backup_executions (file_name, local_vault_sha256, local_vault_uri, size_bytes, sha256_hash)
      VALUES (${`${TAG}_local.fpbackup.json`}, ${localBackupSha}, ${localBackupUri}, ${BK_LOCAL.length}, ${localBackupSha})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.bkR2Solo = Number(((await tx.execute(sql`
      INSERT INTO backup_executions (file_name, local_vault_sha256, local_vault_uri, size_bytes, sha256_hash)
      VALUES (${`${TAG}_r2_solo.fpbackup.json`}, ${BK_R2_SOLO.sha256}, ${BK_R2_SOLO.uri}, ${BK_R2_SOLO.plain.length}, ${BK_R2_SOLO.sha256})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.bkR2SharedOk = Number(((await tx.execute(sql`
      INSERT INTO backup_executions (file_name, local_vault_sha256, local_vault_uri, size_bytes, sha256_hash)
      VALUES (${`${TAG}_r2_ok.fpbackup.json`}, ${BK_R2_SHARED.sha256}, ${BK_R2_SHARED.uri}, ${BK_R2_SHARED.plain.length}, ${BK_R2_SHARED.sha256})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.bkR2SharedBad = Number(((await tx.execute(sql`
      INSERT INTO backup_executions (file_name, local_vault_sha256, local_vault_uri, size_bytes, sha256_hash)
      VALUES (${`${TAG}_r2_bad.fpbackup.json`}, ${'e'.repeat(64)}, ${BK_R2_SHARED.uri}, ${BK_R2_SHARED.plain.length}, ${'e'.repeat(64)})
      RETURNING id`)).rows[0] as { id: number }).id);
  });
});

after(async () => {
  await quiet(async (tx) => {
    const bkIds = [ids.bkLocal, ids.bkR2Solo, ids.bkR2SharedOk, ids.bkR2SharedBad].filter(Boolean);
    for (const id of bkIds) {
      await tx.execute(sql`DELETE FROM backup_executions WHERE id = ${id}`);
    }
    if (ids.clientlessTask) {
      await tx.execute(sql`DELETE FROM coordinator_task_attachments WHERE task_id = ${ids.clientlessTask}`);
      await tx.execute(sql`DELETE FROM coordinator_tasks WHERE id = ${ids.clientlessTask}`);
    }
    if (ids.task) {
      await tx.execute(sql`DELETE FROM coordinator_task_attachments WHERE task_id = ${ids.task}`);
      await tx.execute(sql`DELETE FROM coordinator_tasks WHERE id = ${ids.task}`);
    }
    if (ids.client) {
      await tx.execute(sql`DELETE FROM collection_notes WHERE client_id = ${ids.client}`);
    }
    if (ids.docTaskNoteR2 || ids.docTaskDivR2 || ids.docTaskNoteLocal) {
      for (const id of [ids.docTaskNoteR2, ids.docTaskDivR2, ids.docTaskNoteLocal].filter(Boolean)) {
        await tx.execute(sql`DELETE FROM document_objects WHERE id = ${id}`);
      }
    }
    if (ids.client) {
      await tx.execute(sql`DELETE FROM clients WHERE id = ${ids.client}`);
    }
    if (ids.user) {
      await tx.execute(sql`DELETE FROM users WHERE id = ${ids.user}`);
    }
    await tx.execute(sql`DELETE FROM company_legal_process_attachments WHERE process_id = ${ids.process ?? 0}`);
    await tx.execute(sql`DELETE FROM company_legal_processes WHERE id = ${ids.process ?? 0}`);
    await tx.execute(sql`DELETE FROM whatsapp_messages WHERE thread_id = ${ids.thread ?? 0}`);
    await tx.execute(sql`DELETE FROM whatsapp_call_logs WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM communication_archives WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM whatsapp_threads WHERE id = ${ids.thread ?? 0}`);
    await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM units WHERE id = ${unitId}`);
    await tx.execute(sql`DELETE FROM system_settings WHERE key = ${KEY}`);
  });
  if (localBackupFilePath) {
    await fs.promises.unlink(localBackupFilePath).catch(() => {});
  }
  if (localTaskNoteFilePath) {
    await fs.promises.unlink(localTaskNoteFilePath).catch(() => {});
  }
  if (localClientlessTaskFilePath) {
    await fs.promises.unlink(localClientlessTaskFilePath).catch(() => {});
  }
  __testing.resetStateKey();
  await pool.end().catch(() => {});
  r2Server.close();
});

test('relatório inclui anexos de WhatsApp, gravações, arquivos de comunicação e processos', async () => {
  const report = await buildLegacyStorageReport();
  const mine = report.rows.filter((r) => r.unitId === unitId && r.scheme === 'r2-s3');
  const count = (source: string) => mine.find((r) => r.source === source)?.documents || 0;
  assert.equal(count('communication_archives'), 2);
  assert.equal(count('whatsapp_messages'), 2);
  assert.equal(count('whatsapp_call_logs'), 2);
  assert.equal(count('company_legal_process_attachments'), 1);
  assert.equal(count('document_objects'), 0);
});

test('reenvio converte todas as tabelas e só apaga o objeto antigo sem referências', async () => {
  const started = await startReencryptJob({ unitId, schemes: ['r2-s3'], actor: { id: 0, name: 'Teste' } });
  assert.equal(started.total, 7);
  let state = started;
  for (let i = 0; i < 200 && state.running; i++) {
    await new Promise((r) => setTimeout(r, 100));
    state = await getReencryptJobState();
  }
  assert.equal(state.status, 'finished', JSON.stringify(state));
  // Registros que compartilham o objeto A são migrados juntos com o primeiro e não são listados de novo.
  assert.equal(state.processed, 4);
  assert.equal(state.total, 4);
  assert.equal(state.migrated, 6);
  // Só a gravação com hash divergente falha (o conteúdo do objeto C não confere com ela).
  assert.equal(state.failed, 1);
  assert.equal(state.recentErrors.find((e) => !e.error.startsWith('Migrado'))?.source, 'whatsapp_call_logs');
  assert.equal(state.oldObjectsDeleted, 2);
  assert.equal(state.oldObjectsKept, 1);

  // Objeto A: os quatro registros apontam para o mesmo r2-enc-v1://; a mensagem sem hash recebeu o hash.
  const a = await one(sql`
    SELECT (SELECT storage_uri FROM communication_archives WHERE id = ${ids.archiveA}) AS archive,
           (SELECT media_storage_uri FROM whatsapp_messages WHERE id = ${ids.msgA}) AS msg,
           (SELECT media_sha256 FROM whatsapp_messages WHERE id = ${ids.msgA}) AS msg_sha,
           (SELECT recording_storage_uri FROM whatsapp_call_logs WHERE id = ${ids.callA}) AS call,
           (SELECT storage_uri FROM company_legal_process_attachments WHERE id = ${ids.legalA}) AS legal`);
  const newA = String(a.archive);
  assert.ok(newA.startsWith('r2-enc-v1://'), newA);
  assert.ok(!newA.includes(TAG), 'a chave nova não pode conter nome/pasta');
  assert.equal(a.msg, newA);
  assert.equal(a.call, newA);
  assert.equal(a.legal, newA);
  assert.equal(a.msg_sha, A.sha256);
  assert.equal(objects.has(A.path), false, 'objeto antigo A deveria ter sido apagado');
  assert.deepEqual(await getBucketObjectBuffer(A.sha256, newA), A.plain);

  // Objeto B: mídia sem tamanho no cadastro também é convertida.
  const b = await one(sql`SELECT media_storage_uri AS uri FROM whatsapp_messages WHERE id = ${ids.msgB}`);
  assert.ok(String(b.uri).startsWith('r2-enc-v1://'));
  assert.equal(objects.has(B.path), false);
  assert.deepEqual(await getBucketObjectBuffer(B.sha256, String(b.uri)), B.plain);

  // Objeto C: arquivo convertido, gravação divergente intacta e objeto antigo mantido.
  const c = await one(sql`
    SELECT (SELECT storage_uri FROM communication_archives WHERE id = ${ids.archiveC}) AS archive,
           (SELECT recording_storage_uri FROM whatsapp_call_logs WHERE id = ${ids.callC}) AS call`);
  assert.ok(String(c.archive).startsWith('r2-enc-v1://'));
  assert.equal(c.call, C.uri);
  assert.equal(objects.has(C.path), true, 'objeto antigo C ainda é referenciado e não pode ser apagado');

  const report = await buildLegacyStorageReport();
  const left = report.rows.filter((r) => r.unitId === unitId);
  assert.deepEqual(
    left.map((r) => [r.source, r.documents]),
    [['whatsapp_call_logs', 1]]
  );
});

test('backups do banco (bucket:// e r2-s3://) mantêm posição no cursor de LEGACY_SOURCES, são reenviados para r2-enc-v1:// e continuam legíveis', async () => {
  const backupIdx = LEGACY_SOURCES.findIndex((s) => s.key === 'backup_executions');
  assert.equal(backupIdx, 5);
  const backupSrc = LEGACY_SOURCES[backupIdx];

  // Backups são globais (unitId null): não entram ao filtrar por unidade específica.
  assert.equal(await countLegacyObjects(backupSrc, ['r2-s3', 'bucket'], unitId), 0);
  assert.ok((await countLegacyObjects(backupSrc, ['r2-s3', 'bucket'], null)) >= 4);

  const reportBefore = await buildLegacyStorageReport();
  const bkRows = reportBefore.rows.filter((r) => r.source === 'backup_executions');
  assert.ok(bkRows.some((r) => r.unitId === null && r.scheme === 'bucket' && r.documents >= 1));
  assert.ok(bkRows.some((r) => r.unitId === null && r.scheme === 'r2-s3' && r.documents >= 3));
  assert.ok(reportBefore.bySource.backup_executions.documents >= 4);

  const cfg = await getActiveR2ConfigForMigration();
  assert.ok(cfg, 'R2 simulado deveria estar ativo');

  const listed = await listLegacyObjects(backupSrc, {
    schemes: ['r2-s3', 'bucket'],
    unitId: null,
    afterId: Math.min(ids.bkLocal, ids.bkR2Solo, ids.bkR2SharedOk, ids.bkR2SharedBad) - 1,
    limit: 20,
  });
  const byId = new Map(listed.map((r) => [r.id, r]));

  // 1. Backup local (bucket://): vai para r2-enc-v1://, confere SHA-256 e NÃO apaga arquivo local.
  const localObj = byId.get(ids.bkLocal);
  assert.ok(localObj);
  const resLocal = await reencryptLegacyObject(cfg, localObj);
  assert.equal(resLocal.status, 'migrated');
  assert.equal(resLocal.oldObjectDeleted, false);
  assert.ok(localBackupFilePath && fs.existsSync(localBackupFilePath), 'arquivo local bucket:// nunca pode ser apagado');

  const localRow = await one(sql`SELECT local_vault_uri AS uri, local_vault_sha256 AS sha FROM backup_executions WHERE id = ${ids.bkLocal}`);
  assert.ok(String(localRow.uri).startsWith('r2-enc-v1://'), String(localRow.uri));
  assert.equal(localRow.sha, localBackupSha);
  const localSource = await createBucketBackupSource(String(localRow.sha), String(localRow.uri));
  assert.ok(localSource, 'backup migrado deve abrir via createBucketBackupSource');
  const localReadChunks: Buffer[] = [];
  for await (const chunk of localSource.openStream()) localReadChunks.push(chunk);
  assert.deepEqual(Buffer.concat(localReadChunks), BK_LOCAL);

  // 2. Backup r2-s3:// único: vai para r2-enc-v1://, apaga objeto antigo no R2 e continua legível.
  const soloObj = byId.get(ids.bkR2Solo);
  assert.ok(soloObj);
  const resSolo = await reencryptLegacyObject(cfg, soloObj);
  assert.equal(resSolo.status, 'migrated');
  assert.equal(resSolo.oldObjectDeleted, true);
  assert.equal(objects.has(BK_R2_SOLO.path), false, 'objeto antigo r2-s3:// sem referências deveria ser apagado');

  const soloRow = await one(sql`SELECT local_vault_uri AS uri, local_vault_sha256 AS sha FROM backup_executions WHERE id = ${ids.bkR2Solo}`);
  assert.ok(String(soloRow.uri).startsWith('r2-enc-v1://'));
  const soloSource = await createBucketBackupSource(String(soloRow.sha), String(soloRow.uri));
  assert.ok(soloSource);
  const soloReadChunks: Buffer[] = [];
  for await (const chunk of soloSource.openStream()) soloReadChunks.push(chunk);
  assert.deepEqual(Buffer.concat(soloReadChunks), BK_R2_SOLO.plain);

  // 3. Backup r2-s3:// compartilhado com registro de SHA-256 divergente:
  //    migra o válido, mantém o divergente intacto e NÃO apaga o objeto antigo no R2.
  const sharedOkObj = byId.get(ids.bkR2SharedOk);
  assert.ok(sharedOkObj);
  const resSharedOk = await reencryptLegacyObject(cfg, sharedOkObj);
  assert.equal(resSharedOk.status, 'migrated');
  assert.equal(resSharedOk.oldObjectDeleted, false);
  assert.ok(resSharedOk.oldObjectKept);
  assert.equal(objects.has(BK_R2_SHARED.path), true, 'objeto antigo ainda referenciado por registro divergente');

  const sharedRows = await one(sql`
    SELECT (SELECT local_vault_uri FROM backup_executions WHERE id = ${ids.bkR2SharedOk}) AS ok_uri,
           (SELECT local_vault_uri FROM backup_executions WHERE id = ${ids.bkR2SharedBad}) AS bad_uri`);
  assert.ok(String(sharedRows.ok_uri).startsWith('r2-enc-v1://'));
  assert.equal(sharedRows.bad_uri, BK_R2_SHARED.uri);

  // 4. Registro com SHA-256 divergente falha sem alterar o cadastro.
  const sharedBadObj = byId.get(ids.bkR2SharedBad);
  assert.ok(sharedBadObj);
  const resSharedBad = await reencryptLegacyObject(cfg, sharedBadObj);
  assert.equal(resSharedBad.status, 'failed');
  assert.match(resSharedBad.error, /SHA-256/);
});

test('repointReferences atualiza coordinator_task_attachments.external_url e collection_notes.attachments_json[].storageUri', async () => {
  await db.execute(sql`
    ALTER TABLE coordinator_task_attachments
      ADD COLUMN IF NOT EXISTS sha256_hash text NOT NULL DEFAULT ''`);

  const cfg = await getActiveR2ConfigForMigration();
  assert.ok(cfg, 'R2 simulado deveria estar ativo');

  // Prepara um arquivo local (bucket://) sem R2 ativo para validar também o reponteamento de bucket://.
  let localSha = '';
  let localUri = '';
  const savedEndpoint = process.env.R2_ENDPOINT;
  delete process.env.R2_ENDPOINT;
  try {
    const storedLocal = await putBucketObject(TASK_NOTE_LOCAL, {
      folderPath: `bucketdainvicta/U${unitId}/COORDENACAO/TAREFAS`,
      mimeType: 'application/pdf',
      originalName: `${TAG}_local_att.pdf`,
    });
    assert.ok(storedLocal.storageUri.startsWith('bucket://'), storedLocal.storageUri);
    localSha = storedLocal.sha256Hash;
    localUri = storedLocal.storageUri;
    localTaskNoteFilePath = path.resolve(
      process.cwd(),
      'vault_storage',
      'bucketdainvicta',
      'objects',
      localSha.slice(0, 2),
      `${localSha}.enc`
    );
  } finally {
    process.env.R2_ENDPOINT = savedEndpoint;
  }

  const otherNoteUri = `r2-s3://${BUCKET}/legado/${TAG}/outro_nao_migrado.pdf`;
  await quiet(async (tx) => {
    ids.user = Number(((await tx.execute(sql`
      INSERT INTO users (uid, email, name) VALUES (${TAG}, ${`${TAG}@teste.local`}, 'Teste Reenvio') RETURNING id`)).rows[0] as { id: number }).id);
    ids.client = Number(((await tx.execute(sql`
      INSERT INTO clients (full_name, cpf_cnpj, unit_id) VALUES (${`Cliente ${TAG}`}, ${`999${String(process.pid).padStart(8, '0').slice(-8)}`}, ${unitId}) RETURNING id`)).rows[0] as { id: number }).id);
    ids.task = Number(((await tx.execute(sql`
      INSERT INTO coordinator_tasks (owner_user_id, unit_id, client_id, title)
      VALUES (${ids.user}, ${unitId}, ${ids.client}, ${`Tarefa ${TAG}`}) RETURNING id`)).rows[0] as { id: number }).id);

    // 1. Objeto r2-s3:// compartilhado por document_objects, dois anexos de tarefa (um sem hash, um com hash) e uma nota com 3 anexos.
    ids.docTaskNoteR2 = Number(((await tx.execute(sql`
      INSERT INTO document_objects (client_id, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
      VALUES (${ids.client}, ${`bucketdainvicta/U${unitId}/C${ids.client}`}, 'comprovante.pdf', 'comprovante', 'application/pdf', ${TASK_NOTE_R2.plain.length}, ${TASK_NOTE_R2.sha256}, ${TASK_NOTE_R2.uri}, ${unitId})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.taskAttNoSha = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.task}, ${ids.docTaskNoteR2}, 'local_bucket', 'comprovante.pdf', 'application/pdf', ${TASK_NOTE_R2.plain.length}, '', ${TASK_NOTE_R2.uri})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.taskAttWithSha = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.task}, NULL, 'local_bucket', 'copia.pdf', 'application/pdf', ${TASK_NOTE_R2.plain.length}, ${TASK_NOTE_R2.sha256.toUpperCase()}, ${TASK_NOTE_R2.uri})
      RETURNING id`)).rows[0] as { id: number }).id);
    const noteAttachments = [
      { id: 'att-1', name: 'comprovante.pdf', mimeType: 'application/pdf', sizeBytes: TASK_NOTE_R2.plain.length, documentId: ids.docTaskNoteR2, storageUri: TASK_NOTE_R2.uri },
      { id: 'att-2', name: 'outro.pdf', mimeType: 'application/pdf', sizeBytes: 123, storageUri: otherNoteUri },
      { id: 'att-3', name: 'inline.txt', mimeType: 'text/plain', dataUrl: 'data:text/plain;base64,b2s=' },
    ];
    ids.noteR2 = Number(((await tx.execute(sql`
      INSERT INTO collection_notes (client_id, unit_id, note, attachments_json)
      VALUES (${ids.client}, ${unitId}, 'Nota com comprovante r2-s3', ${JSON.stringify(noteAttachments)}::jsonb)
      RETURNING id`)).rows[0] as { id: number }).id);

    // 2. Objeto r2-s3:// compartilhado com anexo de tarefa cujo sha256_hash diverge.
    ids.docTaskDivR2 = Number(((await tx.execute(sql`
      INSERT INTO document_objects (client_id, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
      VALUES (${ids.client}, ${`bucketdainvicta/U${unitId}/C${ids.client}`}, 'divergente.pdf', 'comprovante', 'application/pdf', ${TASK_DIV_R2.plain.length}, ${TASK_DIV_R2.sha256}, ${TASK_DIV_R2.uri}, ${unitId})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.taskAttDiv = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.task}, NULL, 'local_bucket', 'divergente.pdf', 'application/pdf', ${TASK_DIV_R2.plain.length}, ${'d'.repeat(64)}, ${TASK_DIV_R2.uri})
      RETURNING id`)).rows[0] as { id: number }).id);

    // 3. Objeto local (bucket://) compartilhado por document_objects, anexo de tarefa e nota de cobrança.
    ids.docTaskNoteLocal = Number(((await tx.execute(sql`
      INSERT INTO document_objects (client_id, folder_path, file_name, doc_category, mime_type, size_bytes, sha256_hash, storage_uri, unit_id)
      VALUES (${ids.client}, ${`bucketdainvicta/U${unitId}/C${ids.client}`}, 'local.pdf', 'comprovante', 'application/pdf', ${TASK_NOTE_LOCAL.length}, ${localSha}, ${localUri}, ${unitId})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.taskAttLocal = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.task}, ${ids.docTaskNoteLocal}, 'local_bucket', 'local.pdf', 'application/pdf', ${TASK_NOTE_LOCAL.length}, '', ${localUri})
      RETURNING id`)).rows[0] as { id: number }).id);
    ids.noteLocal = Number(((await tx.execute(sql`
      INSERT INTO collection_notes (client_id, unit_id, note, attachments_json)
      VALUES (${ids.client}, ${unitId}, 'Nota com comprovante bucket', ${JSON.stringify([{ id: 'att-local', name: 'local.pdf', mimeType: 'application/pdf', documentId: ids.docTaskNoteLocal, storageUri: localUri }])}::jsonb)
      RETURNING id`)).rows[0] as { id: number }).id);
  });

  // Executa 1: r2-s3:// compartilhado — atualiza documento, ambos anexos de tarefa e o item certo na nota; apaga objeto antigo no R2.
  const resR2 = await reencryptLegacyObject(cfg, {
    sha256Hash: TASK_NOTE_R2.sha256,
    storageUri: TASK_NOTE_R2.uri,
    sizeBytes: TASK_NOTE_R2.plain.length,
  });
  assert.equal(resR2.status, 'migrated');
  assert.equal(resR2.recordsUpdated, 4);
  assert.equal(resR2.oldObjectDeleted, true, 'objeto antigo r2-s3:// deve ser apagado quando todas as referências foram repontadas');
  assert.equal(objects.has(TASK_NOTE_R2.path), false);

  const rowR2 = await one(sql`
    SELECT (SELECT storage_uri FROM document_objects WHERE id = ${ids.docTaskNoteR2}) AS doc_uri,
           (SELECT external_url FROM coordinator_task_attachments WHERE id = ${ids.taskAttNoSha}) AS att1_uri,
           (SELECT sha256_hash FROM coordinator_task_attachments WHERE id = ${ids.taskAttNoSha}) AS att1_sha,
           (SELECT external_url FROM coordinator_task_attachments WHERE id = ${ids.taskAttWithSha}) AS att2_uri,
           (SELECT sha256_hash FROM coordinator_task_attachments WHERE id = ${ids.taskAttWithSha}) AS att2_sha,
           (SELECT attachments_json FROM collection_notes WHERE id = ${ids.noteR2}) AS note_atts`);
  const newR2Uri = String(rowR2.doc_uri);
  assert.ok(newR2Uri.startsWith('r2-enc-v1://'), newR2Uri);
  assert.equal(rowR2.att1_uri, newR2Uri);
  assert.equal(rowR2.att1_sha, TASK_NOTE_R2.sha256);
  assert.equal(rowR2.att2_uri, newR2Uri);
  assert.equal(rowR2.att2_sha, TASK_NOTE_R2.sha256);
  const updatedNoteAtts = rowR2.note_atts as Array<Record<string, unknown>>;
  assert.equal(updatedNoteAtts.length, 3);
  assert.deepEqual(updatedNoteAtts[0], {
    id: 'att-1',
    name: 'comprovante.pdf',
    mimeType: 'application/pdf',
    sizeBytes: TASK_NOTE_R2.plain.length,
    documentId: ids.docTaskNoteR2,
    storageUri: newR2Uri,
  });
  assert.equal(updatedNoteAtts[1].storageUri, otherNoteUri, 'outros anexos da mesma nota devem ficar intactos');
  assert.equal(updatedNoteAtts[2].dataUrl, 'data:text/plain;base64,b2s=');
  assert.equal('storageUri' in updatedNoteAtts[2], false);
  assert.deepEqual(await getBucketObjectBuffer(TASK_NOTE_R2.sha256, newR2Uri), TASK_NOTE_R2.plain);

  // Executa 2: r2-s3:// com anexo de tarefa de hash divergente — migra só o documento e mantém o objeto antigo no R2.
  const resDiv = await reencryptLegacyObject(cfg, {
    sha256Hash: TASK_DIV_R2.sha256,
    storageUri: TASK_DIV_R2.uri,
    sizeBytes: TASK_DIV_R2.plain.length,
  });
  assert.equal(resDiv.status, 'migrated');
  assert.equal(resDiv.recordsUpdated, 1);
  assert.equal(resDiv.oldObjectDeleted, false);
  assert.ok(resDiv.oldObjectKept);
  assert.equal(objects.has(TASK_DIV_R2.path), true, 'anexo de tarefa com hash divergente deve impedir apagar o objeto antigo');

  const rowDiv = await one(sql`
    SELECT (SELECT storage_uri FROM document_objects WHERE id = ${ids.docTaskDivR2}) AS doc_uri,
           (SELECT external_url FROM coordinator_task_attachments WHERE id = ${ids.taskAttDiv}) AS att_uri,
           (SELECT sha256_hash FROM coordinator_task_attachments WHERE id = ${ids.taskAttDiv}) AS att_sha`);
  assert.ok(String(rowDiv.doc_uri).startsWith('r2-enc-v1://'));
  assert.equal(rowDiv.att_uri, TASK_DIV_R2.uri);
  assert.equal(rowDiv.att_sha, 'd'.repeat(64));

  // Executa 3: bucket:// compartilhado — reponta documento, anexo de tarefa e nota de cobrança sem apagar arquivo local.
  const resLocal = await reencryptLegacyObject(cfg, {
    sha256Hash: localSha,
    storageUri: localUri,
    sizeBytes: TASK_NOTE_LOCAL.length,
  });
  assert.equal(resLocal.status, 'migrated');
  assert.equal(resLocal.recordsUpdated, 3);
  assert.equal(resLocal.oldObjectDeleted, false);
  assert.ok(localTaskNoteFilePath && fs.existsSync(localTaskNoteFilePath), 'arquivo local bucket:// nunca pode ser apagado');

  const rowLocal = await one(sql`
    SELECT (SELECT storage_uri FROM document_objects WHERE id = ${ids.docTaskNoteLocal}) AS doc_uri,
           (SELECT external_url FROM coordinator_task_attachments WHERE id = ${ids.taskAttLocal}) AS att_uri,
           (SELECT sha256_hash FROM coordinator_task_attachments WHERE id = ${ids.taskAttLocal}) AS att_sha,
           (SELECT attachments_json FROM collection_notes WHERE id = ${ids.noteLocal}) AS note_atts`);
  const newLocalUri = String(rowLocal.doc_uri);
  assert.ok(newLocalUri.startsWith('r2-enc-v1://'), newLocalUri);
  assert.equal(rowLocal.att_uri, newLocalUri);
  assert.equal(rowLocal.att_sha, localSha);
  const updatedLocalNoteAtts = rowLocal.note_atts as Array<Record<string, unknown>>;
  assert.equal(updatedLocalNoteAtts[0].storageUri, newLocalUri);
  assert.deepEqual(await getBucketObjectBuffer(localSha, newLocalUri), TASK_NOTE_LOCAL);
});

test('anexos de tarefas sem cliente (r2-s3:// e bucket://) entram no fim de LEGACY_SOURCES, são reenviados para r2-enc-v1:// e ignoram external_link', async () => {
  assert.equal(LEGACY_SOURCES[LEGACY_SOURCES.length - 1].key, 'coordinator_task_attachments');
  const taskAttSrc = LEGACY_SOURCES[LEGACY_SOURCES.length - 1];

  // Grava um anexo local (bucket://) sem R2 ativo para validar reenvio sem document_object_id e sem sha256_hash salvo.
  let localSha = '';
  let localUri = '';
  const savedEndpoint = process.env.R2_ENDPOINT;
  delete process.env.R2_ENDPOINT;
  try {
    const storedLocal = await putBucketObject(CLIENTLESS_TASK_LOCAL, {
      folderPath: `bucketdainvicta/U${unitId}/COORDENACAO/TAREFAS`,
      mimeType: 'application/pdf',
      originalName: `${TAG}_sem_cliente_local.pdf`,
    });
    assert.ok(storedLocal.storageUri.startsWith('bucket://'), storedLocal.storageUri);
    localSha = storedLocal.sha256Hash;
    localUri = storedLocal.storageUri;
    localClientlessTaskFilePath = path.resolve(
      process.cwd(),
      'vault_storage',
      'bucketdainvicta',
      'objects',
      localSha.slice(0, 2),
      `${localSha}.enc`
    );
  } finally {
    process.env.R2_ENDPOINT = savedEndpoint;
  }

  const fakeExternalUrl = `r2-s3://${BUCKET}/legado/${TAG}/link_externo_ignorado.pdf`;
  await quiet(async (tx) => {
    ids.clientlessTask = Number(((await tx.execute(sql`
      INSERT INTO coordinator_tasks (owner_user_id, unit_id, client_id, title)
      VALUES (${ids.user}, ${unitId}, NULL, ${`Tarefa sem cliente ${TAG}`}) RETURNING id`)).rows[0] as { id: number }).id);

    ids.clientlessAttR2 = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.clientlessTask}, NULL, 'local_bucket', 'sem_cliente_r2.pdf', 'application/pdf', ${CLIENTLESS_TASK_R2.plain.length}, ${CLIENTLESS_TASK_R2.sha256}, ${CLIENTLESS_TASK_R2.uri})
      RETURNING id`)).rows[0] as { id: number }).id);

    ids.clientlessAttLocal = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.clientlessTask}, NULL, 'local_bucket', 'sem_cliente_local.pdf', 'application/pdf', ${CLIENTLESS_TASK_LOCAL.length}, '', ${localUri})
      RETURNING id`)).rows[0] as { id: number }).id);

    ids.clientlessAttExternal = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.clientlessTask}, NULL, 'external_link', 'link.pdf', 'application/pdf', 0, '', ${fakeExternalUrl})
      RETURNING id`)).rows[0] as { id: number }).id);
  });

  // Relatório e listagem incluem r2-s3:// e bucket:// da tarefa sem cliente e ignoram external_link.
  const reportBefore = await buildLegacyStorageReport();
  const mine = reportBefore.rows.filter((r) => r.unitId === unitId && r.source === 'coordinator_task_attachments');
  assert.equal(mine.find((r) => r.scheme === 'bucket')?.documents, 1);
  // r2-s3 inclui o anexo da tarefa sem cliente + ids.taskAttDiv (divergente do teste anterior), mas NÃO o external_link.
  assert.equal(mine.find((r) => r.scheme === 'r2-s3')?.documents, 2);
  assert.ok(reportBefore.bySource.coordinator_task_attachments.documents >= 3);

  const listed = await listLegacyObjects(taskAttSrc, {
    schemes: ['r2-s3', 'bucket'],
    unitId,
    afterId: 0,
    limit: 50,
  });
  const listedIds = new Set(listed.map((r) => r.id));
  assert.equal(listedIds.has(ids.clientlessAttR2), true);
  assert.equal(listedIds.has(ids.clientlessAttLocal), true);
  assert.equal(listedIds.has(ids.clientlessAttExternal), false, 'source = external_link nunca deve ser listado');
  assert.equal(listed.find((r) => r.id === ids.clientlessAttLocal)?.sha256Hash, localSha);

  // Roda o job completo de reenvio para a unidade (r2-s3 + bucket):
  // migra ambos os anexos sem cliente, mantém external_link intocado e falha apenas nos 2 divergentes anteriores.
  const started = await startReencryptJob({ unitId, schemes: ['r2-s3', 'bucket'], actor: { id: 0, name: 'Teste' } });
  let state = started;
  for (let i = 0; i < 200 && state.running; i++) {
    await new Promise((r) => setTimeout(r, 100));
    state = await getReencryptJobState();
  }
  assert.equal(state.status, 'finished', JSON.stringify(state));
  assert.equal(state.migrated, 2);
  assert.equal(state.failed, 2);

  const rows = await one(sql`
    SELECT (SELECT external_url FROM coordinator_task_attachments WHERE id = ${ids.clientlessAttR2}) AS r2_uri,
           (SELECT sha256_hash FROM coordinator_task_attachments WHERE id = ${ids.clientlessAttR2}) AS r2_sha,
           (SELECT external_url FROM coordinator_task_attachments WHERE id = ${ids.clientlessAttLocal}) AS local_uri,
           (SELECT sha256_hash FROM coordinator_task_attachments WHERE id = ${ids.clientlessAttLocal}) AS local_sha,
           (SELECT external_url FROM coordinator_task_attachments WHERE id = ${ids.clientlessAttExternal}) AS ext_uri`);

  const newR2Uri = String(rows.r2_uri);
  const newLocalUri = String(rows.local_uri);
  assert.ok(newR2Uri.startsWith('r2-enc-v1://'), newR2Uri);
  assert.equal(rows.r2_sha, CLIENTLESS_TASK_R2.sha256);
  assert.equal(objects.has(CLIENTLESS_TASK_R2.path), false, 'objeto r2-s3:// antigo sem referências deve ser apagado');
  assert.deepEqual(await getBucketObjectBuffer(CLIENTLESS_TASK_R2.sha256, newR2Uri), CLIENTLESS_TASK_R2.plain);

  assert.ok(newLocalUri.startsWith('r2-enc-v1://'), newLocalUri);
  assert.equal(rows.local_sha, localSha);
  assert.ok(localClientlessTaskFilePath && fs.existsSync(localClientlessTaskFilePath), 'arquivo local bucket:// nunca pode ser apagado');
  assert.deepEqual(await getBucketObjectBuffer(localSha, newLocalUri), CLIENTLESS_TASK_LOCAL);

  assert.equal(rows.ext_uri, fakeExternalUrl, 'link externo deve permanecer inalterado');
});

test('sem coluna sha256_hash disponível, anexo de tarefa sem cliente não é sobrescrito nem tem o objeto r2-s3:// apagado', async () => {
  const cfg = await getActiveR2ConfigForMigration();
  assert.ok(cfg, 'R2 simulado deveria estar ativo');
  const taskAttSrc = LEGACY_SOURCES[LEGACY_SOURCES.length - 1];
  const guarded = legacy('sem_cliente_guarda.pdf', crypto.randomBytes(5_500));

  let guardedAttId = 0;
  await quiet(async (tx) => {
    guardedAttId = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.clientlessTask}, NULL, 'local_bucket', 'guarda.pdf', 'application/pdf', ${guarded.plain.length}, '', ${guarded.uri})
      RETURNING id`)).rows[0] as { id: number }).id);
  });

  __reencryptTesting.setForceNoTaskAttSha256(true);
  try {
    // listLegacyObjects não lista anexo sem document_object_id quando sha256_hash não existe.
    const listedNoCol = await listLegacyObjects(taskAttSrc, {
      schemes: ['r2-s3', 'bucket'],
      unitId,
      afterId: 0,
      limit: 50,
    });
    assert.equal(
      listedNoCol.some((r) => r.id === guardedAttId),
      false,
      'anexo sem cliente não pode ser listado quando sha256_hash não existe'
    );

    // Defesa em profundidade: mesmo chamando reencryptLegacyObject direto, não sobrescreve external_url nem apaga o antigo no R2.
    const resNoCol = await reencryptLegacyObject(cfg, {
      sha256Hash: guarded.sha256,
      storageUri: guarded.uri,
      sizeBytes: guarded.plain.length,
    });
    assert.equal(resNoCol.status, 'migrated');
    assert.equal(resNoCol.recordsUpdated, 0);
    assert.equal(resNoCol.oldObjectDeleted, false);
    assert.equal(objects.has(guarded.path), true, 'objeto antigo r2-s3:// não pode ser apagado sem repontar o anexo');

    const unchanged = await one(sql`
      SELECT external_url AS uri, sha256_hash AS sha FROM coordinator_task_attachments WHERE id = ${guardedAttId}`);
    assert.equal(unchanged.uri, guarded.uri);
    assert.equal(unchanged.sha, '');
  } finally {
    __reencryptTesting.setForceNoTaskAttSha256(false);
  }

  // Com a coluna disponível, o mesmo anexo é migrado, persiste sha256_hash e continua legível em r2-enc-v1://.
  const resWithCol = await reencryptLegacyObject(cfg, {
    sha256Hash: guarded.sha256,
    storageUri: guarded.uri,
    sizeBytes: guarded.plain.length,
  });
  assert.equal(resWithCol.status, 'migrated');
  assert.equal(resWithCol.recordsUpdated, 1);
  assert.equal(resWithCol.oldObjectDeleted, true);
  assert.equal(objects.has(guarded.path), false);

  const migrated = await one(sql`
    SELECT external_url AS uri, sha256_hash AS sha FROM coordinator_task_attachments WHERE id = ${guardedAttId}`);
  assert.ok(String(migrated.uri).startsWith('r2-enc-v1://'), String(migrated.uri));
  assert.equal(migrated.sha, guarded.sha256);
  assert.deepEqual(await getBucketObjectBuffer(String(migrated.sha), String(migrated.uri)), guarded.plain);
});

test('endpoint GET /api/collection/coordinator/tasks/:id/attachments/:attId/file abre anexos r2-s3:// e bucket:// após reenvio para r2-enc-v1:// (inclusive sem document_object_id e com sha256_hash vazio antes)', async () => {
  const cfg = await getActiveR2ConfigForMigration();
  assert.ok(cfg, 'R2 simulado deveria estar ativo');

  // Garante que o usuário de teste tem acesso autenticado ao módulo de cobrança/tarefas e à unidade.
  await quiet(async (tx) => {
    await tx.execute(sql`
      UPDATE users
         SET role = 'admin',
             active = true,
             suspended = false,
             session_version = 1,
             default_unit_id = ${unitId},
             allowed_unit_ids = ${JSON.stringify([unitId])}::jsonb
       WHERE id = ${ids.user}`);
  });

  const token = signCorporateToken({
    userId: ids.user,
    uid: TAG,
    email: `${TAG}@teste.local`,
    role: 'admin',
    sessionVersion: 1,
  });

  // Prepara um anexo r2-s3:// sem document_object_id e com sha256_hash vazio antes do reenvio
  // (mime não-inline para conferir também Content-Disposition: attachment).
  const r2NoShaBin = legacy('relatorio_sem_hash.bin', crypto.randomBytes(9_200));
  let attR2NoShaId = 0;
  await quiet(async (tx) => {
    attR2NoShaId = Number(((await tx.execute(sql`
      INSERT INTO coordinator_task_attachments (task_id, document_object_id, source, file_name, mime_type, size_bytes, sha256_hash, external_url)
      VALUES (${ids.clientlessTask}, NULL, 'local_bucket', 'relatorio_sem_hash.bin', 'application/octet-stream', ${r2NoShaBin.plain.length}, '', ${r2NoShaBin.uri})
      RETURNING id`)).rows[0] as { id: number }).id);
  });

  // Reenvia para r2-enc-v1:// — repointReferences preenche sha256_hash e atualiza external_url.
  const reencRes = await reencryptLegacyObject(cfg, {
    sha256Hash: r2NoShaBin.sha256,
    storageUri: r2NoShaBin.uri,
    sizeBytes: r2NoShaBin.plain.length,
  });
  assert.equal(reencRes.status, 'migrated');
  assert.equal(reencRes.recordsUpdated, 1);
  assert.equal(reencRes.oldObjectDeleted, true);

  const migratedBin = await one(sql`
    SELECT external_url AS uri, sha256_hash AS sha, document_object_id AS doc_id
      FROM coordinator_task_attachments WHERE id = ${attR2NoShaId}`);
  assert.ok(String(migratedBin.uri).startsWith('r2-enc-v1://'), String(migratedBin.uri));
  assert.equal(migratedBin.sha, r2NoShaBin.sha256);
  assert.equal(migratedBin.doc_id, null);

  // Sobe o app Express com as rotas de tarefas da coordenação.
  const app = express();
  app.use(express.json());
  registerCollectionTasksRoutes(app, { broadcast: () => {} });
  const appServer = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'x-unit-id': String(unitId),
  };

  try {
    // 1. Anexo migrado de r2-s3:// com document_object_id (inline PDF).
    const r1 = await fetch(
      `${baseUrl}/api/collection/coordinator/tasks/${ids.task}/attachments/${ids.taskAttNoSha}/file`,
      { headers: authHeaders }
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('content-type'), 'application/pdf');
    assert.equal(r1.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r1.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(r1.headers.get('content-disposition'), 'inline; filename="comprovante.pdf"');
    assert.deepEqual(Buffer.from(await r1.arrayBuffer()), TASK_NOTE_R2.plain);

    // 2. Anexo migrado de bucket:// SEM document_object_id e com sha256_hash vazio antes do reenvio (inline PDF).
    const r2 = await fetch(
      `${baseUrl}/api/collection/coordinator/tasks/${ids.clientlessTask}/attachments/${ids.clientlessAttLocal}/file`,
      { headers: authHeaders }
    );
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('content-type'), 'application/pdf');
    assert.equal(r2.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r2.headers.get('content-disposition'), 'inline; filename="sem_cliente_local.pdf"');
    assert.deepEqual(Buffer.from(await r2.arrayBuffer()), CLIENTLESS_TASK_LOCAL);

    // 3. Anexo migrado de r2-s3:// SEM document_object_id e com sha256_hash vazio antes do reenvio (attachment binário).
    const r3 = await fetch(
      `${baseUrl}/api/collection/coordinator/tasks/${ids.clientlessTask}/attachments/${attR2NoShaId}/file`,
      { headers: authHeaders }
    );
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('content-type'), 'application/octet-stream');
    assert.equal(r3.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r3.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(r3.headers.get('content-disposition'), 'attachment; filename="relatorio_sem_hash.bin"');
    assert.deepEqual(Buffer.from(await r3.arrayBuffer()), r2NoShaBin.plain);

    // 4. Download parcial (Range) no anexo r2-enc-v1:// sem document_object_id.
    const r4 = await fetch(
      `${baseUrl}/api/collection/coordinator/tasks/${ids.clientlessTask}/attachments/${attR2NoShaId}/file`,
      { headers: { ...authHeaders, Range: 'bytes=100-355' } }
    );
    assert.equal(r4.status, 206);
    assert.equal(r4.headers.get('content-range'), `bytes 100-355/${r2NoShaBin.plain.length}`);
    assert.deepEqual(Buffer.from(await r4.arrayBuffer()), r2NoShaBin.plain.subarray(100, 356));
  } finally {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
  }
});
