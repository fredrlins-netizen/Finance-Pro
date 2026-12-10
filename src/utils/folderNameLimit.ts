/** Nomes de pasta acima deste limite (260) são encurtados antes da cópia para o R2. */
export const MAX_FOLDER_NAME_CHARS = 260;
export const SHORTENED_FOLDER_NAME_CHARS = 258;

/**
 * Encurta um nome de pasta com mais de 260 caracteres para 258,
 * cortando da direita para a esquerda (preserva o início, onde ficam códigos de unidade/contrato).
 */
export function limitFolderName(name: string): string {
  const chars = Array.from(String(name ?? ''));
  if (chars.length <= MAX_FOLDER_NAME_CHARS) return String(name ?? '');
  const cut = chars.slice(0, SHORTENED_FOLDER_NAME_CHARS).join('').replace(/[\s.]+$/u, '');
  return cut || chars.slice(0, SHORTENED_FOLDER_NAME_CHARS).join('');
}

/** Aplica o limite a todos os segmentos de pasta, mantendo o último segmento (nome do arquivo) intacto. */
export function limitFolderSegments(segments: string[], lastIsFile = true): string[] {
  return segments.map((s, i) => (lastIsFile && i === segments.length - 1 ? s : limitFolderName(s)));
}

/** Aplica o limite a um caminho "a/b/c" composto apenas de pastas. */
export function limitFolderPath(path: string): string {
  return String(path ?? '')
    .split('/')
    .map((s) => limitFolderName(s))
    .join('/');
}
