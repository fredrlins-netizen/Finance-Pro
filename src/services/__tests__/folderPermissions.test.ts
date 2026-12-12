/**
 * Permissões por pasta x arquivos migrados para o R2.
 * Rodar: bun run test:folder-permissions
 *
 * Simula a gravação feita pela migração (nomes > 250 reduzidos, versões _V2, folder_node_id HMAC)
 * e confere que as regras de pasta (negar em subpasta, permitir herdado da pasta-pai) continuam
 * valendo para visualizar e baixar esses arquivos — inclusive regras salvas antes da migração.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// Chave apenas de teste (gerada na hora); nunca usa a chave real do ambiente.
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const { evaluateDocumentAccess } = await import('../documentAccessService.ts');
const { folderNodeId, folderNodeChain, folderNodeIdsForPath } = await import('../r2MigrationSecurity.ts');
const { limitFolderSegments, versionedFileName } = await import('../../utils/folderNameLimit.ts');
const { migratedFolderPath, permissionFolderOf } = await import('../../utils/folderPermissionPath.ts');

type Tri = 'inherit' | 'allow' | 'deny';
const UNIT = 3;
const GROUP = 7;
let ruleSeq = 1;

const user = {
  id: 42, uid: 'u42', email: 'colab@example.com', name: 'Colaborador', role: 'user',
  groupId: GROUP, defaultUnitId: UNIT, allowedUnitIds: [UNIT], mustChangePassword: false, points: 0,
  modulePermissions: { unit_files: true } as Record<string, boolean>,
  groupDocumentPermissions: {
    unitFiles: { view: true, print: true, download: true, edit: false, delete: false },
    clientDocs: { view: true, print: true, download: true, edit: false, delete: false },
  },
};
const restrictedUser = {
  ...user, id: 43, uid: 'u43',
  modulePermissions: {} as Record<string, boolean>,
  groupDocumentPermissions: {
    unitFiles: { view: false, print: false, download: false, edit: false, delete: false },
    clientDocs: { view: false, print: false, download: false, edit: false, delete: false },
  },
};

/** Regra como gravada por POST /api/config/folder-permissions/save. */
function rule(folderPrefix: string, perms: { view?: Tri; download?: Tri }, target: { user?: number } = {}) {
  return {
    id: ruleSeq++, unitId: UNIT, scope: 'all', folderPrefix,
    folderNodeId: folderPrefix ? folderNodeId(UNIT, migratedFolderPath(folderPrefix)) : null,
    targetType: target.user ? 'user' : 'group', targetId: target.user ?? GROUP,
    canView: perms.view ?? 'inherit', canPrint: 'inherit', canDownload: perms.download ?? 'inherit',
    canEdit: 'inherit', canDelete: 'inherit', createdBy: 'teste', createdAt: new Date(), updatedAt: new Date(),
  } as any;
}

/** Documento como gravado pela migração: segmentos reduzidos, pasta = todos menos o arquivo. */
function migratedDoc(sourcePath: string, version = 1, extra: Record<string, unknown> = {}) {
  const segments = limitFolderSegments(sourcePath.split('/'));
  const fileName = versionedFileName(segments[segments.length - 1], version);
  const unitFolderPath = segments.slice(0, -1).join('/');
  const doc = {
    unitId: UNIT, scope: 'unit', clientId: null, admissionId: null, isInterlinked: false,
    unitFolderPath, relativeSubpath: `${unitFolderPath}/${fileName}`, fileName, ...extra,
  } as any;
  doc.folderNodeId = folderNodeChain(UNIT, permissionFolderOf(doc)).at(-1)?.id ?? null;
  return doc;
}

function access(doc: any, rules: any[], who: any = user) {
  // 'direct' é o contexto de /api/documents/:id/download e /api/vault/i/:code; 'unit_browser' o da listagem.
  return {
    direct: evaluateDocumentAccess({ authUser: who, doc, folderRules: rules, context: 'direct' }),
    browser: evaluateDocumentAccess({ authUser: who, doc, folderRules: rules, context: 'unit_browser' }),
  };
}

const LONG = `PASTA DE CONTRATOS ANTIGOS ${'Relatório Financeiro Consolidado '.repeat(10)}FIM`;
assert.ok(LONG.length > 250);

test('regra "negar" em subpasta bloqueia visualizar e baixar arquivo migrado', () => {
  const rules = [rule('ADMINISTRAÇÃO/RH', { view: 'deny' })];
  const denied = access(migratedDoc('ADMINISTRAÇÃO/RH/Folha 2024/holerite.pdf'), rules);
  const sibling = access(migratedDoc('ADMINISTRAÇÃO/FINANCEIRO/balanco.pdf'), rules);
  for (const ctx of [denied.direct, denied.browser]) {
    assert.equal(ctx.view, false);
    assert.equal(ctx.download, false);
  }
  assert.equal(sibling.direct.view, true);
  assert.equal(sibling.direct.download, true);
});

