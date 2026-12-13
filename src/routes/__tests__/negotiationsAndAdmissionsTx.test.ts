/**
 * Testes automatizados da Task #115:
 * - Rotas de criação e atualização em src/routes/negotiationsRoutes.ts executam mutações,
 *   notificações internas da IVI e audit_logs em transação única, mantendo broadcasts e
 *   chamadas externas (WhatsApp/GoTalk) fora da transação.
 * - Rotas de admissões em server.ts (POST /api/admissions, PATCH /api/admissions/:id,
 *   POST /api/admissions/:id/respond-critique e POST /api/admissions/:id/link-document)
 *   executam mutações, notificações IVI e audit_logs em transação única com broadcasts fora.
 * - Eventos automáticos (AUTO_INSERT / AUTO_UPDATE) e manuais em audit_logs preservam
 *   userId, userName, unitId e route corretos.
 *
 * Rodar: npm run test:negotiations-admissions-tx
 */
import 'dotenv/config';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { db, pool, getAuditPoolHookStats, resetAuditPoolHookStats } from '../../db/index.ts';
import {
  admissions,
  auditLogs,
  banks,
  clients,
  communicationArchives,
  documentObjects,
  internalMessages,
  negotiations,
  units,
  userGroups,
  users,
  whatsappMessages,
  whatsappThreads,
} from '../../db/schema.ts';
import { autoAuditRequestMiddleware, ensureSecuritySchemaAndAutoAudit } from '../../services/autoAudit.ts';
import { signCorporateToken } from '../../middleware/auth.ts';
import { registerNegotiationsRoutes } from '../negotiationsRoutes.ts';

const TAG = `NEGADM_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const USER_NAME = `Ana Paula ${TAG}`;

let unitId = 0;
let groupId = 0;
let userId = 0;
let token = '';
let seedClientId = 0;
let seedBankId = 0;
let seedBankName = '';

let negServer: http.Server | null = null;
let negBaseUrl = '';
let broadcastEvents: Array<{ event: string; payload: unknown }> = [];
let externalSendCheck: (() => void) | null = null;
let externalSendCallCount = 0;
let externalMediaCheck: (() => void) | null = null;
let externalMediaCallCount = 0;
let externalHsmCheck: (() => void) | null = null;
let externalHsmCallCount = 0;

let admProc: ChildProcess | null = null;
let admBaseUrl = '';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForServerReady(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.status < 500) return;
    } catch {
      // servidor ainda inicializando
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Servidor de admissões não respondeu em ${timeoutMs}ms (${url})`);
}

function authHeaders() {
  return {
    Authorization: `Bearer ${token}`,
    'x-unit-id': String(unitId),
    'Content-Type': 'application/json',
  };
}

