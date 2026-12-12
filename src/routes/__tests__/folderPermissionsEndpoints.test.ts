/**
 * Teste de integração ponta a ponta com banco para permissões por pasta.
 * Sobe um servidor Express real com as rotas /api/documents/:id/download, /api/vault/i/:code,
 * /api/unit-files/list, /api/unit-files/tree, /api/unit-files/upload e
 * /api/config/folder-permissions/save, cria uma unidade/grupo/usuário não-admin temporários
 * no banco, salva regras deny em subpastas, insere documentos migrados (unidade, admissão e
 * interligados) e verifica 403 no download, no código integrativo e no upload, além de
 * ausência na listagem e na árvore.
 *
 * Rodar: npm run test:folder-permissions-e2e
 */
import 'dotenv/config';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, pool } from '../../db/index.ts';
import {
  admissions,
  auditLogs,
  clients,
  documentObjects,
  folderPermissionRules,
  units,
  userGroups,
  users,
} from '../../db/schema.ts';
import { signCorporateToken } from '../../middleware/auth.ts';
import { registerDocumentDownloadRoutes } from '../documentDownloadRoutes.ts';
import { registerUnitFilesRoutes } from '../unitFilesRoutes.ts';
import { registerMigrationRoutes } from '../migrationRoutes.ts';
import { registerCadastrosRoutes } from '../cadastrosRoutes.ts';
import { registerFinancialRoutes } from '../financialRoutes.ts';
import { generateIntegrativeCode } from '../../services/integrativeVaultService.ts';
import { folderNodeChain } from '../../services/r2MigrationSecurity.ts';
import { permissionFolderOf } from '../../utils/folderPermissionPath.ts';

const SUFFIX = `${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
const UNIT_CODE = `TFP${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

let server: http.Server;
let baseUrl = '';
let testUnitId = 0;
let testGroupId = 0;
let nonAdminUserId = 0;
let adminUserId = 0;
let nonAdminToken = '';
let adminToken = '';

let deniedDocId = 0;
let deniedDocCode = '';
let downloadDeniedDocId = 0;
let downloadDeniedDocCode = '';
let allowedSiblingDocId = 0;
let allowedSiblingDocCode = '';

async function apiFetch(pathname: string, token: string, init: RequestInit = {}) {
  return fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'x-unit-id': String(testUnitId),
      ...(init.headers || {}),
    },
  });
}

async function insertMigratedUnitDoc(params: {
  unitFolderPath: string;
  fileName: string;
  storageUri: string;
}) {
  const sha256Hash = crypto
    .createHash('sha256')
    .update(`${SUFFIX}:${params.unitFolderPath}/${params.fileName}`)
    .digest('hex');
  const relativeSubpath = `${params.unitFolderPath}/${params.fileName}`;
  const permFolder = permissionFolderOf({
    unitFolderPath: params.unitFolderPath,
    relativeSubpath,
    admissionId: null,
  });
  const computedFolderNodeId = process.env.R2_MIGRATION_MASTER_KEY_V1
    ? (folderNodeChain(testUnitId, permFolder).at(-1)?.id ?? null)
    : null;

  const [inserted] = await db
    .insert(documentObjects)
    .values({
      clientId: null,
      admissionId: null,
      scope: 'unit',
      unitFolderPath: params.unitFolderPath,
      isInterlinked: false,
      folderPath: `bucketdainvicta/U${testUnitId}/UNIT/${params.unitFolderPath}`,
      fileName: params.fileName,
      docCategory: 'arquivo_unidade',
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      sha256Hash,
      storageUri: params.storageUri,
      uploadedBy: 'Migracao Teste',
      unitId: testUnitId,
      relativeSubpath,
      legacySourcePath: `migracao://${relativeSubpath}`,
      folderNodeId: computedFolderNodeId,
      encryptionKeyVersion: params.storageUri.startsWith('r2-enc-v1://') ? 1 : 0,
      versionNumber: 1,
      lastSyncedAt: new Date(),
    })
    .returning();

  const integrativeCode = generateIntegrativeCode({
    unitCode: UNIT_CODE,
    entityType: 'UNID',
    entityId: inserted.id,
    referenceSeed: inserted.sha256Hash,
  });

  await db
    .update(documentObjects)
    .set({ integrativeCode })
    .where(eq(documentObjects.id, inserted.id));

  return { id: inserted.id, integrativeCode };
}

before(async () => {
  const app = express();
  app.use(express.json());
  registerDocumentDownloadRoutes(app);
  registerUnitFilesRoutes(app, {});
  registerMigrationRoutes(app, {
    broadcast: () => {},
  });
  registerCadastrosRoutes(app);
  registerFinancialRoutes(app, {
    broadcast: () => {},
  });

  server = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const [unitRow] = await db
    .insert(units)
    .values({
      code: UNIT_CODE,
      name: `Unidade Teste Permissoes ${SUFFIX}`,
      city: 'São Paulo',
      state: 'SP',
      active: true,
    })
    .returning();
  testUnitId = unitRow.id;

  const [groupRow] = await db
    .insert(userGroups)
    .values({
      name: `Grupo Teste Permissoes ${SUFFIX}`,
      description: 'Grupo temporário para teste e2e de permissões de pasta',
      active: true,
      modulePermissions: { unit_files: true },
      documentPermissions: {
        unitFiles: { view: true, print: true, download: true, edit: false, delete: false },
        clientDocs: { view: true, print: true, download: true, edit: false, delete: false },
      },
    })
    .returning();
  testGroupId = groupRow.id;

  const [nonAdmin] = await db
    .insert(users)
    .values({
      uid: `uid_colab_${SUFFIX}`,
      email: `colab_${SUFFIX}@teste.local`,
      name: 'Colaborador Teste E2E',
      role: 'consultant',
      groupId: testGroupId,
      defaultUnitId: testUnitId,
      allowedUnitIds: [testUnitId],
      active: true,
      suspended: false,
      sessionVersion: 1,
    })
    .returning();
  nonAdminUserId = nonAdmin.id;

  const [admin] = await db
    .insert(users)
    .values({
      uid: `uid_admin_${SUFFIX}`,
      email: `admin_${SUFFIX}@teste.local`,
      name: 'Admin Teste E2E',
      role: 'admin',
      groupId: null,
      defaultUnitId: testUnitId,
      allowedUnitIds: [testUnitId],
      active: true,
      suspended: false,
      sessionVersion: 1,
    })
    .returning();
  adminUserId = admin.id;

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

  // Cria regra deny em subpasta usando o próprio endpoint administrativo
  const saveDenyView = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'all',
      folderPrefix: 'ADMINISTRAÇÃO/RH',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'deny',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(saveDenyView.status, 200, 'admin deve conseguir salvar regra deny de visualização');

  const saveDenyDownload = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'all',
      folderPrefix: 'COMERCIAL/Propostas',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'inherit',
      canPrint: 'inherit',
      canDownload: 'deny',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(saveDenyDownload.status, 200, 'admin deve conseguir salvar regra deny de download');

  const denied = await insertMigratedUnitDoc({
    unitFolderPath: 'ADMINISTRAÇÃO/RH/Folha 2024',
    fileName: 'holerite_sigiloso.pdf',
    storageUri: `r2-enc-v1://migration/test/${SUFFIX}/holerite_sigiloso.bin`,
  });
  deniedDocId = denied.id;
  deniedDocCode = denied.integrativeCode;

  const dlDenied = await insertMigratedUnitDoc({
    unitFolderPath: 'COMERCIAL/Propostas',
    fileName: 'proposta_restrita.pdf',
    storageUri: `local-test://test/${SUFFIX}/proposta_restrita.pdf`,
  });
  downloadDeniedDocId = dlDenied.id;
  downloadDeniedDocCode = dlDenied.integrativeCode;

  const sibling = await insertMigratedUnitDoc({
    unitFolderPath: 'ADMINISTRAÇÃO/FINANCEIRO',
    fileName: 'balanco_permitido.pdf',
    storageUri: `local-test://test/${SUFFIX}/balanco_permitido.pdf`,
  });
  allowedSiblingDocId = sibling.id;
  allowedSiblingDocCode = sibling.integrativeCode;
});

