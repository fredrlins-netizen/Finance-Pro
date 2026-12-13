import crypto from 'node:crypto';
import {
  getR2CryptoWorkerPoolStats,
  runR2CryptoJob,
  shutdownR2CryptoWorkerPool,
  type R2CryptoWorkerJobOptions,
} from './r2CryptoWorkerPool.ts';

export { getR2CryptoWorkerPoolStats, shutdownR2CryptoWorkerPool, type R2CryptoWorkerJobOptions };

export const R2_MIGRATION_KEY_VERSION = 1;
export const R2_MIGRATION_PART_BYTES = 8 * 1024 * 1024;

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

function encryptPartWithKeyIv(plain: Buffer, key: Buffer, iv: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function decryptPartWithKeyIv(cipherTextAndTag: Buffer, key: Buffer, iv: Buffer): Buffer {
  if (cipherTextAndTag.length < 16) throw new Error('Bloco criptografado R2 incompleto.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(cipherTextAndTag.subarray(-16));
  return Buffer.concat([decipher.update(cipherTextAndTag.subarray(0, -16)), decipher.final()]);
}

/**
 * Versão assíncrona de encryptR2MigrationPart: desloca blocos grandes (ex.: 8 MB) para o pool
 * limitado de worker_threads com fallback síncrono seguro, evitando travar o event loop.
 */
export async function encryptR2MigrationPartAsync(
  plain: Buffer,
  sha256Hash: string,
  partNumber: number,
  version = R2_MIGRATION_KEY_VERSION,
  options?: R2CryptoWorkerJobOptions
): Promise<Buffer> {
  const key = deriveR2MigrationFileKey(sha256Hash, version);
  const iv = deriveR2MigrationIv(key, partNumber);
  return runR2CryptoJob('encrypt', key, iv, plain, () => encryptPartWithKeyIv(plain, key, iv), options);
}

/**
 * Versão assíncrona de decryptR2MigrationPart: desloca blocos grandes (ex.: 8 MB) para o pool
 * limitado de worker_threads com fallback síncrono seguro, mantendo verificação GCM idêntica.
 */
export async function decryptR2MigrationPartAsync(
  cipherTextAndTag: Buffer,
  sha256Hash: string,
  partNumber: number,
  version = R2_MIGRATION_KEY_VERSION,
  options?: R2CryptoWorkerJobOptions
): Promise<Buffer> {
  if (cipherTextAndTag.length < 16) throw new Error('Bloco criptografado R2 incompleto.');
  const key = deriveR2MigrationFileKey(sha256Hash, version);
  const iv = deriveR2MigrationIv(key, partNumber);
  return runR2CryptoJob('decrypt', key, iv, cipherTextAndTag, () => decryptPartWithKeyIv(cipherTextAndTag, key, iv), options);
}

export function r2MigrationCipherSize(plainBytes: number, partBytes = R2_MIGRATION_PART_BYTES): number {
  if (!Number.isSafeInteger(plainBytes) || plainBytes < 0) throw new Error('Tamanho de arquivo inválido.');
  // Arquivo vazio ainda gera 1 bloco (só a tag GCM de 16 bytes), igual ao envio do navegador.
  return plainBytes + Math.max(1, Math.ceil(plainBytes / partBytes)) * 16;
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

/** Cadeia de pastas (raiz → pasta final) com IDs HMAC opacos, como gravada em document_folder_nodes. */
export function folderNodeChain(unitId: number, folderPath: string): Array<{ id: string; parentId: string | null; name: string; path: string }> {
  const segments = String(folderPath || '').replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
  const chain: Array<{ id: string; parentId: string | null; name: string; path: string }> = [];
  let parentId: string | null = null;
  for (let i = 0; i < segments.length; i++) {
    const path = segments.slice(0, i + 1).join('/');
    const id = folderNodeId(unitId, path);
    chain.push({ id, parentId, name: segments[i], path });
    parentId = id;
  }
  return chain;
}
