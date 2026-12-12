import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';

const MAX_SINGLE_VALUE_CHARS = 64 * 1024 * 1024;
const MAX_KEY_CHARS = 64 * 1024;

export interface BackupJsonStreamHandlers {
  onRootField?: (key: string, value: unknown) => void | Promise<void>;
  onTablesStart?: () => void | Promise<void>;
  onTableStart?: (tableName: string) => void | Promise<void>;
  onTableRow?: (tableName: string, row: unknown) => void | Promise<void>;
  onTableEnd?: (tableName: string) => void | Promise<void>;
  onTableNonArray?: (tableName: string, value: unknown) => void | Promise<void>;
  onTablesEnd?: () => void | Promise<void>;
}

/**
 * Detecta automaticamente se o stream de entrada está compactado em gzip (magic bytes 0x1f 0x8b)
 * e entrega os bytes JSON descompactados em streaming, mantendo memória constante.
 */
export async function* openDecodedBackupStream(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const iterator = source[Symbol.asyncIterator]();
  const initialChunks: Buffer[] = [];
  let initialBytes = 0;

  try {
    while (initialBytes < 2) {
      const next = await iterator.next();
      if (next.done) break;
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      if (chunk.length === 0) continue;
      initialChunks.push(chunk);
      initialBytes += chunk.length;
    }

    if (initialBytes === 0) {
      return;
    }

    const prefix = initialChunks.length === 1 ? initialChunks[0] : Buffer.concat(initialChunks);
    const isGzip = prefix.length >= 2 && prefix[0] === 0x1f && prefix[1] === 0x8b;

    if (!isGzip) {
      yield prefix;
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        if (chunk.length > 0) yield chunk;
      }
      return;
    }

    async function* replayAll(): AsyncGenerator<Buffer> {
      yield prefix;
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        if (chunk.length > 0) yield chunk;
      }
    }

    const readable = Readable.from(replayAll());
    const gunzip = zlib.createGunzip();
    const onSourceError = (err: Error) => {
      gunzip.destroy(err);
    };
    readable.on('error', onSourceError);
    readable.pipe(gunzip);

    try {
      for await (const chunk of gunzip) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length > 0) yield buf;
      }
    } finally {
      readable.off('error', onSourceError);
      readable.unpipe(gunzip);
      readable.destroy();
      gunzip.destroy();
    }
  } finally {
    if (typeof iterator.return === 'function') {
      await iterator.return().catch(() => {});
    }
  }
}

type ParserState =
  | 'START'
  | 'ROOT_KEY_OR_END'
  | 'ROOT_KEY_REQUIRED'
  | 'ROOT_AFTER_KEY'
  | 'ROOT_VALUE_START'
  | 'ROOT_AFTER_VALUE'
  | 'TABLES_KEY_OR_END'
  | 'TABLES_KEY_REQUIRED'
  | 'TABLES_AFTER_KEY'
  | 'TABLES_VALUE_START'
  | 'TABLES_AFTER_VALUE'
  | 'TABLE_ARRAY_ELEM_OR_END'
  | 'TABLE_ARRAY_ELEM_REQUIRED'
  | 'TABLE_ARRAY_AFTER_ELEM'
  | 'CAPTURE_KEY'
  | 'CAPTURE_VALUE'
  | 'END';

type KeyTarget = 'root' | 'tables';
type ValueTarget = 'root' | 'table_row' | 'table_non_array';
type ValueKind = 'composite' | 'string' | 'primitive';

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDelimiterCode(code: number): boolean {
  return isWhitespaceCode(code) || code === 0x2c || code === 0x7d || code === 0x5d; // ws, ',', '}', ']'
}

/**
 * Parser JSON incremental específico para o envelope de backup do FinancePro.
 * Faz streaming das linhas dentro de `tables.<nomeTabela>[]` uma por uma sem
 * materializar o objeto `tables` completo na memória.
 */
