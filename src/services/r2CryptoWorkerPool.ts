import os from 'node:os';
import { Worker } from 'node:worker_threads';

export type R2CryptoOp = 'encrypt' | 'decrypt';

export interface R2CryptoWorkerJobOptions {
  signal?: AbortSignal;
  /**
   * Quando true, transfere o ArrayBuffer de entrada zero-copy para o worker caso o Buffer
   * seja dono exclusivo do ArrayBuffer (byteOffset === 0 && byteLength === buffer.byteLength).
   * Só use quando o chamador não reutilizará o Buffer após a chamada.
   */
  transferInput?: boolean;
}

interface PendingJob {
  id: number;
  op: R2CryptoOp;
  key: Buffer;
  iv: Buffer;
  data: Buffer;
  transferInput: boolean;
  inputTransferred: boolean;
  fallback: () => Buffer;
  resolve: (buf: Buffer) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentJob: PendingJob | null;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  buffer?: ArrayBuffer;
  byteLength?: number;
  error?: string;
}

const DEFAULT_MIN_WORKER_BYTES = 128 * 1024; // 128 KiB
const CRASH_WINDOW_MS = 30_000;
const CRASH_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 60_000;

/**
 * Script mínimo e autocontido em CommonJS para rodar via Worker(..., { eval: true })
 * sem carregar tsx nos workers (startup ~5 ms e baixo consumo de RAM).
 * A chave do arquivo (32 bytes) e o IV (12 bytes) já chegam derivados da thread principal,
 * portanto a chave mestra nunca precisa ficar exposta dentro do worker.
 */
const WORKER_CODE = `
'use strict';
const { parentPort } = require('node:worker_threads');
const crypto = require('node:crypto');

parentPort.on('message', (msg) => {
  try {
    const key = Buffer.from(msg.key.buffer, msg.key.byteOffset, msg.key.byteLength);
    const iv = Buffer.from(msg.iv.buffer, msg.iv.byteOffset, msg.iv.byteLength);
    const input = Buffer.from(msg.data.buffer, msg.data.byteOffset, msg.data.byteLength);

    let out;
    if (msg.op === 'encrypt') {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      out = Buffer.concat([cipher.update(input), cipher.final(), cipher.getAuthTag()]);
    } else if (msg.op === 'decrypt') {
      if (input.length < 16) {
        throw new Error('Bloco criptografado R2 incompleto.');
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(input.subarray(-16));
      out = Buffer.concat([decipher.update(input.subarray(0, -16)), decipher.final()]);
    } else {
      throw new Error('Operação de criptografia R2 desconhecida.');
    }

    const isStandalone =
      out.byteOffset === 0 &&
      out.byteLength === out.buffer.byteLength &&
      out.buffer instanceof ArrayBuffer;
    const transferBuf = isStandalone
      ? out.buffer
      : out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);

    parentPort.postMessage(
      { id: msg.id, ok: true, buffer: transferBuf, byteLength: out.byteLength },
      [transferBuf]
    );
  } catch (err) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
`;

function createAbortError(): Error {
  const err = new Error('Operação de criptografia R2 cancelada.');
  err.name = 'AbortError';
  return err;
}

function resolveWorkerLimit(): number {
  const raw = process.env.R2_CRYPTO_WORKERS?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return 0;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return Math.min(8, parsed);
    }
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  // Reserva 1 núcleo para o event loop principal (Express/HTTP/PG) e limita a 4 workers por padrão.
  return Math.max(2, Math.min(4, Math.max(1, cpus - 1)));
}

function resolveMinWorkerBytes(): number {
  const raw = process.env.R2_CRYPTO_WORKER_MIN_BYTES?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return DEFAULT_MIN_WORKER_BYTES;
}

function getStandaloneArrayBuffer(buf: Buffer): ArrayBuffer | null {
  if (
    buf.byteOffset === 0 &&
    buf.byteLength === buf.buffer.byteLength &&
    buf.buffer instanceof ArrayBuffer
  ) {
    return buf.buffer;
  }
  return null;
}

const slots: WorkerSlot[] = [];
const queue: PendingJob[] = [];
const recentCrashTimestamps: number[] = [];

let nextJobId = 1;
let shuttingDown = false;
let circuitOpenUntil = 0;
let completedInWorkers = 0;
let fallbackCount = 0;
let workerCrashCount = 0;
let forceSpawnFailureForTest = false;

