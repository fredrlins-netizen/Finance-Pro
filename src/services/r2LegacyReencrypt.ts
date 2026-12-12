import crypto from 'node:crypto';
import { and, eq, like, or, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { documentObjects, vaultMigrationItems } from '../db/schema.ts';
import {
  deleteLegacyPlainR2Object,
  getBucketObjectBuffer,
  headR2ObjectSize,
  putChunkEncryptedObject,
  R2_CHUNK_ENCRYPTED_SCHEME,
  readLegacyPlainR2Object,
  type CloudflareR2Config,
} from './bucketStorage.ts';
import {
  encryptR2MigrationPart,
  migrationObjectKey,
  R2_MIGRATION_KEY_VERSION,
  R2_MIGRATION_PART_BYTES,
  r2MigrationCipherSize,
} from './r2MigrationSecurity.ts';

/**
 * Reenvio dos documentos antigos que ficaram fora do formato seguro r2-enc-v1://:
 *  - r2-s3://  → enviados ao R2 em texto puro, com chave contendo nome/pasta (legado).
 *  - bucket:// → gravados no disco local do servidor (sem R2 configurado na época).
 *
 * Para cada documento: lê o conteúdo, confere o SHA-256 com o cadastro, cifra por bloco
 * (AES-256-GCM, 8 MB), grava numa chave opaca (HMAC), relê e descriptografa para conferir o
 * SHA-256 de novo, atualiza o cadastro e só então apaga o objeto antigo do R2.
 * Arquivos locais (bucket://) NUNCA são apagados.
 */

export type LegacyScheme = 'r2-s3' | 'bucket';

export interface LegacyStorageReportRow {
  unitId: number;
  unitCode: string | null;
  scheme: LegacyScheme;
  documents: number;
  bytes: number;
}

export async function buildLegacyStorageReport(): Promise<{
  generatedAt: string;
  rows: LegacyStorageReportRow[];
  totals: Record<LegacyScheme, { documents: number; bytes: number }>;
  migrationItemsWithLegacyUri: number;
}> {
  const result = await db.execute(sql`
    SELECT d.unit_id AS unit_id, u.code AS unit_code,
           CASE WHEN d.storage_uri LIKE 'r2-s3://%' THEN 'r2-s3' ELSE 'bucket' END AS scheme,
           COUNT(*)::bigint AS documents, COALESCE(SUM(d.size_bytes), 0)::bigint AS bytes
      FROM document_objects d
      LEFT JOIN units u ON u.id = d.unit_id
     WHERE d.storage_uri LIKE 'r2-s3://%' OR d.storage_uri LIKE 'bucket://%'
     GROUP BY d.unit_id, u.code, 3
     ORDER BY d.unit_id, 3`);
  const rows: LegacyStorageReportRow[] = (result.rows as Array<Record<string, unknown>>).map((r) => ({
    unitId: Number(r.unit_id),
    unitCode: r.unit_code == null ? null : String(r.unit_code),
    scheme: String(r.scheme) as LegacyScheme,
    documents: Number(r.documents),
    bytes: Number(r.bytes),
  }));
  const totals: Record<LegacyScheme, { documents: number; bytes: number }> = {
    'r2-s3': { documents: 0, bytes: 0 },
    bucket: { documents: 0, bytes: 0 },
  };
  for (const r of rows) {
    totals[r.scheme].documents += r.documents;
    totals[r.scheme].bytes += r.bytes;
  }
  const [items] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(vaultMigrationItems)
    .where(or(like(vaultMigrationItems.storageUri, 'r2-s3://%'), like(vaultMigrationItems.storageUri, 'bucket://%')));
  return { generatedAt: new Date().toISOString(), rows, totals, migrationItemsWithLegacyUri: Number(items?.n || 0) };
}

/** Cifra o conteúdo inteiro no mesmo layout do envio por bloco do navegador (8 MB + tag GCM). */
export function sealChunkEncrypted(plain: Buffer, sha256Hash: string): Buffer {
  const P = R2_MIGRATION_PART_BYTES;
  const partCount = Math.max(1, Math.ceil(plain.length / P));
  const sealedParts: Buffer[] = [];
  for (let part = 1; part <= partCount; part++) {
    sealedParts.push(encryptR2MigrationPart(plain.subarray((part - 1) * P, part * P), sha256Hash, part));
  }
  const sealed = Buffer.concat(sealedParts);
  if (sealed.length !== r2MigrationCipherSize(plain.length)) throw new Error('Tamanho criptografado inesperado.');
  return sealed;
}

/** Conta referências que ainda apontam para o objeto antigo em qualquer tabela com arquivo. */
async function countRemainingReferences(oldUri: string): Promise<number> {
  const r = await db.execute(sql`
    SELECT (SELECT COUNT(*) FROM document_objects WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM vault_migration_items WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM communication_archives WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM company_legal_process_attachments WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM whatsapp_messages WHERE media_storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM whatsapp_call_logs WHERE recording_storage_uri = ${oldUri}) AS n`);
  return Number((r.rows[0] as Record<string, unknown>)?.n || 0);
}

export type ReencryptOutcome =
  | { status: 'migrated'; docsUpdated: number; oldObjectDeleted: boolean; oldObjectKept?: string }
  | { status: 'failed'; error: string };

export async function reencryptLegacyDocument(
  cfg: CloudflareR2Config,
  doc: { id: number; sha256Hash: string; storageUri: string; sizeBytes: number }
): Promise<ReencryptOutcome> {
  const oldUri = doc.storageUri;
  const expectedSha = String(doc.sha256Hash || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) return { status: 'failed', error: 'SHA-256 do cadastro inválido.' };
  const isPlainR2 = oldUri.startsWith('r2-s3://');
  const isLocal = oldUri.startsWith('bucket://');
  if (!isPlainR2 && !isLocal) return { status: 'failed', error: 'Formato de armazenamento não suportado.' };

  // 1. Baixa / lê o conteúdo original.
  const plain = isPlainR2
    ? await readLegacyPlainR2Object(cfg, oldUri, expectedSha)
    : await getBucketObjectBuffer(expectedSha, oldUri);
  if (!plain) {
    return { status: 'failed', error: isPlainR2 ? 'Objeto antigo não encontrado no R2.' : 'Arquivo local não encontrado neste servidor.' };
  }

  // 2. Confere o SHA-256 do conteúdo com o cadastro antes de qualquer gravação.
  const actualSha = crypto.createHash('sha256').update(plain).digest('hex');
  if (actualSha !== expectedSha) return { status: 'failed', error: 'SHA-256 do conteúdo diverge do cadastro; nada foi alterado.' };
  if (Number(doc.sizeBytes) !== plain.length) {
    return { status: 'failed', error: 'Tamanho do conteúdo diverge do cadastro; nada foi alterado.' };
  }

  // 3. Cifra por bloco e grava na chave opaca (reaproveita se já existir com o tamanho certo).
  const newKey = migrationObjectKey(expectedSha);
  const newUri = `${R2_CHUNK_ENCRYPTED_SCHEME}${cfg.bucketName}/${newKey}`;
  const cipherSize = r2MigrationCipherSize(plain.length);
  const existingSize = await headR2ObjectSize(cfg, cfg.bucketName, newKey);
  if (existingSize !== cipherSize) {
    await putChunkEncryptedObject(cfg, newKey, sealChunkEncrypted(plain, expectedSha));
  }

  // 4. Relê o objeto novo, descriptografa e confere o SHA-256 (getBucketObjectBuffer lança se divergir).
  const roundTrip = await getBucketObjectBuffer(expectedSha, newUri);
  if (!roundTrip || roundTrip.length !== plain.length) {
    return { status: 'failed', error: 'Conferência do objeto criptografado falhou; cadastro mantido.' };
  }

  // 5. Atualiza o cadastro (todos os registros que apontavam para o mesmo objeto antigo).
  const docsUpdated = await db.transaction(async (tx) => {
    const upd = await tx
      .update(documentObjects)
      .set({ storageUri: newUri, encryptionKeyVersion: R2_MIGRATION_KEY_VERSION, lastSyncedAt: new Date() })
      .where(and(eq(documentObjects.storageUri, oldUri), eq(documentObjects.sha256Hash, doc.sha256Hash)))
      .returning({ id: documentObjects.id });
    await tx
      .update(vaultMigrationItems)
      .set({ storageUri: newUri, encryptionKeyVersion: R2_MIGRATION_KEY_VERSION, updatedAt: new Date() })
      .where(eq(vaultMigrationItems.storageUri, oldUri));
    return upd.length;
  });

  // 6. Apaga o objeto antigo do R2 só depois da conferência e só se nada mais apontar para ele.
  //    Arquivos locais (bucket://) nunca são apagados.
  if (!isPlainR2) return { status: 'migrated', docsUpdated, oldObjectDeleted: false };
  const remaining = await countRemainingReferences(oldUri);
  if (remaining > 0) {
    return { status: 'migrated', docsUpdated, oldObjectDeleted: false, oldObjectKept: `${remaining} referência(s) ainda usam o objeto antigo.` };
  }
  try {
    await deleteLegacyPlainR2Object(cfg, oldUri, expectedSha);
  } catch (err) {
    // O cadastro já aponta para o objeto criptografado; só a limpeza do antigo falhou.
    const msg = err instanceof Error ? err.message : String(err);
    return { status: 'migrated', docsUpdated, oldObjectDeleted: false, oldObjectKept: `Objeto antigo não apagado: ${msg}` };
  }
  return { status: 'migrated', docsUpdated, oldObjectDeleted: true };
}