after(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });

  if (testUnitId) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
      await tx.delete(auditLogs).where(eq(auditLogs.unitId, testUnitId));
      await tx.delete(documentObjects).where(eq(documentObjects.unitId, testUnitId));
      await tx.delete(admissions).where(eq(admissions.unitId, testUnitId));
      await tx.delete(clients).where(eq(clients.unitId, testUnitId));
      await tx.delete(folderPermissionRules).where(eq(folderPermissionRules.unitId, testUnitId));
      const userIds = [nonAdminUserId, adminUserId].filter(Boolean);
      if (userIds.length > 0) {
        await tx.delete(users).where(inArray(users.id, userIds));
      }
      if (testGroupId) {
        await tx.delete(userGroups).where(eq(userGroups.id, testGroupId));
      }
      await tx.delete(units).where(eq(units.id, testUnitId));
    });
  }

  await pool.end().catch(() => {});
});

test('GET /api/documents/:id/download retorna 403 em pasta negada, registra auditoria e libera pasta irmã', async () => {
  const resDownload = await apiFetch(`/api/documents/${deniedDocId}/download`, nonAdminToken);
  assert.equal(resDownload.status, 403);

  const resPreview = await apiFetch(`/api/documents/${deniedDocId}/download?preview=1`, nonAdminToken);
  assert.equal(resPreview.status, 403);

  const resPrint = await apiFetch(`/api/documents/${deniedDocId}/download?mode=print`, nonAdminToken);
  assert.equal(resPrint.status, 403);

  const deniedLogs = await db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.unitId, testUnitId),
        eq(auditLogs.userId, nonAdminUserId),
        eq(auditLogs.action, 'DOCUMENT_ACCESS_DENIED'),
        eq(auditLogs.entityId, String(deniedDocId))
      )
    );
  assert.ok(deniedLogs.length >= 1, 'tentativa negada deve ser registrada na auditoria');

  // Controle positivo: documento em subpasta irmã permitida pode ser baixado pelo mesmo usuário
  const resAllowed = await apiFetch(`/api/documents/${allowedSiblingDocId}/download`, nonAdminToken);
  assert.equal(resAllowed.status, 200);
});

test('GET /api/vault/i/:code retorna 403 em pasta negada e libera metadados da pasta irmã', async () => {
  const resDownload = await apiFetch(`/api/vault/i/${encodeURIComponent(deniedDocCode)}`, nonAdminToken);
  assert.equal(resDownload.status, 403);

  const resPreview = await apiFetch(`/api/vault/i/${encodeURIComponent(deniedDocCode)}?preview=1`, nonAdminToken);
  assert.equal(resPreview.status, 403);

  const resMeta = await apiFetch(`/api/vault/i/${encodeURIComponent(deniedDocCode)}?meta=1`, nonAdminToken);
  assert.equal(resMeta.status, 403);

  // Controle positivo: documento irmão permitido responde 200 com permissões efetivas
  const resAllowedMeta = await apiFetch(
    `/api/vault/i/${encodeURIComponent(allowedSiblingDocCode)}?meta=1`,
    nonAdminToken
  );
  assert.equal(resAllowedMeta.status, 200);
  const body = (await resAllowedMeta.json()) as {
    permissions: { view: boolean; download: boolean };
    document: { id: number };
  };
  assert.equal(body.document.id, allowedSiblingDocId);
  assert.equal(body.permissions.view, true);
  assert.equal(body.permissions.download, true);
});

test('regra deny somente de download retorna 403 no download, mas mantém visualização em preview e meta', async () => {
  const resDownload = await apiFetch(`/api/documents/${downloadDeniedDocId}/download`, nonAdminToken);
  assert.equal(resDownload.status, 403);

  const resPreview = await apiFetch(`/api/documents/${downloadDeniedDocId}/download?preview=1`, nonAdminToken);
  assert.equal(resPreview.status, 200);
  assert.equal(resPreview.headers.get('x-document-download-allowed'), '0');

  const resVaultDownload = await apiFetch(`/api/vault/i/${encodeURIComponent(downloadDeniedDocCode)}`, nonAdminToken);
  assert.equal(resVaultDownload.status, 403);

  const resVaultMeta = await apiFetch(
    `/api/vault/i/${encodeURIComponent(downloadDeniedDocCode)}?meta=1`,
    nonAdminToken
  );
  assert.equal(resVaultMeta.status, 200);
  const metaBody = (await resVaultMeta.json()) as { permissions: { view: boolean; download: boolean } };
  assert.equal(metaBody.permissions.view, true);
  assert.equal(metaBody.permissions.download, false);
});

