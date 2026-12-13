/**
 * Testes automatizados da otimização de idas ao banco com auditoria ativa (Task #113):
 * 1. Transação explícita combina BEGIN + set_config em 1 round-trip e preserva audit_logs (usuário, unidade, rota).
 * 2. Escritas avulsas em PG direto usam cache de sessão por PoolClient (1–2 RTs em vez de 4) sem vazamento entre usuários ou jobs sem contexto.
 * 3. Rotas quentes de modais (clientes, tarefas, cobranças/títulos e uploads) gravam em transação única preservando 100% da auditoria.
 * 4. Benchmark concorrente (40 salvamentos paralelos) comprova redução expressiva de idas ao banco, ganho de latência e zero troca de contexto em audit_logs.
 *
 * Rodar: npm run test:audit-tx-optimization
 */
import 'dotenv/config';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AuditRequestContext } from '../../utils/auditContext.ts';

const BUCKET = 'bucketdainvicta';
const r2Objects = new Map<string, Buffer>();

const r2Server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const keyPath = decodeURIComponent(url.pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end();
  }
  if (req.method === 'HEAD' && keyPath === `/${BUCKET}`) {
    res.statusCode = 200;
    return res.end();
  }
  if (req.method === 'PUT') {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      r2Objects.set(keyPath, Buffer.concat(chunks));
      res.writeHead(200, { ETag: '"single-etag"' });
      res.end();
    });
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const obj = r2Objects.get(keyPath);
    if (!obj) {
      res.statusCode = 404;
      return res.end();
    }
    res.writeHead(200, { 'Content-Length': String(obj.length) });
    return res.end(req.method === 'HEAD' ? undefined : obj);
  }
  res.statusCode = 204;
  res.end();
});

await new Promise<void>((resolve) => r2Server.listen(0, '127.0.0.1', resolve));
const r2Port = (r2Server.address() as AddressInfo).port;
process.env.R2_ENDPOINT = `http://127.0.0.1:${r2Port}`;
process.env.R2_ACCESS_KEY_ID = 'test-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');
delete process.env.R2_ACCOUNT_ID;
delete process.env.CLOUDFLARE_ACCOUNT_ID;
delete process.env.R2_BUCKET_NAME;
delete process.env.BUCKET_DA_INVICTA;

const { db, pool, attachAuditPoolHooks, getAuditPoolHookStats, isTransactionPooledDatabase, resetAuditPoolHookStats } = await import('../index.ts');
const schema = await import('../schema.ts');
const {
  auditLogs,
  bearers,
  clients,
  collectionNotes,
  coordinatorTasks,
  documentObjects,
  documentTypes,
  financialTitles,
  internalMessages,
  units,
  userGroups,
  users,
} = schema;
const { auditContextStorage } = await import('../../utils/auditContext.ts');
const { autoAuditRequestMiddleware, ensureSecuritySchemaAndAutoAudit } = await import('../../services/autoAudit.ts');
const { signCorporateToken } = await import('../../middleware/auth.ts');
const { registerCollectionTasksRoutes } = await import('../../routes/collectionTasksRoutes.ts');
const { registerCollectionRoutes } = await import('../../routes/collectionRoutes.ts');
const { registerFinancialRoutes } = await import('../../routes/financialRoutes.ts');
const { registerUnitFilesRoutes } = await import('../../routes/unitFilesRoutes.ts');

const TAG = `AUDITTX_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
let unitId = 0;
let groupId = 0;
let userAId = 0;
let userBId = 0;
let tokenA = '';
let tokenB = '';
let seedClientId = 0;
let seedDocTypeId = 0;
let seedBearerId = 0;
let appServer: http.Server | null = null;
let baseUrl = '';

function makeCtx(overrides: Partial<AuditRequestContext>): AuditRequestContext {
  return {
    userId: userAId,
    userName: `Maria O'Brien ${TAG}`,
    unitId,
    route: '/api/clients',
    method: 'POST',
    dbMutationsCount: 0,
    manualAuditLogged: false,
    ...overrides,
  };
}

function buildMultipart(
  fields: Record<string, string>,
  file: { fieldName: string; fileName: string; mimeType: string; content: Buffer }
): { body: Buffer; contentType: string } {
  const boundary = `----AuditTxTest${crypto.randomBytes(6).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.fileName}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`
    )
  );
  parts.push(file.content);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

before(async () => {
  await ensureSecuritySchemaAndAutoAudit();

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);

    const [u] = await tx
      .insert(units)
      .values({ code: TAG.slice(0, 18), name: `Unidade ${TAG}`, city: 'São Paulo', state: 'SP' })
      .returning();
    unitId = u.id;

    const [grp] = await tx
      .insert(userGroups)
      .values({
        name: `Grupo ${TAG}`,
        description: 'Grupo de teste Task 113',
        modulePermissions: {
          dashboard: true,
          clients: true,
          documents: true,
          collection: true,
          financial: true,
          finance: true,
        },
      })
      .returning();
    groupId = grp.id;

    const [ua] = await tx
      .insert(users)
      .values({
        uid: `uid_a_${TAG}`,
        email: `a_${TAG}@test.local`,
        name: `Maria O'Brien ${TAG}`,
        role: 'admin',
        groupId,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    userAId = ua.id;
    tokenA = signCorporateToken({
      userId: ua.id,
      uid: ua.uid,
      email: ua.email,
      role: ua.role,
      sessionVersion: ua.sessionVersion,
    });

    const [ub] = await tx
      .insert(users)
      .values({
        uid: `uid_b_${TAG}`,
        email: `b_${TAG}@test.local`,
        name: `Carlos Souza ${TAG}`,
        role: 'admin',
        groupId,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    userBId = ub.id;
    tokenB = signCorporateToken({
      userId: ub.id,
      uid: ub.uid,
      email: ub.email,
      role: ub.role,
      sessionVersion: ub.sessionVersion,
    });

    const [c] = await tx
      .insert(clients)
      .values({
        fullName: `Cliente Seed ${TAG}`,
        cpfCnpj: `SEED-${TAG}`,
        phone: '11999990000',
        unitId,
        status: 'ativo',
      })
      .returning();
    seedClientId = c.id;

    const [dt] = await tx
      .insert(documentTypes)
      .values({ description: `Tipo Doc ${TAG}`, active: true })
      .returning();
    seedDocTypeId = dt.id;

    const [br] = await tx
      .insert(bearers)
      .values({ code: `BR${Date.now().toString().slice(-6)}`, name: `Portador ${TAG}`, unitId, active: true })
      .returning();
    seedBearerId = br.id;
  });

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(autoAuditRequestMiddleware);

  const noopBroadcast = () => {};
  registerCollectionTasksRoutes(app, { broadcast: noopBroadcast });
  registerCollectionRoutes(app, { broadcast: noopBroadcast });
  registerFinancialRoutes(app, { broadcast: noopBroadcast });
  registerUnitFilesRoutes(app, { broadcast: noopBroadcast });

  appServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => appServer!.once('listening', resolve));
  const addr = appServer.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (appServer) {
    await new Promise<void>((resolve) => appServer!.close(() => resolve()));
  }
  await new Promise<void>((resolve) => r2Server.close(() => resolve()));

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    await tx.execute(sql`DELETE FROM internal_messages WHERE target_unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM coordinator_task_subtasks WHERE task_id IN (SELECT id FROM coordinator_tasks WHERE unit_id = ${unitId})`);
    await tx.execute(sql`DELETE FROM coordinator_task_attachments WHERE task_id IN (SELECT id FROM coordinator_tasks WHERE unit_id = ${unitId})`);
    await tx.execute(sql`DELETE FROM coordinator_tasks WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM coordinator_task_columns WHERE owner_user_id IN (${userAId}, ${userBId})`);
    await tx.execute(sql`DELETE FROM collection_notes WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM financial_titles WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM document_types WHERE id = ${seedDocTypeId}`);
    await tx.execute(sql`DELETE FROM bearers WHERE id = ${seedBearerId}`);
    await tx.execute(sql`DELETE FROM document_objects WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM clients WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${unitId} OR user_id IN (${userAId}, ${userBId})`);
    await tx.execute(sql`DELETE FROM users WHERE id IN (${userAId}, ${userBId})`);
    await tx.execute(sql`DELETE FROM user_groups WHERE id = ${groupId}`);
    await tx.execute(sql`DELETE FROM units WHERE id = ${unitId}`);
  });
  await pool.end();
});

