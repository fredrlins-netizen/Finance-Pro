import { limitFolderName } from './folderNameLimit.ts';

/**
 * Caminhos de pasta usados nas regras de permissão.
 *
 * A migração R2 grava as pastas já reduzidas (nomes > 250 caracteres viram "nome~hash") e o
 * folder_node_id é calculado sobre esse caminho (NFC + minúsculas). Uma regra cadastrada com o
 * nome original (longo, com acentos em NFD vindos do macOS, maiúsculas diferentes etc.) precisa
 * continuar valendo para os arquivos migrados — senão uma regra "negar" deixaria de bloquear.
 */

function cleanPath(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
}

function canonicalSegments(raw: string | null | undefined, form: 'NFC' | 'NFD'): string[] {
  return cleanPath(raw)
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    // Aplica o mesmo limite de 250 caracteres da migração; nomes curtos ficam iguais.
    .map((s) => limitFolderName(s.normalize(form)).normalize('NFC').toLocaleLowerCase('pt-BR'));
}

/** Chave canônica de uma pasta: segmentos reduzidos como na migração, em NFC e minúsculas. */
export function canonicalFolderKey(raw: string | null | undefined): string {
  return canonicalSegments(raw, 'NFC').join('/');
}

/**
 * Chaves possíveis para o prefixo de uma regra. A redução de nomes longos depende da forma
 * Unicode recebida (NFC ou NFD), então as duas variantes são consideradas.
 */
const keyCache = new Map<string, string[]>();
const KEY_CACHE_MAX = 20_000;

export function canonicalRulePrefixKeys(raw: string | null | undefined): string[] {
  const input = String(raw || '');
  const cached = keyCache.get(input);
  if (cached) return cached;
  const keys = [...new Set([canonicalSegments(input, 'NFC').join('/'), canonicalSegments(input, 'NFD').join('/')])];
  if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
  keyCache.set(input, keys);
  return keys;
}

/** Caminho da regra como a migração o gravaria (nomes reduzidos, NFC), base do folder_node_id. */
export function migratedFolderPath(raw: string | null | undefined): string {
  return cleanPath(raw)
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => limitFolderName(s.normalize('NFC')))
    .join('/');
}

/** Verdadeiro quando a pasta do documento é a pasta da regra ou uma subpasta dela. */
export function folderKeyMatchesPrefix(docFolderRaw: string | null | undefined, rulePrefixRaw: string | null | undefined): boolean {
  const ruleKeys = canonicalRulePrefixKeys(rulePrefixRaw);
  if (ruleKeys.includes('')) return true; // regra aplicada à unidade inteira
  const docKeys = canonicalRulePrefixKeys(docFolderRaw);
  if (docKeys.includes('')) return false;
  return ruleKeys.some((prefix) => docKeys.some((doc) => doc === prefix || doc.startsWith(`${prefix}/`)));
}

/** Profundidade (número de pastas) do prefixo — usada para que a regra mais específica vença. */
export function folderPrefixDepth(raw: string | null | undefined): number {
  return canonicalFolderKey(raw).split('/').filter(Boolean).length;
}

/** Pasta de permissão do documento migrado: caminho na unidade ou subpasta dentro da admissão. */
export function permissionFolderOf(doc: { unitFolderPath?: string | null; relativeSubpath?: string | null; admissionId?: number | null }): string {
  const unitFolder = cleanPath(doc.unitFolderPath);
  if (unitFolder) return unitFolder;
  const rel = cleanPath(doc.relativeSubpath);
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  return doc.admissionId ? cleanPath(`ADM-${doc.admissionId}/${dir}`) : dir;
}