test('GET /api/unit-files/list omite documento em subpasta negada e mantém arquivos permitidos', async () => {
  const resAll = await apiFetch(`/api/unit-files/list?unitId=${testUnitId}`, nonAdminToken);
  assert.equal(resAll.status, 200);
  const allBody = (await resAll.json()) as {
    total: number;
    items: Array<{ id: number; fileName: string; effectivePermissions: { view: boolean; download: boolean } }>;
  };
  const listedIds = allBody.items.map((item) => item.id);
  assert.equal(listedIds.includes(deniedDocId), false, 'arquivo em pasta negada não pode aparecer na listagem geral');
  assert.equal(listedIds.includes(allowedSiblingDocId), true, 'arquivo em pasta irmã permitida deve aparecer');
  assert.equal(listedIds.includes(downloadDeniedDocId), true, 'arquivo com view liberado e download negado deve aparecer');
  const dlDeniedItem = allBody.items.find((item) => item.id === downloadDeniedDocId);
  assert.equal(dlDeniedItem?.effectivePermissions.view, true);
  assert.equal(dlDeniedItem?.effectivePermissions.download, false);

  // Filtrando diretamente pela pasta negada (folderPrefix e nodePath) deve retornar vazio
  const resByPrefix = await apiFetch(
    `/api/unit-files/list?unitId=${testUnitId}&folderPrefix=${encodeURIComponent('ADMINISTRAÇÃO/RH')}`,
    nonAdminToken
  );
  assert.equal(resByPrefix.status, 200);
  const prefixBody = (await resByPrefix.json()) as { total: number; items: unknown[] };
  assert.equal(prefixBody.total, 0);
  assert.equal(prefixBody.items.length, 0);

  const deniedNodePath = `U${testUnitId}/UNIDADE/ADMINISTRAÇÃO/RH`;
  const resByNode = await apiFetch(
    `/api/unit-files/list?unitId=${testUnitId}&nodePath=${encodeURIComponent(deniedNodePath)}`,
    nonAdminToken
  );
  assert.equal(resByNode.status, 200);
  const nodeBody = (await resByNode.json()) as { total: number; items: unknown[] };
  assert.equal(nodeBody.total, 0);
  assert.equal(nodeBody.items.length, 0);
});

test('GET /api/unit-files/tree omite subpasta negada e não conta o arquivo negado nos totais', async () => {
  const resTree = await apiFetch(`/api/unit-files/tree?unitId=${testUnitId}`, nonAdminToken);
  assert.equal(resTree.status, 200);
  const treeBody = (await resTree.json()) as {
    totals: { files: number; unitFiles: number };
    folders: Array<{ path: string; directCount: number; recursiveCount: number }>;
  };

  const folderPaths = treeBody.folders.map((f) => f.path);
  const deniedPrefix = `U${testUnitId}/UNIDADE/ADMINISTRAÇÃO/RH`;
  assert.equal(
    folderPaths.some((p) => p === deniedPrefix || p.startsWith(`${deniedPrefix}/`)),
    false,
    'subpasta negada não pode aparecer na árvore'
  );

  // Só os 2 arquivos visíveis (balanco_permitido.pdf e proposta_restrita.pdf) devem ser contados
  assert.equal(treeBody.totals.files, 2);
  assert.equal(treeBody.totals.unitFiles, 2);

  const adminFolder = treeBody.folders.find((f) => f.path === `U${testUnitId}/UNIDADE/ADMINISTRAÇÃO`);
  assert.ok(adminFolder, 'pasta-pai ADMINISTRAÇÃO deve aparecer na árvore');
  assert.equal(adminFolder.recursiveCount, 1, 'pasta-pai deve contar apenas o arquivo permitido em FINANCEIRO');

  const finFolder = treeBody.folders.find((f) => f.path === `U${testUnitId}/UNIDADE/ADMINISTRAÇÃO/FINANCEIRO`);
  assert.ok(finFolder, 'pasta irmã FINANCEIRO deve aparecer na árvore');
  assert.equal(finFolder.directCount, 1);
  assert.equal(finFolder.recursiveCount, 1);
});

test('GET /api/unit-files/tree não cria pastas vazias em Pastas da Unidade para regras scope=all de ADM-{id}', async () => {
  const admRuleRes = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'all',
      folderPrefix: 'ADM-999',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'allow',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(admRuleRes.status, 200);

  const admSubRuleRes = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'all',
      folderPrefix: 'ADM-999/Procurações',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'allow',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(admSubRuleRes.status, 200);

  const unitEmptyRuleRes = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'all',
      folderPrefix: 'COMERCIAL/PastaVaziaRegra',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'allow',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(unitEmptyRuleRes.status, 200);

  for (const token of [adminToken, nonAdminToken]) {
    const resTree = await apiFetch(`/api/unit-files/tree?unitId=${testUnitId}`, token);
    assert.equal(resTree.status, 200);
    const treeBody = (await resTree.json()) as {
      folders: Array<{ path: string; rawFolderPrefix: string; nodeKind: string }>;
    };

    const unitBranchFolders = treeBody.folders.filter((f) => f.path.startsWith(`U${testUnitId}/UNIDADE/`));
    assert.equal(
      unitBranchFolders.some((f) => f.path.includes('ADM-999') || /^ADM-999(\/|$)/i.test(f.rawFolderPrefix)),
      false,
      'regra scope=all para ADM-{id} não pode criar pasta vazia sob Pastas da Unidade'
    );

    const seededUnitFolder = unitBranchFolders.find(
      (f) => f.path === `U${testUnitId}/UNIDADE/COMERCIAL/PastaVaziaRegra`
    );
    assert.ok(seededUnitFolder, 'controle positivo: regra scope=all de pasta departamental deve aparecer em Pastas da Unidade');
    assert.equal(seededUnitFolder.rawFolderPrefix, 'COMERCIAL/PastaVaziaRegra');
  }
});