test('transação explícita combina BEGIN + set_config em 1 RT e registra audit_logs com usuário, unidade e rota', async () => {
  resetAuditPoolHookStats();
  const ctx = makeCtx({ route: '/api/clients', method: 'POST' });

  const created = await auditContextStorage.run(ctx, async () => {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(clients)
        .values({
          fullName: `Cliente Tx ${TAG}`,
          cpfCnpj: `TX1-${TAG}`,
          phone: '11988887777',
          unitId,
          status: 'ativo',
        })
        .returning();
      await tx.insert(auditLogs).values({
        userId: userAId,
        userName: `Maria O'Brien ${TAG}`,
        action: 'CLIENT_CREATE',
        entityType: 'client',
        entityId: String(row.id),
        details: { fullName: row.fullName },
        unitId,
      });
      return row;
    });
  });

  const stats = getAuditPoolHookStats();
  assert.equal(stats.implicitTxWrapped, 0, 'não deve abrir transação implícita dentro de db.transaction');
  assert.equal(stats.trackedMutations, 1, 'deve rastrear a mutação de clients');
  assert.ok(
    stats.combinedBeginConfigCount >= 1 || stats.sessionCacheHits >= 1,
    'BEGIN deve combinar set_config no mesmo round-trip ou reaproveitar cache de sessão'
  );
  // BEGIN(+set_config) + INSERT clients + INSERT audit_logs + COMMIT = exatamente 4 idas ao banco
  assert.equal(stats.totalPhysicalQueries, 4, `esperado 4 idas físicas ao banco, obtido ${stats.totalPhysicalQueries}`);

  const logs = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.entityId, String(created.id)), eq(auditLogs.unitId, unitId)));

  const autoLog = logs.find((l) => l.action === 'AUTO_INSERT' && l.entityType === 'clients');
  const explicitLog = logs.find((l) => l.action === 'CLIENT_CREATE' && l.entityType === 'client');
  assert.ok(autoLog, 'trigger AUTO_INSERT deve ter gravado em audit_logs');
  assert.ok(explicitLog, 'registro explícito CLIENT_CREATE deve existir em audit_logs');
  assert.equal(autoLog.userId, userAId);
  assert.equal(autoLog.userName, `Maria O'Brien ${TAG}`);
  assert.equal(autoLog.unitId, unitId);
  assert.equal((autoLog.details as Record<string, unknown>)?.route, 'POST /api/clients');
});

test('escritas avulsas reduzem de 4 para 1–2 idas ao banco e isolam contexto entre usuários e jobs sem contexto', async () => {
  // 1) Escrita avulsa com Usuário A
  resetAuditPoolHookStats();
  const cA = await auditContextStorage.run(
    makeCtx({ userId: userAId, userName: `Maria O'Brien ${TAG}`, route: '/api/clients', method: 'POST' }),
    async () => {
      const [row] = await db
        .insert(clients)
        .values({
          fullName: `Avulso A ${TAG}`,
          cpfCnpj: `AVA-${TAG}`,
          phone: '11911112222',
          unitId,
          status: 'ativo',
        })
        .returning();
      return row;
    }
  );
  const statsA = getAuditPoolHookStats();
  assert.equal(statsA.implicitTxWrapped, 0, 'em PG direto não precisa embrulhar em BEGIN/COMMIT');
  assert.ok(
    statsA.totalPhysicalQueries <= 2,
    `escrita avulsa deve usar no máximo 2 RTs (era 4), usou ${statsA.totalPhysicalQueries}`
  );

  // 2) Segunda escrita avulsa com Usuário B no mesmo cliente (muda contexto -> sem vazamento)
  resetAuditPoolHookStats();
  await auditContextStorage.run(
    makeCtx({ userId: userBId, userName: `Carlos Souza ${TAG}`, route: `/api/clients/${cA.id}`, method: 'PATCH' }),
    async () => {
      await db.update(clients).set({ notes: `Editado por B ${TAG}` }).where(eq(clients.id, cA.id));
    }
  );
  const statsB = getAuditPoolHookStats();
  assert.ok(statsB.totalPhysicalQueries <= 2, `esperado <= 2 RTs, usou ${statsB.totalPhysicalQueries}`);

  // 3) Terceira escrita avulsa SEM contexto de requisição (simulando cron/background) -> não pode herdar Usuário B
  await db.update(clients).set({ notes: `Editado por sistema ${TAG}` }).where(eq(clients.id, cA.id));

  // 4) Transação explícita SEM contexto de requisição -> não pode herdar sessão anterior
  await db.transaction(async (tx) => {
    await tx.update(clients).set({ notes: `Editado em tx sistema ${TAG}` }).where(eq(clients.id, cA.id));
  });

  const logs = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.entityType, 'clients'), eq(auditLogs.entityId, String(cA.id))));

  const insertLog = logs.find((l) => l.action === 'AUTO_INSERT');
  assert.ok(insertLog, 'AUTO_INSERT do Usuário A deve existir');
  assert.equal(insertLog.userId, userAId);
  assert.equal(insertLog.userName, `Maria O'Brien ${TAG}`);
  assert.equal((insertLog.details as Record<string, unknown>)?.route, 'POST /api/clients');

  const updateLogs = logs.filter((l) => l.action === 'AUTO_UPDATE');
  assert.equal(updateLogs.length, 3, 'devem existir 3 registros AUTO_UPDATE distintos');

  const logUserB = updateLogs.find((l) => l.userId === userBId);
  assert.ok(logUserB, 'AUTO_UPDATE do Usuário B deve estar atribuído a userBId');
  assert.equal(logUserB.userName, `Carlos Souza ${TAG}`);
  assert.equal((logUserB.details as Record<string, unknown>)?.route, `PATCH /api/clients/${cA.id}`);

  const systemLogs = updateLogs.filter((l) => l.userId === null);
  assert.equal(systemLogs.length, 2, 'as 2 mutações sem contexto devem ter userId=null (zero vazamento de sessão)');
  for (const sl of systemLogs) {
    assert.equal(sl.userName, 'Sistema');
    assert.equal((sl.details as Record<string, unknown>)?.route, null);
  }
});

