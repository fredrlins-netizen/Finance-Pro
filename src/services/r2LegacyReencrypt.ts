import crypto from 'node:crypto';
import { and, eq, like, or, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { documentObjects, vaultMigrationItems } from '../db/schema.ts';
import {
  deleteLegacyPlainR2Object,
  getBucketObjectBuffer,
  headR2ObjectSize,
  sha256FromBucketUri,
  putChunkEncryptedObject,
  R2_CHUNK_ENCRYPTED_SCHEME,
  readLegacyPlainR2Object,
  type CloudflareR2Config,
} from './bucketStorage.ts';
import {
  encryptR2MigrationPart,
  encryptR2MigrationPartAsync,
  migrationObjectKey,
  R2_MIGRATION_KEY_VERSION,
  R2_MIGRATION_PART_BYTES,
  r2MigrationCipherSize,
} from './r2MigrationSecurity.ts';

/**
 * Reenvio dos arquivos antigos que ficaram fora do formato seguro r2-enc-v1:// — documentos e também
 * anexos de outras tabelas (WhatsApp, gravações, arquivos de comunicação, anexos de processos e backups do banco):
 *  - r2-s3://  → enviados ao R2 em texto puro, com chave contendo nome/pasta (legado).
 *  - bucket:// → gravados no disco local do servidor (sem R2 configurado na época).
 *
 * Para cada objeto: lê o conteúdo, confere o SHA-256 com o cadastro, cifra por bloco
 * (AES-256-GCM, 8 MB), grava numa chave opaca (HMAC), relê e descriptografa para conferir o
 * SHA-256 de novo, atualiza o cadastro e só então apaga o objeto antigo do R2.
 * Arquivos locais (bucket://) NUNCA são apagados.
 */

export type LegacyScheme = 'r2-s3' | 'bucket';

interface LegacySourceConfig {
  readonly key: string;
  readonly label: string;
  readonly table: string;
  readonly uriCol: string;
  readonly shaCol: string;
  readonly sizeExpr: string;
  readonly sizeTrusted: boolean;
  readonly join: string;
  readonly unitExpr: string;
  readonly extraWhere?: string;
  readonly optionalShaCol?: boolean;
}

/**
 * Tabelas que guardam arquivos com storage_uri próprio. A ordem é a ordem em que o reenvio as percorre
 * (o estado salvo guarda o índice da fonte, então só acrescente novas fontes no FIM da lista).
 * Identificadores abaixo são constantes do código (nunca vêm do usuário) e por isso usados em sql.raw.
 */
export const LEGACY_SOURCES = [
  {
    key: 'document_objects',
    label: 'Documentos',
    table: 'document_objects',
    uriCol: 'storage_uri',
    shaCol: 'sha256_hash',
    sizeExpr: 't.size_bytes',
    /** Documentos sempre têm o tamanho correto no cadastro (inclusive 0 byte). */
    sizeTrusted: true,
    join: '',
    unitExpr: 't.unit_id',
  },
  {
    key: 'communication_archives',
    label: 'Arquivos de comunicação',
    table: 'communication_archives',
    uriCol: 'storage_uri',
    shaCol: 'sha256_hash',
    sizeExpr: 't.size_bytes',
    sizeTrusted: false,
    join: '',
    unitExpr: 't.unit_id',
  },
  {
    key: 'company_legal_process_attachments',
    label: 'Anexos de processos',
    table: 'company_legal_process_attachments',
    uriCol: 'storage_uri',
    shaCol: 'sha256_hash',
    sizeExpr: 't.size_bytes',
    sizeTrusted: false,
    join: 'LEFT JOIN company_legal_processes p ON p.id = t.process_id',
    unitExpr: 'p.unit_id',
  },
  {
    key: 'whatsapp_messages',
    label: 'Mídias do WhatsApp',
    table: 'whatsapp_messages',
    uriCol: 'media_storage_uri',
    shaCol: 'media_sha256',
    sizeExpr: 'NULL::bigint',
    sizeTrusted: false,
    join: 'LEFT JOIN whatsapp_threads th ON th.id = t.thread_id',
    unitExpr: 'th.unit_id',
  },
  {
    key: 'whatsapp_call_logs',
    label: 'Gravações de chamadas',
    table: 'whatsapp_call_logs',
    uriCol: 'recording_storage_uri',
    shaCol: 'recording_sha256',
    sizeExpr: 'NULL::bigint',
    sizeTrusted: false,
    join: '',
    unitExpr: 't.unit_id',
  },
  {
    key: 'backup_executions',
    label: 'Backups do banco',
    table: 'backup_executions',
    uriCol: 'local_vault_uri',
    shaCol: 'local_vault_sha256',
    sizeExpr: 't.size_bytes',
    sizeTrusted: false,
    join: '',
    unitExpr: 'NULL::integer',
  },
  {
    key: 'coordinator_task_attachments',
    label: 'Anexos de tarefas',
    table: 'coordinator_task_attachments',
    uriCol: 'external_url',
    shaCol: 'sha256_hash',
    sizeExpr: 't.size_bytes',
    sizeTrusted: false,
    join: 'LEFT JOIN coordinator_tasks ct ON ct.id = t.task_id',
    unitExpr: 'ct.unit_id',
    extraWhere: "t.source <> 'external_link'",
    optionalShaCol: true,
  },
] as const satisfies readonly LegacySourceConfig[];

export type LegacySourceKey = (typeof LEGACY_SOURCES)[number]['key'];
type LegacySourceDef = LegacySourceConfig & { readonly key: LegacySourceKey };

function schemeWhere(src: LegacySourceDef, schemes: LegacyScheme[]) {
  const col = `t.${src.uriCol}`;
  const conds = schemes.map((s) => sql`${sql.raw(col)} LIKE ${`${s}://%`}`);
  const schemeFilter = sql`(${sql.join(conds, sql` OR `)})`;
  return src.extraWhere ? sql`(${schemeFilter} AND ${sql.raw(src.extraWhere)})` : schemeFilter;
}

function legacySourceWhere(src: LegacySourceDef, schemes: LegacyScheme[], unitId: number | null) {
  const base = schemeWhere(src, schemes);
  return unitId ? sql`${base} AND ${sql.raw(src.unitExpr)} = ${unitId}` : base;
}

export async function countLegacyObjects(
  src: LegacySourceDef,
  schemes: LegacyScheme[],
  unitId: number | null
): Promise<number> {
  const r = await db.execute(sql`
    SELECT COUNT(*)::bigint AS n FROM ${sql.raw(src.table)} t ${sql.raw(src.join)}
     WHERE ${legacySourceWhere(src, schemes, unitId)}`);
  return Number((r.rows[0] as Record<string, unknown>)?.n || 0);
}

export interface LegacyObjectRow {
  id: number;
  sha256Hash: string;
  storageUri: string;
  /** null quando a tabela não guarda o tamanho (ou guarda 0 sem garantia). */
  sizeBytes: number | null;
}

/** Próxima página de registros legados de uma fonte, em ordem de id, a partir do cursor. */
export async function listLegacyObjects(
  src: LegacySourceDef,
  opts: { schemes: LegacyScheme[]; unitId: number | null; afterId: number; limit: number }
): Promise<LegacyObjectRow[]> {
  const hasShaCol =
    !src.optionalShaCol ||
    (src.key === 'coordinator_task_attachments' ? await ensureCoordinatorTaskAttachmentsSha256(db) : true);
  const shaSelect = hasShaCol ? sql`t.${sql.raw(src.shaCol)}` : sql`''::text`;
  // Sem sha256_hash, anexos sem document_object_id não podem virar r2-enc-v1:// (a chave HMAC não guarda o hash).
  const safeClientlessGuard =
    src.key === 'coordinator_task_attachments' && !hasShaCol ? sql` AND t.document_object_id IS NOT NULL` : sql``;
  const r = await db.execute(sql`
    SELECT t.id AS id, ${shaSelect} AS sha, t.${sql.raw(src.uriCol)} AS uri, ${sql.raw(src.sizeExpr)} AS size
      FROM ${sql.raw(src.table)} t ${sql.raw(src.join)}
     WHERE ${legacySourceWhere(src, opts.schemes, opts.unitId)}${safeClientlessGuard} AND t.id > ${opts.afterId}
     ORDER BY t.id
     LIMIT ${opts.limit}`);
  return (r.rows as Array<Record<string, unknown>>).map((row) => {
    const uri = String(row.uri || '');
    const rawSha = String(row.sha || '').toLowerCase();
    // Registros sem hash (ou bancos onde sha256_hash ainda não existe): recupera do caminho quando disponível.
    const sha = /^[a-f0-9]{64}$/.test(rawSha)
      ? rawSha
      : uri.startsWith('bucket://') || uri.startsWith('r2-s3://')
        ? sha256FromBucketUri(uri) || rawSha
        : rawSha;
    const size = row.size == null ? null : Number(row.size);
    return {
      id: Number(row.id),
      sha256Hash: sha,
      storageUri: uri,
      sizeBytes: size == null || (!src.sizeTrusted && size <= 0) ? null : size,
    };
  });
}

/** storage_uri atual de um registro (para pular os que já foram migrados junto com outro). */
export async function currentStorageUri(src: LegacySourceDef, id: number): Promise<string | null> {
  const r = await db.execute(sql`SELECT ${sql.raw(src.uriCol)} AS uri FROM ${sql.raw(src.table)} WHERE id = ${id}`);
  const row = r.rows[0] as Record<string, unknown> | undefined;
  return row ? String(row.uri ?? '') : null;
}

export interface LegacyStorageReportRow {
  unitId: number | null;
  unitCode: string | null;
  source: LegacySourceKey;
  scheme: LegacyScheme;
  documents: number;
  bytes: number;
}

export async function buildLegacyStorageReport(): Promise<{
  generatedAt: string;
  rows: LegacyStorageReportRow[];
  totals: Record<LegacyScheme, { documents: number; bytes: number }>;
  bySource: Record<LegacySourceKey, { label: string; documents: number; bytes: number }>;
  migrationItemsWithLegacyUri: number;
}> {
  const parts = LEGACY_SOURCES.map((src) => sql`
    SELECT ${src.key}::text AS source, ${sql.raw(src.unitExpr)} AS unit_id,
           CASE WHEN t.${sql.raw(src.uriCol)} LIKE 'r2-s3://%' THEN 'r2-s3' ELSE 'bucket' END AS scheme,
           COUNT(*)::bigint AS documents, COALESCE(SUM(${sql.raw(src.sizeExpr)}), 0)::bigint AS bytes
      FROM ${sql.raw(src.table)} t ${sql.raw(src.join)}
     WHERE ${schemeWhere(src, ['r2-s3', 'bucket'])}
     GROUP BY 1, 2, 3`);
  const result = await db.execute(sql`
    SELECT x.source, x.unit_id, u.code AS unit_code, x.scheme, x.documents, x.bytes
      FROM (${sql.join(parts, sql` UNION ALL `)}) x
      LEFT JOIN units u ON u.id = x.unit_id
     ORDER BY x.unit_id NULLS LAST, x.source, x.scheme`);
  const rows: LegacyStorageReportRow[] = (result.rows as Array<Record<string, unknown>>).map((r) => ({
    unitId: r.unit_id == null ? null : Number(r.unit_id),
    unitCode: r.unit_code == null ? null : String(r.unit_code),
    source: String(r.source) as LegacySourceKey,
    scheme: String(r.scheme) as LegacyScheme,
    documents: Number(r.documents),
    bytes: Number(r.bytes),
  }));
  const totals: Record<LegacyScheme, { documents: number; bytes: number }> = {
    'r2-s3': { documents: 0, bytes: 0 },
    bucket: { documents: 0, bytes: 0 },
  };
  const bySource = Object.fromEntries(
    LEGACY_SOURCES.map((s) => [s.key, { label: s.label, documents: 0, bytes: 0 }])
  ) as Record<LegacySourceKey, { label: string; documents: number; bytes: number }>;
  for (const r of rows) {
    totals[r.scheme].documents += r.documents;
    totals[r.scheme].bytes += r.bytes;
    bySource[r.source].documents += r.documents;
    bySource[r.source].bytes += r.bytes;
  }
  const [items] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(vaultMigrationItems)
    .where(or(like(vaultMigrationItems.storageUri, 'r2-s3://%'), like(vaultMigrationItems.storageUri, 'bucket://%')));
  return { generatedAt: new Date().toISOString(), rows, totals, bySource, migrationItemsWithLegacyUri: Number(items?.n || 0) };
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

/** Versão assíncrona de sealChunkEncrypted que usa o pool de worker_threads para blocos grandes. */
export async function sealChunkEncryptedAsync(plain: Buffer, sha256Hash: string): Promise<Buffer> {
  const P = R2_MIGRATION_PART_BYTES;
  const partCount = Math.max(1, Math.ceil(plain.length / P));
  const sealedParts: Buffer[] = [];
  for (let part = 1; part <= partCount; part++) {
    sealedParts.push(await encryptR2MigrationPartAsync(plain.subarray((part - 1) * P, part * P), sha256Hash, part));
  }
  const sealed = Buffer.concat(sealedParts);
  if (sealed.length !== r2MigrationCipherSize(plain.length)) throw new Error('Tamanho criptografado inesperado.');
  return sealed;
}

let coordinatorTaskAttachmentsHasSha256Cache: boolean | null = null;
let forceNoTaskAttSha256ForTest = false;

async function coordinatorTaskAttachmentsHasSha256(
  executor: Pick<typeof db, 'execute'>
): Promise<boolean> {
  if (forceNoTaskAttSha256ForTest) return false;
  if (coordinatorTaskAttachmentsHasSha256Cache === true) return true;
  const r = await executor.execute(sql`
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'coordinator_task_attachments'
       AND column_name = 'sha256_hash'
     LIMIT 1`);
  const exists = r.rows.length > 0;
  if (exists) coordinatorTaskAttachmentsHasSha256Cache = true;
  return exists;
}

/**
 * Garante que coordinator_task_attachments.sha256_hash exista antes de migrar anexos de tarefa
 * para r2-enc-v1:// (chaves opacas não trazem o SHA-256 na URI). Se o papel do banco não puder
 * executar ALTER TABLE, devolve false sem derrubar o reenvio das demais tabelas.
 */
async function ensureCoordinatorTaskAttachmentsSha256(
  executor: Pick<typeof db, 'execute'>
): Promise<boolean> {
  if (await coordinatorTaskAttachmentsHasSha256(executor)) return true;
  if (forceNoTaskAttSha256ForTest) return false;
  try {
    await executor.execute(sql`
      ALTER TABLE coordinator_task_attachments
        ADD COLUMN IF NOT EXISTS sha256_hash text NOT NULL DEFAULT ''`);
    coordinatorTaskAttachmentsHasSha256Cache = true;
    return true;
  } catch {
    return coordinatorTaskAttachmentsHasSha256(executor);
  }
}

export const __reencryptTesting = {
  setForceNoTaskAttSha256(v: boolean) {
    forceNoTaskAttSha256ForTest = v;
  },
};

/** Conta referências que ainda apontam para o objeto antigo em qualquer tabela com arquivo. */
async function countRemainingReferences(oldUri: string): Promise<number> {
  const r = await db.execute(sql`
    SELECT (SELECT COUNT(*) FROM document_objects WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM vault_migration_items WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM communication_archives WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM company_legal_process_attachments WHERE storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM whatsapp_messages WHERE media_storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM whatsapp_call_logs WHERE recording_storage_uri = ${oldUri})
         + (SELECT COUNT(*) FROM backup_executions WHERE local_vault_uri = ${oldUri})
         -- Atualizados junto em repointReferences; impedem apagar o antigo se algum registro não for convertido.
         + (SELECT COUNT(*) FROM coordinator_task_attachments WHERE external_url = ${oldUri} AND source <> 'external_link')
         + (SELECT COUNT(*) FROM collection_notes
             WHERE jsonb_typeof(attachments_json) = 'array'
               AND attachments_json @> ${JSON.stringify([{ storageUri: oldUri }])}::jsonb) AS n`);
  return Number((r.rows[0] as Record<string, unknown>)?.n || 0);
}

export type ReencryptOutcome =
  | { status: 'migrated'; recordsUpdated: number; bytes: number; oldObjectDeleted: boolean; oldObjectKept?: string }
  | { status: 'failed'; error: string };

/**
 * Aponta para o objeto novo todos os registros (de qualquer tabela) que usavam o objeto antigo.
 * Registros sem hash recebem o hash conferido; registros com hash diferente ficam como estão
 * (e, por ainda referenciarem o objeto antigo, impedem que ele seja apagado).
 */
async function repointReferences(oldUri: string, newUri: string, sha: string): Promise<number> {
  // Garante a coluna sha256_hash fora da transação (falha de permissão DDL não aborta o UPDATE).
  const hasTaskAttSha = await ensureCoordinatorTaskAttachmentsSha256(db);
  return db.transaction(async (tx) => {
    let total = 0;
    const docs = await tx
      .update(documentObjects)
      .set({ storageUri: newUri, encryptionKeyVersion: R2_MIGRATION_KEY_VERSION, lastSyncedAt: new Date() })
      .where(and(eq(documentObjects.storageUri, oldUri), sql`lower(${documentObjects.sha256Hash}) = ${sha}`))
      .returning({ id: documentObjects.id });
    total += docs.length;
    await tx
      .update(vaultMigrationItems)
      .set({ storageUri: newUri, encryptionKeyVersion: R2_MIGRATION_KEY_VERSION, updatedAt: new Date() })
      .where(eq(vaultMigrationItems.storageUri, oldUri));
    for (const src of LEGACY_SOURCES) {
      if (src.key === 'document_objects' || src.key === 'coordinator_task_attachments') continue;
      const r = await tx.execute(sql`
        UPDATE ${sql.raw(src.table)}
           SET ${sql.raw(src.uriCol)} = ${newUri},
               ${sql.raw(src.shaCol)} = ${sha}
         WHERE ${sql.raw(src.uriCol)} = ${oldUri}
           AND (${sql.raw(src.shaCol)} IS NULL OR ${sql.raw(src.shaCol)} = '' OR lower(${sql.raw(src.shaCol)}) = ${sha})
        RETURNING id`);
      total += r.rows.length;
    }
    // Defesa em profundidade: se sha256_hash não existir, nunca sobrescreve anexos sem document_object_id
    // (sem hash salvo em lugar nenhum, o objeto r2-enc-v1:// ficaria irrecuperável).
    const taskAtts = hasTaskAttSha
      ? await tx.execute(sql`
          UPDATE coordinator_task_attachments
             SET external_url = ${newUri},
                 sha256_hash = ${sha}
           WHERE external_url = ${oldUri}
             AND source <> 'external_link'
             AND (sha256_hash IS NULL OR sha256_hash = '' OR lower(sha256_hash) = ${sha})
          RETURNING id`)
      : await tx.execute(sql`
          UPDATE coordinator_task_attachments
             SET external_url = ${newUri}
           WHERE external_url = ${oldUri}
             AND source <> 'external_link'
             AND document_object_id IS NOT NULL
          RETURNING id`);
    total += taskAtts.rows.length;
    const noteAtts = await tx.execute(sql`
      UPDATE collection_notes
         SET attachments_json = COALESCE(
               (
                 SELECT jsonb_agg(
                   CASE
                     WHEN elem->>'storageUri' = ${oldUri}
                       THEN jsonb_set(elem, '{storageUri}', to_jsonb(${newUri}::text), false)
                     ELSE elem
                   END
                   ORDER BY ord
                 )
                 FROM jsonb_array_elements(attachments_json) WITH ORDINALITY AS t(elem, ord)
               ),
               '[]'::jsonb
             ),
             updated_at = now()
       WHERE jsonb_typeof(attachments_json) = 'array'
         AND attachments_json @> ${JSON.stringify([{ storageUri: oldUri }])}::jsonb
      RETURNING id`);
    total += noteAtts.rows.length;
    return total;
  });
}

/**
 * Converte um objeto legado (r2-s3:// ou bucket://) para r2-enc-v1://, seja qual for a tabela
 * de onde ele veio. `sizeBytes` null = tamanho desconhecido no cadastro (só o SHA-256 é conferido).
 */
export async function reencryptLegacyObject(
  cfg: CloudflareR2Config,
  obj: { sha256Hash: string; storageUri: string; sizeBytes: number | null }
): Promise<ReencryptOutcome> {
  const oldUri = obj.storageUri;
  const expectedSha = String(obj.sha256Hash || '').toLowerCase();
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
  if (obj.sizeBytes != null && Number(obj.sizeBytes) !== plain.length) {
    return { status: 'failed', error: 'Tamanho do conteúdo diverge do cadastro; nada foi alterado.' };
  }

  // 3. Cifra por bloco e grava na chave opaca (reaproveita se já existir com o tamanho certo).
  const newKey = migrationObjectKey(expectedSha);
  const newUri = `${R2_CHUNK_ENCRYPTED_SCHEME}${cfg.bucketName}/${newKey}`;
  const cipherSize = r2MigrationCipherSize(plain.length);
  const existingSize = await headR2ObjectSize(cfg, cfg.bucketName, newKey);
  if (existingSize !== cipherSize) {
    await putChunkEncryptedObject(cfg, newKey, await sealChunkEncryptedAsync(plain, expectedSha));
  }

  // 4. Relê o objeto novo, descriptografa e confere o SHA-256 (getBucketObjectBuffer lança se divergir).
  const roundTrip = await getBucketObjectBuffer(expectedSha, newUri);
  if (!roundTrip || roundTrip.length !== plain.length) {
    return { status: 'failed', error: 'Conferência do objeto criptografado falhou; cadastro mantido.' };
  }

  // 5. Atualiza o cadastro em todas as tabelas que apontavam para o mesmo objeto antigo.
  const recordsUpdated = await repointReferences(oldUri, newUri, expectedSha);

  // 6. Apaga o objeto antigo do R2 só depois da conferência e só se nada mais apontar para ele.
  //    Arquivos locais (bucket://) nunca são apagados.
  if (!isPlainR2) return { status: 'migrated', recordsUpdated, bytes: plain.length, oldObjectDeleted: false };
  const remaining = await countRemainingReferences(oldUri);
  if (remaining > 0) {
    return { status: 'migrated', recordsUpdated, bytes: plain.length, oldObjectDeleted: false, oldObjectKept: `${remaining} referência(s) ainda usam o objeto antigo.` };
  }
  try {
    await deleteLegacyPlainR2Object(cfg, oldUri, expectedSha);
  } catch (err) {
    // O cadastro já aponta para o objeto criptografado; só a limpeza do antigo falhou.
    const msg = err instanceof Error ? err.message : String(err);
    return { status: 'migrated', recordsUpdated, bytes: plain.length, oldObjectDeleted: false, oldObjectKept: `Objeto antigo não apagado: ${msg}` };
  }
  return { status: 'migrated', recordsUpdated, bytes: plain.length, oldObjectDeleted: true };
}
