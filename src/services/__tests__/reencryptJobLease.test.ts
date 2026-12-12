/**
 * Estado persistido e trava entre instâncias do reenvio criptografado (r2LegacyReencryptJob).
 * Usa o banco de desenvolvimento numa chave própria de system_settings, apagada ao final.
 * Rodar: npm run test:reencrypt-lease
 *
 * Confere: só uma instância assume o reenvio enquanto a outra mantém o heartbeat; um reenvio sem
 * heartbeat recente é assumido (retomada) e conta como retomada; interromper um reenvio sem dono o
 * encerra na hora; interromper com dono vivo só marca o pedido; reenvio parado não é assumido.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { db, pool } from '../../db/index.ts';
import {
  __testing,
  claimReencryptLease,
  getReencryptJobState,
  requestReencryptJobStop,
} from '../r2LegacyReencryptJob.ts';

const KEY = `r2_legacy_reencrypt_job__test_${process.pid}`;

async function setJob(patch: Record<string, unknown>) {
  await __testing.mutateJob((cur, nowMs) => ({
    next: { ...cur, ...patch, heartbeatAt: patch.heartbeatAt === 'now' ? nowMs : (patch.heartbeatAt as number | null) ?? cur.heartbeatAt },
    result: null,
  }));
}

before(() => __testing.setStateKey(KEY));
after(async () => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    await tx.execute(sql`DELETE FROM system_settings WHERE key = ${KEY}`);
  });
  __testing.resetStateKey();
  await pool.end().catch(() => {});
});

test('outra instância não assume enquanto a dona mantém o heartbeat', async () => {
  await setJob({ status: 'running', ownerId: 'instancia-A', heartbeatAt: 'now', processed: 10, total: 100, cursor: 55 });
  assert.equal(await claimReencryptLease('instancia-B'), null);
  const state = await getReencryptJobState();
  assert.equal(state.running, true);
  assert.equal(state.waitingResume, false);
  // A própria dona renova normalmente.
  const renewed = await claimReencryptLease('instancia-A');
  assert.equal(renewed?.ownerId, 'instancia-A');
  assert.equal(renewed?.resumeCount, 0);
});

test('reenvio sem heartbeat recente é assumido e continua do mesmo cursor', async () => {
  const { nowMs } = await __testing.readJob();
  await setJob({ status: 'running', ownerId: 'instancia-A', heartbeatAt: nowMs - __testing.LEASE_MS - 1000 });
  const before = await getReencryptJobState();
  assert.equal(before.waitingResume, true);

  const claimed = await claimReencryptLease('instancia-B');
  assert.ok(claimed);
  assert.equal(claimed.ownerId, 'instancia-B');
  assert.equal(claimed.cursor, 55);
  assert.equal(claimed.processed, 10);
  assert.equal(claimed.resumeCount, 1);
  assert.ok(claimed.lastResumedAt);

  // A antiga dona, se voltar, não consegue retomar por cima.
  assert.equal(await claimReencryptLease('instancia-A'), null);
});

test('duas instâncias disputando ao mesmo tempo: só uma assume', async () => {
  await setJob({ status: 'running', ownerId: null, heartbeatAt: null });
  const results = await Promise.all(['X', 'Y', 'Z'].map((id) => claimReencryptLease(`instancia-${id}`)));
  assert.equal(results.filter(Boolean).length, 1);
});

test('interromper com dona viva só marca o pedido', async () => {
  await setJob({ status: 'running', ownerId: 'instancia-A', heartbeatAt: 'now', stopRequested: false });
  assert.equal(await requestReencryptJobStop(), true);
  const state = await getReencryptJobState();
  assert.equal(state.status, 'running');
  assert.equal(state.stopRequested, true);
});

test('interromper reenvio sem dona encerra na hora e ele não é mais retomado', async () => {
  const { nowMs } = await __testing.readJob();
  await setJob({ status: 'running', ownerId: 'instancia-A', heartbeatAt: nowMs - __testing.LEASE_MS - 1000, stopRequested: false });
  assert.equal(await requestReencryptJobStop(), true);
  const state = await getReencryptJobState();
  assert.equal(state.status, 'stopped');
  assert.equal(state.running, false);
  assert.ok(state.finishedAt);
  assert.equal(await claimReencryptLease('instancia-B'), null);
  assert.equal(await requestReencryptJobStop(), false);
});