test('rotas quentes de modais (clientes, tarefas, cobranças e uploads) gravam em transação única preservando audit_logs', async () => {
  const headersA = {
    Authorization: `Bearer ${tokenA}`,
    'x-unit-id': String(unitId),
    'Content-Type': 'application/json',
  };

  // 1) Cliente (PUT /api/clients/:id)
  resetAuditPoolHookStats();
  const clientRes = await fetch(`${baseUrl}/api/clients/${seedClientId}`, {
    method: 'PUT',
    headers: headersA,
    body: JSON.stringify({ fullName: `Cliente Atualizado ${TAG}`, notes: 'Modal financeiro' }),
  });
  assert.equal(clientRes.status, 200, `PUT /api/clients/:id falhou: ${await clientRes.clone().text()}`);
  assert.equal(getAuditPoolHookStats().implicitTxWrapped, 0);

  // 2) Tarefa + Subtarefa + Notificação (POST + PATCH /api/collection/coordinator/tasks)
  resetAuditPoolHookStats();
  const taskRes = await fetch(`${baseUrl}/api/collection/coordinator/tasks`, {
    method: 'POST',
    headers: headersA,
    body: JSON.stringify({
      title: `Tarefa Modal ${TAG}`,
      clientId: seedClientId,
      description: 'Teste transação única',
      priority: 'alta',
      subtask: { title: 'Subtarefa 1', description: 'Descrição da subtarefa' },
    }),
  });
  assert.equal(taskRes.status, 200, `POST /api/collection/coordinator/tasks falhou: ${await taskRes.clone().text()}`);
  const taskJson = (await taskRes.json()) as { task: { id: number } };
  const taskStats = getAuditPoolHookStats();
  assert.equal(taskStats.implicitTxWrapped, 0);
  // 3 mutações rastreadas (task + subtask + internal_message) dentro da MESMA transação (apenas 1 BEGIN combinado ou cache hit)
  assert.ok(taskStats.trackedMutations >= 3, `esperado >= 3 mutações rastreadas, obteve ${taskStats.trackedMutations}`);

  const patchTaskRes = await fetch(`${baseUrl}/api/collection/coordinator/tasks/${taskJson.task.id}`, {
    method: 'PATCH',
    headers: headersA,
    body: JSON.stringify({ description: `Descrição atualizada ${TAG}` }),
  });
  assert.equal(patchTaskRes.status, 200);

  // 3) Cobrança (POST /api/collection-notes + POST /api/financial-titles + PUT /api/financial-titles/:id)
  const noteRes = await fetch(`${baseUrl}/api/collection-notes`, {
    method: 'POST',
    headers: headersA,
    body: JSON.stringify({
      clientId: seedClientId,
      channel: 'WHATSAPP',
      negotiationStatus: 'AGUARDANDO_CONTATO',
      note: `Tratativa modal ${TAG}`,
    }),
  });
  assert.equal(noteRes.status, 201, `POST /api/collection-notes falhou: ${await noteRes.clone().text()}`);
  const noteJson = (await noteRes.json()) as { note: { id: number } };

  const putNoteRes = await fetch(`${baseUrl}/api/collection-notes/${noteJson.note.id}`, {
    method: 'PUT',
    headers: headersA,
    body: JSON.stringify({
      channel: 'TELEFONE',
      negotiationStatus: 'ENCAMINHOU_BOLETO',
      note: `Tratativa atualizada ${TAG}`,
    }),
  });
  assert.equal(putNoteRes.status, 200, `PUT /api/collection-notes/:id falhou: ${await putNoteRes.clone().text()}`);

  const titleRes = await fetch(`${baseUrl}/api/financial-titles`, {
    method: 'POST',
    headers: headersA,
    body: JSON.stringify({
      scope: 'RECEBER',
      clientId: seedClientId,
      documentTypeId: seedDocTypeId,
      bearerId: seedBearerId,
      documentNumber: `DOC-${TAG}`,
      description: `Título modal ${TAG}`,
      amountCents: 15000,
      dueDate: '2026-12-30',
      unitId,
    }),
  });
  assert.equal(titleRes.status, 200, `POST /api/financial-titles falhou: ${await titleRes.clone().text()}`);
  const titleJson = (await titleRes.json()) as { title: { id: number } };

  const putTitleRes = await fetch(`${baseUrl}/api/financial-titles/${titleJson.title.id}`, {
    method: 'PUT',
    headers: headersA,
    body: JSON.stringify({
      scope: 'RECEBER',
      clientId: seedClientId,
      documentTypeId: seedDocTypeId,
      bearerId: seedBearerId,
      documentNumber: `DOC-${TAG}`,
      description: `Título editado ${TAG}`,
      amountCents: 17500,
      dueDate: '2026-12-31',
      unitId,
    }),
  });
  assert.equal(putTitleRes.status, 200, `PUT /api/financial-titles/:id falhou: ${await putTitleRes.clone().text()}`);

  // 4) Upload de arquivo da unidade (POST /api/unit-files/upload) -> INSERT + UPDATE integrativeCode + auditLogs em 1 tx
  const mp = buildMultipart(
    { unitId: String(unitId), unitFolderPath: 'ADMINISTRAÇÃO' },
    {
      fieldName: 'file',
      fileName: `comprovante-${TAG}.pdf`,
      mimeType: 'application/pdf',
      content: Buffer.from(`%PDF-1.4\n%upload-test-${TAG}\n`),
    }
  );
  const uploadRes = await fetch(`${baseUrl}/api/unit-files/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'x-unit-id': String(unitId),
      'Content-Type': mp.contentType,
    },
    body: new Uint8Array(mp.body),
  });
  assert.equal(uploadRes.status, 200, `POST /api/unit-files/upload falhou: ${await uploadRes.clone().text()}`);
  const uploadJson = (await uploadRes.json()) as { document: { id: number } };

  // Conferir que TODOS os eventos em audit_logs têm userId, userName, unitId e route corretos
  const allAudit = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.unitId, unitId), eq(auditLogs.userId, userAId)));

  const hasAuto = (table: string, entityId: number, op: string, routeSubstring: string) =>
    allAudit.some(
      (l) =>
        l.action === `AUTO_${op}` &&
        l.entityType === table &&
        l.entityId === String(entityId) &&
        l.userName === `Maria O'Brien ${TAG}` &&
        String((l.details as Record<string, unknown>)?.route || '').includes(routeSubstring)
    );

  const hasExplicit = (action: string, entityId: number) =>
    allAudit.some((l) => l.action === action && l.entityId === String(entityId));

  assert.ok(hasAuto('clients', seedClientId, 'UPDATE', `/api/clients/${seedClientId}`), 'auditoria automática de cliente ausente');
  assert.ok(hasExplicit('UPDATE_CLIENT_INLINE', seedClientId), 'auditoria explícita de cliente ausente');

  assert.ok(hasAuto('coordinator_tasks', taskJson.task.id, 'INSERT', '/api/collection/coordinator/tasks'), 'auditoria automática de criação de tarefa ausente');
  assert.ok(hasAuto('coordinator_tasks', taskJson.task.id, 'UPDATE', `/api/collection/coordinator/tasks/${taskJson.task.id}`), 'auditoria automática de edição de tarefa ausente');
  assert.ok(hasExplicit('COORDINATOR_TASK_CREATED', taskJson.task.id), 'auditoria explícita COORDINATOR_TASK_CREATED ausente');
  assert.ok(hasExplicit('COORDINATOR_TASK_UPDATED', taskJson.task.id), 'auditoria explícita COORDINATOR_TASK_UPDATED ausente');

  assert.ok(hasAuto('collection_notes', noteJson.note.id, 'INSERT', '/api/collection-notes'), 'auditoria automática de nota de cobrança ausente');
  assert.ok(hasAuto('collection_notes', noteJson.note.id, 'UPDATE', `/api/collection-notes/${noteJson.note.id}`), 'auditoria automática de edição de nota de cobrança ausente');
  assert.ok(hasExplicit('COLLECTION_NOTE_CREATED', noteJson.note.id), 'auditoria explícita COLLECTION_NOTE_CREATED ausente');
  assert.ok(hasExplicit('COLLECTION_NOTE_UPDATED', noteJson.note.id), 'auditoria explícita COLLECTION_NOTE_UPDATED ausente');

  assert.ok(hasAuto('financial_titles', titleJson.title.id, 'INSERT', '/api/financial-titles'), 'auditoria automática de criação de título ausente');
  assert.ok(hasAuto('financial_titles', titleJson.title.id, 'UPDATE', `/api/financial-titles/${titleJson.title.id}`), 'auditoria automática de edição de título ausente');
  assert.ok(hasExplicit('CREATE_TITLE', titleJson.title.id), 'auditoria explícita CREATE_TITLE ausente');
  assert.ok(hasExplicit('UPDATE_TITLE', titleJson.title.id), 'auditoria explícita UPDATE_TITLE ausente');

  assert.ok(hasAuto('document_objects', uploadJson.document.id, 'INSERT', '/api/unit-files/upload'), 'auditoria automática de upload ausente');
  assert.ok(hasExplicit('UNIT_FILE_UPLOAD', uploadJson.document.id), 'auditoria explícita UNIT_FILE_UPLOAD ausente');
});

