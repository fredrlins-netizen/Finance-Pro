export const R2_PART_BYTES = 8 * 1024 * 1024;
export const R2_MAX_PARTS = 10_000;
export const R2_MAX_TRANSFER_FILE_BYTES = R2_PART_BYTES * R2_MAX_PARTS;

export function migrationObjectKey(hash: string): string {
  if (!/^[a-f0-9]{64}$/i.test(hash)) throw new Error('SHA-256 inválido.');
  const clean = hash.toLowerCase();
  return `bucketdainvicta/objects/${clean.slice(0, 2)}/${clean}.bin`;
}

export function validateTransferSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > R2_MAX_TRANSFER_FILE_BYTES) {
    throw new Error('Tamanho inválido ou acima de 78,125 GiB por arquivo nesta rotina.');
  }
}

export function validPartNumbers(parts: unknown): parts is number[] {
  return Array.isArray(parts) && parts.length > 0 && parts.length <= 100 &&
    parts.every((p) => Number.isInteger(p) && p >= 1 && p <= R2_MAX_PARTS) &&
    new Set(parts).size === parts.length;
}

export function migrationHasPending(counts: { unmatched: number; failed: number; awaiting: number; blocked: number }) {
  return counts.unmatched + counts.failed + counts.awaiting + counts.blocked > 0;
}
