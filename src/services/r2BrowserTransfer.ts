import { sha256 } from '@noble/hashes/sha2.js';
import { apiFetch, getActiveUnitHeader, getAuthToken } from '../lib/api.ts';

const PART_BYTES = 8 * 1024 * 1024;
const PART_CONCURRENCY = 2;

export interface R2SessionCheckpoint {
  sessionKey: string;
  batchId: number;
  batchCode: string;
  rootLabel: string;
  lastFolder: string;
  lastFilePath: string;
  processedCount: number;
  createdCount: number;
  updatedCount: number;
  deduplicatedCount: number;
  failedCount: number;
  ignoredCount: number;
  updatedAt: number;
  status: 'running' | 'paused' | 'error' | 'completed';
}

export async function hashBrowserFile(file: Blob, signal?: AbortSignal): Promise<string> {
  const hash = sha256.create();
  for (let start = 0; start < file.size; start += 4 * 1024 * 1024) {
    signal?.throwIfAborted();
    hash.update(new Uint8Array(await file.slice(start, start + 4 * 1024 * 1024).arrayBuffer()));
    // Yield between chunks so cancellation and rendering don't wait for an entire large file.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  signal?.throwIfAborted();
  return Array.from(hash.digest(), (b) => b.toString(16).padStart(2, '0')).join('');
}

function openCheckpoints(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('fp-r2-upload-checkpoints', 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('uploads')) db.createObjectStore('uploads');
      if (!db.objectStoreNames.contains('session_state')) db.createObjectStore('session_state');
      if (!db.objectStoreNames.contains('done_files')) db.createObjectStore('done_files');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Não foi possível abrir os checkpoints de retomada deste navegador.'));
    request.onblocked = () => reject(new Error('Feche outras abas para atualizar os checkpoints R2.'));
  });
}

async function storeOp<T>(
  db: IDBDatabase,
  storeName: 'uploads' | 'session_state' | 'done_files',
  key: string,
  write?: T,
  remove = false
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, write !== undefined || remove ? 'readwrite' : 'readonly');
    const store = tx.objectStore(storeName);
    const op = remove ? store.delete(key) : write === undefined ? store.get(key) : store.put(write, key);
    tx.oncomplete = () => resolve(op.result as T | undefined);
    tx.onerror = tx.onabort = () => reject(new Error('Falha ao persistir checkpoint R2.'));
  });
}

async function checkpoint<T>(db: IDBDatabase, key: string, write?: T, remove = false): Promise<T | undefined> {
  return storeOp<T>(db, 'uploads', key, write, remove);
}

export function buildDoneFileKey(batchId: number, relativePath: string, size: number, lastModified: number): string {
  return `${batchId}|${relativePath}|${size}|${lastModified}`;
}