test('concorrência (40 salvamentos paralelos): reduz idas ao banco, melhora latência e preserva 100% da auditoria sem mistura de usuários', async () => {
  const CONCURRENCY = 40;

  // Baseline simulando o padrão antigo (4 idas por mutação: BEGIN, SELECT set_config, mutação, COMMIT para cada uma das 2 mutações + auditLog = 9 RTs)
  const runLegacyPattern = async (i: number) => {
    const isA = i % 2 === 0;
    const uid = isA ? userAId : userBId;
    const uname = isA ? `Maria O'Brien ${TAG}` : `Carlos Souza ${TAG}`;
    const route = `POST /api/clients/legacy-bench-${i}`;

    const c1 = await pool.connect();
    try {
      await c1.query('BEGIN');
      await c1.query(
        `SELECT set_config('app.audit_user_id', $1, true), set_config('app.audit_user_name', $2, true), set_config('app.audit_unit_id', $3, true), set_config('app.audit_route', $4, true)`,
        [String(uid), uname, String(unitId), route]
      );
      const r1 = await c1.query<{ id: number }>(
        `INSERT INTO clients (full_name, cpf_cnpj, phone, unit_id, status) VALUES ($1, $2, '11900000000', $3, 'ativo') RETURNING id`,
        [`Legacy ${i} ${TAG}`, `LEG-${i}-${TAG}`, unitId]
      );
      await c1.query('COMMIT');

      // 2ª mutação avulsa (como ocorria com subtask / notification / integrativeCode)
      await c1.query('BEGIN');
      await c1.query(
        `SELECT set_config('app.audit_user_id', $1, true), set_config('app.audit_user_name', $2, true), set_config('app.audit_unit_id', $3, true), set_config('app.audit_route', $4, true)`,
        [String(uid), uname, String(unitId), route]
      );
      await c1.query(`UPDATE clients SET notes = $1 WHERE id = $2`, [`Legacy note ${i}`, r1.rows[0].id]);
      await c1.query('COMMIT');

      // audit_logs em query separada
      await c1.query(
        `INSERT INTO audit_logs (user_id, user_name, action, entity_type, entity_id, details, unit_id) VALUES ($1, $2, 'LEGACY_BENCH', 'client', $3, '{}'::jsonb, $4)`,
        [uid, uname, String(r1.rows[0].id), unitId]
      );
    } finally {
      c1.release();
    }
  };

  resetAuditPoolHookStats();
  const tLegacy0 = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => runLegacyPattern(i)));
  const legacyElapsedMs = performance.now() - tLegacy0;
  const legacyQueries = getAuditPoolHookStats().totalPhysicalQueries;

  // Padrão otimizado: 1 única db.transaction com BEGIN; set_config combinado
  const createdIds: Array<{ id: number; expectedUserId: number; expectedRoute: string }> = [];
  resetAuditPoolHookStats();
  const tOpt0 = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, (_, i) => {
      const isA = i % 2 === 0;
      const uid = isA ? userAId : userBId;
      const uname = isA ? `Maria O'Brien ${TAG}` : `Carlos Souza ${TAG}`;
      const routePath = `/api/clients/opt-bench-${i}`;
      const ctx = makeCtx({ userId: uid, userName: uname, unitId, route: routePath, method: 'POST' });

      return auditContextStorage.run(ctx, async () => {
        const saved = await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(clients)
            .values({
              fullName: `Opt ${i} ${TAG}`,
              cpfCnpj: `OPT-${i}-${TAG}`,
              phone: '11900000000',
              unitId,
              status: 'ativo',
            })
            .returning();
          await tx.update(clients).set({ notes: `Opt note ${i}` }).where(eq(clients.id, row.id));
          await tx.insert(auditLogs).values({
            userId: uid,
            userName: uname,
            action: 'OPT_BENCH',
            entityType: 'client',
            entityId: String(row.id),
            details: { idx: i },
            unitId,
          });
          return row;
        });
        createdIds.push({ id: saved.id, expectedUserId: uid, expectedRoute: `POST ${routePath}` });
      });
    })
  );
  const optElapsedMs = performance.now() - tOpt0;
  const optStats = getAuditPoolHookStats();
  const optQueries = optStats.totalPhysicalQueries;

  const queryReductionPct = ((legacyQueries - optQueries) / legacyQueries) * 100;
  console.log(
    `[Task 113 Concorrência ${CONCURRENCY}x] Legacy: ${legacyQueries} RTs (${legacyElapsedMs.toFixed(1)} ms) | Otimizado: ${optQueries} RTs (${optElapsedMs.toFixed(1)} ms) | Redução RTs: ${queryReductionPct.toFixed(1)}%`
  );

  // 9 RTs -> 5 RTs por operação = ~44.4% menos idas ao banco
  assert.ok(
    queryReductionPct >= 40,
    `esperado redução >= 40% nas idas ao banco, obtido ${queryReductionPct.toFixed(1)}% (${legacyQueries} -> ${optQueries})`
  );
  assert.ok(
    optElapsedMs < legacyElapsedMs,
    `esperado menor latência total no padrão otimizado (${optElapsedMs.toFixed(1)} ms vs ${legacyElapsedMs.toFixed(1)} ms)`
  );

  // Confirma preservação integral e sem mistura de usuários em audit_logs para todos os 40 registros
  const optEntityIds = createdIds.map((c) => String(c.id));
  const auditRows = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.unitId, unitId), inArray(auditLogs.entityId, optEntityIds)));

  for (const item of createdIds) {
    const ins = auditRows.find(
      (r) => r.entityType === 'clients' && r.entityId === String(item.id) && r.action === 'AUTO_INSERT'
    );
    const upd = auditRows.find(
      (r) => r.entityType === 'clients' && r.entityId === String(item.id) && r.action === 'AUTO_UPDATE'
    );
    assert.ok(ins, `AUTO_INSERT ausente para cliente ${item.id}`);
    assert.ok(upd, `AUTO_UPDATE ausente para cliente ${item.id}`);
    assert.equal(ins.userId, item.expectedUserId, `userId divergente em AUTO_INSERT do cliente ${item.id}`);
    assert.equal(upd.userId, item.expectedUserId, `userId divergente em AUTO_UPDATE do cliente ${item.id}`);
    assert.equal((ins.details as Record<string, unknown>)?.route, item.expectedRoute);
    assert.equal((upd.details as Record<string, unknown>)?.route, item.expectedRoute);
  }
});