before(async () => {
  await ensureSecuritySchemaAndAutoAudit();

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);

    const [u] = await tx
      .insert(units)
      .values({ code: TAG.slice(0, 18), name: `Unidade ${TAG}`, city: 'São Paulo', state: 'SP', minAdmissionCostCents: 0 })
      .returning();
    unitId = u.id;

    const [grp] = await tx
      .insert(userGroups)
      .values({
        name: `Grupo ${TAG}`,
        description: 'Grupo de teste Task 115',
        modulePermissions: {
          dashboard: true,
          clients: true,
          documents: true,
          negotiations: true,
          admission: true,
          audit: true,
          financial: true,
          finance: true,
        },
      })
      .returning();
    groupId = grp.id;

    const [usr] = await tx
      .insert(users)
      .values({
        uid: `uid_${TAG}`,
        email: `negadm_${TAG}@test.local`,
        name: USER_NAME,
        role: 'admin',
        groupId,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    userId = usr.id;
    token = signCorporateToken({
      userId: usr.id,
      uid: usr.uid,
      email: usr.email,
      role: usr.role,
      sessionVersion: usr.sessionVersion,
    });

    const uniquePhone = `119${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const [c] = await tx
      .insert(clients)
      .values({
        fullName: `Cliente Neg ${TAG}`,
        cpfCnpj: `NEG-${TAG}`,
        phone: uniquePhone,
        whatsapp: uniquePhone,
        unitId,
        status: 'ativo',
      })
      .returning();
    seedClientId = c.id;

    seedBankName = `Banco Teste ${TAG}`;
    const [b] = await tx
      .insert(banks)
      .values({ name: seedBankName, code: '999' })
      .returning();
    seedBankId = b.id;
  });

  // 1) Express in-process para negotiationsRoutes.ts
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(autoAuditRequestMiddleware);

  registerNegotiationsRoutes(app, {
    broadcast: (event, payload) => {
      broadcastEvents.push({ event, payload });
    },
    sendUazapiTextWithFallback: async (_opts, _phone, _text) => {
      externalSendCallCount += 1;
      if (externalSendCheck) externalSendCheck();
      return {
        dispatched: true,
        provider: 'uazapi_mock',
        externalMessageId: `mock-msg-${Date.now()}`,
        detail: 'Mock Uazapi OK',
      };
    },
    sendUazapiMediaWithFallback: async (_opts, _media) => {
      externalMediaCallCount += 1;
      if (externalMediaCheck) externalMediaCheck();
      return {
        dispatched: true,
        provider: 'uazapi_media_mock',
        externalMessageId: `mock-media-${Date.now()}`,
        detail: 'Mock Uazapi Media OK',
      };
    },
    sendGotalkActiveNotification: async (_params) => {
      externalHsmCallCount += 1;
      if (externalHsmCheck) externalHsmCheck();
      return {
        dispatched: true,
        provider: 'gotalk_hsm_mock',
        externalMessageId: `mock-hsm-${Date.now()}`,
        detail: 'Mock GoTalk HSM OK',
      };
    },
  });

  negServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => negServer!.once('listening', resolve));
  negBaseUrl = `http://127.0.0.1:${(negServer.address() as AddressInfo).port}`;

  // 2) Processo efêmero do server.ts em porta livre para testar rotas reais de /api/admissions
  const admPort = await getFreePort();
  admBaseUrl = `http://127.0.0.1:${admPort}`;
  admProc = spawn('node', ['--import', 'tsx', 'server.ts'], {
    env: {
      ...process.env,
      PORT: String(admPort),
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForServerReady(admBaseUrl);
});

after(async () => {
  if (negServer) {
    await new Promise<void>((resolve) => negServer!.close(() => resolve()));
  }
  if (admProc && !admProc.killed) {
    admProc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          admProc?.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 4_000);
      admProc!.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    await tx.execute(sql`DELETE FROM internal_messages WHERE target_unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM communication_archives WHERE unit_id = ${unitId} OR thread_id IN (SELECT id FROM whatsapp_threads WHERE unit_id = ${unitId} OR assigned_operator_id = ${userId})`);
    await tx.execute(sql`DELETE FROM whatsapp_messages WHERE thread_id IN (SELECT id FROM whatsapp_threads WHERE unit_id = ${unitId} OR assigned_operator_id = ${userId})`);
    await tx.execute(sql`DELETE FROM whatsapp_threads WHERE unit_id = ${unitId} OR assigned_operator_id = ${userId}`);
    await tx.execute(sql`DELETE FROM negotiations WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM document_objects WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM admissions WHERE unit_id = ${unitId}`);
    await tx.execute(
      sql`DELETE FROM client_asset_links WHERE titular_client_id IN (SELECT id FROM clients WHERE unit_id = ${unitId}) OR asset_owner_client_id IN (SELECT id FROM clients WHERE unit_id = ${unitId})`
    );
    await tx.execute(sql`DELETE FROM clients WHERE unit_id = ${unitId}`);
    await tx.execute(sql`DELETE FROM bank_contacts WHERE bank_id = ${seedBankId}`);
    await tx.execute(sql`DELETE FROM banks WHERE id = ${seedBankId}`);
    await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${unitId} OR user_id = ${userId}`);
    await tx.execute(sql`DELETE FROM users WHERE id = ${userId}`);
    await tx.execute(sql`DELETE FROM user_groups WHERE id = ${groupId}`);
    await tx.execute(sql`DELETE FROM units WHERE id = ${unitId}`);
  });
  await pool.end();
});

test('negociações: criação, atualização com IVI, contatos, propostas, arquivamento, contato bancário e WhatsApp executam em transação única preservando audit_logs', async () => {
  // 1) POST /api/negotiations -> negotiations + audit_logs + internal_messages em 1 tx; broadcasts fora
  broadcastEvents = [];
  resetAuditPoolHookStats();
  const createRes = await fetch(`${negBaseUrl}/api/negotiations`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      clientId: seedClientId,
      bankId: seedBankId,
      bankName: seedBankName,
      unitId,
      debtValue: '45000.00',
      targetReductionPct: 55,
      notes: `Negociação teste ${TAG}`,
    }),
  });
  assert.equal(createRes.status, 201, `POST /api/negotiations falhou: ${await createRes.clone().text()}`);
  const createdNeg = (await createRes.json()) as { id: number };
  const createStats = getAuditPoolHookStats();
  assert.equal(createStats.implicitTxWrapped, 0);
  assert.ok(createStats.trackedMutations >= 2, `esperado >= 2 mutações rastreadas (negotiations + internal_messages), obteve ${createStats.trackedMutations}`);
  assert.ok(broadcastEvents.some((e) => e.event === 'internal:message'), 'broadcast internal:message deve ocorrer após commit');
  assert.ok(broadcastEvents.some((e) => e.event === 'negotiations_updated'), 'broadcast negotiations_updated deve ocorrer após commit');

  // 2) PUT /api/negotiations/:id (transição para ACORDO_FECHADO -> notificação IVI para financeiro)
  broadcastEvents = [];
  resetAuditPoolHookStats();
  const updateCloseRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}`, {
    method: 'PUT',
    headers: authHeaders(),
    body: JSON.stringify({
      negotiationStatus: 'ACORDO_FECHADO',
      currentReductionPct: 58,
      closedValue: '18900.00',
    }),
  });
  assert.equal(updateCloseRes.status, 200, `PUT /api/negotiations/:id falhou: ${await updateCloseRes.clone().text()}`);
  const updCloseStats = getAuditPoolHookStats();
  assert.equal(updCloseStats.implicitTxWrapped, 0);
  assert.ok(updCloseStats.trackedMutations >= 2);
  assert.ok(
    broadcastEvents.some(
      (e) => e.event === 'internal:message' && (e.payload as { targetSector?: string })?.targetSector === 'financeiro'
    ),
    'broadcast internal:message para setor financeiro deve ocorrer fora da transação'
  );

  // 3) POST /api/negotiations/:id/contacts
  resetAuditPoolHookStats();
  const contactRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}/contacts`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      type: 'WHATSAPP',
      result: 'PROPOSTA_APRESENTADA',
      target: 'BANCO',
      description: `Contato teste ${TAG}`,
    }),
  });
  assert.equal(contactRes.status, 201);
  assert.equal(getAuditPoolHookStats().implicitTxWrapped, 0);

  // 4) POST /api/negotiations/:id/proposals + PUT /api/negotiations/:id/proposals/:pid
  resetAuditPoolHookStats();
  const propRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}/proposals`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      proposedValue: '20000.00',
      installments: 1,
      origin: 'NOSSA_PROPOSTA',
      status: 'AGUARDANDO',
      notes: `Proposta ${TAG}`,
    }),
  });
  assert.equal(propRes.status, 201);
  assert.equal(getAuditPoolHookStats().implicitTxWrapped, 0);
  const negWithProp = (await propRes.json()) as { proposals: Array<{ id: number }> };
  const propId = negWithProp.proposals[negWithProp.proposals.length - 1]?.id;
  assert.ok(propId, 'proposta criada deve possuir id');

  resetAuditPoolHookStats();
  const acceptPropRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}/proposals/${propId}`, {
    method: 'PUT',
    headers: authHeaders(),
    body: JSON.stringify({ status: 'ACEITA' }),
  });
  assert.equal(acceptPropRes.status, 200);
  assert.equal(getAuditPoolHookStats().implicitTxWrapped, 0);

  // 5) POST /api/negotiations/banks/:bankId/contacts (4 gravações em 1 tx)
  resetAuditPoolHookStats();
  const bankContactRes = await fetch(`${negBaseUrl}/api/negotiations/banks/${seedBankId}/contacts`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      name: `Gerente Mesa ${TAG}`,
      sector: 'Mesa Acordos',
      mobile: '11977776666',
    }),
  });
  assert.equal(bankContactRes.status, 201);
  const createdBankContact = (await bankContactRes.json()) as { id: number };
  const bcStats = getAuditPoolHookStats();
  assert.equal(bcStats.implicitTxWrapped, 0);
  assert.ok(bcStats.trackedMutations >= 3, `esperado >= 3 mutações rastreadas ao criar contato bancário, obteve ${bcStats.trackedMutations}`);

  // 6) POST /api/negotiations/:id/whatsapp/send -> chamada externa FORA da transação, mutações em 1 tx
  broadcastEvents = [];
  externalSendCallCount = 0;
  let mutationsAtExternalCall = -1;
  let broadcastsAtExternalCall = -1;
  externalSendCheck = () => {
    mutationsAtExternalCall = getAuditPoolHookStats().trackedMutations;
    broadcastsAtExternalCall = broadcastEvents.length;
  };
  resetAuditPoolHookStats();
  const waRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}/whatsapp/send`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      target: 'CLIENTE',
      provider: 'uazapi',
      message: `Olá proposta ${TAG}`,
    }),
  });
  externalSendCheck = null;
  assert.equal(waRes.status, 201, `POST /api/negotiations/:id/whatsapp/send falhou: ${await waRes.clone().text()}`);
  assert.equal(externalSendCallCount, 1);
  assert.equal(broadcastsAtExternalCall, 0, 'nenhum broadcast deve ocorrer antes do envio externo concluir');
  // A única mutação possível antes do envio externo é a criação inicial da thread em resolveTargetThreadForSend
  assert.ok(mutationsAtExternalCall <= 1, `mutações antes da chamada externa devem ser <= 1, obteve ${mutationsAtExternalCall}`);
  const waStats = getAuditPoolHookStats();
  assert.equal(waStats.implicitTxWrapped, 0);
  assert.ok(waStats.trackedMutations >= 3, `esperado >= 3 mutações rastreadas no envio WhatsApp, obteve ${waStats.trackedMutations}`);
  assert.ok(broadcastEvents.some((e) => e.event === 'whatsapp:message'));
  assert.ok(broadcastEvents.some((e) => e.event === 'negotiations_updated'));

  // 7) DELETE /api/negotiations/:id + PATCH /api/negotiations/:id/restore
  resetAuditPoolHookStats();
  const delRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(delRes.status, 200);
  assert.equal(getAuditPoolHookStats().implicitTxWrapped, 0);

  resetAuditPoolHookStats();
  const restoreRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}/restore`, {
    method: 'PATCH',
    headers: authHeaders(),
  });
  assert.equal(restoreRes.status, 200);
  assert.equal(getAuditPoolHookStats().implicitTxWrapped, 0);

  // Conferir audit_logs automáticos e manuais com userId, userName, unitId e route corretos
  const negAudits = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.unitId, unitId), eq(auditLogs.userId, userId)));

  const hasAuto = (table: string, entityId: number, op: string, routeSubstring: string) =>
    negAudits.some(
      (l) =>
        l.action === `AUTO_${op}` &&
        l.entityType === table &&
        l.entityId === String(entityId) &&
        l.userName === USER_NAME &&
        String((l.details as Record<string, unknown>)?.route || '').includes(routeSubstring)
    );
  const hasManual = (action: string, entityId: number) =>
    negAudits.some((l) => l.action === action && l.entityId === String(entityId) && l.userName === USER_NAME);

  assert.ok(hasAuto('negotiations', createdNeg.id, 'INSERT', '/api/negotiations'), 'AUTO_INSERT de negociação ausente');
  assert.ok(hasAuto('negotiations', createdNeg.id, 'UPDATE', `/api/negotiations/${createdNeg.id}`), 'AUTO_UPDATE de negociação ausente');
  assert.ok(hasManual('NEGOTIATION_CREATED', createdNeg.id), 'NEGOTIATION_CREATED ausente');
  assert.ok(hasManual('NEGOTIATION_UPDATED', createdNeg.id), 'NEGOTIATION_UPDATED ausente');
  assert.ok(hasManual('NEGOTIATION_CONTACT_ADDED', createdNeg.id), 'NEGOTIATION_CONTACT_ADDED ausente');
  assert.ok(hasManual('NEGOTIATION_PROPOSAL_ADDED', createdNeg.id), 'NEGOTIATION_PROPOSAL_ADDED ausente');
  assert.ok(hasManual('NEGOTIATION_PROPOSAL_ACCEPTED', createdNeg.id), 'NEGOTIATION_PROPOSAL_ACCEPTED ausente');
  assert.ok(hasManual('NEGOTIATION_WHATSAPP_SENT', createdNeg.id), 'NEGOTIATION_WHATSAPP_SENT ausente');
  assert.ok(hasManual('NEGOTIATION_ARCHIVED', createdNeg.id), 'NEGOTIATION_ARCHIVED ausente');
  assert.ok(hasManual('NEGOTIATION_RESTORED', createdNeg.id), 'NEGOTIATION_RESTORED ausente');
  assert.ok(hasManual('BANK_CONTACT_CREATED_IN_NEGOTIATION', createdBankContact.id), 'BANK_CONTACT_CREATED_IN_NEGOTIATION ausente');

  const negNotifs = await db
    .select()
    .from(internalMessages)
    .where(and(eq(internalMessages.targetUnitId, unitId), eq(internalMessages.relatedEntityId, String(createdNeg.id))));
  assert.ok(negNotifs.some((n) => n.targetSector === 'negociacoes'), 'notificação IVI de abertura de negociação ausente');
  assert.ok(negNotifs.some((n) => n.targetSector === 'financeiro'), 'notificação IVI de acordo fechado ausente');
});

test('admissões (server.ts): criação, atualização, transição por impressão, resposta à crítica e vínculo de documento executam em transação única preservando audit_logs e IVI', async () => {
  // 0) Validação pré-transação: criar ficha com status=aprovada para cliente novo não pode criar cliente órfão
  const orphanCpf = `ORPHAN-${TAG}`;
  const badRes = await fetch(`${admBaseUrl}/api/admissions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      unitId,
      bankName: seedBankName,
      series: 'ADM',
      clientFullName: `Cliente Órfão ${TAG}`,
      clientCpf: orphanCpf,
      status: 'aprovada',
    }),
  });
  assert.equal(badRes.status, 400);
  const orphanCheck = await db.select().from(clients).where(eq(clients.cpfCnpj, orphanCpf));
  assert.equal(orphanCheck.length, 0, 'validação de status=aprovada não deve criar cliente órfão');

  // 1) POST /api/admissions (novo titular + novo responsável pelo bem + status aguardando_auditoria)
  const createAdmRes = await fetch(`${admBaseUrl}/api/admissions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      unitId,
      bankName: seedBankName,
      series: 'ADM',
      clientFullName: `Titular Adm ${TAG}`,
      clientCpf: `TIT-${TAG}`,
      clientPhone: '11966665555',
      assetOwnerFullName: `Resp Bem ${TAG}`,
      assetOwnerCpf: `RESP-${TAG}`,
      status: 'aguardando_auditoria',
      serviceFeeCents: 250000,
    }),
  });
  assert.equal(createAdmRes.status, 200, `POST /api/admissions falhou: ${await createAdmRes.clone().text()}`);
  const createdAdmJson = (await createAdmRes.json()) as {
    admission: { id: number; protocolCode: string; clientId: number; assetOwnerId: number | null };
    titular: { id: number };
  };
  assert.ok(createdAdmJson.admission.id > 0);
  assert.ok(createdAdmJson.admission.assetOwnerId && createdAdmJson.admission.assetOwnerId !== createdAdmJson.titular.id);

  // 2) POST /api/admissions (pendente) + PATCH printAutoTransition -> negociacao
  const createPendRes = await fetch(`${admBaseUrl}/api/admissions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      unitId,
      bankName: seedBankName,
      series: 'ADM',
      clientId: seedClientId,
      status: 'pendente',
    }),
  });
  assert.equal(createPendRes.status, 200);
  const pendAdm = ((await createPendRes.json()) as { admission: { id: number } }).admission;

  const printTransRes = await fetch(`${admBaseUrl}/api/admissions/${pendAdm.id}`, {
    method: 'PATCH',
    headers: authHeaders(),
    body: JSON.stringify({ printAutoTransition: true }),
  });
  assert.equal(printTransRes.status, 200);
  const printTransJson = (await printTransRes.json()) as { admission: { status: string } };
  assert.equal(printTransJson.admission.status, 'negociacao');

  // 3) PATCH /api/admissions/:id (edição normal mudando para aguardando_auditoria)
  const patchAdmRes = await fetch(`${admBaseUrl}/api/admissions/${pendAdm.id}`, {
    method: 'PATCH',
    headers: authHeaders(),
    body: JSON.stringify({
      notes: `Editada via modal ${TAG}`,
      status: 'aguardando_auditoria',
    }),
  });
  assert.equal(patchAdmRes.status, 200, `PATCH /api/admissions/:id falhou: ${await patchAdmRes.clone().text()}`);

  // 4) POST /api/admissions/:id/respond-critique (com resubmitToAudit=true)
  const critiqueRes = await fetch(`${admBaseUrl}/api/admissions/${createdAdmJson.admission.id}/respond-critique`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      responseText: `Documento corrigido pelo comercial ${TAG}`,
      resubmitToAudit: true,
    }),
  });
  assert.equal(critiqueRes.status, 200, `POST /api/admissions/:id/respond-critique falhou: ${await critiqueRes.clone().text()}`);

  // 5) POST /api/admissions/:id/link-document (cópia de documento já vinculado a outra admissão)
  const [srcDoc] = await db
    .insert(documentObjects)
    .values({
      clientId: seedClientId,
      admissionId: pendAdm.id,
      folderPath: `bucketdainvicta/U${unitId}/C${seedClientId}/ADM-${pendAdm.id}`,
      fileName: `doc-origem-${TAG}.pdf`,
      docCategory: 'contrato',
      mimeType: 'application/pdf',
      sizeBytes: 128,
      sha256Hash: crypto.createHash('sha256').update(`doc-${TAG}`).digest('hex'),
      storageUri: `local-test://doc-${TAG}.pdf`,
      uploadedBy: USER_NAME,
      unitId,
    })
    .returning();

  const linkRes = await fetch(`${admBaseUrl}/api/admissions/${createdAdmJson.admission.id}/link-document`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ documentId: srcDoc.id }),
  });
  assert.equal(linkRes.status, 200, `POST /api/admissions/:id/link-document falhou: ${await linkRes.clone().text()}`);
  const linkJson = (await linkRes.json()) as { document: { id: number }; linked: boolean };
  assert.equal(linkJson.linked, true);

  // Conferir audit_logs (automáticos e manuais) e notificações IVI no banco
  const admAudits = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.unitId, unitId), eq(auditLogs.userId, userId)));

  const hasAuto = (table: string, entityId: number, op: string, routeSubstring: string) =>
    admAudits.some(
      (l) =>
        l.action === `AUTO_${op}` &&
        l.entityType === table &&
        l.entityId === String(entityId) &&
        l.userName === USER_NAME &&
        String((l.details as Record<string, unknown>)?.route || '').includes(routeSubstring)
    );
  const hasManual = (action: string, entityId: number) =>
    admAudits.some((l) => l.action === action && l.entityId === String(entityId) && l.userName === USER_NAME);

  assert.ok(hasAuto('admissions', createdAdmJson.admission.id, 'INSERT', '/api/admissions'), 'AUTO_INSERT de admissão ausente');
  assert.ok(hasAuto('admissions', pendAdm.id, 'UPDATE', `/api/admissions/${pendAdm.id}`), 'AUTO_UPDATE de admissão ausente');
  assert.ok(
    hasAuto('admissions', createdAdmJson.admission.id, 'UPDATE', `/api/admissions/${createdAdmJson.admission.id}/respond-critique`),
    'AUTO_UPDATE de respond-critique ausente'
  );
  assert.ok(
    hasAuto('document_objects', linkJson.document.id, 'INSERT', `/api/admissions/${createdAdmJson.admission.id}/link-document`),
    'AUTO_INSERT de link-document ausente'
  );

  assert.ok(hasManual('CREATE_ADMISSION', createdAdmJson.admission.id), 'CREATE_ADMISSION ausente');
  assert.ok(hasManual('ADMISSION_PRINT_STATUS_NEGOCIACAO', pendAdm.id), 'ADMISSION_PRINT_STATUS_NEGOCIACAO ausente');
  assert.ok(hasManual('UPDATE_ADMISSION', pendAdm.id), 'UPDATE_ADMISSION ausente');
  assert.ok(hasManual('ADMISSION_CRITIQUE_RESPONDED', createdAdmJson.admission.id), 'ADMISSION_CRITIQUE_RESPONDED ausente');
  assert.ok(hasManual('DOCUMENT_LINKED_TO_ADMISSION', linkJson.document.id), 'DOCUMENT_LINKED_TO_ADMISSION ausente');

  const admNotifs = await db
    .select()
    .from(internalMessages)
    .where(and(eq(internalMessages.targetUnitId, unitId), eq(internalMessages.relatedEntityType, 'admission')));
  assert.ok(
    admNotifs.some((n) => n.relatedEntityId === String(createdAdmJson.admission.id) && n.targetSector === 'auditoria'),
    'notificação IVI de admissão para auditoria ausente'
  );
  assert.ok(
    admNotifs.some((n) => n.relatedEntityId === String(pendAdm.id) && n.targetSector === 'negociacoes'),
    'notificação IVI de transição por impressão para negociações ausente'
  );
  assert.ok(
    admNotifs.some((n) => n.relatedEntityId === String(pendAdm.id) && n.targetSector === 'auditoria'),
    'notificação IVI de atualização de admissão para auditoria ausente'
  );
});

