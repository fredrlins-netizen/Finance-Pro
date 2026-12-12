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
const { limitFolderName, limitFileName, limitFolderSegments, versionedFileName } = await import('../../utils/folderNameLimit.ts');
const { isAdmissionFolderPrefix, migratedFolderPath, permissionFolderOf } = await import('../../utils/folderPermissionPath.ts');
const { resolveDocTreePlacement, shouldSeedUnitFolderFromRule } = await import('../../routes/unitFilesRoutes.ts');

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
function rule(
  folderPrefix: string,
  perms: { view?: Tri; download?: Tri },
  opts: { user?: number; scope?: 'all' | 'unit' | 'client' } = {}
) {
  return {
    id: ruleSeq++, unitId: UNIT, scope: opts.scope ?? 'all', folderPrefix,
    folderNodeId: folderPrefix ? folderNodeId(UNIT, migratedFolderPath(folderPrefix)) : null,
    targetType: opts.user ? 'user' : 'group', targetId: opts.user ?? GROUP,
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

/** Documento de cliente/admissão migrado sem pasta da unidade (relativeSubpath dentro da admissão). */
function migratedAdmissionDoc(
  admissionId: number,
  relSourcePath: string,
  version = 1,
  extra: Record<string, unknown> = {}
) {
  const segments = limitFolderSegments(relSourcePath.split('/'));
  const fileName = versionedFileName(segments[segments.length - 1], version);
  const relDir = segments.slice(0, -1).join('/');
  const relativeSubpath = relDir ? `${relDir}/${fileName}` : fileName;
  const doc = {
    unitId: UNIT, scope: 'client', clientId: 100 + admissionId, admissionId, isInterlinked: false,
    unitFolderPath: '', relativeSubpath, fileName, ...extra,
  } as any;
  doc.folderNodeId = folderNodeChain(UNIT, permissionFolderOf(doc)).at(-1)?.id ?? null;
  return doc;
}

/** Documento interligado migrado (cliente/admissão dentro de uma pasta departamental da unidade). */
function migratedInterlinkedDoc(
  admissionId: number,
  unitSourceDir: string,
  relSourcePath: string,
  version = 1
) {
  const unitSegs = limitFolderSegments(unitSourceDir.split('/'));
  const relSegs = limitFolderSegments(relSourcePath.split('/'));
  const fileName = versionedFileName(relSegs[relSegs.length - 1], version);
  const relDir = relSegs.slice(0, -1).join('/');
  const unitFolderPath = [...unitSegs, ...(relDir ? [relDir] : [])].join('/');
  const relativeSubpath = relDir ? `${relDir}/${fileName}` : fileName;
  const doc = {
    unitId: UNIT, scope: 'client', clientId: 100 + admissionId, admissionId, isInterlinked: true,
    unitFolderPath, relativeSubpath, fileName,
  } as any;
  doc.folderNodeId = folderNodeChain(UNIT, permissionFolderOf(doc)).at(-1)?.id ?? null;
  return doc;
}

function access(doc: any, rules: any[], who: any = user) {
  // 'direct' é o contexto de /api/documents/:id/download e /api/vault/i/:code; 'unit_browser' o da listagem.
  return {
    direct: evaluateDocumentAccess({ authUser: who, doc, folderRules: rules, context: 'direct' }),
    browser: evaluateDocumentAccess({ authUser: who, doc, folderRules: rules, context: 'unit_browser' }),
    dossier: evaluateDocumentAccess({ authUser: who, doc, folderRules: rules, context: 'client_dossier' }),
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

test('regra "negar" em subpasta de admissão bloqueia visualizar e baixar arquivos migrados dessa admissão', () => {
  const rules = [rule('ADM-55/Procurações', { view: 'deny' }, { scope: 'client' })];
  const denied = access(migratedAdmissionDoc(55, 'Procurações/Assinadas/proc.pdf'), rules);
  const sibling = access(migratedAdmissionDoc(55, 'Comprovantes/conta.pdf'), rules);
  const otherAdm = access(migratedAdmissionDoc(56, 'Procurações/Assinadas/proc.pdf'), rules);

  for (const ctx of [denied.direct, denied.browser, denied.dossier]) {
    assert.equal(ctx.view, false);
    assert.equal(ctx.download, false);
  }
  for (const ctx of [sibling.direct, sibling.browser, otherAdm.direct, otherAdm.browser]) {
    assert.equal(ctx.view, true);
    assert.equal(ctx.download, true);
  }
});

test('negar só o download em subpasta de admissão mantém a visualização', () => {
  const rules = [rule('ADM-55/Procurações', { download: 'deny' }, { scope: 'client' })];
  const r = access(migratedAdmissionDoc(55, 'Procurações/proc.pdf'), rules);
  for (const ctx of [r.direct, r.browser, r.dossier]) {
    assert.equal(ctx.view, true);
    assert.equal(ctx.download, false);
  }
});

test('"permitir" na raiz da admissão é herdado pelas subpastas, e "negar" em subpasta vence', () => {
  const rules = [
    rule('ADM-55', { view: 'allow', download: 'allow' }, { user: restrictedUser.id, scope: 'client' }),
    rule('ADM-55/Sigiloso', { view: 'deny' }, { user: restrictedUser.id, scope: 'client' }),
  ];
  const rootFile = access(migratedAdmissionDoc(55, 'rg.pdf'), rules, restrictedUser);
  const child = access(migratedAdmissionDoc(55, 'Procurações/Assinadas/proc.pdf'), rules, restrictedUser);
  const secret = access(migratedAdmissionDoc(55, 'Sigiloso/Laudos/laudo.pdf'), rules, restrictedUser);
  const otherAdm = access(migratedAdmissionDoc(56, 'Procurações/proc.pdf'), rules, restrictedUser);

  for (const ctx of [rootFile.direct, rootFile.browser, child.direct, child.browser]) {
    assert.equal(ctx.view, true);
    assert.equal(ctx.download, true);
  }
  for (const ctx of [secret.direct, secret.browser, otherAdm.direct, otherAdm.browser]) {
    assert.equal(ctx.view, false);
    assert.equal(ctx.download, false);
  }
});

test('subpasta de admissão com nome longo (> 250) e NFD bate com a regra e com o folder_node_id', () => {
  const admRule = rule(`ADM-55/${LONG.normalize('NFC')}`, { view: 'deny' }, { scope: 'client' });
  const docNfc = migratedAdmissionDoc(55, `${LONG.normalize('NFC')}/Sub/contrato.pdf`, 2);
  const rNfc = access(docNfc, [admRule]);
  assert.equal(rNfc.direct.view, false);
  assert.equal(rNfc.direct.download, false);
  assert.equal(rNfc.browser.view, false);
  const ancestors = folderNodeIdsForPath(UNIT, permissionFolderOf(docNfc));
  assert.ok(ancestors.includes(admRule.folderNodeId));
  assert.equal(ancestors.at(-1), docNfc.folderNodeId);

  // Mesmo quando o arquivo veio em NFD (macOS) com nome longo reduzido, a regra em NFC continua bloqueando e o folder_node_id coincide.
  const docNfd = migratedAdmissionDoc(55, `${LONG.normalize('NFD')}/Sub/contrato.pdf`, 2);
  const rNfd = access(docNfd, [admRule]);
  assert.equal(rNfd.direct.view, false);
  assert.equal(rNfd.direct.download, false);
  assert.equal(rNfd.browser.view, false);
  assert.equal(docNfd.folderNodeId, docNfc.folderNodeId);
  const ancestorsNfd = folderNodeIdsForPath(UNIT, permissionFolderOf(docNfd));
  assert.ok(ancestorsNfd.includes(admRule.folderNodeId));
  assert.equal(ancestorsNfd.at(-1), docNfd.folderNodeId);
});

test('pastas longas (> 250) em NFD (macOS) e NFC geram o mesmo nome reduzido e o mesmo folder_node_id', () => {
  const longNfc = LONG.normalize('NFC');
  const longNfd = LONG.normalize('NFD');
  assert.notEqual(longNfc, longNfd, 'LONG precisa conter caracteres acentuados que diferem entre NFC e NFD');

  assert.equal(limitFolderName(longNfd), limitFolderName(longNfc));
  assert.equal(limitFileName(`${longNfd}.pdf`), limitFileName(`${longNfc}.pdf`));

  // Caso de borda: <= 250 caracteres em NFC, mas > 250 code points em NFD.
  const borderNfc = 'Ação '.repeat(49).trim(); // 244 caracteres NFC, > 250 code points em NFD
  const borderNfd = borderNfc.normalize('NFD');
  assert.ok(Array.from(borderNfc).length <= 250);
  assert.ok(Array.from(borderNfd).length > 250);
  assert.equal(limitFolderName(borderNfd), limitFolderName(borderNfc));

  const ruleNfc = rule(`ADMINISTRAÇÃO/${longNfc}`.normalize('NFC'), { view: 'deny' });
  const docNfc = migratedDoc(`ADMINISTRAÇÃO/${longNfc}/arquivo.pdf`.normalize('NFC'));
  const docNfd = migratedDoc(`ADMINISTRAÇÃO/${longNfd}/arquivo.pdf`.normalize('NFD'));
  assert.equal(docNfd.unitFolderPath, docNfc.unitFolderPath);
  assert.equal(docNfd.folderNodeId, docNfc.folderNodeId);
  assert.equal(docNfd.folderNodeId, ruleNfc.folderNodeId);

  const deepNfd = migratedDoc(`ADMINISTRAÇÃO/${longNfd}/Subpasta/arquivo.pdf`.normalize('NFD'));
  const ancestorsNfd = folderNodeIdsForPath(UNIT, permissionFolderOf(deepNfd));
  assert.ok(ancestorsNfd.includes(ruleNfc.folderNodeId));
  assert.equal(ancestorsNfd.at(-1), deepNfd.folderNodeId);
});

test('documento interligado respeita regras de pasta nos contextos direct e unit_browser', () => {
  const doc = migratedInterlinkedDoc(55, 'ADMINISTRAÇÃO/RH/Contrato 101', 'Procurações/proc.pdf');

  // Regra scope=all negando a pasta-pai bloqueia em direct, unit_browser e client_dossier.
  const denyAll = access(doc, [rule('ADMINISTRAÇÃO/RH', { view: 'deny' }, { scope: 'all' })]);
  for (const ctx of [denyAll.direct, denyAll.browser, denyAll.dossier]) {
    assert.equal(ctx.view, false);
    assert.equal(ctx.download, false);
  }

  // Regra scope=unit negando visualização bloqueia no navegador da unidade (interseção), mas mantém direct via dossiê de cliente.
  const denyUnitView = access(doc, [rule('ADMINISTRAÇÃO/RH', { view: 'deny' }, { scope: 'unit' })]);
  assert.equal(denyUnitView.browser.view, false);
  assert.equal(denyUnitView.browser.download, false);
  assert.equal(denyUnitView.direct.view, true);
  assert.equal(denyUnitView.direct.download, true);

  // Regra scope=unit negando apenas download bloqueia download tanto em unit_browser quanto em direct.
  const denyUnitDl = access(doc, [rule('ADMINISTRAÇÃO/RH', { download: 'deny' }, { scope: 'unit' })]);
  assert.equal(denyUnitDl.browser.view, true);
  assert.equal(denyUnitDl.browser.download, false);
  assert.equal(denyUnitDl.direct.view, true);
  assert.equal(denyUnitDl.direct.download, false);

  // Usuário restrito: permitir na pasta-pai libera direct e unit_browser; negar em subpasta específica bloqueia ambos.
  const restrictedRules = [
    rule('ADMINISTRAÇÃO/RH', { view: 'allow', download: 'allow' }, { user: restrictedUser.id, scope: 'all' }),
    rule('ADMINISTRAÇÃO/RH/Contrato 101/Sigiloso', { view: 'deny' }, { user: restrictedUser.id, scope: 'all' }),
  ];
  const allowedInterlinked = access(doc, restrictedRules, restrictedUser);
  assert.equal(allowedInterlinked.direct.view, true);
  assert.equal(allowedInterlinked.direct.download, true);
  assert.equal(allowedInterlinked.browser.view, true);
  assert.equal(allowedInterlinked.browser.download, true);

  const secretInterlinked = access(
    migratedInterlinkedDoc(55, 'ADMINISTRAÇÃO/RH/Contrato 101', 'Sigiloso/laudo.pdf'),
    restrictedRules,
    restrictedUser
  );
  assert.equal(secretInterlinked.direct.view, false);
  assert.equal(secretInterlinked.direct.download, false);
  assert.equal(secretInterlinked.browser.view, false);
  assert.equal(secretInterlinked.browser.download, false);
});

const sampleClientMap = new Map([
  [155, { id: 155, fullName: 'Maria da Silva', cpfCnpj: '12345678900' }],
]);
const sampleAdmMap = new Map([
  [55, { id: 55, protocolCode: 'PROT-55', contractNumber: 'CT-2026-55', integrativeCode: null }],
]);

function treeDoc(overrides: Partial<{
  id: number;
  unitId: number;
  scope: string;
  clientId: number | null;
  admissionId: number | null;
  unitFolderPath: string;
  relativeSubpath: string;
  folderPath: string;
  isInterlinked: boolean;
}> = {}) {
  return {
    id: 1,
    unitId: UNIT,
    scope: 'client',
    clientId: 155,
    admissionId: 55,
    unitFolderPath: '',
    relativeSubpath: 'rg.pdf',
    folderPath: 'bucketdainvicta/U3/CLIENTS/C155/ADM-55',
    isInterlinked: false,
    ...overrides,
  };
}

test('resolveDocTreePlacement gera o mesmo prefixo de permissionFolderOf para nó de admissão e subpastas internas', () => {
  // 1. Arquivo na raiz da admissão
  const rootDoc = treeDoc({ relativeSubpath: 'rg.pdf' });
  const rootPlacement = resolveDocTreePlacement({ doc: rootDoc, clientMap: sampleClientMap, admMap: sampleAdmMap });
  assert.equal(rootPlacement.branch, 'clients');
  assert.equal(rootPlacement.rawFolderPrefix, permissionFolderOf(rootDoc));
  assert.equal(rootPlacement.rawFolderPrefix, 'ADM-55');
  const rootAdmSeg = rootPlacement.segments.find((s) => s.kind === 'admission');
  assert.equal(rootAdmSeg?.rawPrefix, permissionFolderOf(rootDoc));
  assert.equal(rootPlacement.segments.at(-1)?.rawPrefix, permissionFolderOf(rootDoc));

  // Regra preenchida a partir do rawPrefix do nó de admissão bloqueia o documento em evaluateDocumentAccess
  const denyAdmRule = [rule(rootAdmSeg!.rawPrefix!, { view: 'deny' }, { scope: 'all' })];
  assert.equal(access(rootDoc, denyAdmRule).direct.view, false);
  assert.equal(access(rootDoc, denyAdmRule).browser.view, false);
  assert.equal(access(treeDoc({ admissionId: 56, clientId: 156, relativeSubpath: 'rg.pdf' }), denyAdmRule).direct.view, true);

  // 2. Arquivo em subpastas internas da admissão
  const nestedDoc = treeDoc({ relativeSubpath: 'Procurações/Assinadas/proc.pdf' });
  const nestedPlacement = resolveDocTreePlacement({ doc: nestedDoc, clientMap: sampleClientMap, admMap: sampleAdmMap });
  assert.equal(nestedPlacement.rawFolderPrefix, permissionFolderOf(nestedDoc));
  assert.equal(nestedPlacement.rawFolderPrefix, 'ADM-55/Procurações/Assinadas');

  const admSeg = nestedPlacement.segments.find((s) => s.kind === 'admission');
  const sub1Seg = nestedPlacement.segments.find((s) => s.label === 'Procurações');
  const sub2Seg = nestedPlacement.segments.find((s) => s.label === 'Assinadas');
  assert.equal(admSeg?.rawPrefix, permissionFolderOf(treeDoc({ relativeSubpath: 'rg.pdf' })));
  assert.equal(sub1Seg?.rawPrefix, permissionFolderOf(treeDoc({ relativeSubpath: 'Procurações/qualquer.pdf' })));
  assert.equal(sub2Seg?.rawPrefix, permissionFolderOf(nestedDoc));

  // Regra preenchida com o rawPrefix de subpasta intermediária bloqueia arquivos abaixo dela e preserva pasta irmã
  const denySubRule = [rule(sub1Seg!.rawPrefix!, { view: 'deny' }, { scope: 'client' })];
  for (const ctx of Object.values(access(nestedDoc, denySubRule))) {
    assert.equal(ctx.view, false);
    assert.equal(ctx.download, false);
  }
  const siblingAdmDoc = treeDoc({ relativeSubpath: 'Comprovantes/conta.pdf' });
  assert.equal(access(siblingAdmDoc, denySubRule).direct.view, true);
  assert.equal(access(siblingAdmDoc, denySubRule).browser.view, true);

  // 3. Subpasta de admissão com nome longo (> 250) migrado em NFD
  const longAdmDoc = {
    ...treeDoc(),
    ...migratedAdmissionDoc(55, `${LONG.normalize('NFD')}/Sub/contrato.pdf`, 2),
  };
  const longPlacement = resolveDocTreePlacement({ doc: longAdmDoc, clientMap: sampleClientMap, admMap: sampleAdmMap });
  assert.equal(longPlacement.rawFolderPrefix, permissionFolderOf(longAdmDoc));
  assert.equal(longPlacement.segments.at(-1)?.rawPrefix, permissionFolderOf(longAdmDoc));
  const denyLongFromTree = [rule(longPlacement.segments.at(-1)!.rawPrefix!, { view: 'deny' }, { scope: 'client' })];
  assert.equal(access(longAdmDoc, denyLongFromTree).direct.view, false);
  assert.equal(access(longAdmDoc, denyLongFromTree).browser.view, false);
});

test('resolveDocTreePlacement mantém prefixo consistente para acervo sem admissão, pastas da unidade e interligados', () => {
  // Cliente sem admissão (ACERVO) na raiz e em subpasta
  const acervoRoot = treeDoc({ admissionId: null, relativeSubpath: 'cpf.pdf' });
  const acervoRootPlace = resolveDocTreePlacement({ doc: acervoRoot, clientMap: sampleClientMap, admMap: sampleAdmMap });
  assert.equal(acervoRootPlace.rawFolderPrefix, permissionFolderOf(acervoRoot));
  assert.equal(acervoRootPlace.segments.at(-1)?.rawPrefix, permissionFolderOf(acervoRoot));

  const acervoSub = treeDoc({ admissionId: null, relativeSubpath: 'Documentos/Pessoais/cpf.pdf' });
  const acervoSubPlace = resolveDocTreePlacement({ doc: acervoSub, clientMap: sampleClientMap, admMap: sampleAdmMap });
  assert.equal(acervoSubPlace.rawFolderPrefix, permissionFolderOf(acervoSub));
  assert.equal(acervoSubPlace.segments.at(-1)?.rawPrefix, permissionFolderOf(acervoSub));
  assert.equal(acervoSubPlace.segments.at(-1)?.rawPrefix, 'Documentos/Pessoais');

  // Documento exclusivo de unidade
  const unitDoc = {
    ...treeDoc({ scope: 'unit', clientId: null, admissionId: null }),
    ...migratedDoc('ADMINISTRAÇÃO/RH/Folha 2024/holerite.pdf'),
  };
  const unitPlace = resolveDocTreePlacement({ doc: unitDoc, clientMap: sampleClientMap, admMap: sampleAdmMap });
  assert.equal(unitPlace.branch, 'unit');
  assert.equal(unitPlace.rawFolderPrefix, permissionFolderOf(unitDoc));
  assert.equal(unitPlace.segments.at(-1)?.rawPrefix, permissionFolderOf(unitDoc));

  // Documento interligado (cliente + pasta departamental)
  const interlinkedDoc = {
    ...treeDoc(),
    ...migratedInterlinkedDoc(55, 'ADMINISTRAÇÃO/RH/Contrato 101', 'Procurações/proc.pdf'),
  };
  const interlinkedPlace = resolveDocTreePlacement({ doc: interlinkedDoc, clientMap: sampleClientMap, admMap: sampleAdmMap });
  assert.equal(interlinkedPlace.branch, 'interlinked');
  assert.equal(interlinkedPlace.rawFolderPrefix, permissionFolderOf(interlinkedDoc));
  assert.equal(interlinkedPlace.segments.at(-1)?.rawPrefix, permissionFolderOf(interlinkedDoc));
});

test('regras salvas com scope all para ADM-{id} não criam pastas vazias em Pastas da Unidade', () => {
  assert.equal(isAdmissionFolderPrefix('ADM-55'), true);
  assert.equal(isAdmissionFolderPrefix('adm-55/Procurações'), true);
  assert.equal(isAdmissionFolderPrefix('/ADM-10/Sub/Interna/'), true);
  assert.equal(isAdmissionFolderPrefix('ADM-GERAL'), false);
  assert.equal(isAdmissionFolderPrefix('ADMINISTRAÇÃO/ADM-55'), false);

  // Regras scope=all para ADM-{id} (raiz ou subpasta) não devem virar pasta vazia em Pastas da Unidade
  assert.equal(shouldSeedUnitFolderFromRule(rule('ADM-55', { view: 'allow' }, { scope: 'all' }), UNIT), false);
  assert.equal(shouldSeedUnitFolderFromRule(rule('ADM-55/Procurações', { view: 'allow' }, { scope: 'all' }), UNIT), false);
  assert.equal(shouldSeedUnitFolderFromRule(rule('adm-55/Sigiloso', { view: 'deny' }, { scope: 'all' }), UNIT), false);

  // Regras scope=client também não entram em Pastas da Unidade
  assert.equal(shouldSeedUnitFolderFromRule(rule('ADM-55', { view: 'allow' }, { scope: 'client' }), UNIT), false);
  assert.equal(shouldSeedUnitFolderFromRule(rule('ADMINISTRAÇÃO/Cliente', { view: 'allow' }, { scope: 'client' }), UNIT), false);

  // Regras scope=all para pastas departamentais (e scope=unit) continuam criando a pasta na unidade certa
  assert.equal(shouldSeedUnitFolderFromRule(rule('ADMINISTRAÇÃO/NovaPasta', { view: 'allow' }, { scope: 'all' }), UNIT), true);
  assert.equal(shouldSeedUnitFolderFromRule(rule('ADM-GERAL', { view: 'allow' }, { scope: 'all' }), UNIT), true);
  assert.equal(shouldSeedUnitFolderFromRule(rule('COMERCIAL/Vazia', { view: 'allow' }, { scope: 'unit' }), UNIT), true);

  // Outra unidade ou prefixo vazio não criam pasta
  assert.equal(shouldSeedUnitFolderFromRule(rule('ADMINISTRAÇÃO/NovaPasta', { view: 'allow' }, { scope: 'all' }), UNIT + 1), false);
  assert.equal(shouldSeedUnitFolderFromRule(rule('', { view: 'allow' }, { scope: 'all' }), UNIT), false);
});