test('modo pooler transacional (DB_AUDIT_FORCE_LOCAL_TX=1): escrita avulsa usa 3 RTs, transação explícita combina BEGIN+set_config, preserva audit_logs e faz rollback limpo em erro', async () => {
  const prevForceLocalTx = process.env.DB_AUDIT_FORCE_LOCAL_TX;
  process.env.DB_AUDIT_FORCE_LOCAL_TX = '1';

  const connectionString = process.env.DATABASE_URL?.trim();
  const localTxPool = new Pool(
    connectionString
      ? { connectionString, max: 1 }
      : {
          host: process.env.SQL_HOST,
          user: process.env.SQL_USER,
          password: process.env.SQL_PASSWORD,
          database: process.env.SQL_DB_NAME,
          max: 1,
        }
  );
  attachAuditPoolHooks(localTxPool);
  const localTxDb = drizzle(localTxPool, { schema });

  try {
    // 1) Escrita avulsa (INSERT) com contexto do Usuário A -> exatamente 3 idas ao banco (BEGIN+set_config, INSERT, COMMIT)
    resetAuditPoolHookStats();
    const singleClient = await auditContextStorage.run(
      makeCtx({
        userId: userAId,
        userName: `Maria O'Brien ${TAG}`,
        unitId,
        route: '/api/clients/pooler-single',
        method: 'POST',
      }),
      async () => {
        const [row] = await localTxDb
          .insert(clients)
          .values({
            fullName: `Pooler Avulso ${TAG}`,
            cpfCnpj: `PLR-S1-${TAG}`,
            phone: '11922223333',
            unitId,
            status: 'ativo',
          })
          .returning();
        return row;
      }
    );
    const statsSingleInsert = getAuditPoolHookStats();
    assert.equal(
      statsSingleInsert.totalPhysicalQueries,
      3,
      `esperado 3 idas ao banco por escrita avulsa sob pooler (em vez de 4), obtido ${statsSingleInsert.totalPhysicalQueries}`
    );
    assert.equal(statsSingleInsert.implicitTxWrapped, 1, 'escrita avulsa deve abrir transação implícita local');
    assert.equal(statsSingleInsert.combinedBeginConfigCount, 1, 'BEGIN + set_config(..., true) devem ser combinados');
    assert.equal(statsSingleInsert.sessionConfigWrites, 0, 'não deve gravar set_config de sessão no modo pooler');
    assert.equal(statsSingleInsert.sessionCacheHits, 0, 'não deve usar cache de sessão no modo pooler');
    assert.equal(statsSingleInsert.trackedMutations, 1);

    // 2) Segunda escrita avulsa (UPDATE) com Usuário B na mesma conexão física (max: 1) -> 3 RTs e sem vazamento
    resetAuditPoolHookStats();
    await auditContextStorage.run(
      makeCtx({
        userId: userBId,
        userName: `Carlos Souza ${TAG}`,
        unitId,
        route: `/api/clients/${singleClient.id}/pooler-single`,
        method: 'PATCH',
      }),
      async () => {
        await localTxDb
          .update(clients)
          .set({ notes: `Pooler editado por B ${TAG}` })
          .where(eq(clients.id, singleClient.id));
      }
    );
    const statsSingleUpdate = getAuditPoolHookStats();
    assert.equal(
      statsSingleUpdate.totalPhysicalQueries,
      3,
      `esperado 3 idas ao banco no UPDATE avulso sob pooler, obtido ${statsSingleUpdate.totalPhysicalQueries}`
    );
    assert.equal(statsSingleUpdate.implicitTxWrapped, 1);
    assert.equal(statsSingleUpdate.combinedBeginConfigCount, 1);
    assert.equal(statsSingleUpdate.sessionConfigWrites, 0);

    // 3) Escrita avulsa SEM contexto na mesma conexão física (max: 1) -> 1 RT e userId=null (zero vazamento)
    resetAuditPoolHookStats();
    await localTxDb
      .update(clients)
      .set({ notes: `Pooler sistema ${TAG}` })
      .where(eq(clients.id, singleClient.id));
    const statsNoCtx = getAuditPoolHookStats();
    assert.equal(statsNoCtx.totalPhysicalQueries, 1, 'mutação sem contexto no modo pooler deve usar apenas 1 RT');
    assert.equal(statsNoCtx.implicitTxWrapped, 0);

    const singleLogs = await localTxDb
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'clients'), eq(auditLogs.entityId, String(singleClient.id))));

    const singleInsertLog = singleLogs.find((l) => l.action === 'AUTO_INSERT');
    assert.ok(singleInsertLog, 'AUTO_INSERT da escrita avulsa sob pooler deve existir');
    assert.equal(singleInsertLog.userId, userAId);
    assert.equal(singleInsertLog.userName, `Maria O'Brien ${TAG}`);
    assert.equal(singleInsertLog.unitId, unitId);
    assert.equal((singleInsertLog.details as Record<string, unknown>)?.route, 'POST /api/clients/pooler-single');

    const singleUpdateLogs = singleLogs.filter((l) => l.action === 'AUTO_UPDATE');
    assert.equal(singleUpdateLogs.length, 2, 'devem existir 2 registros AUTO_UPDATE (Usuário B e Sistema)');
    const logB = singleUpdateLogs.find((l) => l.userId === userBId);
    assert.ok(logB, 'AUTO_UPDATE do Usuário B deve estar preservado');
    assert.equal(logB.userName, `Carlos Souza ${TAG}`);
    assert.equal(logB.unitId, unitId);
    assert.equal((logB.details as Record<string, unknown>)?.route, `PATCH /api/clients/${singleClient.id}/pooler-single`);

    const logSys = singleUpdateLogs.find((l) => l.userId === null);
    assert.ok(logSys, 'AUTO_UPDATE sem contexto deve ter userId=null');
    assert.equal(logSys.userName, 'Sistema');
    assert.equal((logSys.details as Record<string, unknown>)?.route, null);

    // 4) Transação explícita com DB_AUDIT_FORCE_LOCAL_TX=1 -> BEGIN+set_config(..., true) + INSERT clients + INSERT audit_logs + COMMIT = 4 RTs
    resetAuditPoolHookStats();
    const txClient = await auditContextStorage.run(
      makeCtx({
        userId: userAId,
        userName: `Maria O'Brien ${TAG}`,
        unitId,
        route: '/api/clients/pooler-tx',
        method: 'POST',
      }),
      async () => {
        return await localTxDb.transaction(async (tx) => {
          const [row] = await tx
            .insert(clients)
            .values({
              fullName: `Pooler Tx ${TAG}`,
              cpfCnpj: `PLR-TX-${TAG}`,
              phone: '11933334444',
              unitId,
              status: 'ativo',
            })
            .returning();
          await tx.insert(auditLogs).values({
            userId: userAId,
            userName: `Maria O'Brien ${TAG}`,
            action: 'POOLER_TX_CREATE',
            entityType: 'client',
            entityId: String(row.id),
            details: { mode: 'force_local_tx' },
            unitId,
          });
          return row;
        });
      }
    );
    const statsTx = getAuditPoolHookStats();
    assert.equal(statsTx.implicitTxWrapped, 0, 'não deve abrir transação implícita dentro de db.transaction');
    assert.equal(statsTx.combinedBeginConfigCount, 1, 'BEGIN deve combinar set_config(..., true) em 1 RT');
    assert.equal(statsTx.sessionCacheHits, 0, 'não deve depender de cache de sessão sob pooler');
    assert.equal(statsTx.sessionConfigWrites, 0);
    assert.equal(statsTx.totalPhysicalQueries, 4, `esperado 4 idas ao banco na transação explícita, obtido ${statsTx.totalPhysicalQueries}`);

    const txLogs = await localTxDb
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, String(txClient.id)), eq(auditLogs.unitId, unitId)));
    const txAutoLog = txLogs.find((l) => l.action === 'AUTO_INSERT' && l.entityType === 'clients');
    const txExplicitLog = txLogs.find((l) => l.action === 'POOLER_TX_CREATE' && l.entityType === 'client');
    assert.ok(txAutoLog, 'AUTO_INSERT da transação explícita sob pooler deve existir');
    assert.ok(txExplicitLog, 'audit_log explícito da transação sob pooler deve existir');
    assert.equal(txAutoLog.userId, userAId);
    assert.equal(txAutoLog.userName, `Maria O'Brien ${TAG}`);
    assert.equal(txAutoLog.unitId, unitId);
    assert.equal((txAutoLog.details as Record<string, unknown>)?.route, 'POST /api/clients/pooler-tx');

    // 5) Rollback limpo em erro durante escrita avulsa (violação de unique em cpf_cnpj)
    resetAuditPoolHookStats();
    await assert.rejects(
      () =>
        auditContextStorage.run(
          makeCtx({
            userId: userAId,
            userName: `Maria O'Brien ${TAG}`,
            unitId,
            route: '/api/clients/pooler-single-rollback',
            method: 'POST',
          }),
          async () => {
            await localTxDb.insert(clients).values({
              fullName: `Pooler Duplicado ${TAG}`,
              cpfCnpj: `SEED-${TAG}`, // colide com unique do cliente seed
              phone: '11944445555',
              unitId,
              status: 'ativo',
            });
          }
        ),
      (err: unknown) => {
        const rec = err as { code?: string; cause?: { code?: string } };
        return rec?.code === '23505' || rec?.cause?.code === '23505';
      },
      'escrita avulsa com violação de unique deve rejeitar com erro 23505 do PostgreSQL'
    );
    const statsSingleRollback = getAuditPoolHookStats();
    assert.equal(statsSingleRollback.implicitTxWrapped, 1);
    assert.equal(
      statsSingleRollback.totalPhysicalQueries,
      3,
      `rollback de escrita avulsa deve executar 3 RTs (BEGIN+set_config, INSERT falho, ROLLBACK), obtido ${statsSingleRollback.totalPhysicalQueries}`
    );

    // A mesma conexão física (max: 1) deve seguir limpa após o ROLLBACK: escrita subsequente com Usuário B funciona normalmente
    resetAuditPoolHookStats();
    const afterSingleRollbackClient = await auditContextStorage.run(
      makeCtx({
        userId: userBId,
        userName: `Carlos Souza ${TAG}`,
        unitId,
        route: '/api/clients/pooler-after-rollback',
        method: 'POST',
      }),
      async () => {
        const [row] = await localTxDb
          .insert(clients)
          .values({
            fullName: `Pooler Pós-Rollback ${TAG}`,
            cpfCnpj: `PLR-POSTRB-${TAG}`,
            phone: '11955556666',
            unitId,
            status: 'ativo',
          })
          .returning();
        return row;
      }
    );
    assert.equal(getAuditPoolHookStats().totalPhysicalQueries, 3);
    const afterRbLogs = await localTxDb
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'clients'), eq(auditLogs.entityId, String(afterSingleRollbackClient.id))));
    assert.equal(afterRbLogs.length, 1);
    assert.equal(afterRbLogs[0].userId, userBId, 'conexão após rollback não deve herdar Usuário A');
    assert.equal((afterRbLogs[0].details as Record<string, unknown>)?.route, 'POST /api/clients/pooler-after-rollback');

    // 6) Rollback limpo em erro dentro de transação explícita (nem cliente nem AUTO_INSERT devem persistir)
    const rolledBackCpf = `PLR-TXRB-${TAG}`;
    let rolledBackClientId: number | null = null;
    await assert.rejects(
      () =>
        auditContextStorage.run(
          makeCtx({
            userId: userAId,
            userName: `Maria O'Brien ${TAG}`,
            unitId,
            route: '/api/clients/pooler-tx-rollback',
            method: 'POST',
          }),
          async () => {
            await localTxDb.transaction(async (tx) => {
              const [row] = await tx
                .insert(clients)
                .values({
                  fullName: `Pooler Tx Rollback ${TAG}`,
                  cpfCnpj: rolledBackCpf,
                  phone: '11966667777',
                  unitId,
                  status: 'ativo',
                })
                .returning();
              rolledBackClientId = row.id;
              throw new Error('FALHA_SIMULADA_POOLER_TX');
            });
          }
        ),
      /FALHA_SIMULADA_POOLER_TX/
    );

    assert.ok(rolledBackClientId !== null, 'cliente deveria ter recebido ID antes do rollback');
    const persistedAfterTxRollback = await localTxDb
      .select()
      .from(clients)
      .where(eq(clients.cpfCnpj, rolledBackCpf));
    assert.equal(persistedAfterTxRollback.length, 0, 'cliente inserido antes do erro deve ter sido revertido');

    const auditAfterTxRollback = await localTxDb
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'clients'), eq(auditLogs.entityId, String(rolledBackClientId))));
    assert.equal(auditAfterTxRollback.length, 0, 'AUTO_INSERT da transação revertida não pode persistir em audit_logs');

    // Confirma saúde da mesma conexão física (max: 1) após rollback de transação explícita
    await localTxDb
      .update(clients)
      .set({ notes: `Conexão limpa pós-tx-rollback ${TAG}` })
      .where(eq(clients.id, afterSingleRollbackClient.id));
    const postTxRbUpdateLogs = await localTxDb
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, 'clients'),
          eq(auditLogs.entityId, String(afterSingleRollbackClient.id)),
          eq(auditLogs.action, 'AUTO_UPDATE')
        )
      );
    assert.equal(postTxRbUpdateLogs.length, 1);
    assert.equal(postTxRbUpdateLogs[0].userId, null, 'mutação sem contexto após rollback explícito deve ter userId=null');
  } finally {
    if (prevForceLocalTx === undefined) {
      delete process.env.DB_AUDIT_FORCE_LOCAL_TX;
    } else {
      process.env.DB_AUDIT_FORCE_LOCAL_TX = prevForceLocalTx;
    }
    await localTxPool.end();
  }
});

