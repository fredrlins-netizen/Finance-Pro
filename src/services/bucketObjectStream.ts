import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import {
  isChunkEncryptedStorageUri,
  openBucketObjectReader,
  openChunkEncryptedObject,
  readChunkEncryptedRange,
  type BucketObjectReader,
} from './bucketStorage.ts';
import { BucketOverloadError, withBucketConcurrencySlot } from './bucketConcurrency.ts';

export type ByteRange = { start: number; end: number };

/**
 * Interpreta o cabeçalho Range (RFC 9110) para um único intervalo de bytes.
 * - null: sem Range válido/suportado (envia o arquivo inteiro)
 * - 'unsatisfiable': intervalo fora do arquivo (HTTP 416)
 */
export function parseSingleByteRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return null; // múltiplos intervalos ou unidade desconhecida: ignora e envia tudo
  const [, a, b] = m;
  if (!a && !b) return null;
  if (!a) {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(a);
  if (!Number.isSafeInteger(start) || start >= size) return 'unsatisfiable';
  let end = b ? Number(b) : size - 1;
  if (!Number.isSafeInteger(end) || end < start) return null;
  if (end >= size) end = size - 1;
  return { start, end };
}

/** Espera 'drain' ou 'close' removendo os dois listeners ao final (sem vazamento nem rejeições soltas). */
function waitDrainOrClose(res: Response): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

/** Leitor genérico de intervalos do arquivo original (o último pedaço vem com isLast=true). */
type RangeReader = (
  start: number,
  end: number,
  opts: { signal: AbortSignal; authenticate: boolean }
) => AsyncIterable<{ data: Buffer; isLast: boolean }>;

interface SendRangedOptions {
  size: number;
  sha256Hash: string;
  label: string;
  headers: Record<string, string>;
  read: RangeReader;
  onIntegrityFailure?: (detail: string) => void | Promise<void>;
}

async function reportIntegrityFailure(
  label: string,
  detail: string,
  onIntegrityFailure?: (detail: string) => void | Promise<void>
) {
  console.error(`[Storage] Falha de integridade ao enviar ${label}: ${detail}`);
  try {
    await onIntegrityFailure?.(detail);
  } catch (logErr) {
    console.error('[Storage] Falha ao registrar erro de integridade:', logErr);
  }
}

/**
 * Núcleo comum: aplica Range/If-Range, envia 200/206/416 e transmite os pedaços com
 * backpressure. Em respostas completas confere o SHA-256 antes de enviar o último pedaço.
 */
async function sendRangedStream(req: Request, res: Response, opts: SendRangedOptions): Promise<void> {
  try {
    await withBucketConcurrencySlot('stream', () => sendRangedStreamInner(req, res, opts));
  } catch (err) {
    if (err instanceof BucketOverloadError) {
      if (!res.headersSent) {
        res.setHeader('Retry-After', String(err.retryAfterSec));
        res.status(503).json({ error: err.message });
      }
      return;
    }
    throw err;
  }
}