function isCircuitOpen(): boolean {
  return Date.now() < circuitOpenUntil;
}

function recordWorkerFailure(): void {
  workerCrashCount++;
  const now = Date.now();
  recentCrashTimestamps.push(now);
  while (recentCrashTimestamps.length > 0 && now - recentCrashTimestamps[0] > CRASH_WINDOW_MS) {
    recentCrashTimestamps.shift();
  }
  if (recentCrashTimestamps.length >= CRASH_THRESHOLD) {
    circuitOpenUntil = now + CIRCUIT_OPEN_MS;
    console.warn(
      `[r2-crypto-pool] Múltiplas falhas consecutivas em worker_threads (${recentCrashTimestamps.length}); ` +
        `ativando fallback seguro na thread principal por ${CIRCUIT_OPEN_MS / 1000}s.`
    );
  }
}

function runJobFallback(job: PendingJob): void {
  fallbackCount++;
  try {
    if (job.signal?.aborted) {
      job.reject(createAbortError());
      return;
    }
    job.resolve(job.fallback());
  } catch (err) {
    job.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

function detachAbortListener(job: PendingJob): void {
  if (job.signal && job.onAbort) {
    job.signal.removeEventListener('abort', job.onAbort);
    job.onAbort = undefined;
  }
}

function spawnWorkerSlot(): WorkerSlot | null {
  if (shuttingDown || isCircuitOpen()) return null;
  try {
    if (forceSpawnFailureForTest) {
      throw new Error('Falha simulada ao iniciar worker_thread.');
    }
    const worker = new Worker(WORKER_CODE, { eval: true });
    worker.unref();

    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentJob: null,
    };

    const handleWorkerDeath = (reason: string) => {
      const idx = slots.indexOf(slot);
      if (idx >= 0) slots.splice(idx, 1);

      const active = slot.currentJob;
      slot.currentJob = null;
      slot.busy = false;

      if (!shuttingDown) {
        recordWorkerFailure();
      }

      if (active) {
        detachAbortListener(active);
        if (!active.inputTransferred && !shuttingDown) {
          runJobFallback(active);
        } else {
          active.reject(new Error(`Worker de criptografia R2 encerrado inesperadamente: ${reason}`));
        }
      }
      drainQueue();
    };

    worker.on('message', (res: WorkerResponse) => {
      const active = slot.currentJob;
      slot.currentJob = null;
      slot.busy = false;
      worker.unref();

      if (active && active.id === res.id) {
        detachAbortListener(active);
        if (res.ok && res.buffer) {
          completedInWorkers++;
          active.resolve(Buffer.from(res.buffer, 0, res.byteLength ?? res.buffer.byteLength));
        } else {
          active.reject(new Error(res.error || 'Falha na operação de criptografia R2 no worker.'));
        }
      }
      drainQueue();
    });

    worker.on('error', (err) => {
      handleWorkerDeath(err instanceof Error ? err.message : String(err));
    });

    worker.on('exit', (code) => {
      if (slots.includes(slot) || slot.currentJob) {
        handleWorkerDeath(`exit code ${code}`);
      }
    });

    slots.push(slot);
    return slot;
  } catch (err) {
    recordWorkerFailure();
    console.warn(
      '[r2-crypto-pool] Não foi possível criar worker_thread; usando fallback seguro na thread principal:',
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

function dispatchToSlot(slot: WorkerSlot, job: PendingJob): void {
  detachAbortListener(job);
  if (job.signal?.aborted) {
    job.reject(createAbortError());
    return;
  }

  slot.busy = true;
  slot.currentJob = job;
  slot.worker.ref();

  try {
    const transferList: ArrayBuffer[] = [];
    const standalone = job.transferInput ? getStandaloneArrayBuffer(job.data) : null;
    if (standalone) {
      transferList.push(standalone);
      job.inputTransferred = true;
    }
    slot.worker.postMessage(
      {
        id: job.id,
        op: job.op,
        key: job.key,
        iv: job.iv,
        data: job.data,
      },
      transferList
    );
  } catch (err) {
    slot.busy = false;
    slot.currentJob = null;
    slot.worker.unref();
    if (!job.inputTransferred) {
      runJobFallback(job);
    } else {
      job.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

function drainQueue(): void {
  const limit = resolveWorkerLimit();
  while (queue.length > 0) {
    // Descarta itens já cancelados antes de ocupar um worker
    while (queue.length > 0 && queue[0].signal?.aborted) {
      const cancelled = queue.shift()!;
      detachAbortListener(cancelled);
      cancelled.reject(createAbortError());
    }
    if (queue.length === 0) return;

    if (shuttingDown || limit === 0 || isCircuitOpen()) {
      const job = queue.shift()!;
      detachAbortListener(job);
      runJobFallback(job);
      continue;
    }

    let slot = slots.find((s) => !s.busy) || null;
    if (!slot && slots.length < limit) {
      slot = spawnWorkerSlot();
    }
    if (!slot) {
      // Se nenhum worker existe (spawn falhou), drena com fallback seguro em vez de travar a fila.
      if (slots.length === 0) {
        const job = queue.shift()!;
        detachAbortListener(job);
        runJobFallback(job);
        continue;
      }
      return;
    }

    const job = queue.shift()!;
    dispatchToSlot(slot, job);
  }
}

/**
 * Executa AES-256-GCM de um bloco em worker_thread quando o tamanho compensa o despacho
 * e o pool está saudável; caso contrário, cai automaticamente para o fallback síncrono.
 */
export function runR2CryptoJob(
  op: R2CryptoOp,
  key: Buffer,
  iv: Buffer,
  data: Buffer,
  fallback: () => Buffer,
  options: R2CryptoWorkerJobOptions = {}
): Promise<Buffer> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const limit = resolveWorkerLimit();
  const minBytes = resolveMinWorkerBytes();

  if (shuttingDown || limit === 0 || isCircuitOpen() || data.length < minBytes) {
    fallbackCount++;
    try {
      return Promise.resolve(fallback());
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  const maxQueue = Math.max(16, limit * 16);
  if (queue.length >= maxQueue) {
    // Backpressure seguro: em vez de acumular buffers de 8 MB sem limite na fila, processa inline.
    fallbackCount++;
    try {
      return Promise.resolve(fallback());
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const job: PendingJob = {
      id: nextJobId++,
      op,
      key,
      iv,
      data,
      transferInput: Boolean(options.transferInput),
      inputTransferred: false,
      fallback,
      resolve,
      reject,
      signal: options.signal,
    };

    if (options.signal) {
      const onAbort = () => {
        const idx = queue.indexOf(job);
        if (idx >= 0) {
          queue.splice(idx, 1);
          detachAbortListener(job);
          reject(createAbortError());
        }
      };
      job.onAbort = onAbort;
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    queue.push(job);
    drainQueue();
  });
}

export async function shutdownR2CryptoWorkerPool(): Promise<void> {
  shuttingDown = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      detachAbortListener(job);
      runJobFallback(job);
    }
    const activeSlots = slots.splice(0, slots.length);
    await Promise.allSettled(
      activeSlots.map((slot) => {
        slot.currentJob = null;
        slot.busy = false;
        return slot.worker.terminate();
      })
    );
  } finally {
    shuttingDown = false;
  }
}

export interface R2CryptoWorkerPoolStats {
  configuredLimit: number;
  minWorkerBytes: number;
  activeWorkers: number;
  busyWorkers: number;
  queuedJobs: number;
  completedInWorkers: number;
  fallbackCount: number;
  workerCrashCount: number;
  circuitOpen: boolean;
}

export function getR2CryptoWorkerPoolStats(): R2CryptoWorkerPoolStats {
  return {
    configuredLimit: resolveWorkerLimit(),
    minWorkerBytes: resolveMinWorkerBytes(),
    activeWorkers: slots.length,
    busyWorkers: slots.filter((s) => s.busy).length,
    queuedJobs: queue.length,
    completedInWorkers,
    fallbackCount,
    workerCrashCount,
    circuitOpen: isCircuitOpen(),
  };
}

export const __r2CryptoPoolTesting = {
  setForceSpawnFailure(flag: boolean) {
    forceSpawnFailureForTest = flag;
  },
  async terminateActiveWorker(preferBusy = true): Promise<boolean> {
    const target = (preferBusy ? slots.find((s) => s.busy) : null) || slots[0] || null;
    if (!target) return false;
    await target.worker.terminate();
    return true;
  },
  resetCircuitAndCounters() {
    circuitOpenUntil = 0;
    recentCrashTimestamps.length = 0;
    completedInWorkers = 0;
    fallbackCount = 0;
    workerCrashCount = 0;
    forceSpawnFailureForTest = false;
  },
};