test('isTransactionPooledDatabase detecta automaticamente -pooler. e pgbouncer=true e ignora URLs diretas', () => {
  assert.equal(
    isTransactionPooledDatabase('postgres://u:p@ep-cool-sky-1234-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'),
    true,
    'deve detectar URL Neon com -pooler.'
  );
  assert.equal(
    isTransactionPooledDatabase('postgresql://u:p@db.example.com:6543/app?pgbouncer=true&sslmode=require'),
    true,
    'deve detectar URL com pgbouncer=true'
  );
  assert.equal(
    isTransactionPooledDatabase('postgresql://u:p@HOST-POOLER.region.neon.tech/db'),
    true,
    'detecção de -pooler. deve ser case-insensitive'
  );
  assert.equal(
    isTransactionPooledDatabase('postgresql://u:p@db.example.com:6543/app?PGBOUNCER=TRUE'),
    true,
    'detecção de pgbouncer=true deve ser case-insensitive'
  );
  assert.equal(
    isTransactionPooledDatabase('postgres://u:p@ep-cool-sky-1234.us-east-2.aws.neon.tech/neondb?sslmode=require'),
    false,
    'URL direta Neon sem -pooler. não deve ativar fallback de pooler'
  );
  assert.equal(
    isTransactionPooledDatabase('postgresql://postgres:secret@127.0.0.1:5432/app'),
    false,
    'URL direta local não deve ativar fallback de pooler'
  );
  assert.equal(isTransactionPooledDatabase(''), false, 'URL vazia não deve ativar fallback de pooler');
});

test('attachAuditPoolHooks ativa automaticamente modo seguro de auditoria via DATABASE_URL com -pooler. ou pgbouncer=true sem DB_AUDIT_FORCE_LOCAL_TX', async () => {
  const prevForceLocalTx = process.env.DB_AUDIT_FORCE_LOCAL_TX;
  const prevDbUrl = process.env.DATABASE_URL;
  const realConnStr = process.env.DATABASE_URL?.trim();

  const cases = [
    {
      label: 'neon-pooler',
      simulatedUrl: 'postgresql://user:pass@ep-prod-9999-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require',
      cpfSuffix: 'URLPOOL',
    },
    {
      label: 'pgbouncer',
      simulatedUrl: 'postgresql://user:pass@db.internal:6543/financepro?pgbouncer=true&sslmode=require',
      cpfSuffix: 'URLPGB',
    },
  ];

  try {
    for (const c of cases) {
      const testPool = new Pool(
        realConnStr
          ? { connectionString: realConnStr, max: 1 }
          : {
              host: process.env.SQL_HOST,
              user: process.env.SQL_USER,
              password: process.env.SQL_PASSWORD,
              database: process.env.SQL_DB_NAME,
              max: 1,
            }
      );
      try {
        delete process.env.DB_AUDIT_FORCE_LOCAL_TX;
        process.env.DATABASE_URL = c.simulatedUrl;
        assert.equal(
          isTransactionPooledDatabase(),
          true,
          `isTransactionPooledDatabase() deveria retornar true para ${c.label} sem DB_AUDIT_FORCE_LOCAL_TX`
        );
        attachAuditPoolHooks(testPool);
      } finally {
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDbUrl;
      }

      const testDb = drizzle(testPool, { schema });
      try {
        resetAuditPoolHookStats();
        const created = await auditContextStorage.run(
          makeCtx({
            userId: userAId,
            userName: `Maria O'Brien ${TAG}`,
            unitId,
            route: `/api/clients/auto-detect-${c.label}`,
            method: 'POST',
          }),
          async () => {
            const [row] = await testDb
              .insert(clients)
              .values({
                fullName: `AutoDetect ${c.label} ${TAG}`,
                cpfCnpj: `${c.cpfSuffix}-${TAG}`,
                phone: '11912345678',
                unitId,
                status: 'ativo',
              })
              .returning();
            return row;
          }
        );

        const stats = getAuditPoolHookStats();
        assert.equal(stats.implicitTxWrapped, 1, `${c.label}: deve encapsular mutação avulsa em transação local`);
        assert.equal(stats.sessionConfigWrites, 0, `${c.label}: não deve gravar set_config(..., false) de sessão`);
        assert.equal(stats.sessionCacheHits, 0, `${c.label}: não deve usar cache de sessão`);
        assert.equal(stats.totalPhysicalQueries, 3, `${c.label}: deve usar 3 RTs (BEGIN+set_config, INSERT, COMMIT)`);

        const logs = await testDb
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'clients'), eq(auditLogs.entityId, String(created.id))));
        assert.equal(logs.length, 1);
        assert.equal(logs[0].userId, userAId);
        assert.equal(logs[0].userName, `Maria O'Brien ${TAG}`);
        assert.equal(logs[0].unitId, unitId);
        assert.equal((logs[0].details as Record<string, unknown>)?.route, `POST /api/clients/auto-detect-${c.label}`);
      } finally {
        await testPool.end();
      }
    }
  } finally {
    if (prevForceLocalTx === undefined) delete process.env.DB_AUDIT_FORCE_LOCAL_TX;
    else process.env.DB_AUDIT_FORCE_LOCAL_TX = prevForceLocalTx;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
  }
});

