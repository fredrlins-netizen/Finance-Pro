import { sha256 } from '@noble/hashes/sha2.js';
import { apiFetch, getActiveUnitHeader, getAuthToken } from '../lib/api.ts';

const PART_BYTES = 8 * 1024 * 1024;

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
    const request = indexedDB.open('fp-r2-upload-checkpoints', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('uploads');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Não foi possível abrir os checkpoints de retomada deste navegador.'));
    request.onblocked = () => reject(new Error('Feche outras abas para atualizar os checkpoints R2.'));
  });
}

async function checkpoint<T>(db: IDBDatabase, key: string, write?: T, remove = false): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('uploads', write !== undefined || remove ? 'readwrite' : 'readonly');
    const store = tx.objectStore('uploads');
    const op = remove ? store.delete(key) : write === undefined ? store.get(key) : store.put(write, key);
    tx.oncomplete = () => resolve(op.result as T | undefined);
    tx.onerror = tx.onabort = () => reject(new Error('Falha ao persistir checkpoint R2.'));
  });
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

export async function transferBrowserR2File(params: {
  file: File; hash: string; batchId: number; itemId: number; signal: AbortSignal;
}) {
  const { file, batchId, itemId, signal } = params;
  const key = JSON.stringify([batchId, file.webkitRelativePath || file.name, file.size, file.lastModified, params.hash]);
  const db = await openCheckpoints();
  try {
    const saved = await checkpoint<{ itemId: number; uploadId?: string }>(db, key);
    const api = <T>(path: string, body: unknown) => apiFetch<T>(`/api/migration/batches/${batchId}${path}`, {
      method: 'POST', body: JSON.stringify(body), signal,
    });
    const session = await api<{
      complete: boolean; uploadId?: string; objectKey: string; storageUri: string;
      parts: Array<{ partNumber: number; etag: string; size: number }>;
    }>(`/items/${itemId}/upload-session`, { uploadId: saved?.itemId === itemId ? saved.uploadId : undefined });
    await checkpoint(db, key, { itemId, uploadId: session.uploadId });
    if (!session.complete) {
      const total = Math.max(1, Math.ceil(file.size / PART_BYTES));
      const remote = new Map((session.parts || []).map((p) => [p.partNumber, p]));
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let useProxy = false;
      for (let p = 1; p <= total; p++) {
        signal.throwIfAborted();
        const bytes = file.slice((p - 1) * PART_BYTES, p * PART_BYTES);
        const previous = remote.get(p);
        if (previous?.size === bytes.size && previous.etag) { parts.push({ partNumber: p, etag: previous.etag }); continue; }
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
          if (!res.ok) { await res.body?.cancel(); throw new Error(`Falha ao enviar bloco R2 (HTTP ${res.status}).`); }
          etag = ((await res.json()) as { etag: string }).etag;
        }
        if (!etag) throw new Error('Envio de bloco não confirmado pelo R2.');
        parts.push({ partNumber: p, etag });
      }
      await api('/multipart/complete', { itemId, objectKey: session.objectKey, uploadId: session.uploadId, parts });
    }
    const commit = await api<{ committed: number }>('/commit-items', {
      items: [{ itemId, storageUri: session.storageUri, success: true }],
    });
    if (commit.committed !== 1) throw new Error('Arquivo não confirmado no servidor.');
    await checkpoint(db, key, undefined, true);
  } finally { db.close(); }
}
