import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { pool } from '../db/index.ts';
import { getR2CryptoWorkerPoolStats, type R2CryptoWorkerPoolStats } from './r2CryptoWorkerPool.ts';

const TEMP_UPLOAD_PREFIXES = [
  'fp-doc-upload-',
  'fp-legal-att-',
  'fp-task-att-',
  'fp-upload-',
  'fp-ocr-',
  'fp-backup-upload-',
];

export interface CapacityTelemetrySnapshot {
  timestamp: string;
  uptimeSec: number;
  pool: {
    totalCount: number;
    idleCount: number;
    waitingCount: number;
    peakTotalCount: number;
    peakWaitingCount: number;
  };
  eventLoop: {
    meanMs: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
  };
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
    arrayBuffersMb: number;
    peakRssMb: number;
    peakHeapUsedMb: number;
  };
  tempDisk: {
    activeTempFiles: number;
    activeTempBytes: number;
    peakTempFiles: number;
    peakTempBytes: number;
    sampleFiles: string[];
  };
  r2CryptoPool: R2CryptoWorkerPoolStats & {
    peakActiveWorkers: number;
    peakBusyWorkers: number;
    peakQueuedJobs: number;
  };
}

export interface LatencyStats {
  count: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface StageSloThresholds {
  maxErrorRatePct: number;
  maxModalP95Ms: number;
  maxAttachmentOpenP95Ms: number;
  maxAttachmentDownloadP95Ms: number;
  maxAttachmentUploadP95Ms: number;
  maxEventLoopP99Ms: number;
}

export const DEFAULT_SLO_THRESHOLDS: StageSloThresholds = {
  maxErrorRatePct: 0.5,
  maxModalP95Ms: 500,
  maxAttachmentOpenP95Ms: 1_500,
  maxAttachmentDownloadP95Ms: 3_000,
  maxAttachmentUploadP95Ms: 5_000,
  maxEventLoopP99Ms: 250,
};

export interface StageSloInput {
  totalRequests: number;
  errorCount: number;
  modalP95Ms: number;
  attachmentOpenP95Ms: number;
  attachmentDownloadP95Ms: number;
  attachmentUploadP95Ms: number;
  eventLoopP99Ms: number;
  orphanedTempFiles: number;
  integrityFailures: number;
  serverAlive: boolean;
}

export interface StageSloResult {
  passed: boolean;
  errorRatePct: number;
  breaches: string[];
}

let histogram: IntervalHistogram | null = null;
let samplerTimer: NodeJS.Timeout | null = null;
let peakTotalCount = 0;
let peakWaitingCount = 0;
let peakRssBytes = 0;
let peakHeapUsedBytes = 0;
let peakTempFiles = 0;
let peakTempBytes = 0;
let peakCryptoActiveWorkers = 0;
let peakCryptoBusyWorkers = 0;
let peakCryptoQueuedJobs = 0;

function toMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns < 0) return 0;
  return Math.round((ns / 1e6) * 100) / 100;
}

export function scanUploadTempDir(): { count: number; bytes: number; sampleFiles: string[] } {
  const dir = os.tmpdir();
  let count = 0;
  let bytes = 0;
  const sampleFiles: string[] = [];
  try {
    const entries = fs.readdirSync(dir);
    for (const name of entries) {
      if (!TEMP_UPLOAD_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      count++;
      if (sampleFiles.length < 10) sampleFiles.push(name);
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) bytes += st.size;
      } catch {
        // Arquivo pode ter sido removido concorrentemente entre readdir e stat
      }
    }
  } catch {
    // Diretório temporário indisponível
  }
  return { count, bytes, sampleFiles };
}

function sampleRuntimeOnce() {
  const total = pool.totalCount;
  const waiting = pool.waitingCount;
  if (total > peakTotalCount) peakTotalCount = total;
  if (waiting > peakWaitingCount) peakWaitingCount = waiting;

  const mem = process.memoryUsage();
  if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
  if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;

  const tmp = scanUploadTempDir();
  if (tmp.count > peakTempFiles) peakTempFiles = tmp.count;
  if (tmp.bytes > peakTempBytes) peakTempBytes = tmp.bytes;

  const cryptoStats = getR2CryptoWorkerPoolStats();
  if (cryptoStats.activeWorkers > peakCryptoActiveWorkers) peakCryptoActiveWorkers = cryptoStats.activeWorkers;
  if (cryptoStats.busyWorkers > peakCryptoBusyWorkers) peakCryptoBusyWorkers = cryptoStats.busyWorkers;
  if (cryptoStats.queuedJobs > peakCryptoQueuedJobs) peakCryptoQueuedJobs = cryptoStats.queuedJobs;
}

export function ensureCapacityTelemetryStarted(): void {
  if (!histogram) {
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
  }
  if (!samplerTimer) {
    sampleRuntimeOnce();
    samplerTimer = setInterval(sampleRuntimeOnce, 100);
    samplerTimer.unref();
  }
}

