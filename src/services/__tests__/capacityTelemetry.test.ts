import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLatencyStats,
  DEFAULT_SLO_THRESHOLDS,
  evaluateStageSlo,
  getCapacityTelemetrySnapshot,
} from '../capacityTelemetry.ts';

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

test('getCapacityTelemetrySnapshot retorna pool, eventLoop, memória e tempDisk válidos', () => {
  const snap = getCapacityTelemetrySnapshot(true);
  assert.equal(typeof snap.timestamp, 'string');
  assert.equal(typeof snap.pool.totalCount, 'number');
  assert.equal(typeof snap.pool.waitingCount, 'number');
  assert.equal(typeof snap.eventLoop.p99Ms, 'number');
  assert.ok(snap.memory.rssMb > 0);
  assert.ok(snap.memory.peakRssMb >= snap.memory.rssMb);
  assert.equal(typeof snap.tempDisk.activeTempFiles, 'number');
});