test('negociações WhatsApp: send-file e send-hsm executam chamadas externas fora da transação e gravam em transação única', async () => {
  // Cria negociação dedicada para os testes de anexo e HSM
  const createRes = await fetch(`${negBaseUrl}/api/negotiations`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      clientId: seedClientId,
      bankId: seedBankId,
      bankName: seedBankName,
      unitId,
      debtValue: '32000.00',
      targetReductionPct: 50,
      notes: `Negociação Mídia/HSM ${TAG}`,
    }),
  });
  assert.equal(createRes.status, 201);
  const createdNeg = (await createRes.json()) as { id: number };

  // 1) POST /api/negotiations/:id/whatsapp/send-file
  broadcastEvents = [];
  externalMediaCallCount = 0;
  let mediaMutationsAtExternalCall = -1;
  let mediaBroadcastsAtExternalCall = -1;
  externalMediaCheck = () => {
    mediaMutationsAtExternalCall = getAuditPoolHookStats().trackedMutations;
    mediaBroadcastsAtExternalCall = broadcastEvents.length;
  };
  resetAuditPoolHookStats();

  const pdfBytes = Buffer.from(`%PDF-1.4\n% Teste anexo negociação ${TAG}\n%%EOF\n`, 'utf8');
  const form = new FormData();
  form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), `proposta-${TAG}.pdf`);
  form.append('target', 'CLIENTE');
  form.append('provider', 'uazapi');
  form.append('caption', `Proposta em anexo ${TAG}`);

  const sendFileRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}/whatsapp/send-file`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-unit-id': String(unitId),
    },
    body: form,
  });
  externalMediaCheck = null;
  assert.equal(sendFileRes.status, 201, `send-file falhou: ${await sendFileRes.clone().text()}`);
  const sendFileJson = (await sendFileRes.json()) as {
    ok: boolean;
    threadId: number;
    message: { id: number; mediaSha256: string };
  };
  assert.equal(sendFileJson.ok, true);
  assert.equal(externalMediaCallCount, 1, 'provedor externo de mídia deve ser acionado exatamente 1 vez');
  assert.equal(mediaBroadcastsAtExternalCall, 0, 'nenhum broadcast deve ocorrer antes da conclusão do envio externo');
  assert.ok(
    mediaMutationsAtExternalCall <= 1,
    `antes da chamada externa de mídia só pode existir criação inicial da thread (<= 1), obteve ${mediaMutationsAtExternalCall}`
  );

  const fileStats = getAuditPoolHookStats();
  assert.equal(fileStats.implicitTxWrapped, 0, 'send-file não deve usar transações implícitas avulsas');
  assert.ok(
    fileStats.trackedMutations >= 5,
    `esperado >= 5 mutações na transação única (document_objects + whatsapp_messages + communication_archives + whatsapp_threads + negotiations), obteve ${fileStats.trackedMutations}`
  );
  assert.ok(broadcastEvents.some((e) => e.event === 'whatsapp:message'));
  assert.ok(broadcastEvents.some((e) => e.event === 'negotiations_updated'));

  // Confirma persistência consistente nas 5 tabelas
  const docs = await db
    .select()
    .from(documentObjects)
    .where(and(eq(documentObjects.unitId, unitId), eq(documentObjects.fileName, `proposta-${TAG}.pdf`)));
  assert.equal(docs.length, 1, 'document_objects deve conter o anexo salvo');
  const msgs = await db.select().from(whatsappMessages).where(eq(whatsappMessages.id, sendFileJson.message.id));
  assert.equal(msgs.length, 1, 'whatsapp_messages deve conter a mensagem de mídia');
  const archives = await db
    .select()
    .from(communicationArchives)
    .where(and(eq(communicationArchives.unitId, unitId), eq(communicationArchives.fileName, `proposta-${TAG}.pdf`)));
  assert.equal(archives.length, 1, 'communication_archives deve conter o arquivo arquivado');
  const threadsAfterFile = await db.select().from(whatsappThreads).where(eq(whatsappThreads.id, sendFileJson.threadId));
  assert.equal(threadsAfterFile.length, 1);
  assert.ok((threadsAfterFile[0].lastMessagePreview || '').includes(`Proposta em anexo ${TAG}`));
  const [negAfterFile] = await db.select().from(negotiations).where(eq(negotiations.id, createdNeg.id)).limit(1);
  assert.ok(
    Array.isArray(negAfterFile?.contactsJson) &&
      negAfterFile.contactsJson.some((c) => String(c.description || '').includes(`proposta-${TAG}.pdf`)),
    'negotiations.contactsJson deve registrar o contato do anexo enviado'
  );

  // 2) POST /api/negotiations/:id/whatsapp/send-hsm
  broadcastEvents = [];
  externalHsmCallCount = 0;
  let hsmMutationsAtExternalCall = -1;
  let hsmBroadcastsAtExternalCall = -1;
  externalHsmCheck = () => {
    hsmMutationsAtExternalCall = getAuditPoolHookStats().trackedMutations;
    hsmBroadcastsAtExternalCall = broadcastEvents.length;
  };
  resetAuditPoolHookStats();

  const hsmText = `Aviso oficial de acordo ${TAG}`;
  const sendHsmRes = await fetch(`${negBaseUrl}/api/negotiations/${createdNeg.id}/whatsapp/send-hsm`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      target: 'CLIENTE',
      renderedText: hsmText,
    }),
  });
  externalHsmCheck = null;
  assert.equal(sendHsmRes.status, 201, `send-hsm falhou: ${await sendHsmRes.clone().text()}`);
  const sendHsmJson = (await sendHsmRes.json()) as {
    ok: boolean;
    threadId: number;
    message: { id: number; body: string };
  };
  assert.equal(sendHsmJson.ok, true);
  assert.equal(externalHsmCallCount, 1, 'provedor externo GoTalk HSM deve ser acionado exatamente 1 vez');
  assert.equal(hsmBroadcastsAtExternalCall, 0, 'nenhum broadcast deve ocorrer antes do envio HSM concluir');
  assert.ok(
    hsmMutationsAtExternalCall <= 1,
    `mutações antes da chamada externa HSM devem ser <= 1, obteve ${hsmMutationsAtExternalCall}`
  );

  const hsmStats = getAuditPoolHookStats();
  assert.equal(hsmStats.implicitTxWrapped, 0, 'send-hsm não deve usar transações implícitas avulsas');
  assert.ok(
    hsmStats.trackedMutations >= 2,
    `esperado >= 2 mutações na transação única (whatsapp_messages + whatsapp_threads), obteve ${hsmStats.trackedMutations}`
  );
  assert.ok(broadcastEvents.some((e) => e.event === 'whatsapp:message'));
  assert.ok(broadcastEvents.some((e) => e.event === 'negotiations_updated'));

  const hsmMsgs = await db.select().from(whatsappMessages).where(eq(whatsappMessages.id, sendHsmJson.message.id));
  assert.equal(hsmMsgs.length, 1);
  assert.ok(hsmMsgs[0].body.includes(hsmText));
  const [threadAfterHsm] = await db.select().from(whatsappThreads).where(eq(whatsappThreads.id, sendHsmJson.threadId)).limit(1);
  assert.ok((threadAfterHsm?.lastMessagePreview || '').includes(hsmText));

  // Confirma audit_logs das rotas send-file e send-hsm
  const audits = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.unitId, unitId), eq(auditLogs.userId, userId)));
  assert.ok(
    audits.some(
      (l) =>
        l.entityType === 'document_objects' &&
        l.entityId === String(docs[0].id) &&
        String((l.details as Record<string, unknown>)?.route || '').includes('/whatsapp/send-file')
    ),
    'audit_logs deve registrar document_objects da rota send-file'
  );
  assert.ok(
    audits.some(
      (l) =>
        l.entityType === 'whatsapp_messages' &&
        l.entityId === String(sendHsmJson.message.id) &&
        String((l.details as Record<string, unknown>)?.route || '').includes('/whatsapp/send-hsm')
    ),
    'audit_logs deve registrar whatsapp_messages da rota send-hsm'
  );
});
