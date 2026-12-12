/**
 * Limite de nomes de pastas/arquivos enviados ao R2.
 * Nomes acima de 250 caracteres são reduzidos: removem-se acentos/cedilhas, espaços duplicados
 * e palavras repetidas; depois o texto é cortado da direita para a esquerda. Um sufixo curto
 * derivado do nome original (~xxxxxxxx) impede que dois nomes longos distintos virem o mesmo nome.
 */
export const MAX_FOLDER_NAME_CHARS = 250;
export const SHORTENED_FOLDER_NAME_CHARS = 250;

function fnv1a32(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of text) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function stripAccents(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '');
}

function removeRepeatedWords(text: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const word of text.split(/\s+/u)) {
    const key = word.toLocaleLowerCase('pt-BR').replace(/[^\p{L}\p{N}]/gu, '');
    if (key.length >= 3 && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(word);
  }
  return out.join(' ');
}

function shortenName(name: string, isFile: boolean): string {
  const original = String(name ?? '').normalize('NFC');
  const chars = Array.from(original);
  if (chars.length <= MAX_FOLDER_NAME_CHARS) return original;

  const dot = isFile ? original.lastIndexOf('.') : -1;
  const rawExt = dot > 0 ? original.slice(dot) : '';
  const ext = Array.from(stripAccents(rawExt)).slice(0, 16).join('');
  const stemSource = dot > 0 ? original.slice(0, dot) : original;
  const cleaned = removeRepeatedWords(stripAccents(stemSource).replace(/\s+/gu, ' ').trim());
  const suffix = `~${fnv1a32(original)}`;
  const budget = MAX_FOLDER_NAME_CHARS - suffix.length - Array.from(ext).length;
  const stem = Array.from(cleaned).slice(0, Math.max(1, budget)).join('').replace(/[\s._-]+$/u, '');
  return `${stem || 'item'}${suffix}${ext}`;
}

/** Reduz um nome de pasta com mais de 250 caracteres para no máximo 250. */
export function limitFolderName(name: string): string {
  return shortenName(name, false);
}

/** Reduz um nome de arquivo com mais de 250 caracteres para no máximo 250, preservando a extensão. */
export function limitFileName(name: string): string {
  return shortenName(name, true);
}

/** Aplica o limite a todos os segmentos; o último segmento é tratado como arquivo. */
export function limitFolderSegments(segments: string[], lastIsFile = true): string[] {
  return segments.map((s, i) => (lastIsFile && i === segments.length - 1 ? limitFileName(s) : limitFolderName(s)));
}

/** Aplica o limite a um caminho "a/b/c" composto apenas de pastas. */
export function limitFolderPath(path: string): string {
  return String(path ?? '')
    .split('/')
    .map((s) => limitFolderName(s))
    .join('/');
}

/** Gera o nome da versão N (A.pdf -> A_V2.pdf) mantendo o limite de 250 caracteres. */
export function versionedFileName(fileName: string, version: number): string {
  const clean = limitFileName(fileName);
  if (version < 2) return clean;
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  const tag = `_V${version}`;
  const budget = MAX_FOLDER_NAME_CHARS - tag.length - Array.from(ext).length;
  return `${Array.from(stem).slice(0, Math.max(1, budget)).join('')}${tag}${ext}`;
}