test('negar só o download na subpasta mantém a visualização', () => {
  const r = access(migratedDoc('COMERCIAL/Propostas/p.pdf'), [rule('COMERCIAL/Propostas', { download: 'deny' })]);
  assert.equal(r.direct.view, true);
  assert.equal(r.direct.download, false);
});

test('"permitir" na pasta-pai é herdado pelas subpastas, e "negar" mais específico vence', () => {
  const rules = [
    rule('PC GERAL', { view: 'allow', download: 'allow' }, { user: restrictedUser.id }),
    rule('PC GERAL/Sigiloso', { view: 'deny' }, { user: restrictedUser.id }),
  ];
  const child = access(migratedDoc('PC GERAL/2023/Notas/nf.pdf'), rules, restrictedUser);
  assert.equal(child.direct.view, true);
  assert.equal(child.direct.download, true);
  assert.equal(child.browser.view, true);
  const secret = access(migratedDoc('PC GERAL/Sigiloso/Doc/x.pdf'), rules, restrictedUser);
  assert.equal(secret.direct.view, false);
  assert.equal(secret.direct.download, false);
  // Sem regra, o usuário restrito não vê nada fora da pasta liberada.
  assert.equal(access(migratedDoc('ADMINISTRAÇÃO/y.pdf'), rules, restrictedUser).direct.view, false);
});

test('regra salva com nome de pasta original (> 250) vale para a pasta reduzida pela migração', () => {
  const doc = migratedDoc(`ADMINISTRAÇÃO/${LONG}/Sub/arquivo.pdf`);
  assert.notEqual(doc.unitFolderPath.split('/')[1], LONG, 'a migração deve ter reduzido o nome');
  assert.ok(doc.unitFolderPath.split('/')[1].length <= 250);
  const r = access(doc, [rule(`ADMINISTRAÇÃO/${LONG}`, { view: 'deny' })]);
  assert.equal(r.direct.view, false);
  assert.equal(r.direct.download, false);
  assert.equal(r.browser.view, false);
});

test('versões _V2/_V3 do mesmo arquivo seguem a regra da pasta', () => {
  const rules = [rule(`RH/${LONG}`, { view: 'deny' })];
  for (const v of [1, 2, 3]) {
    const doc = migratedDoc(`RH/${LONG}/${'contrato '.repeat(40)}.pdf`, v);
    if (v > 1) assert.match(doc.fileName, new RegExp(`_V${v}\\.pdf$`));
    assert.ok(doc.fileName.length <= 250);
    assert.equal(access(doc, rules).direct.view, false, `versão ${v}`);
  }
});

test('acentos em NFD (macOS) e maiúsculas diferentes não escapam da regra', () => {
  const doc = migratedDoc('administração/rh/ficha.pdf'.normalize('NFD'));
  const r = access(doc, [rule('ADMINISTRAÇÃO/RH'.normalize('NFC'), { view: 'deny' })]);
  assert.equal(r.direct.view, false);
  const longNfd = migratedDoc(`${LONG.normalize('NFD')}/a.pdf`);
  assert.equal(access(longNfd, [rule(LONG.normalize('NFC'), { view: 'deny' })]).direct.view, false);
});

test('prefixo parecido não vaza a regra para outra pasta', () => {
  const r = access(migratedDoc('RH2/a.pdf'), [rule('RH', { view: 'deny' })]);
  assert.equal(r.direct.view, true);
});

test('regra salva antes da migração tem o mesmo folder_node_id da pasta migrada', () => {
  const ruleBefore = rule(`ADMINISTRAÇÃO/${LONG}`, { view: 'deny' });
  const doc = migratedDoc(`ADMINISTRAÇÃO/${LONG}/arquivo.pdf`);
  assert.equal(ruleBefore.folderNodeId, doc.folderNodeId);
  // Regra em pasta-pai aparece entre os ancestrais do arquivo migrado em subpasta.
  const parent = rule('ADMINISTRAÇÃO', { view: 'allow' });
  const deep = migratedDoc(`ADMINISTRAÇÃO/${LONG}/Sub/arquivo_V2.pdf`);
  const ancestors = folderNodeIdsForPath(UNIT, permissionFolderOf(deep));
  assert.ok(ancestors.includes(parent.folderNodeId));
  assert.ok(ancestors.includes(ruleBefore.folderNodeId));
  assert.equal(ancestors.at(-1), deep.folderNodeId);
  // Diferença de maiúsculas/acentos NFD no cadastro da regra gera o mesmo vínculo.
  assert.equal(rule('administração'.normalize('NFD'), {}).folderNodeId, parent.folderNodeId);
});