test('concorrência sob pooler (DB_AUDIT_FORCE_LOCAL_TX=1): 44 salvamentos paralelos nunca misturam usuários na auditoria', async () => {
  const prevForceLocalTx = process.env.DB_AUDIT_FORCE_LOCAL_TX;
  process.env.DB_AUDIT_FORCE_LOCAL_TX = '1';

  const realConnStr = process.env.DATABASE_URL?.trim();
  const concPool = new Pool(
    realConnStr
      ? { connectionString: realConnStr, max: 4 }
      : {
          host: process.env.SQL_HOST,
          user: process.env.SQL_USER,
          password: process.env.SQL_PASSWORD,
          database: process.env.SQL_DB_NAME,
          max: 4,
        }
  );
  attachAuditPoolHooks(concPool);
  const concDb = drizzle(concPool, { schema });

  try {
    resetAuditPoolHookStats();

    type ExpectedAudit = {
      clientId: number;
      expectedUserId: number | null;
      expectedUserName: string | null;
      expectedRoute: string | null;
    };

    const tasks: Array<Promise<ExpectedAudit>> = [];

    // 20 escritas avulsas concorrentes alternando Usuário A e Usuário B
    for (let i = 0; i < 20; i++) {
      const isA = i % 2 === 0;
      const expectedUserId = isA ? userAId : userBId;
      const expectedUserName = isA ? `Maria O'Brien ${TAG}` : `Carlos Souza ${TAG}`;
      const routePath = `/api/clients/pooler-conc-single-${i}`;
      tasks.push(
        auditContextStorage.run(
          makeCtx({
            userId: expectedUserId,
            userName: expectedUserName,
            unitId,
            route: routePath,
            method: 'POST',
          }),
          async () => {
            const [row] = await concDb
              .insert(clients)
              .values({
                fullName: `Pooler Conc Single ${i} ${TAG}`,
                cpfCnpj: `PLCS-${i}-${TAG}`,
                phone: '11911110000',
                unitId,
                status: 'ativo',
              })
              .returning();
            return {
              clientId: row.id,
              expectedUserId,
              expectedUserName,
              expectedRoute: `POST ${routePath}`,
            };
          }
        )
      );
    }

    // 20 transações explícitas concorrentes alternando Usuário A e Usuário B
    for (let i = 0; i < 20; i++) {
      const isA = i % 2 === 0;
      const expectedUserId = isA ? userAId : userBId;
      const expectedUserName = isA ? `Maria O'Brien ${TAG}` : `Carlos Souza ${TAG}`;
      const routePath = `/api/clients/pooler-conc-tx-${i}`;
      tasks.push(
        auditContextStorage.run(
          makeCtx({
            userId: expectedUserId,
            userName: expectedUserName,
            unitId,
            route: routePath,
            method: 'POST',
          }),
          async () => {
            const row = await concDb.transaction(async (tx) => {
              const [inserted] = await tx
                .insert(clients)
                .values({
                  fullName: `Pooler Conc Tx ${i} ${TAG}`,
                  cpfCnpj: `PLCT-${i}-${TAG}`,
                  phone: '11922220000',
                  unitId,
                  status: 'ativo',
                })
                .returning();
              await tx.insert(auditLogs).values({
                userId: expectedUserId,
                userName: expectedUserName,
                action: 'POOLER_CONC_TX_CREATE',
                entityType: 'client',
                entityId: String(inserted.id),
                details: { idx: i },
                unitId,
              });
              return inserted;
            });
            return {
              clientId: row.id,
              expectedUserId,
              expectedUserName,
              expectedRoute: `POST ${routePath}`,
            };
          }
        )
      );
    }

    // 4 escritas sem contexto (background jobs) intercaladas no mesmo pool compartilhado
    for (let i = 0; i < 4; i++) {
      tasks.push(
        (async () => {
          const [row] = await concDb
            .insert(clients)
            .values({
              fullName: `Pooler Conc NoCtx ${i} ${TAG}`,
              cpfCnpj: `PLCN-${i}-${TAG}`,
              phone: '11933330000',
              unitId,
              status: 'ativo',
            })
            .returning();
          return {
            clientId: row.id,
            expectedUserId: null,
            expectedUserName: null,
            expectedRoute: null,
          };
        })()
      );
    }

    const expectedList = await Promise.all(tasks);
    const stats = getAuditPoolHookStats();
    assert.equal(stats.sessionConfigWrites, 0, 'modo pooler nunca deve usar set_config de sessão');
    assert.equal(stats.sessionCacheHits, 0, 'modo pooler nunca deve usar cache de sessão');
    assert.equal(
      stats.implicitTxWrapped,
      20,
      'apenas as 20 escritas avulsas com contexto devem abrir transação implícita sob pooler'
    );
    assert.equal(
      stats.combinedBeginConfigCount,
      40,
      'as 40 transações com contexto (20 implícitas + 20 explícitas) devem combinar BEGIN+set_config em 1 RT'
    );

    const ids = expectedList.map((e) => String(e.clientId));
    const logs = await concDb
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, 'clients'),
          eq(auditLogs.action, 'AUTO_INSERT'),
          inArray(auditLogs.entityId, ids)
        )
      );

    assert.equal(logs.length, expectedList.length, 'todos os 44 inserts concorrentes devem ter exatamente 1 AUTO_INSERT');
    const logByEntityId = new Map(logs.map((l) => [l.entityId, l]));

    for (const exp of expectedList) {
      const log = logByEntityId.get(String(exp.clientId));
      assert.ok(log, `AUTO_INSERT ausente para clientId=${exp.clientId}`);
      assert.equal(log.userId, exp.expectedUserId, `mistura de userId detectada para clientId=${exp.clientId}`);
      if (exp.expectedUserName !== null) {
        assert.equal(log.userName, exp.expectedUserName, `mistura de userName detectada para clientId=${exp.clientId}`);
        assert.equal(log.unitId, unitId);
        assert.equal(
          (log.details as Record<string, unknown>)?.route,
          exp.expectedRoute,
          `mistura de route detectada para clientId=${exp.clientId}`
        );
      }
    }
  } finally {
    if (prevForceLocalTx === undefined) delete process.env.DB_AUDIT_FORCE_LOCAL_TX;
    else process.env.DB_AUDIT_FORCE_LOCAL_TX = prevForceLocalTx;
    await concPool.end();
  }
});