async function sendRangedStreamInner(req: Request, res: Response, opts: SendRangedOptions): Promise<void> {
  const size = opts.size;
  const etag = `"${opts.sha256Hash}"`;

  const ifRange = req.headers['if-range'];
  const rangeAllowed = !ifRange || String(ifRange).trim() === etag;
  const parsed = rangeAllowed ? parseSingleByteRange(req.headers.range, size) : null;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  if (parsed === 'unsatisfiable') {
    res.status(416).setHeader('Content-Range', `bytes */${size}`);
    res.end();
    return;
  }

  const range = parsed || { start: 0, end: size - 1 };
  const isFull = !parsed;
  for (const [k, v] of Object.entries(opts.headers)) res.setHeader(k, v);
  res.setHeader('Content-Length', String(size === 0 ? 0 : range.end - range.start + 1));
  if (!isFull) {
    res.status(206).setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  } else {
    res.status(200);
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const abort = new AbortController();
  const onClose = () => abort.abort();
  res.on('close', onClose);
  const hasher = isFull ? crypto.createHash('sha256') : null;
  let headersFlushed = false;

  /** Antes de enviar bytes: erro JSON normal. Depois: corta a conexão (o cliente detecta o
   *  download incompleto pelo Content-Length). destroy() sem erro evita eventos 'error'. */
  const abortResponse = (status: number, error: string) => {
    if (!headersFlushed && !res.headersSent) {
      for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Content-Disposition', 'ETag', 'Accept-Ranges']) res.removeHeader(h);
      res.status(status).json({ error });
    } else {
      res.destroy();
    }
  };

  try {
    const iterator = opts.read(size === 0 ? 0 : range.start, size === 0 ? 0 : range.end, {
      signal: abort.signal,
      authenticate: isFull,
    });
    for await (const { data, isLast } of iterator) {
      if (hasher) {
        hasher.update(data);
        // O último pedaço só sai depois de conferir o SHA-256 do arquivo inteiro.
        if (isLast && hasher.digest('hex') !== opts.sha256Hash) {
          await reportIntegrityFailure(opts.label, 'SHA-256 divergente ao final do stream.', opts.onIntegrityFailure);
          abortResponse(502, 'Integridade do documento não confirmada.');
          return;
        }
      }
      if (data.length === 0) continue;
      headersFlushed = true;
      if (!res.write(data)) {
        await waitDrainOrClose(res);
      }
      if (abort.signal.aborted) return;
    }
    if (abort.signal.aborted) return;
    res.end();
  } catch (err) {
    if (abort.signal.aborted) return; // navegador cancelou (ex.: trocou de página no PDF)
    const msg = err instanceof Error ? err.message : String(err);
    const isAuthFailure = /auth|integridade|unable to authenticate/i.test(msg);
    if (isAuthFailure) await reportIntegrityFailure(opts.label, `Autenticação GCM rejeitada: ${msg}`, opts.onIntegrityFailure);
    else console.error(`[Storage] Erro ao transmitir ${opts.label}:`, msg);
    abortResponse(
      isAuthFailure ? 502 : 500,
      isAuthFailure ? 'Integridade do documento não confirmada.' : 'Erro ao ler o documento no armazenamento.'
    );
  } finally {
    res.off('close', onClose);
  }
}

/** Erro ao abrir: integridade vira 502 (e é registrado); outros erros sobem para a rota. */
async function handleOpenError(
  err: unknown,
  res: Response,
  label: string,
  onIntegrityFailure?: (detail: string) => void | Promise<void>
): Promise<true> {
  const msg = err instanceof Error ? err.message : String(err);
  if (!/integridade/i.test(msg)) throw err;
  console.error(`[Storage] Falha de integridade ao abrir ${label}: ${msg}`);
  await Promise.resolve(onIntegrityFailure?.(msg)).catch((logErr) =>
    console.error('[Storage] Falha ao registrar erro de integridade:', logErr)
  );
  res.status(502).json({ error: 'Integridade do documento não confirmada.' });
  return true;
}

export interface StreamChunkEncryptedOptions {
  sha256Hash: string;
  storageUri: string;
  expectedSizeBytes?: number | null;
  /** Cabeçalhos extras (Content-Type, Content-Disposition, Cache-Control...) aplicados a 200/206. */
  headers: Record<string, string>;
  /** Chamado quando o SHA-256 final não confere ou um bloco falha na autenticação GCM. */
  onIntegrityFailure?: (detail: string) => void | Promise<void>;
}

/**
 * Envia um documento r2-enc-v1:// em streaming, bloco a bloco, sem carregar o arquivo inteiro.
 * - Respeita Range/If-Range do navegador (PDF/vídeo), mapeando o intervalo para os blocos certos.
 * - Em respostas completas confere o SHA-256 ao final; o último bloco só é enviado depois da
 *   conferência, e uma divergência derruba a conexão (o navegador recebe um download incompleto).
 * Retorna false se o objeto não existe (nenhum cabeçalho foi enviado).
 */
export async function streamChunkEncryptedObject(
  req: Request,
  res: Response,
  opts: StreamChunkEncryptedOptions
): Promise<boolean> {
  let opened: Awaited<ReturnType<typeof openChunkEncryptedObject>>;
  try {
    opened = await openChunkEncryptedObject(opts.sha256Hash, opts.storageUri, opts.expectedSizeBytes);
  } catch (err) {
    return handleOpenError(err, res, 'documento r2-enc-v1', opts.onIntegrityFailure);
  }
  if (!opened) return false;
  const handle = opened;
  await sendRangedStream(req, res, {
    size: handle.plainSize,
    sha256Hash: handle.sha256Hash,
    label: `documento r2-enc-v1 (${handle.objectKey})`,
    headers: opts.headers,
    onIntegrityFailure: opts.onIntegrityFailure,
    // Cada bloco de 8 MB já é autenticado pelo GCM; a conferência do SHA-256 cobre o arquivo inteiro.
    read: (start, end, { signal }) => readChunkEncryptedRange(handle, start, end, signal),
  });
  return true;
}

export interface StreamBucketObjectOptions {
  sha256Hash: string;
  storageUri?: string | null;
  /** Cabeçalhos extras (Content-Type, Content-Disposition, Cache-Control...) aplicados a 200/206. */
  headers: Record<string, string>;
  onIntegrityFailure?: (detail: string) => void | Promise<void>;
}

/**
 * Envia qualquer objeto do bucket (r2://, r2-s3://, bucket://, .bin legado ou r2-enc-v1://) em
 * streaming com suporte a Range, mantendo memória constante independentemente do tamanho.
 * Respostas completas têm a tag GCM e o SHA-256 conferidos antes do último pedaço.
 * Retorna false se o objeto não existe (nenhum cabeçalho foi enviado).
 */
export async function streamBucketObject(req: Request, res: Response, opts: StreamBucketObjectOptions): Promise<boolean> {
  if (isChunkEncryptedStorageUri(opts.storageUri)) {
    return streamChunkEncryptedObject(req, res, {
      sha256Hash: opts.sha256Hash,
      storageUri: String(opts.storageUri),
      headers: opts.headers,
      onIntegrityFailure: opts.onIntegrityFailure,
    });
  }
  let reader: BucketObjectReader | null;
  try {
    reader = await openBucketObjectReader(opts.sha256Hash, opts.storageUri);
  } catch (err) {
    return handleOpenError(err, res, 'objeto do bucket', opts.onIntegrityFailure);
  }
  if (!reader) return false;
  const opened = reader;
  await sendRangedStream(req, res, {
    size: opened.plainSize,
    sha256Hash: opened.sha256Hash,
    label: `objeto do bucket (${opened.backend})`,
    headers: opts.headers,
    onIntegrityFailure: opts.onIntegrityFailure,
    read: (start, end, { signal, authenticate }) => opened.readRange(start, end, { signal, authenticate }),
  });
  return true;
}