test('GET /api/vault/i/:code (DOSS) oculta arquivos de subpasta negada da admissão e alinha documentsCount', async () => {
  const [clientRow] = await db
    .insert(clients)
    .values({
      fullName: `Cliente Dossie Teste ${SUFFIX}`,
      cpfCnpj: `999${SUFFIX.replace(/[^0-9]/g, '').slice(0, 8).padEnd(8, '0')}`,
      unitId: testUnitId,
    })
    .returning();

  const [admRow] = await db
    .insert(admissions)
    .values({
      protocolCode: `PROT-DOSS-${SUFFIX}`,
      clientId: clientRow.id,
      unitId: testUnitId,
      bankName: 'Banco Teste',
      contractNumber: `CTR-${SUFFIX}`,
    })
    .returning();

  const dossierCode = generateIntegrativeCode({
    unitCode: UNIT_CODE,
    entityType: 'DOSS',
    entityId: admRow.id,
    referenceSeed: admRow.contractNumber || admRow.protocolCode,
  });

  await db
    .update(admissions)
    .set({ integrativeCode: dossierCode })
    .where(eq(admissions.id, admRow.id));

  const insertAdmDoc = async (relativeSubpath: string, fileName: string) => {
    const sha256Hash = crypto
      .createHash('sha256')
      .update(`${SUFFIX}:adm:${admRow.id}:${relativeSubpath}`)
      .digest('hex');
    const [inserted] = await db
      .insert(documentObjects)
      .values({
        clientId: clientRow.id,
        admissionId: admRow.id,
        scope: 'client',
        unitFolderPath: '',
        isInterlinked: false,
        folderPath: `bucketdainvicta/U${testUnitId}/ADM-${admRow.id}`,
        fileName,
        docCategory: 'contrato',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256Hash,
        storageUri: `local-test://test/${SUFFIX}/${fileName}`,
        uploadedBy: 'Teste E2E',
        unitId: testUnitId,
        relativeSubpath,
        versionNumber: 1,
      })
      .returning();

    const docCode = generateIntegrativeCode({
      unitCode: UNIT_CODE,
      entityType: 'DOC',
      entityId: inserted.id,
      referenceSeed: inserted.sha256Hash,
    });
    await db
      .update(documentObjects)
      .set({ integrativeCode: docCode })
      .where(eq(documentObjects.id, inserted.id));
    return { id: inserted.id, fileName, integrativeCode: docCode };
  };

  const deniedAdmDoc = await insertAdmDoc('Sigiloso/contrato_sigiloso.pdf', 'contrato_sigiloso.pdf');
  const allowedAdmDoc = await insertAdmDoc('Publico/comprovante_publico.pdf', 'comprovante_publico.pdf');

  const saveDenyAdmSubfolder = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'client',
      folderPrefix: `ADM-${admRow.id}/Sigiloso`,
      targetType: 'group',
      targetId: testGroupId,
      canView: 'deny',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(saveDenyAdmSubfolder.status, 200, 'admin deve conseguir salvar regra deny em subpasta de admissão');

  // Usuário não-admin não pode ver o arquivo da subpasta negada no JSON do dossiê DOSS
  const resNonAdmin = await apiFetch(`/api/vault/i/${encodeURIComponent(dossierCode)}`, nonAdminToken);
  assert.equal(resNonAdmin.status, 200);
  const nonAdminBody = (await resNonAdmin.json()) as {
    type: string;
    documentsCount: number;
    documents: Array<{ id: number; fileName: string; integrativeCode: string | null }>;
  };
  assert.equal(nonAdminBody.type, 'DOSS');
  assert.equal(nonAdminBody.documentsCount, 1, 'documentsCount deve refletir apenas os documentos visíveis');
  assert.equal(nonAdminBody.documents.length, 1);
  assert.equal(
    nonAdminBody.documents.some(
      (d) =>
        d.id === deniedAdmDoc.id ||
        d.fileName === deniedAdmDoc.fileName ||
        d.integrativeCode === deniedAdmDoc.integrativeCode
    ),
    false,
    'arquivo em subpasta negada da admissão não pode aparecer na resposta DOSS'
  );
  assert.equal(nonAdminBody.documents[0].id, allowedAdmDoc.id);
  assert.equal(nonAdminBody.documents[0].integrativeCode, allowedAdmDoc.integrativeCode);

  // Controle positivo: admin continua vendo ambos os arquivos no dossiê DOSS
  const resAdmin = await apiFetch(`/api/vault/i/${encodeURIComponent(dossierCode)}`, adminToken);
  assert.equal(resAdmin.status, 200);
  const adminBody = (await resAdmin.json()) as {
    type: string;
    documentsCount: number;
    documents: Array<{ id: number }>;
  };
  assert.equal(adminBody.type, 'DOSS');
  assert.equal(adminBody.documentsCount, 2);
  assert.equal(adminBody.documents.length, 2);
});

async function createTestClientAndAdmission(tag: string) {
  const numericSuffix = `${Date.now()}${crypto.randomBytes(2).readUInt16BE(0)}`.slice(-8);
  const [clientRow] = await db
    .insert(clients)
    .values({
      fullName: `Cliente ${tag} ${SUFFIX}`,
      cpfCnpj: `888${numericSuffix}`,
      unitId: testUnitId,
    })
    .returning();

  const [admRow] = await db
    .insert(admissions)
    .values({
      protocolCode: `PROT-${tag}-${SUFFIX}`,
      clientId: clientRow.id,
      unitId: testUnitId,
      bankName: 'Banco Teste',
      contractNumber: `CTR-${tag}-${SUFFIX}`,
    })
    .returning();

  return { clientRow, admRow };
}

async function insertMigratedClientDoc(params: {
  clientId: number;
  admissionId: number;
  unitFolderPath: string;
  relativeSubpath: string;
  fileName: string;
  isInterlinked: boolean;
  storageUri: string;
}) {
  const sha256Hash = crypto
    .createHash('sha256')
    .update(`${SUFFIX}:${params.admissionId}:${params.unitFolderPath}:${params.relativeSubpath}:${params.fileName}`)
    .digest('hex');
  const permFolder = permissionFolderOf({
    unitFolderPath: params.unitFolderPath,
    relativeSubpath: params.relativeSubpath,
    admissionId: params.admissionId,
  });
  const computedFolderNodeId = process.env.R2_MIGRATION_MASTER_KEY_V1
    ? (folderNodeChain(testUnitId, permFolder).at(-1)?.id ?? null)
    : null;

  const [inserted] = await db
    .insert(documentObjects)
    .values({
      clientId: params.clientId,
      admissionId: params.admissionId,
      scope: 'client',
      unitFolderPath: params.unitFolderPath,
      isInterlinked: params.isInterlinked,
      folderPath: params.isInterlinked
        ? `bucketdainvicta/U${testUnitId}/UNIT/${params.unitFolderPath}`
        : `bucketdainvicta/U${testUnitId}/ADM-${params.admissionId}`,
      fileName: params.fileName,
      docCategory: 'contrato',
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      sha256Hash,
      storageUri: params.storageUri,
      uploadedBy: 'Migracao Teste',
      unitId: testUnitId,
      relativeSubpath: params.relativeSubpath,
      legacySourcePath: `migracao://${permFolder}/${params.fileName}`,
      folderNodeId: computedFolderNodeId,
      encryptionKeyVersion: params.storageUri.startsWith('r2-enc-v1://') ? 1 : 0,
      versionNumber: 1,
      lastSyncedAt: new Date(),
    })
    .returning();

  const integrativeCode = generateIntegrativeCode({
    unitCode: UNIT_CODE,
    entityType: 'DOC',
    entityId: inserted.id,
    referenceSeed: inserted.sha256Hash,
  });

  await db
    .update(documentObjects)
    .set({ integrativeCode })
    .where(eq(documentObjects.id, inserted.id));

  return { id: inserted.id, integrativeCode, fileName: inserted.fileName };
}

