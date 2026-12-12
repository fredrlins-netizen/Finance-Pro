/**
 * Controle leve de concorrência (semáforo com fila limitada e backpressure) para operações
 * pesadas de criptografia/streaming no bucket (uploads e downloads/Range), evitando exaustão
 * de memória RAM ou disco temporário sob picos extremos.
 */
export class BucketOverloadError extends Error {
  readonly statusCode = 503;
  readonly retryAfterSec: number;

  constructor(message: string, retryAfterSec = 2) {
    super(message);
    this.name = 'BucketOverloadError';
    this.retryAfterSec = retryAfterSec;
  }
}

interface SemaphoreState {
  active: number;
  limit: number;
  maxQueue: number;
  queue: Array<{ resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>;
}

const uploadLimit = Math.max(4, Math.min(128, Number(process.env.BUCKET_MAX_CONCURRENT_UPLOADS) || 24));
const streamLimit = Math.max(8, Math.min(256, Number(process.env.BUCKET_MAX_CONCURRENT_STREAMS) || 48));

const gates: Record<'upload' | 'stream', SemaphoreState> = {
  upload: { active: 0, limit: uploadLimit, maxQueue: uploadLimit * 3, queue: [] },
  stream: { active: 0, limit: streamLimit, maxQueue: streamLimit * 3, queue: [] },
};

export async function withBucketConcurrencySlot<T>(
  kind: 'upload' | 'stream',
  fn: () => Promise<T>,
  waitTimeoutMs = 15_000
): Promise<T> {
  const gate = gates[kind];
  if (gate.active >= gate.limit) {
    if (gate.queue.length >= gate.maxQueue) {
      throw new BucketOverloadError(
        'Servidor temporariamente sobrecarregado ao processar anexos. Tente novamente em instantes.',
        2
      );
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          clearTimeout(entry.timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(entry.timer);
          reject(err);
        },
        timer: setTimeout(() => {
          const idx = gate.queue.indexOf(entry);
          if (idx >= 0) gate.queue.splice(idx, 1);
          reject(
            new BucketOverloadError(
              'Tempo de espera esgotado para processar anexo sob alta demanda. Tente novamente.',
              3
            )
          );
        }, waitTimeoutMs),
      };
      entry.timer.unref();
      gate.queue.push(entry);
    });
  }

  gate.active++;
  try {
    return await fn();
  } finally {
    gate.active--;
    const next = gate.queue.shift();
    if (next) next.resolve();
  }
}

export function getBucketConcurrencyStats() {
  return {
    upload: { active: gates.upload.active, queued: gates.upload.queue.length, limit: gates.upload.limit },
    stream: { active: gates.stream.active, queued: gates.stream.queue.length, limit: gates.stream.limit },
  };
}
