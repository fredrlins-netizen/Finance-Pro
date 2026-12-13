import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  computeLatencyStats,
  DEFAULT_SLO_THRESHOLDS,
  evaluateStageSlo,
  getCapacityTelemetrySnapshot,
} from '../capacityTelemetry.ts';
import {
  __r2CryptoPoolTesting,
  runR2CryptoJob,
  shutdownR2CryptoWorkerPool,
} from '../r2CryptoWorkerPool.ts';

test('computeLatencyStats calcula p50, p95, p99, média e extremos corretamente', () => {
  const empty = computeLatencyStats([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.p95Ms, 0);

  const samples = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100 ms
  const stats = computeLatencyStats(samples);
  assert.equal(stats.count, 100);
  assert.equal(stats.minMs, 1);
  assert.equal(stats.maxMs, 100);
  assert.equal(stats.p50Ms, 50);
  assert.equal(stats.p95Ms, 95);
  assert.equal(stats.p99Ms, 99);
  assert.equal(stats.meanMs, 50.5);
});

test('evaluateStageSlo aprova degrau saudável e aponta todas as violações de SLO', () => {
  const ok = evaluateStageSlo(
    {
      totalRequests: 1000,
      errorCount: 2, // 0.2% < 0.5%
      modalP95Ms: 180,
      attachmentOpenP95Ms: 420,
      attachmentDownloadP95Ms: 900,
      attachmentUploadP95Ms: 1800,
      eventLoopP99Ms: 35,
      orphanedTempFiles: 0,
      integrityFailures: 0,
      serverAlive: true,
    },
    DEFAULT_SLO_THRESHOLDS
  );
  assert.equal(ok.passed, true);
  assert.equal(ok.errorRatePct, 0.2);
  assert.deepEqual(ok.breaches, []);

  const bad = evaluateStageSlo(
    {
      totalRequests: 200,
      errorCount: 5, // 2.5%
      modalP95Ms: 850,
      attachmentOpenP95Ms: 2100,
      attachmentDownloadP95Ms: 3500,
      attachmentUploadP95Ms: 6200,
      eventLoopP99Ms: 400,
      orphanedTempFiles: 2,
      integrityFailures: 1,
      serverAlive: true,
    },
    DEFAULT_SLO_THRESHOLDS
  );
  assert.equal(bad.passed, false);
  assert.equal(bad.errorRatePct, 2.5);
  assert.equal(bad.breaches.length, 8);
});

test('getCapacityTelemetrySnapshot retorna pool, eventLoop, memória, tempDisk e r2CryptoPool válidos', () => {
  const snap = getCapacityTelemetrySnapshot(true);
  assert.equal(typeof snap.timestamp, 'string');
  assert.equal(typeof snap.pool.totalCount, 'number');
  assert.equal(typeof snap.pool.waitingCount, 'number');
  assert.equal(typeof snap.eventLoop.p99Ms, 'number');
  assert.ok(snap.memory.rssMb > 0);
  assert.ok(snap.memory.peakRssMb >= snap.memory.rssMb);
  assert.equal(typeof snap.tempDisk.activeTempFiles, 'number');
  assert.equal(typeof snap.r2CryptoPool.configuredLimit, 'number');
  assert.equal(typeof snap.r2CryptoPool.minWorkerBytes, 'number');
  assert.equal(typeof snap.r2CryptoPool.activeWorkers, 'number');
  assert.equal(typeof snap.r2CryptoPool.busyWorkers, 'number');
  assert.equal(typeof snap.r2CryptoPool.queuedJobs, 'number');
  assert.equal(typeof snap.r2CryptoPool.peakActiveWorkers, 'number');
  assert.equal(typeof snap.r2CryptoPool.peakBusyWorkers, 'number');
  assert.equal(typeof snap.r2CryptoPool.peakQueuedJobs, 'number');
  assert.equal(typeof snap.r2CryptoPool.completedInWorkers, 'number');
  assert.equal(typeof snap.r2CryptoPool.fallbackCount, 'number');
  assert.equal(typeof snap.r2CryptoPool.workerCrashCount, 'number');
  assert.equal(typeof snap.r2CryptoPool.circuitOpen, 'boolean');
  assert.ok(snap.r2CryptoPool.peakActiveWorkers >= snap.r2CryptoPool.activeWorkers);
  assert.ok(snap.r2CryptoPool.peakBusyWorkers >= snap.r2CryptoPool.busyWorkers);
  assert.ok(snap.r2CryptoPool.peakQueuedJobs >= snap.r2CryptoPool.queuedJobs);
});

test('getCapacityTelemetrySnapshot reflete uso de workers, fallbacks e abertura do disjuntor do pool de criptografia R2', async () => {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const encryptInline = (buf: Buffer) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    return Buffer.concat([cipher.update(buf), cipher.final(), cipher.getAuthTag()]);
  };

  await shutdownR2CryptoWorkerPool();
  __r2CryptoPoolTesting.resetCircuitAndCounters();
  getCapacityTelemetrySnapshot(true);

  try {
    // 1. Bloco pequeno (< 128 KiB) usa fallback síncrono na thread principal
    const smallPayload = crypto.randomBytes(1024);
    await runR2CryptoJob('encrypt', key, iv, smallPayload, () => encryptInline(smallPayload));

    const afterSmall = getCapacityTelemetrySnapshot(false);
    assert.equal(afterSmall.r2CryptoPool.fallbackCount, 1);
    assert.equal(afterSmall.r2CryptoPool.completedInWorkers, 0);
    assert.equal(afterSmall.r2CryptoPool.circuitOpen, false);

    // 2. Bloco grande (>= 128 KiB) executa em worker_thread e atualiza workers ativos e concluídos
    const largePayload = crypto.randomBytes(256 * 1024);
    await runR2CryptoJob('encrypt', key, iv, largePayload, () => encryptInline(largePayload));

    const afterWorker = getCapacityTelemetrySnapshot(false);
    assert.ok(afterWorker.r2CryptoPool.activeWorkers >= 1);
    assert.ok(afterWorker.r2CryptoPool.peakActiveWorkers >= 1);
    assert.equal(afterWorker.r2CryptoPool.completedInWorkers, 1);
    assert.equal(afterWorker.r2CryptoPool.fallbackCount, 1);
    assert.equal(afterWorker.r2CryptoPool.circuitOpen, false);

    // 3. Falhas consecutivas de spawn abrem o disjuntor e incrementam falhas/fallbacks
    await shutdownR2CryptoWorkerPool();
    __r2CryptoPoolTesting.setForceSpawnFailure(true);
    for (let i = 0; i < 3; i++) {
      await runR2CryptoJob('encrypt', key, iv, largePayload, () => encryptInline(largePayload));
    }

    const afterCircuitOpen = getCapacityTelemetrySnapshot(true);
    assert.equal(afterCircuitOpen.r2CryptoPool.workerCrashCount, 3);
    assert.equal(afterCircuitOpen.r2CryptoPool.circuitOpen, true);
    assert.equal(afterCircuitOpen.r2CryptoPool.fallbackCount, 4);
    assert.equal(afterCircuitOpen.r2CryptoPool.activeWorkers, 0);
    assert.ok(afterCircuitOpen.r2CryptoPool.peakActiveWorkers >= 1);

    // Após resetPeaks=true, o pico de workers ativos volta ao valor atual (0)
    const afterReset = getCapacityTelemetrySnapshot(false);
    assert.equal(afterReset.r2CryptoPool.peakActiveWorkers, 0);
    assert.equal(afterReset.r2CryptoPool.peakBusyWorkers, 0);
    assert.equal(afterReset.r2CryptoPool.peakQueuedJobs, 0);
  } finally {
    await shutdownR2CryptoWorkerPool();
    __r2CryptoPoolTesting.resetCircuitAndCounters();
  }
});
