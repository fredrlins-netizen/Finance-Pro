import crypto from 'node:crypto';

export const R2_MIGRATION_KEY_VERSION = 1;
export const R2_MIGRATION_PART_BYTES = 8 * 1024 * 1024;
const MAX_SEGMENT_CHARS = 250;

function masterKey(version = R2_MIGRATION_KEY_VERSION): Buffer {
  const raw = process.env[`R2_MIGRATION_MASTER_KEY_V${version}`]?.trim();
  if (!raw) throw new Error(`Chave mestra R2 v${version} não configurada.`);
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== raw.replace(/=+$/, '')) {
    throw new Error(`R2_MIGRATION_MASTER_KEY_V${version} precisa conter 32 bytes em Base64.`);
  }
  return key;
}

function deriveKey(purpose: string, version = R2_MIGRATION_KEY_VERSION, salt?: Buffer): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', masterKey(version), salt || Buffer.from(`financepro:r2:v${version}`), Buffer.from(purpose), 32)
  );
}

export function deriveR2MigrationFileKey(sha256Hash: string, version = R2_MIGRATION_KEY_VERSION): Buffer {
  const hash = String(sha256Hash || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('SHA-256 inválido para derivação da chave do arquivo.');
  return deriveKey('r2-file-chunk-aes-256-gcm-v1', version, Buffer.from(hash, 'hex'));
}

export function deriveR2MigrationIv(fileKey: Buffer, partNumber: number): Buffer {
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
    throw new Error('Número de bloco R2 inválido.');
  }
  return crypto.createHmac('sha256', fileKey).update(`r2-migration-part-v1:${partNumber}`).digest().subarray(0, 12);
}

export function encryptR2MigrationPart(plain: Buffer, sha256Hash: string, partNumber: number, version = R2_MIGRATION_KEY_VERSION): Buffer {
  const key = deriveR2MigrationFileKey(sha256Hash, version);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, deriveR2MigrationIv(key, partNumber));
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

export function decryptR2MigrationPart(cipherTextAndTag: Buffer, sha256Hash: string, partNumber: number, version = R2_MIGRATION_KEY_VERSION): Buffer {
  if (cipherTextAndTag.length < 16) throw new Error('Bloco criptografado R2 incompleto.');
  const key = deriveR2MigrationFileKey(sha256Hash, version);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, deriveR2MigrationIv(key, partNumber));
  decipher.setAuthTag(cipherTextAndTag.subarray(-16));
  return Buffer.concat([decipher.update(cipherTextAndTag.subarray(0, -16)), decipher.final()]);
}

export function r2MigrationCipherSize(plainBytes: number, partBytes = R2_MIGRATION_PART_BYTES): number {
  if (!Number.isSafeInteger(plainBytes) || plainBytes < 0) throw new Error('Tamanho de arquivo inválido.');
  return plainBytes + Math.ceil(plainBytes / partBytes) * 16;
}

export function migrationObjectKey(sha256Hash: string, version = R2_MIGRATION_KEY_VERSION): string {
  const hash = String(sha256Hash || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('SHA-256 inválido.');
  const opaque = crypto.createHmac('sha256', deriveKey('r2-object-key-hmac-v1', version))
    .update(`sha256:${hash}`)
    .digest('hex');
  return `bucketdainvicta/objects/${opaque.slice(0, 2)}/${opaque}.enc`;
}

export function folderNodeId(unitId: number, folderPath: string): string {
  if (!Number.isSafeInteger(unitId) || unitId < 1) throw new Error('Unidade inválida para o vínculo da pasta.');
  const canonical = String(folderPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
  const opaque = crypto.createHmac('sha256', deriveKey('r2-folder-node-hmac-v1'))
    .update(`${unitId}:${canonical.normalize('NFC').toLocaleLowerCase('pt-BR')}`)
    .digest('hex');
  return `v1_${opaque}`;
}

export function folderNodeIdsForPath(unitId: number, folderPath: string): string[] {
  const segments = String(folderPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  const ids: string[] = [];
  for (let i = 1; i <= segments.length; i++) ids.push(folderNodeId(unitId, segments.slice(0, i).join('/')));
  return ids;
}

export function normalizeR2Segment(input: string, isFile = false): string {
  const original = String(input || '').replace(/[\\/]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const decomposed = original.normalize('NFKD').replace(/\p{M}/gu, '');
  const collapsed = decomposed.replace(/\s+/gu, ' ').replace(/\.{2,}/gu, '.').trim().replace(/[. ]+$/u, '');
  const extIndex = isFile ? collapsed.lastIndexOf('.') : -1;
  const extension = extIndex > 0 ? collapsed.slice(extIndex) : '';
  let stem = extension ? collapsed.slice(0, extIndex) : collapsed;
  const lossy = collapsed !== original;
  const suffix = lossy || Array.from(original).length > MAX_SEGMENT_CHARS
    ? `~${crypto.createHmac('sha256', deriveKey('r2-name-collision-hmac-v1')).update(original).digest('hex').slice(0, 8)}`
    : '';
  const maxExt = Math.min(Array.from(extension).length, 32);
  const safeExt = Array.from(extension).slice(0, maxExt).join('');
  const budget = Math.max(1, MAX_SEGMENT_CHARS - Array.from(safeExt).length - Array.from(suffix).length);
  stem = Array.from(stem).slice(0, budget).join('').replace(/[. ]+$/u, '');
  const result = `${stem || 'arquivo'}${suffix}${safeExt}`.slice(0, MAX_SEGMENT_CHARS);
  return result || 'arquivo';
}

export function versionedR2FileName(fileName: string, version: number): string {
  if (version < 2) return normalizeR2Segment(fileName, true);
  const clean = normalizeR2Segment(fileName, true);
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  const suffix = `_V${version}`;
  return `${Array.from(stem).slice(0, Math.max(1, MAX_SEGMENT_CHARS - suffix.length - Array.from(ext).length)).join('')}${suffix}${ext}`;
}