export function resetCapacityTelemetryPeaks(): void {
  ensureCapacityTelemetryStarted();
  histogram?.reset();
  const mem = process.memoryUsage();
  const tmp = scanUploadTempDir();
  const cryptoStats = getR2CryptoWorkerPoolStats();
  peakTotalCount = pool.totalCount;
  peakWaitingCount = pool.waitingCount;
  peakRssBytes = mem.rss;
  peakHeapUsedBytes = mem.heapUsed;
  peakTempFiles = tmp.count;
  peakTempBytes = tmp.bytes;
  peakCryptoActiveWorkers = cryptoStats.activeWorkers;
  peakCryptoBusyWorkers = cryptoStats.busyWorkers;
  peakCryptoQueuedJobs = cryptoStats.queuedJobs;
}

export function getCapacityTelemetrySnapshot(resetPeaks = false): CapacityTelemetrySnapshot {
  ensureCapacityTelemetryStarted();
  sampleRuntimeOnce();
  const mem = process.memoryUsage();
  const tmp = scanUploadTempDir();
  const cryptoStats = getR2CryptoWorkerPoolStats();
  const h = histogram!;

  const snapshot: CapacityTelemetrySnapshot = {
    timestamp: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
    pool: {
      totalCount: pool.totalCount,
      idleCount: pool.idleCount,
      waitingCount: pool.waitingCount,
      peakTotalCount,
      peakWaitingCount,
    },
    eventLoop: {
      meanMs: nsToMs(h.mean),
      p50Ms: nsToMs(h.percentile(50)),
      p95Ms: nsToMs(h.percentile(95)),
      p99Ms: nsToMs(h.percentile(99)),
      maxMs: nsToMs(h.max),
    },
    memory: {
      rssMb: toMb(mem.rss),
      heapUsedMb: toMb(mem.heapUsed),
      heapTotalMb: toMb(mem.heapTotal),
      externalMb: toMb(mem.external),
      arrayBuffersMb: toMb(mem.arrayBuffers),
      peakRssMb: toMb(peakRssBytes),
      peakHeapUsedMb: toMb(peakHeapUsedBytes),
    },
    tempDisk: {
      activeTempFiles: tmp.count,
      activeTempBytes: tmp.bytes,
      peakTempFiles,
      peakTempBytes,
      sampleFiles: tmp.sampleFiles,
    },
    r2CryptoPool: {
      ...cryptoStats,
      peakActiveWorkers: peakCryptoActiveWorkers,
      peakBusyWorkers: peakCryptoBusyWorkers,
      peakQueuedJobs: peakCryptoQueuedJobs,
    },
  };

  if (resetPeaks) {
    resetCapacityTelemetryPeaks();
  }
  return snapshot;
}

export function computeLatencyStats(samplesMs: number[]): LatencyStats {
  if (!samplesMs.length) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pct = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Math.round(sorted[idx] * 10) / 10;
  };
  return {
    count: sorted.length,
    minMs: Math.round(sorted[0] * 10) / 10,
    meanMs: Math.round((sum / sorted.length) * 10) / 10,
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
    maxMs: Math.round(sorted[sorted.length - 1] * 10) / 10,
  };
}

export function evaluateStageSlo(
  input: StageSloInput,
  thresholds: StageSloThresholds = DEFAULT_SLO_THRESHOLDS
): StageSloResult {
  const errorRatePct =
    input.totalRequests > 0 ? Math.round((input.errorCount / input.totalRequests) * 10_000) / 100 : 100;
  const breaches: string[] = [];

  if (!input.serverAlive) {
    breaches.push('Servidor caiu ou deixou de responder durante o degrau');
  }
  if (input.totalRequests === 0) {
    breaches.push('Nenhuma requisição concluída durante o degrau');
  }
  if (errorRatePct > thresholds.maxErrorRatePct) {
    breaches.push(`Taxa de erro ${errorRatePct}% > limite ${thresholds.maxErrorRatePct}%`);
  }
  if (input.modalP95Ms > thresholds.maxModalP95Ms) {
    breaches.push(`Modais p95 ${input.modalP95Ms} ms > limite ${thresholds.maxModalP95Ms} ms`);
  }
  if (input.attachmentOpenP95Ms > thresholds.maxAttachmentOpenP95Ms) {
    breaches.push(`Abertura de anexo p95 ${input.attachmentOpenP95Ms} ms > limite ${thresholds.maxAttachmentOpenP95Ms} ms`);
  }
  if (input.attachmentDownloadP95Ms > thresholds.maxAttachmentDownloadP95Ms) {
    breaches.push(`Download de anexo p95 ${input.attachmentDownloadP95Ms} ms > limite ${thresholds.maxAttachmentDownloadP95Ms} ms`);
  }
  if (input.attachmentUploadP95Ms > thresholds.maxAttachmentUploadP95Ms) {
    breaches.push(`Upload de anexo p95 ${input.attachmentUploadP95Ms} ms > limite ${thresholds.maxAttachmentUploadP95Ms} ms`);
  }
  if (input.eventLoopP99Ms > thresholds.maxEventLoopP99Ms) {
    breaches.push(`Atraso do event loop p99 ${input.eventLoopP99Ms} ms > limite ${thresholds.maxEventLoopP99Ms} ms`);
  }
  if (input.orphanedTempFiles > 0) {
    breaches.push(`${input.orphanedTempFiles} arquivo(s) temporário(s) órfão(s) em os.tmpdir()`);
  }
  if (input.integrityFailures > 0) {
    breaches.push(`${input.integrityFailures} falha(s) de integridade SHA-256 nos anexos`);
  }

  return {
    passed: breaches.length === 0,
    errorRatePct,
    breaches,
  };
}
