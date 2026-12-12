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
import http from 'node:http';
import type { AddressInfo } from 'node:net';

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
const { getBucketObjectBuffer } = await import('../bucketStorage.ts');
const { buildLegacyStorageReport } = await import('../r2LegacyReencrypt.ts');
const { __testing, startReencryptJob, getReencryptJobState } = await import('../r2LegacyReencryptJob.ts');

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

let unitId = 0;
const ids: Record<string, number> = {};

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
});

after(async () => {
  await quiet(async (tx) => {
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