async function uploadUnitFile(params: {
  token: string;
  unitFolderPath: string;
  fileName: string;
  mimeType?: string;
  content?: string;
}) {
  const form = new FormData();
  form.append('unitId', String(testUnitId));
  form.append('unitFolderPath', params.unitFolderPath);
  const blob = new Blob([params.content ?? '%PDF-1.4 teste'], {
    type: params.mimeType ?? 'application/pdf',
  });
  form.append('file', blob, params.fileName);

  return apiFetch('/api/unit-files/upload', params.token, {
    method: 'POST',
    body: form,
  });
}

test('GET /api/documents/:id/download e /api/vault/i/:code retornam 403 para arquivos migrados de admissão em subpasta negada', async () => {
  const { clientRow, admRow } = await createTestClientAndAdmission('ADM');

  const saveDenyAdmView = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'client',
      folderPrefix: `ADM-${admRow.id}/Juridico`,
      targetType: 'group',
      targetId: testGroupId,
      canView: 'deny',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(saveDenyAdmView.status, 200);

  const saveDenyAdmDownload = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'client',
      folderPrefix: `ADM-${admRow.id}/SomenteLeitura`,
      targetType: 'group',
      targetId: testGroupId,
      canView: 'inherit',
      canPrint: 'inherit',
      canDownload: 'deny',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(saveDenyAdmDownload.status, 200);

  const deniedAdmDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: '',
    relativeSubpath: 'Juridico/Contratos/peca_sigilosa.pdf',
    fileName: 'peca_sigilosa.pdf',
    isInterlinked: false,
    storageUri: `r2-enc-v1://migration/test/${SUFFIX}/peca_sigilosa.bin`,
  });

  const dlDeniedAdmDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: '',
    relativeSubpath: 'SomenteLeitura/laudo_restrito.pdf',
    fileName: 'laudo_restrito.pdf',
    isInterlinked: false,
    storageUri: `local-test://test/${SUFFIX}/laudo_restrito.pdf`,
  });

  const allowedAdmDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: '',
    relativeSubpath: 'Publico/rg_permitido.pdf',
    fileName: 'rg_permitido.pdf',
    isInterlinked: false,
    storageUri: `local-test://test/${SUFFIX}/rg_permitido.pdf`,
  });

  // Subpasta negada (view=deny): 403 em /api/documents/:id/download (download, preview e print)
  assert.equal((await apiFetch(`/api/documents/${deniedAdmDoc.id}/download`, nonAdminToken)).status, 403);
  assert.equal((await apiFetch(`/api/documents/${deniedAdmDoc.id}/download?preview=1`, nonAdminToken)).status, 403);
  assert.equal((await apiFetch(`/api/documents/${deniedAdmDoc.id}/download?mode=print`, nonAdminToken)).status, 403);

  const deniedLogs = await db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.unitId, testUnitId),
        eq(auditLogs.userId, nonAdminUserId),
        eq(auditLogs.action, 'DOCUMENT_ACCESS_DENIED'),
        eq(auditLogs.entityId, String(deniedAdmDoc.id))
      )
    );
  assert.ok(deniedLogs.length >= 1, 'tentativa negada em documento de admissão deve ser auditada');

  // Subpasta negada (view=deny): 403 em /api/vault/i/:code (download, preview e meta)
  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedAdmDoc.integrativeCode)}`, nonAdminToken)).status,
    403
  );
  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedAdmDoc.integrativeCode)}?preview=1`, nonAdminToken)).status,
    403
  );
  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedAdmDoc.integrativeCode)}?meta=1`, nonAdminToken)).status,
    403
  );

  // Subpasta com download=deny: bloqueia download nos dois endpoints mas mantém preview e meta
  assert.equal((await apiFetch(`/api/documents/${dlDeniedAdmDoc.id}/download`, nonAdminToken)).status, 403);
  const resDlDeniedPreview = await apiFetch(`/api/documents/${dlDeniedAdmDoc.id}/download?preview=1`, nonAdminToken);
  assert.equal(resDlDeniedPreview.status, 200);
  assert.equal(resDlDeniedPreview.headers.get('x-document-download-allowed'), '0');

  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(dlDeniedAdmDoc.integrativeCode)}`, nonAdminToken)).status,
    403
  );
  const resDlDeniedMeta = await apiFetch(
    `/api/vault/i/${encodeURIComponent(dlDeniedAdmDoc.integrativeCode)}?meta=1`,
    nonAdminToken
  );
  assert.equal(resDlDeniedMeta.status, 200);
  const dlDeniedMetaBody = (await resDlDeniedMeta.json()) as { permissions: { view: boolean; download: boolean } };
  assert.equal(dlDeniedMetaBody.permissions.view, true);
  assert.equal(dlDeniedMetaBody.permissions.download, false);

  // Controle positivo: subpasta irmã permitida e acesso administrativo continuam funcionando
  assert.equal((await apiFetch(`/api/documents/${allowedAdmDoc.id}/download`, nonAdminToken)).status, 200);
  const resAllowedMeta = await apiFetch(
    `/api/vault/i/${encodeURIComponent(allowedAdmDoc.integrativeCode)}?meta=1`,
    nonAdminToken
  );
  assert.equal(resAllowedMeta.status, 200);
  const allowedMetaBody = (await resAllowedMeta.json()) as {
    document: { id: number };
    permissions: { view: boolean; download: boolean };
  };
  assert.equal(allowedMetaBody.document.id, allowedAdmDoc.id);
  assert.equal(allowedMetaBody.permissions.view, true);
  assert.equal(allowedMetaBody.permissions.download, true);

  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedAdmDoc.integrativeCode)}?meta=1`, adminToken)).status,
    200
  );
});

test('GET /api/documents/:id/download e /api/vault/i/:code retornam 403 para documentos migrados interligados em subpasta negada', async () => {
  const { clientRow, admRow } = await createTestClientAndAdmission('INTER');

  const saveUnitOnlyDeny = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'unit',
      folderPrefix: 'COMERCIAL/RestritoUnidade',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'deny',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(saveUnitOnlyDeny.status, 200);

  // Subpasta sob ADMINISTRAÇÃO/RH (regra scope=all canView=deny)
  const deniedInterlinkedDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: 'ADMINISTRAÇÃO/RH/Interligados',
    relativeSubpath: 'ADMINISTRAÇÃO/RH/Interligados/acordo_sigiloso.pdf',
    fileName: 'acordo_sigiloso.pdf',
    isInterlinked: true,
    storageUri: `r2-enc-v1://migration/test/${SUFFIX}/acordo_sigiloso.bin`,
  });

  // Subpasta negada apenas em scope=unit: bloqueada no contexto unit_browser
  const unitScopedDenyInterlinkedDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: 'COMERCIAL/RestritoUnidade/Interligados',
    relativeSubpath: 'COMERCIAL/RestritoUnidade/Interligados/contrato_interligado.pdf',
    fileName: 'contrato_interligado.pdf',
    isInterlinked: true,
    storageUri: `r2-enc-v1://migration/test/${SUFFIX}/contrato_interligado.bin`,
  });

  // Subpasta irmã permitida (controle positivo)
  const allowedInterlinkedDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: 'ADMINISTRAÇÃO/FINANCEIRO/Interligados',
    relativeSubpath: 'ADMINISTRAÇÃO/FINANCEIRO/Interligados/comprovante_interligado.pdf',
    fileName: 'comprovante_interligado.pdf',
    isInterlinked: true,
    storageUri: `local-test://test/${SUFFIX}/comprovante_interligado.pdf`,
  });

  // Bloqueio 403 em /api/documents/:id/download (direto, preview, print e unit_browser)
  assert.equal((await apiFetch(`/api/documents/${deniedInterlinkedDoc.id}/download`, nonAdminToken)).status, 403);
  assert.equal(
    (await apiFetch(`/api/documents/${deniedInterlinkedDoc.id}/download?preview=1`, nonAdminToken)).status,
    403
  );
  assert.equal(
    (await apiFetch(`/api/documents/${deniedInterlinkedDoc.id}/download?mode=print`, nonAdminToken)).status,
    403
  );
  assert.equal(
    (await apiFetch(`/api/documents/${deniedInterlinkedDoc.id}/download?context=unit_browser`, nonAdminToken)).status,
    403
  );

  const deniedLogs = await db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.unitId, testUnitId),
        eq(auditLogs.userId, nonAdminUserId),
        eq(auditLogs.action, 'DOCUMENT_ACCESS_DENIED'),
        eq(auditLogs.entityId, String(deniedInterlinkedDoc.id))
      )
    );
  assert.ok(deniedLogs.length >= 1, 'tentativa negada em documento interligado deve ser auditada');

  // Bloqueio 403 em /api/vault/i/:code (download, preview e meta)
  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedInterlinkedDoc.integrativeCode)}`, nonAdminToken)).status,
    403
  );
  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedInterlinkedDoc.integrativeCode)}?preview=1`, nonAdminToken))
      .status,
    403
  );
  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedInterlinkedDoc.integrativeCode)}?meta=1`, nonAdminToken))
      .status,
    403
  );

  // Interseção unit_browser quando a subpasta tem deny apenas em scope=unit
  assert.equal(
    (
      await apiFetch(
        `/api/documents/${unitScopedDenyInterlinkedDoc.id}/download?context=unit_browser`,
        nonAdminToken
      )
    ).status,
    403
  );

  // Controle positivo: documento interligado em subpasta permitida responde 200 nos dois endpoints
  assert.equal((await apiFetch(`/api/documents/${allowedInterlinkedDoc.id}/download`, nonAdminToken)).status, 200);
  const resAllowedMeta = await apiFetch(
    `/api/vault/i/${encodeURIComponent(allowedInterlinkedDoc.integrativeCode)}?meta=1`,
    nonAdminToken
  );
  assert.equal(resAllowedMeta.status, 200);
  const allowedMetaBody = (await resAllowedMeta.json()) as {
    document: { id: number; isInterlinked: boolean };
    permissions: { view: boolean; download: boolean };
  };
  assert.equal(allowedMetaBody.document.id, allowedInterlinkedDoc.id);
  assert.equal(allowedMetaBody.document.isInterlinked, true);
  assert.equal(allowedMetaBody.permissions.view, true);
  assert.equal(allowedMetaBody.permissions.download, true);

  // Admin continua podendo consultar metadados do documento interligado
  assert.equal(
    (await apiFetch(`/api/vault/i/${encodeURIComponent(deniedInterlinkedDoc.integrativeCode)}?meta=1`, adminToken))
      .status,
    200
  );
});

test('POST /api/unit-files/upload retorna 403 quando a pasta nega edição e não grava arquivo no banco', async () => {
  // Libera edição na pasta-pai e nega explicitamente em uma subpasta filha
  const allowParentEdit = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'unit',
      folderPrefix: 'COMERCIAL/UploadLiberado',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'allow',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'allow',
      canDelete: 'inherit',
    }),
  });
  assert.equal(allowParentEdit.status, 200);

  const denyChildEdit = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'unit',
      folderPrefix: 'COMERCIAL/UploadLiberado/SomenteLeitura',
      targetType: 'group',
      targetId: testGroupId,
      canView: 'inherit',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'deny',
      canDelete: 'inherit',
    }),
  });
  assert.equal(denyChildEdit.status, 200);

  // 1. Pasta sem permissão de edição no grupo (view=true, edit=false)
  const fileBaseline = `bloqueado_baseline_${SUFFIX}.pdf`;
  const resBaseline = await uploadUnitFile({
    token: nonAdminToken,
    unitFolderPath: 'ADMINISTRAÇÃO/FINANCEIRO',
    fileName: fileBaseline,
  });
  assert.equal(resBaseline.status, 403);

  // 2. Subpasta com canEdit=deny sobrescrevendo canEdit=allow da pasta-pai
  const fileChildDeny = `bloqueado_subpasta_${SUFFIX}.pdf`;
  const resChildDeny = await uploadUnitFile({
    token: nonAdminToken,
    unitFolderPath: 'COMERCIAL/UploadLiberado/SomenteLeitura/2026',
    fileName: fileChildDeny,
  });
  assert.equal(resChildDeny.status, 403);

  // 3. Pasta com canView=deny
  const fileViewDeny = `bloqueado_view_${SUFFIX}.pdf`;
  const resViewDeny = await uploadUnitFile({
    token: nonAdminToken,
    unitFolderPath: 'ADMINISTRAÇÃO/RH/Folha 2024',
    fileName: fileViewDeny,
  });
  assert.equal(resViewDeny.status, 403);

  // Nenhum dos arquivos bloqueados pode ter sido persistido em document_objects
  const persisted = await db
    .select({ id: documentObjects.id, fileName: documentObjects.fileName })
    .from(documentObjects)
    .where(
      and(
        eq(documentObjects.unitId, testUnitId),
        inArray(documentObjects.fileName, [fileBaseline, fileChildDeny, fileViewDeny])
      )
    );
  assert.equal(persisted.length, 0, 'upload negado com 403 não pode gravar documento no banco');

  // Tentativas negadas devem ser registradas na auditoria com entityType=unit_folder
  const uploadDeniedLogs = await db
    .select({ entityId: auditLogs.entityId })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.unitId, testUnitId),
        eq(auditLogs.userId, nonAdminUserId),
        eq(auditLogs.action, 'DOCUMENT_ACCESS_DENIED'),
        eq(auditLogs.entityType, 'unit_folder')
      )
    );
  const deniedFolders = new Set(uploadDeniedLogs.map((l) => l.entityId));
  assert.equal(deniedFolders.has('ADMINISTRAÇÃO/FINANCEIRO'), true);
  assert.equal(deniedFolders.has('COMERCIAL/UploadLiberado/SomenteLeitura/2026'), true);
  assert.equal(deniedFolders.has('ADMINISTRAÇÃO/RH/Folha 2024'), true);

  // Controle positivo: na pasta onde canEdit=allow, a checagem de permissão libera e chega à validação do arquivo (400),
  // sem gravar objetos no disco ou no R2.
  const resAllowedFolder = await uploadUnitFile({
    token: nonAdminToken,
    unitFolderPath: 'COMERCIAL/UploadLiberado',
    fileName: `controle_permissao_${SUFFIX}.exe`,
    mimeType: 'application/x-msdownload',
    content: 'MZ',
  });
  assert.equal(
    resAllowedFolder.status,
    400,
    'pasta com canEdit=allow deve passar pela checagem de permissão e cair na validação de extensão (400)'
  );
});

test('GET /api/unit-files/list avalia folderPermissions como clientDocs ao filtrar diretamente por folderPrefix ADM-{id} sem nodePath', async () => {
  const { admRow } = await createTestClientAndAdmission('ListAdmPrefix');

  const denyPrefix = `ADM-${admRow.id}/Restrito`;
  const allowPrefix = `ADM-${admRow.id}/Editavel`;

  const saveDeny = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'client',
      folderPrefix: denyPrefix,
      targetType: 'group',
      targetId: testGroupId,
      canView: 'deny',
      canPrint: 'deny',
      canDownload: 'deny',
      canEdit: 'deny',
      canDelete: 'deny',
    }),
  });
  assert.equal(saveDeny.status, 200);

  const saveAllow = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'client',
      folderPrefix: allowPrefix,
      targetType: 'group',
      targetId: testGroupId,
      canView: 'allow',
      canPrint: 'allow',
      canDownload: 'allow',
      canEdit: 'allow',
      canDelete: 'allow',
    }),
  });
  assert.equal(saveAllow.status, 200);

  // Filtro direto por folderPrefix ADM-{id}/Restrito sem nodePath deve aplicar regra scope=client (deny).
  const resDeny = await apiFetch(
    `/api/unit-files/list?unitId=${testUnitId}&folderPrefix=${encodeURIComponent(denyPrefix)}`,
    nonAdminToken
  );
  assert.equal(resDeny.status, 200);
  const bodyDeny = (await resDeny.json()) as {
    folderPermissions: { view: boolean; print: boolean; download: boolean; edit: boolean; delete: boolean };
  };
  assert.equal(bodyDeny.folderPermissions.view, false);
  assert.equal(bodyDeny.folderPermissions.download, false);
  assert.equal(bodyDeny.folderPermissions.edit, false);

  // Filtro direto por folderPrefix ADM-{id}/Editavel sem nodePath deve aplicar regra scope=client (allow em edit/delete).
  const resAllow = await apiFetch(
    `/api/unit-files/list?unitId=${testUnitId}&folderPrefix=${encodeURIComponent(allowPrefix)}`,
    nonAdminToken
  );
  assert.equal(resAllow.status, 200);
  const bodyAllow = (await resAllow.json()) as {
    folderPermissions: { view: boolean; print: boolean; download: boolean; edit: boolean; delete: boolean };
  };
  assert.equal(bodyAllow.folderPermissions.view, true);
  assert.equal(bodyAllow.folderPermissions.download, true);
  assert.equal(bodyAllow.folderPermissions.edit, true);
  assert.equal(bodyAllow.folderPermissions.delete, true);

  // Controle: pasta comum da unidade sem nodePath continua avaliando como unitFiles.
  const resUnit = await apiFetch(
    `/api/unit-files/list?unitId=${testUnitId}&folderPrefix=${encodeURIComponent('ADMINISTRAÇÃO/FINANCEIRO')}`,
    nonAdminToken
  );
  assert.equal(resUnit.status, 200);
  const bodyUnit = (await resUnit.json()) as {
    folderPermissions: { view: boolean; edit: boolean };
  };
  assert.equal(bodyUnit.folderPermissions.view, true);
  assert.equal(bodyUnit.folderPermissions.edit, false);
});

test('GET /api/cadastros/clients omite documentos de subpasta negada em docsCount, docsSampleNames e busca textual', async () => {
  const { clientRow: clientA, admRow: admA } = await createTestClientAndAdmission('ClientsListA');
  const { clientRow: clientB, admRow: admB } = await createTestClientAndAdmission('ClientsListB');

  const deniedNameA = `segredo_fiscal_${SUFFIX}.pdf`;
  const allowedNameA = `comprovante_livre_${SUFFIX}.pdf`;
  const deniedNameB = `laudo_oculto_${SUFFIX}.pdf`;

  await insertMigratedClientDoc({
    clientId: clientA.id,
    admissionId: admA.id,
    unitFolderPath: '',
    relativeSubpath: `Sigiloso/${deniedNameA}`,
    fileName: deniedNameA,
    isInterlinked: false,
    storageUri: `local-test://test/${SUFFIX}/${deniedNameA}`,
  });

  await insertMigratedClientDoc({
    clientId: clientA.id,
    admissionId: admA.id,
    unitFolderPath: '',
    relativeSubpath: `Publico/${allowedNameA}`,
    fileName: allowedNameA,
    isInterlinked: false,
    storageUri: `local-test://test/${SUFFIX}/${allowedNameA}`,
  });

  await insertMigratedClientDoc({
    clientId: clientB.id,
    admissionId: admB.id,
    unitFolderPath: '',
    relativeSubpath: `Sigiloso/${deniedNameB}`,
    fileName: deniedNameB,
    isInterlinked: false,
    storageUri: `local-test://test/${SUFFIX}/${deniedNameB}`,
  });

  for (const admId of [admA.id, admB.id]) {
    const saveDeny = await apiFetch('/api/config/folder-permissions/save', adminToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        unitId: testUnitId,
        scope: 'client',
        folderPrefix: `ADM-${admId}/Sigiloso`,
        targetType: 'group',
        targetId: testGroupId,
        canView: 'deny',
        canPrint: 'inherit',
        canDownload: 'inherit',
        canEdit: 'inherit',
        canDelete: 'inherit',
      }),
    });
    assert.equal(saveDeny.status, 200);
  }

  type ClientsListResponse = {
    total: number;
    data: Array<{ id: number; fullName: string; docsCount: number; docsSampleNames: string[] }>;
  };

  // 1. Não-admin lista Cliente A: vê apenas o documento permitido em docsCount e docsSampleNames.
  const resClientA = await apiFetch(
    `/api/cadastros/clients?q=${encodeURIComponent(clientA.fullName)}`,
    nonAdminToken
  );
  assert.equal(resClientA.status, 200);
  const bodyA = (await resClientA.json()) as ClientsListResponse;
  const itemA = bodyA.data.find((c) => c.id === clientA.id);
  assert.ok(itemA, 'Cliente A deve aparecer na listagem para não-admin');
  assert.equal(itemA.docsCount, 1, 'docsCount deve ignorar arquivo em subpasta negada');
  assert.deepEqual(itemA.docsSampleNames, [allowedNameA]);

  // 2. Busca por nome do arquivo negado (q e docQuery) não pode localizar o Cliente A para não-admin.
  const resSearchQ = await apiFetch(
    `/api/cadastros/clients?q=${encodeURIComponent(deniedNameA)}`,
    nonAdminToken
  );
  assert.equal(resSearchQ.status, 200);
  const bodySearchQ = (await resSearchQ.json()) as ClientsListResponse;
  assert.equal(bodySearchQ.data.some((c) => c.id === clientA.id), false);

  const resSearchDocQuery = await apiFetch(
    `/api/cadastros/clients?docQuery=${encodeURIComponent(deniedNameA)}`,
    nonAdminToken
  );
  assert.equal(resSearchDocQuery.status, 200);
  const bodySearchDocQuery = (await resSearchDocQuery.json()) as ClientsListResponse;
  assert.equal(bodySearchDocQuery.data.some((c) => c.id === clientA.id), false);

  // 3. Busca por nome do arquivo permitido continua localizando o Cliente A.
  const resSearchAllowed = await apiFetch(
    `/api/cadastros/clients?docQuery=${encodeURIComponent(allowedNameA)}`,
    nonAdminToken
  );
  assert.equal(resSearchAllowed.status, 200);
  const bodySearchAllowed = (await resSearchAllowed.json()) as ClientsListResponse;
  assert.equal(bodySearchAllowed.data.some((c) => c.id === clientA.id), true);

  // 4. Cliente B (apenas com arquivo negado) aparece como sem documentos (docsCount=0) para não-admin.
  const resClientBWithout = await apiFetch(
    `/api/cadastros/clients?q=${encodeURIComponent(clientB.fullName)}&docFilter=without_docs`,
    nonAdminToken
  );
  assert.equal(resClientBWithout.status, 200);
  const bodyBWithout = (await resClientBWithout.json()) as ClientsListResponse;
  const itemB = bodyBWithout.data.find((c) => c.id === clientB.id);
  assert.ok(itemB, 'Cliente B deve aparecer em without_docs quando só tem arquivo negado');
  assert.equal(itemB.docsCount, 0);
  assert.deepEqual(itemB.docsSampleNames, []);

  // 5. Controle positivo: admin continua vendo ambos os arquivos de Cliente A e localizando por docQuery.
  const resAdmin = await apiFetch(
    `/api/cadastros/clients?docQuery=${encodeURIComponent(deniedNameA)}`,
    adminToken
  );
  assert.equal(resAdmin.status, 200);
  const bodyAdmin = (await resAdmin.json()) as ClientsListResponse;
  const itemAAdmin = bodyAdmin.data.find((c) => c.id === clientA.id);
  assert.ok(itemAAdmin, 'admin deve localizar Cliente A por arquivo em subpasta negada ao grupo');
  assert.equal(itemAAdmin.docsCount, 2);
  assert.equal(itemAAdmin.docsSampleNames.includes(deniedNameA), true);
  assert.equal(itemAAdmin.docsSampleNames.includes(allowedNameA), true);
});