export async function isFileDoneInSession(
  batchId: number,
  relativePath: string,
  size: number,
  lastModified: number
): Promise<boolean> {
  try {
    const db = await openCheckpoints();
    try {
      const val = await storeOp<number>(db, 'done_files', buildDoneFileKey(batchId, relativePath, size, lastModified));
      return Boolean(val);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export async function markFileDoneInSession(
  batchId: number,
  relativePath: string,
  size: number,
  lastModified: number
): Promise<void> {
  try {
    const db = await openCheckpoints();
    try {
      await storeOp<number>(db, 'done_files', buildDoneFileKey(batchId, relativePath, size, lastModified), Date.now());
    } finally {
      db.close();
    }
  } catch {
    // non-fatal
  }
}

export async function saveSessionCheckpoint(state: R2SessionCheckpoint): Promise<void> {
  try {
    const db = await openCheckpoints();
    try {
      await storeOp<R2SessionCheckpoint>(db, 'session_state', state.sessionKey, state);
    } finally {
      db.close();
    }
  } catch {
    // non-fatal
  }
}

export async function readSessionCheckpoint(sessionKey: string): Promise<R2SessionCheckpoint | null> {
  try {
    const db = await openCheckpoints();
    try {
      return (await storeOp<R2SessionCheckpoint>(db, 'session_state', sessionKey)) || null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function listSessionCheckpoints(): Promise<R2SessionCheckpoint[]> {
  try {
    const db = await openCheckpoints();
    try {
      return await new Promise<R2SessionCheckpoint[]>((resolve) => {
        const tx = db.transaction('session_state', 'readonly');
        const req = tx.objectStore('session_state').getAll();
        tx.oncomplete = () =>
          resolve(
            ((req.result as R2SessionCheckpoint[]) || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          );
        tx.onerror = tx.onabort = () => resolve([]);
      });
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export async function clearSessionCheckpoint(sessionKey: string, batchId?: number): Promise<void> {
  try {
    const db = await openCheckpoints();
    try {
      await storeOp(db, 'session_state', sessionKey, undefined, true);
      if (batchId) {
        await new Promise<void>((resolve) => {
          const tx = db.transaction('done_files', 'readwrite');
          const store = tx.objectStore('done_files');
          const req = store.openCursor();
          const prefix = `${batchId}|`;
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) return;
            if (String(cursor.key).startsWith(prefix)) cursor.delete();
            cursor.continue();
          };
          tx.oncomplete = () => resolve();
          tx.onerror = tx.onabort = () => resolve();
        });
      }
    } finally {
      db.close();
    }
  } catch {
    // non-fatal
  }
}

export function retryAfterMs(value: string | null, now = Date.now()) {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.max(0, Math.min(900_000, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now || 0));
}

export async function browserUploadRequest(url: string, init: RequestInit, signal: AbortSignal) {
  for (let attempt = 0; attempt < 6; attempt++) {
    signal.throwIfAborted();
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]) });
      if (!res.ok && [408, 425, 429, 500, 502, 503, 504].includes(res.status) && attempt < 5) {
        const wait = Math.max(retryAfterMs(res.headers.get('retry-after')), Math.min(30_000, 1000 * 2 ** attempt));
        await res.body?.cancel();
        await waitForRetry(wait, signal);
        continue;
      }
      return res;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt === 5) throw error;
      await waitForRetry(Math.min(30_000, 1000 * 2 ** attempt), signal);
    }
  }
  throw new Error('Upload interrompido após retentativas.');
}

async function waitForRetry(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function encryptR2Part(
  plain: ArrayBuffer,
  encodedFileKey: string,
  partNumber: number
): Promise<ArrayBuffer> {
  const keyBytes = Uint8Array.from(atob(encodedFileKey), (ch) => ch.charCodeAt(0));
  const aesKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
  const hmacKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const label = new TextEncoder().encode(`r2-migration-part-v1:${partNumber}`);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, label));
  const iv = digest.slice(0, 12);
  return crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, aesKey, plain);
}