export async function parseBackupJsonStream(
  chunks: AsyncIterable<Buffer>,
  handlers: BackupJsonStreamHandlers
): Promise<void> {
  const decoder = new StringDecoder('utf8');
  let state: ParserState = 'START';
  let sawFirstChar = false;

  // Estado para captura de chaves JSON ("...")
  let keyTarget: KeyTarget = 'root';
  let keyParts: string[] = [];
  let keyChars = 0;
  let keyEscaped = false;

  // Estado para captura de valores JSON
  let valueTarget: ValueTarget = 'root';
  let valueKind: ValueKind = 'composite';
  let valueParts: string[] = [];
  let valueChars = 0;
  let valueDepth = 0;
  let valueInString = false;
  let valueEscaped = false;

  let currentRootKey = '';
  let currentTableName = '';

  const startKeyCapture = (target: KeyTarget) => {
    keyTarget = target;
    keyParts = ['"'];
    keyChars = 1;
    keyEscaped = false;
    state = 'CAPTURE_KEY';
  };

  const startValueCapture = (target: ValueTarget, firstChar: string) => {
    valueTarget = target;
    valueParts = [firstChar];
    valueChars = 1;
    valueEscaped = false;
    if (firstChar === '{' || firstChar === '[') {
      valueKind = 'composite';
      valueDepth = 1;
      valueInString = false;
    } else if (firstChar === '"') {
      valueKind = 'string';
      valueDepth = 0;
      valueInString = true;
    } else {
      valueKind = 'primitive';
      valueDepth = 0;
      valueInString = false;
    }
    state = 'CAPTURE_VALUE';
  };

  const finishValueCapture = async () => {
    const raw = valueParts.length === 1 ? valueParts[0] : valueParts.join('');
    valueParts = [];
    valueChars = 0;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Arquivo de backup inválido ou corrompido (JSON malformado).');
    }

    if (valueTarget === 'root') {
      await handlers.onRootField?.(currentRootKey, parsed);
      state = 'ROOT_AFTER_VALUE';
    } else if (valueTarget === 'table_row') {
      await handlers.onTableRow?.(currentTableName, parsed);
      state = 'TABLE_ARRAY_AFTER_ELEM';
    } else {
      await handlers.onTableNonArray?.(currentTableName, parsed);
      state = 'TABLES_AFTER_VALUE';
    }
  };

  const processText = async (text: string): Promise<void> => {
    let i = 0;
    const len = text.length;

    while (i < len) {
      if (!sawFirstChar) {
        sawFirstChar = true;
        if (text.charCodeAt(0) === 0xfeff) {
          i = 1;
          continue;
        }
      }

      if (state === 'CAPTURE_KEY') {
        const sliceStart = i;
        let closed = false;
        while (i < len) {
          const ch = text[i];
          i++;
          if (keyEscaped) {
            keyEscaped = false;
          } else if (ch === '\\') {
            keyEscaped = true;
          } else if (ch === '"') {
            closed = true;
            break;
          }
        }
        const piece = text.slice(sliceStart, i);
        keyChars += piece.length;
        if (keyChars > MAX_KEY_CHARS) {
          throw new Error('Arquivo de backup inválido ou corrompido (chave JSON excede limite permitido).');
        }
        keyParts.push(piece);
        if (closed) {
          const rawKey = keyParts.length === 1 ? keyParts[0] : keyParts.join('');
          keyParts = [];
          keyChars = 0;
          let decodedKey: string;
          try {
            decodedKey = JSON.parse(rawKey);
          } catch {
            throw new Error('Arquivo de backup inválido ou corrompido (chave JSON malformada).');
          }
          if (keyTarget === 'root') {
            currentRootKey = decodedKey;
            state = 'ROOT_AFTER_KEY';
          } else {
            currentTableName = decodedKey;
            state = 'TABLES_AFTER_KEY';
          }
        }
        continue;
      }

      if (state === 'CAPTURE_VALUE') {
        const sliceStart = i;
        let finished = false;

        if (valueKind === 'composite') {
          while (i < len) {
            const ch = text[i];
            i++;
            if (valueInString) {
              if (valueEscaped) {
                valueEscaped = false;
              } else if (ch === '\\') {
                valueEscaped = true;
              } else if (ch === '"') {
                valueInString = false;
              }
            } else if (ch === '"') {
              valueInString = true;
            } else if (ch === '{' || ch === '[') {
              valueDepth++;
            } else if (ch === '}' || ch === ']') {
              valueDepth--;
              if (valueDepth === 0) {
                finished = true;
                break;
              }
            }
          }
        } else if (valueKind === 'string') {
          while (i < len) {
            const ch = text[i];
            i++;
            if (valueEscaped) {
              valueEscaped = false;
            } else if (ch === '\\') {
              valueEscaped = true;
            } else if (ch === '"') {
              finished = true;
              break;
            }
          }
        } else {
          // primitive: termina antes do primeiro whitespace ou delimitador estrutural
          while (i < len) {
            if (isDelimiterCode(text.charCodeAt(i))) {
              finished = true;
              break;
            }
            i++;
          }
        }

        const piece = text.slice(sliceStart, i);
        if (piece.length > 0) {
          valueChars += piece.length;
          if (valueChars > MAX_SINGLE_VALUE_CHARS) {
            throw new Error('Arquivo de backup inválido ou corrompido (registro excede o limite de tamanho suportado).');
          }
          valueParts.push(piece);
        }

        if (finished) {
          await finishValueCapture();
        }
        continue;
      }

      // Pula espaços em branco fora de captura
      const code = text.charCodeAt(i);
      if (isWhitespaceCode(code)) {
        i++;
        continue;
      }

      const ch = text[i];

      switch (state) {
        case 'START':
          if (ch !== '{') {
            throw new Error('Arquivo de backup inválido ou incompatível com o formato FinancePro.');
          }
          i++;
          state = 'ROOT_KEY_OR_END';
          break;

        case 'ROOT_KEY_OR_END':
          if (ch === '}') {
            i++;
            state = 'END';
          } else if (ch === '"') {
            i++;
            startKeyCapture('root');
          } else {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava chave no objeto raiz).');
          }
          break;

        case 'ROOT_KEY_REQUIRED':
          if (ch !== '"') {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava chave após vírgula).');
          }
          i++;
          startKeyCapture('root');
          break;

        case 'ROOT_AFTER_KEY':
          if (ch !== ':') {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava ":" após chave).');
          }
          i++;
          state = 'ROOT_VALUE_START';
          break;

        case 'ROOT_VALUE_START':
          if (currentRootKey === 'tables' && ch === '{') {
            i++;
            await handlers.onTablesStart?.();
            state = 'TABLES_KEY_OR_END';
          } else {
            i++;
            startValueCapture('root', ch);
          }
          break;

        case 'ROOT_AFTER_VALUE':
          if (ch === ',') {
            i++;
            state = 'ROOT_KEY_REQUIRED';
          } else if (ch === '}') {
            i++;
            state = 'END';
          } else {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava "," ou "}" no objeto raiz).');
          }
          break;

        case 'TABLES_KEY_OR_END':
          if (ch === '}') {
            i++;
            await handlers.onTablesEnd?.();
            state = 'ROOT_AFTER_VALUE';
          } else if (ch === '"') {
            i++;
            startKeyCapture('tables');
          } else {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava nome de tabela em "tables").');
          }
          break;

        case 'TABLES_KEY_REQUIRED':
          if (ch !== '"') {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava nome de tabela após vírgula).');
          }
          i++;
          startKeyCapture('tables');
          break;

        case 'TABLES_AFTER_KEY':
          if (ch !== ':') {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava ":" após nome de tabela).');
          }
          i++;
          state = 'TABLES_VALUE_START';
          break;

        case 'TABLES_VALUE_START':
          if (ch === '[') {
            i++;
            await handlers.onTableStart?.(currentTableName);
            state = 'TABLE_ARRAY_ELEM_OR_END';
          } else {
            i++;
            startValueCapture('table_non_array', ch);
          }
          break;

        case 'TABLE_ARRAY_ELEM_OR_END':
          if (ch === ']') {
            i++;
            await handlers.onTableEnd?.(currentTableName);
            state = 'TABLES_AFTER_VALUE';
          } else {
            i++;
            startValueCapture('table_row', ch);
          }
          break;

        case 'TABLE_ARRAY_ELEM_REQUIRED':
          if (ch === ']') {
            throw new Error('Arquivo de backup inválido ou corrompido (vírgula sobrando no array da tabela).');
          }
          i++;
          startValueCapture('table_row', ch);
          break;

        case 'TABLE_ARRAY_AFTER_ELEM':
          if (ch === ',') {
            i++;
            state = 'TABLE_ARRAY_ELEM_REQUIRED';
          } else if (ch === ']') {
            i++;
            await handlers.onTableEnd?.(currentTableName);
            state = 'TABLES_AFTER_VALUE';
          } else {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava "," ou "]" no array da tabela).');
          }
          break;

        case 'TABLES_AFTER_VALUE':
          if (ch === ',') {
            i++;
            state = 'TABLES_KEY_REQUIRED';
          } else if (ch === '}') {
            i++;
            await handlers.onTablesEnd?.();
            state = 'ROOT_AFTER_VALUE';
          } else {
            throw new Error('Arquivo de backup inválido ou corrompido (esperava "," ou "}" em "tables").');
          }
          break;

        case 'END':
          throw new Error('Arquivo de backup inválido ou corrompido (conteúdo inesperado após o fim do JSON).');
      }
    }
  };

  for await (const chunk of chunks) {
    const str = decoder.write(chunk);
    if (str.length > 0) {
      await processText(str);
    }
  }

  const tail = decoder.end();
  if (tail.length > 0) {
    await processText(tail);
  }

  if ((state as ParserState) !== 'END') {
    throw new Error('Arquivo de backup inválido ou corrompido (fim de arquivo inesperado).');
  }
}