test('GET /api/admissions/:id oculta documentos de subpasta negada na ficha da admissão', async () => {
  const { clientRow, admRow } = await createTestClientAndAdmission('AdmissionFicha');

  const deniedName = `contrato_restrito_${SUFFIX}.pdf`;
  const allowedName = `extrato_liberado_${SUFFIX}.pdf`;

  const deniedDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: '',
    relativeSubpath: `Sigiloso/${deniedName}`,
    fileName: deniedName,
    isInterlinked: false,
    storageUri: `local-test://test/${SUFFIX}/${deniedName}`,
  });

  const allowedDoc = await insertMigratedClientDoc({
    clientId: clientRow.id,
    admissionId: admRow.id,
    unitFolderPath: '',
    relativeSubpath: `Publico/${allowedName}`,
    fileName: allowedName,
    isInterlinked: false,
    storageUri: `local-test://test/${SUFFIX}/${allowedName}`,
  });

  const saveDeny = await apiFetch('/api/config/folder-permissions/save', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      unitId: testUnitId,
      scope: 'client',
      folderPrefix: `ADM-${admRow.id}/Sigiloso`,
      targetType: 'group',
      targetId: testGroupId,
      canView: 'deny',
      canPrint: 'inherit',
      canDownload: 'inherit',
      canEdit: 'inherit',
      canDelete: 'inherit',
    }),
  });
  assert.equal(saveDeny.status, 200);

  type AdmissionResponse = {
    admission: { id: number };
    documents: Array<{ id: number; fileName: string }>;
  };

  // Não-admin abre a ficha da admissão: vê apenas o documento da subpasta permitida.
  const resNonAdmin = await apiFetch(`/api/admissions/${admRow.id}`, nonAdminToken);
  assert.equal(resNonAdmin.status, 200);
  const bodyNonAdmin = (await resNonAdmin.json()) as AdmissionResponse;
  assert.equal(bodyNonAdmin.admission.id, admRow.id);
  assert.equal(
    bodyNonAdmin.documents.some((d) => d.id === deniedDoc.id || d.fileName === deniedName),
    false,
    'arquivo em subpasta negada não pode aparecer em GET /api/admissions/:id'
  );
  assert.equal(bodyNonAdmin.documents.length, 1);
  assert.equal(bodyNonAdmin.documents[0].id, allowedDoc.id);

  // Controle positivo: admin continua vendo ambos os arquivos na ficha da admissão.
  const resAdmin = await apiFetch(`/api/admissions/${admRow.id}`, adminToken);
  assert.equal(resAdmin.status, 200);
  const bodyAdmin = (await resAdmin.json()) as AdmissionResponse;
  assert.equal(bodyAdmin.documents.length, 2);
  assert.equal(bodyAdmin.documents.some((d) => d.id === deniedDoc.id), true);
  assert.equal(bodyAdmin.documents.some((d) => d.id === allowedDoc.id), true);
});