export async function transferBrowserR2File(params: {
  file: File; hash: string; batchId: number; itemId: number; signal: AbortSignal;
}) {
  const { file, batchId, itemId, signal } = params;
  const key = JSON.stringify([batchId, file.webkitRelativePath || file.name, file.size, file.lastModified, params.hash]);
  const db = await openCheckpoints();
  try {
    const api = <T>(path: string, body: unknown) => apiFetch<T>(`/api/migration/batches/${batchId}${path}`, {
      method: 'POST', body: JSON.stringify(body), signal,
    });
    const RECOVERABLE_MULTIPART_CODES = new Set([
      'MULTIPART_SESSION_EXPIRED',
      'MULTIPART_PARTS_INCOMPLETE',
      'MULTIPART_INVALID_PART',
      'OBJECT_SIZE_MISMATCH',
    ]);
    let saved = await checkpoint<{ itemId: number; uploadId?: string }>(db, key);
    let finalStorageUri = '';

    // Permite no máximo 1 reinício limpo de sessão multipart caso o servidor responda 409
    // (ex.: uploadId expirado ou partes divergentes), evitando loops infinitos de retentativa.
    for (let sessionAttempt = 0; sessionAttempt < 2; sessionAttempt++) {
      const session = await api<{
        complete: boolean; uploadId?: string; objectKey: string; storageUri: string;
        encryptionKey?: string; encryptionKeyVersion?: number;
        parts: Array<{ partNumber: number; etag: string; size: number }>;
      }>(`/items/${itemId}/upload-session`, {
        uploadId: sessionAttempt === 0 && saved?.itemId === itemId ? saved.uploadId : undefined,
      });
      finalStorageUri = session.storageUri;
      await checkpoint(db, key, { itemId, uploadId: session.uploadId });
      if (!session.complete) {
        const fileKey = session.encryptionKey;
        if (!fileKey) throw new Error('Chave temporária de criptografia não recebida do servidor.');
        const total = Math.max(1, Math.ceil(file.size / PART_BYTES));
        const remote = new Map((session.parts || []).map((p) => [p.partNumber, p]));
        const parts: Array<{ partNumber: number; etag: string }> = [];
        let useProxy = false;
        // Até 2 blocos de 8 MB em paralelo por arquivo (memória limitada a ~16 MB por arquivo)
        let nextPart = 1;
        const sendPart = async (p: number) => {
          signal.throwIfAborted();
          const plain = file.slice((p - 1) * PART_BYTES, p * PART_BYTES);
          const expectedCipherSize = plain.size + 16;
          const previous = remote.get(p);
          if (previous?.size === expectedCipherSize && previous.etag) { parts.push({ partNumber: p, etag: previous.etag }); return; }
          const bytes = await encryptR2Part(await plain.arrayBuffer(), fileKey, p);
          let etag = '';
          if (!useProxy) {
            try {
              // Sign only the current part so long transfers never depend on hours-old URLs.
              const signed = await api<{ partUrls: Record<string, string> }>('/multipart/sign-parts', {
                itemId, objectKey: session.objectKey, uploadId: session.uploadId, partNumbers: [p],
              });
              const res = await browserUploadRequest(signed.partUrls[String(p)], { method: 'PUT', body: bytes }, signal);
              if (res.ok) etag = res.headers.get('etag') || '';
              await res.body?.cancel();
              if (!etag) useProxy = true;
            } catch (error) {
              signal.throwIfAborted();
              if (!(error instanceof TypeError)) throw error;
              useProxy = true;
            }
          }
          if (!etag) {
            const query = new URLSearchParams({
              itemId: String(itemId), objectKey: session.objectKey, uploadId: session.uploadId!, partNumber: String(p),
            });
            const token = getAuthToken();
            const res = await browserUploadRequest(`/api/migration/batches/${batchId}/multipart/proxy-part?${query}`, {
              method: 'PUT', body: bytes, headers: {
                'content-type': 'application/octet-stream', 'x-unit-id': String(getActiveUnitHeader()),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
              },
            }, signal);
            if (!res.ok) {
              const detail = ((await res.json().catch(() => ({}))) as { error?: string }).error;
              throw new Error(`Falha ao enviar bloco R2 (HTTP ${res.status})${detail ? `: ${detail}` : '.'}`);
            }
            etag = ((await res.json()) as { etag: string }).etag;
          }
          if (!etag) throw new Error('Envio de bloco não confirmado pelo R2.');
          parts.push({ partNumber: p, etag });
        };
        await Promise.all(
          Array.from({ length: Math.min(PART_CONCURRENCY, total) }, async () => {
            while (nextPart <= total) {
              const p = nextPart++;
              await sendPart(p);
            }
          })
        );
        parts.sort((x, y) => x.partNumber - y.partNumber);
        try {
          await api('/multipart/complete', { itemId, objectKey: session.objectKey, uploadId: session.uploadId, parts });
        } catch (completeErr) {
          const typed = completeErr as Error & { status?: number; code?: string };
          const canResetSession =
            sessionAttempt === 0 &&
            typed?.status === 409 &&
            Boolean(typed.code && RECOVERABLE_MULTIPART_CODES.has(typed.code));
          if (canResetSession) {
            saved = undefined;
            await checkpoint(db, key, undefined, true);
            continue;
          }
          throw completeErr;
        }
      }
      break;
    }
    const commit = await api<{ committed: number }>('/commit-items', {
      items: [{ itemId, storageUri: finalStorageUri, success: true }],
    });
    if (commit.committed !== 1) throw new Error('Arquivo não confirmado no servidor.');
    await checkpoint(db, key, undefined, true);
  } finally { db.close(); }
}