test('alta contenção no pool em conexão direta (max: 2, sem DB_AUDIT_FORCE_LOCAL_TX): 48 escritas concorrentes nunca misturam usuários na auditoria', async () => {
  const prevForceLocalTx = process.env.DB_AUDIT_FORCE_LOCAL_TX;
  delete process.env.DB_AUDIT_FORCE_LOCAL_TX;

  assert.equal(
    isTransactionPooledDatabase(),
    false,
    'o teste de alta contenção em conexão direta requer modo direto (sem pooler)'
  );

  // Cria uma segunda unidade para validar isolamento real de unitId (A -> unitId, B -> unitBId, sem contexto -> unitId do registro)
  let unitBId = 0;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    const [uB] = await tx
      .insert(units)
      .values({ code: `B_${TAG}`.slice(0, 18), name: `Unidade B ${TAG}`, city: 'Campinas', state: 'SP' })
      .returning();
    unitBId = uB.id;
  });

  const realConnStr = process.env.DATABASE_URL?.trim();
  const directConcPool = new Pool(
    realConnStr
      ? { connectionString: realConnStr, max: 2 }
      : {
          host: process.env.SQL_HOST,
          user: process.env.SQL_USER,
          password: process.env.SQL_PASSWORD,
          database: process.env.SQL_DB_NAME,
          max: 2,
        }
  );
  attachAuditPoolHooks(directConcPool);
  const directConcDb = drizzle(directConcPool, { schema });

  let peakWaitingCount = 0;
  const recordWaiting = () => {
    if (directConcPool.waitingCount > peakWaitingCount) {
      peakWaitingCount = directConcPool.waitingCount;
    }
  };
  directConcPool.on('acquire', recordWaiting);
  directConcPool.on('release', recordWaiting);

  try {
    resetAuditPoolHookStats();

    type ExpectedDirectAudit = {
      clientId: number;
      expectedUserId: number | null;
      expectedUserName: string;
      expectedUnitId: number;
      expectedRoute: string | null;
      kind: 'single' | 'tx' | 'noctx-single' | 'noctx-tx';
    };

    const tasks: Array<Promise<ExpectedDirectAudit>> = [];

    // Intercala 20 escritas avulsas (A/B), 20 transações explícitas (A/B),
    // 4 escritas avulsas sem contexto e 4 transações explícitas sem contexto = 48 escritas concorrentes em max: 2
    for (let i = 0; i < 20; i++) {
      const isA = i % 2 === 0;
      const expectedUserId = isA ? userAId : userBId;
      const expectedUserName = isA ? `Maria O'Brien ${TAG}` : `Carlos Souza ${TAG}`;
      const expectedUnitId = isA ? unitId : unitBId;

      // 1) Escrita avulsa com contexto
      const singleRoute = `/api/clients/direct-conc-single-${i}`;
      tasks.push(
        auditContextStorage.run(
          makeCtx({
            userId: expectedUserId,
            userName: expectedUserName,
            unitId: expectedUnitId,
            route: singleRoute,
            method: 'POST',
          }),
          async () => {
            recordWaiting();
            const [row] = await directConcDb
              .insert(clients)
              .values({
                fullName: `Direct Conc Single ${i} ${TAG}`,
                cpfCnpj: `DRCS-${i}-${TAG}`,
                phone: '11911110000',
                unitId,
                status: 'ativo',
              })
              .returning();
            return {
              clientId: row.id,
              expectedUserId,
              expectedUserName,
              expectedUnitId,
              expectedRoute: `POST ${singleRoute}`,
              kind: 'single' as const,
            };
          }
        )
      );

      // 2) Transação explícita com contexto (alternando usuário/unidade opostos para maximizar troca na fila)
      const txIsA = !isA;
      const txUserId = txIsA ? userAId : userBId;
      const txUserName = txIsA ? `Maria O'Brien ${TAG}` : `Carlos Souza ${TAG}`;
      const txUnitId = txIsA ? unitId : unitBId;
      const txRoute = `/api/clients/direct-conc-tx-${i}`;
      tasks.push(
        auditContextStorage.run(
          makeCtx({
            userId: txUserId,
            userName: txUserName,
            unitId: txUnitId,
            route: txRoute,
            method: 'POST',
          }),
          async () => {
            recordWaiting();
            const row = await directConcDb.transaction(async (tx) => {
              const [inserted] = await tx
                .insert(clients)
                .values({
                  fullName: `Direct Conc Tx ${i} ${TAG}`,
                  cpfCnpj: `DRCT-${i}-${TAG}`,
                  phone: '11922220000',
                  unitId,
                  status: 'ativo',
                })
                .returning();
              await tx.insert(auditLogs).values({
                userId: txUserId,
                userName: txUserName,
                action: 'DIRECT_CONC_TX_CREATE',
                entityType: 'client',
                entityId: String(inserted.id),
                details: { idx: i },
                unitId: txUnitId,
              });
              return inserted;
            });
            return {
              clientId: row.id,
              expectedUserId: txUserId,
              expectedUserName: txUserName,
              expectedUnitId: txUnitId,
              expectedRoute: `POST ${txRoute}`,
              kind: 'tx' as const,
            };
          }
        )
      );

      // 3) Jobs sem contexto intercalados a cada 5 iterações (4 avulsos + 4 em transação explícita = 8)
      if (i % 5 === 0) {
        const jobIdx = Math.floor(i / 5);
        tasks.push(
          (async () => {
            recordWaiting();
            const [row] = await directConcDb
              .insert(clients)
              .values({
                fullName: `Direct Conc NoCtx Single ${jobIdx} ${TAG}`,
                cpfCnpj: `DRCN-${jobIdx}-${TAG}`,
                phone: '11933330000',
                unitId,
                status: 'ativo',
              })
              .returning();
            return {
              clientId: row.id,
              expectedUserId: null,
              expectedUserName: 'Sistema',
              expectedUnitId: unitId,
              expectedRoute: null,
              kind: 'noctx-single' as const,
            };
          })()
        );

        tasks.push(
          (async () => {
            recordWaiting();
            const row = await directConcDb.transaction(async (tx) => {
              const [inserted] = await tx
                .insert(clients)
                .values({
                  fullName: `Direct Conc NoCtx Tx ${jobIdx} ${TAG}`,
                  cpfCnpj: `DRCNT-${jobIdx}-${TAG}`,
                  phone: '11944440000',
                  unitId,
                  status: 'ativo',
                })
                .returning();
              return inserted;
            });
            return {
              clientId: row.id,
              expectedUserId: null,
              expectedUserName: 'Sistema',
              expectedUnitId: unitId,
              expectedRoute: null,
              kind: 'noctx-tx' as const,
            };
          })()
        );
      }
    }

    recordWaiting();
    const expectedList = await Promise.all(tasks);
    assert.equal(expectedList.length, 48, 'devem ser executadas 48 escritas concorrentes');

    const stats = getAuditPoolHookStats();
    assert.equal(stats.implicitTxWrapped, 0, 'modo direto nunca deve abrir transação implícita para escritas avulsas');
    assert.ok(stats.sessionConfigWrites > 0, 'modo direto deve usar set_config de sessão em escritas avulsas');
    assert.ok(
      peakWaitingCount > 0,
      `pool com max: 2 deveria ter formado fila de contenção sob 48 escritas concorrentes (peakWaitingCount=${peakWaitingCount})`
    );

    const ids = expectedList.map((e) => String(e.clientId));
    const logs = await directConcDb
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, 'clients'),
          eq(auditLogs.action, 'AUTO_INSERT'),
          inArray(auditLogs.entityId, ids)
        )
      );

    assert.equal(logs.length, expectedList.length, 'todos os 48 inserts concorrentes devem ter exatamente 1 AUTO_INSERT');
    const logByEntityId = new Map(logs.map((l) => [l.entityId, l]));

    for (const exp of expectedList) {
      const log = logByEntityId.get(String(exp.clientId));
      assert.ok(log, `AUTO_INSERT ausente para clientId=${exp.clientId} (${exp.kind})`);
      assert.equal(
        log.userId,
        exp.expectedUserId,
        `mistura de userId detectada para clientId=${exp.clientId} (${exp.kind})`
      );
      assert.equal(
        log.userName,
        exp.expectedUserName,
        `mistura de userName detectada para clientId=${exp.clientId} (${exp.kind})`
      );
      assert.equal(
        log.unitId,
        exp.expectedUnitId,
        `mistura de unitId detectada para clientId=${exp.clientId} (${exp.kind})`
      );
      assert.equal(
        ((log.details as Record<string, unknown>)?.route ?? null),
        exp.expectedRoute,
        `mistura de route detectada para clientId=${exp.clientId} (${exp.kind})`
      );
    }
  } finally {
    if (prevForceLocalTx === undefined) delete process.env.DB_AUDIT_FORCE_LOCAL_TX;
    else process.env.DB_AUDIT_FORCE_LOCAL_TX = prevForceLocalTx;
    await directConcPool.end();
    if (unitBId > 0) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
        await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${unitBId}`);
        await tx.execute(sql`DELETE FROM units WHERE id = ${unitBId}`);
      });
    }
  }
});
