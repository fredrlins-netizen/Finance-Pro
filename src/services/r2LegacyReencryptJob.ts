import crypto from 'node:crypto';
import os from 'node:os';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { auditLogs } from '../db/schema.ts';
import { getActiveR2ConfigForMigration, type CloudflareR2Config } from './bucketStorage.ts';
import { deriveR2MigrationFileKey } from './r2MigrationSecurity.ts';
import {
  countLegacyObjects,
  currentStorageUri,
  LEGACY_SOURCES,
  listLegacyObjects,
  reencryptLegacyObject,
  type LegacyScheme,
  type LegacySourceKey,
  type ReencryptOutcome,
} from './r2LegacyReencrypt.ts';

/**
 * Execução em segundo plano do reenvio criptografado, com estado persistido no banco
 * (system_settings, chave `r2_legacy_reencrypt_job`).
 *
 *  - Percorre as fontes de LEGACY_SOURCES em ordem (documentos, arquivos de comunicação, anexos de
 *    processos, mídias e gravações do WhatsApp, backups do banco); a posição é (fonte atual, cursor por id nessa fonte).
 *  - Progresso, parâmetros e posição ficam salvos no banco a cada poucos segundos.
 *  - Só uma instância processa por vez: quem processa mantém uma "concessão" (ownerId + heartbeatAt).
 *    Outra instância só assume quando o heartbeat fica velho (instância desligada/travada).
 *  - Ao subir o servidor (e periodicamente), um vigia retoma sozinho um reenvio que estava
 *    em andamento e ficou sem dono — por exemplo, quando o Autoscale desliga a instância.
 *  - Toda alteração do estado passa por SELECT ... FOR UPDATE na mesma linha, então iniciar,
 *    interromper e assumir são atômicos entre instâncias.
 */

export type ReencryptJobStatus = 'idle' | 'running' | 'stopped' | 'finished' | 'error';

interface PersistedJob {
  status: ReencryptJobStatus;
  stopRequested: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  startedBy: string | null;
  actorId: number | null;
  unitId: number | null;
  schemes: LegacyScheme[];
  limit: number | null;
  concurrency: number;
  /** Índice em LEGACY_SOURCES da fonte em andamento; as anteriores já foram percorridas. */
  sourceIndex: number;
  /** Todos os registros da fonte atual com id <= cursor já foram tratados (migrados, falharam ou pulados). */
  cursor: number;
  total: number;
  processed: number;
  migrated: number;
  failed: number;
  oldObjectsDeleted: number;
  oldObjectsKept: number;
  bytes: number;
  recentErrors: ReencryptJobError[];
  lastError: string | null;
  ownerId: string | null;
  /** Epoch em ms segundo o relógio do banco. */
  heartbeatAt: number | null;
  /** Horário ISO do último item processado (para mostrar quando o reenvio avançou pela última vez). */
  lastProgressAt: string | null;
  resumeCount: number;
  lastResumedAt: string | null;
  /** Horário ISO da última chamada autenticada em POST /api/migration/legacy-storage/reencrypt/cron. */
  lastCronCallAt: string | null;
  /** Indica se a última chamada agendada assumiu/retomou uma execução órfã. */
  lastCronResumed: boolean | null;
  /** Quedas seguidas por erro inesperado sem avanço; ao atingir o limite o reenvio para com status "error". */
  crashCount: number;
}

export interface ReencryptJobError {
  /** Id do registro na tabela de origem (mantém o nome antigo por compatibilidade). */
  documentId: number;
  /** Tabela de origem; ausente em erros gravados antes de existirem outras fontes (= document_objects). */
  source?: LegacySourceKey;
  error: string;
  at: string;
}

export interface ReencryptJobState {
  running: boolean;
  status: ReencryptJobStatus;
  stopRequested: boolean;
  /** Em andamento, mas sem instância processando agora (aguardando retomada automática). */
  waitingResume: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  startedBy: string | null;
  unitId: number | null;
  schemes: LegacyScheme[];
  limit: number | null;
  total: number;
  processed: number;
  migrated: number;
  failed: number;
  oldObjectsDeleted: number;
  oldObjectsKept: number;
  bytes: number;
  recentErrors: ReencryptJobError[];
  lastError: string | null;
  resumeCount: number;
  lastResumedAt: string | null;
  heartbeatAt: string | null;
  lastProgressAt: string | null;
  lastCronCallAt: string | null;
  lastCronResumed: boolean | null;
}

export const REENCRYPT_CRON_SECRET_ENV = 'R2_REENCRYPT_CRON_SECRET';

export interface ReencryptCronSummary {
  ok: true;
  resumed: boolean;
  status: ReencryptJobStatus;
  running: boolean;
  waitingResume: boolean;
  stopRequested: boolean;
  done: boolean;
  processed: number;
  total: number;
  migrated: number;
  failed: number;
  bytes: number;
  resumeCount: number;
  lastProgressAt: string | null;
  heartbeatAt: string | null;
  finishedAt: string | null;
  lastCronCallAt: string | null;
  lastCronResumed: boolean | null;
}

export function getConfiguredReencryptCronSecret(): string {
  return String(process.env[REENCRYPT_CRON_SECRET_ENV] || '').trim();
}

export function isReencryptCronSecretConfigured(): boolean {
  return getConfiguredReencryptCronSecret().length > 0;
}

export function toReencryptCronSummary(state: ReencryptJobState, resumed: boolean): ReencryptCronSummary {
  return {
    ok: true,
    resumed,
    status: state.status,
    running: state.running,
    waitingResume: state.waitingResume,
    stopRequested: state.stopRequested,
    done: !state.running,
    processed: state.processed,
    total: state.total,
    migrated: state.migrated,
    failed: state.failed,
    bytes: state.bytes,
    resumeCount: state.resumeCount,
    lastProgressAt: state.lastProgressAt,
    heartbeatAt: state.heartbeatAt,
    finishedAt: state.finishedAt,
    lastCronCallAt: state.lastCronCallAt,
    lastCronResumed: state.lastCronResumed,
  };
}

const DEFAULT_STATE_KEY = 'r2_legacy_reencrypt_job';
let stateKey = DEFAULT_STATE_KEY;
/** Heartbeat mais velho que isso = instância dona considerada morta. */
const LEASE_MS = 90_000;
const HEARTBEAT_MS = 10_000;
const WATCH_INTERVAL_MS = 30_000;
const MAX_CRASHES = 5;
const MAX_RECENT_ERRORS = 50;

const DEFAULT_INSTANCE_ID = `${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
let instanceId = DEFAULT_INSTANCE_ID;

function emptyJob(): PersistedJob {
  return {
    status: 'idle',
    stopRequested: false,
    startedAt: null,
    finishedAt: null,
    startedBy: null,
    actorId: null,
    unitId: null,
    schemes: [],
    limit: null,
    concurrency: 4,
    sourceIndex: 0,
    cursor: 0,
    total: 0,
    processed: 0,
    migrated: 0,
    failed: 0,
    oldObjectsDeleted: 0,
    oldObjectsKept: 0,
    bytes: 0,
    recentErrors: [],
    lastError: null,
    ownerId: null,
    heartbeatAt: null,
    lastProgressAt: null,
    resumeCount: 0,
    lastResumedAt: null,
    lastCronCallAt: null,
    lastCronResumed: null,
    crashCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Persistência
// ---------------------------------------------------------------------------

/**
 * Lê o estado com a linha travada (FOR UPDATE), aplica `fn` e grava o resultado, tudo numa transação.
 * `fn` recebe o horário do banco (ms) para que a concessão não dependa do relógio de cada instância.
 * Retornar `null` mantém o estado como está. O gatilho de auditoria automática é desligado aqui
 * (app.audit_skip) para o heartbeat não encher o log de auditoria.
 */
async function mutateJob<T>(
  fn: (current: PersistedJob, nowMs: number) => { next: PersistedJob | null; result: T }
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    await tx.execute(sql`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (${stateKey}, ${JSON.stringify(emptyJob())}::jsonb, now())
      ON CONFLICT (key) DO NOTHING`);
    const r = await tx.execute(sql`
      SELECT value, (extract(epoch from clock_timestamp()) * 1000)::bigint AS now_ms
        FROM system_settings WHERE key = ${stateKey} FOR UPDATE`);
    const row = r.rows[0] as { value: Partial<PersistedJob>; now_ms: string | number };
    const current = { ...emptyJob(), ...(row?.value || {}) } as PersistedJob;
    const nowMs = Number(row?.now_ms) || Date.now();
    const { next, result } = fn(current, nowMs);
    if (next) {
      await tx.execute(sql`
        UPDATE system_settings SET value = ${JSON.stringify(next)}::jsonb, updated_at = now()
         WHERE key = ${stateKey}`);
    }
    return result;
  });
}

async function readJob(): Promise<{ job: PersistedJob; nowMs: number }> {
  const r = await db.execute(sql`
    SELECT (SELECT value FROM system_settings WHERE key = ${stateKey}) AS value,
           (extract(epoch from clock_timestamp()) * 1000)::bigint AS now_ms`);
  const row = r.rows[0] as { value: Partial<PersistedJob> | null; now_ms: string | number };
  return { job: { ...emptyJob(), ...(row?.value || {}) } as PersistedJob, nowMs: Number(row?.now_ms) || Date.now() };
}

function leaseIsLive(job: PersistedJob, nowMs: number): boolean {
  return Boolean(job.ownerId && job.heartbeatAt && nowMs - Number(job.heartbeatAt) < LEASE_MS);
}

/** Tenta assumir o reenvio em andamento. Só consegue se não houver outra instância viva com ele. */
export async function claimReencryptLease(claimerId: string = instanceId): Promise<PersistedJob | null> {
  return mutateJob((cur, nowMs) => {
    if (cur.status !== 'running') return { next: null, result: null };
    if (cur.ownerId !== claimerId && leaseIsLive(cur, nowMs)) return { next: null, result: null };
    const resumed = cur.ownerId !== claimerId;
    const next: PersistedJob = {
      ...cur,
      ownerId: claimerId,
      heartbeatAt: nowMs,
      resumeCount: cur.resumeCount + (resumed && cur.processed > 0 ? 1 : 0),
      lastResumedAt: resumed && cur.processed > 0 ? new Date(nowMs).toISOString() : cur.lastResumedAt,
    };
    return { next, result: next };
  });
}

// ---------------------------------------------------------------------------
// Estado em memória da instância que está processando
// ---------------------------------------------------------------------------

interface LocalRun {
  ownerId: string;
  job: PersistedJob;
  /** Parar por pedido do usuário (vem do banco), encerramento da instância ou concessão perdida. */
  stop: boolean;
  /** Encerramento limpo (SIGTERM/SIGINT): solta a concessão mantendo status="running" para retomada imediata. */
  shuttingDown: boolean;
  leaseLost: boolean;
  dirty: boolean;
}

let local: LocalRun | null = null;
let activeRunPromise: Promise<void> | null = null;
/** Trava síncrona: impede duas execuções na mesma instância (duplo clique / vigia + botão). */
let localBusy = false;
let initialWatchTimer: NodeJS.Timeout | null = null;
let watcher: NodeJS.Timeout | null = null;

function toPublicState(job: PersistedJob, nowMs: number): ReencryptJobState {
  const running = job.status === 'running';
  return {
    running,
    status: job.status,
    stopRequested: job.stopRequested,
    waitingResume: running && !leaseIsLive(job, nowMs),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    startedBy: job.startedBy,
    unitId: job.unitId,
    schemes: [...job.schemes],
    limit: job.limit,
    total: job.total,
    processed: job.processed,
    migrated: job.migrated,
    failed: job.failed,
    oldObjectsDeleted: job.oldObjectsDeleted,
    oldObjectsKept: job.oldObjectsKept,
    bytes: job.bytes,
    recentErrors: job.recentErrors.map((e) => ({ ...e })),
    lastError: job.lastError,
    resumeCount: job.resumeCount,
    lastResumedAt: job.lastResumedAt,
    heartbeatAt: job.heartbeatAt ? new Date(Number(job.heartbeatAt)).toISOString() : null,
    lastProgressAt: job.lastProgressAt,
    lastCronCallAt: job.lastCronCallAt,
    lastCronResumed: job.lastCronResumed,
  };
}

/** Estado atual lido do banco (vale para qualquer instância); usa os contadores ao vivo se esta instância é a dona. */
export async function getReencryptJobState(): Promise<ReencryptJobState> {
  const { job, nowMs } = await readJob();
  if (local && job.status === 'running' && job.ownerId === instanceId) {
    return toPublicState(
      {
        ...local.job,
        stopRequested: job.stopRequested || local.job.stopRequested,
        heartbeatAt: job.heartbeatAt,
        lastCronCallAt: job.lastCronCallAt,
        lastCronResumed: job.lastCronResumed,
      },
      nowMs
    );
  }
  return toPublicState(job, nowMs);
}

/**
 * Pede para interromper. Se nenhuma instância estiver processando (concessão vencida),
 * o reenvio já é marcado como interrompido; senão a dona para no próximo heartbeat.
 */
export async function requestReencryptJobStop(): Promise<boolean> {
  const outcome = await mutateJob<{ stopping: boolean; stoppedImmediately: PersistedJob | null }>((cur, nowMs) => {
    if (cur.status !== 'running') return { next: null, result: { stopping: false, stoppedImmediately: null } };
    const next: PersistedJob = { ...cur, stopRequested: true };
    let stoppedImmediately: PersistedJob | null = null;
    if (!leaseIsLive(cur, nowMs)) {
      Object.assign(next, {
        status: 'stopped',
        ownerId: null,
        heartbeatAt: null,
        finishedAt: new Date(nowMs).toISOString(),
      });
      stoppedImmediately = next;
    }
    return { next, result: { stopping: true, stoppedImmediately } };
  });
  if (outcome.stopping && local) local.stop = true;
  if (outcome.stoppedImmediately) {
    await recordReencryptAuditLog(outcome.stoppedImmediately);
  }
  return outcome.stopping;
}

async function loadActiveConfigOrThrow(): Promise<CloudflareR2Config> {
  // Valida formato da chave mestra (32 bytes Base64) antes de começar, para não falhar documento a documento.
  deriveR2MigrationFileKey('0'.repeat(64));
  const cfg = await getActiveR2ConfigForMigration();
  if (!cfg) throw new Error('Cloudflare R2 não está ativo; o reenvio criptografado não pode começar.');
  return cfg;
}

export async function startReencryptJob(options: {
  unitId?: number | null;
  schemes?: LegacyScheme[];
  limit?: number | null;
  concurrency?: number;
  actor: { id: number; name: string };
}): Promise<ReencryptJobState> {
  if (localBusy) throw new Error('Já existe um reenvio em andamento.');
  localBusy = true;
  let handedOff = false;
  try {
    const cfg = await loadActiveConfigOrThrow();
    const schemes: LegacyScheme[] = options.schemes?.length ? options.schemes : ['r2-s3'];
    const unitId = options.unitId || null;
    const limit = options.limit && options.limit > 0 ? Math.floor(options.limit) : null;
    const concurrency = Math.min(8, Math.max(1, Math.floor(options.concurrency || 4)));

    let count = 0;
    for (const src of LEGACY_SOURCES) count += await countLegacyObjects(src, schemes, unitId);

    // Grava o novo reenvio já com esta instância como dona; recusa se outro estiver em andamento
    // (mesmo que aguardando retomada — nesse caso o usuário deve interrompê-lo antes).
    const job = await mutateJob((cur, nowMs) => {
      if (cur.status === 'running') {
        throw new Error(
          leaseIsLive(cur, nowMs)
            ? 'Já existe um reenvio em andamento.'
            : 'Já existe um reenvio aguardando retomada automática. Interrompa-o antes de iniciar outro.'
        );
      }
      const next: PersistedJob = {
        ...emptyJob(),
        status: 'running',
        startedAt: new Date(nowMs).toISOString(),
        startedBy: options.actor.name,
        actorId: options.actor.id,
        unitId,
        schemes,
        limit,
        concurrency,
        total: limit ? Math.min(limit, count) : count,
        ownerId: instanceId,
        heartbeatAt: nowMs,
        lastCronCallAt: cur.lastCronCallAt,
        lastCronResumed: cur.lastCronResumed,
      };
      return { next, result: next };
    });

    launchRun(cfg, job);
    handedOff = true;
    return getReencryptJobState();
  } finally {
    if (!handedOff) localBusy = false;
  }
}

/** Retoma, nesta instância, um reenvio em andamento sem dono vivo. Retorna true se assumiu. */
export async function resumeReencryptJobIfOrphaned(): Promise<boolean> {
  if (localBusy) return false;
  localBusy = true;
  let handedOff = false;
  try {
    const { job: peek, nowMs } = await readJob();
    if (peek.status !== 'running' || leaseIsLive(peek, nowMs)) return false;
    const job = await claimReencryptLease(instanceId);
    if (!job) return false;
    let cfg: CloudflareR2Config;
    try {
      cfg = await loadActiveConfigOrThrow();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await mutateJob((cur, now) => {
        if (cur.ownerId !== instanceId) return { next: null, result: null };
        return {
          next: { ...cur, status: 'stopped', ownerId: null, finishedAt: new Date(now).toISOString(), lastError: `Retomada automática cancelada: ${msg}` },
          result: null,
        };
      });
      console.warn('[r2-reencrypt] retomada automática cancelada:', msg);
      return false;
    }
    const srcKey = LEGACY_SOURCES[job.sourceIndex]?.key || 'fim';
    console.log(`[r2-reencrypt] retomando reenvio (${job.processed}/${job.total}) em ${srcKey} a partir do id #${job.cursor}`);
    launchRun(cfg, job);
    handedOff = true;
    return true;
  } finally {
    if (!handedOff) localBusy = false;
  }
}

/**
 * Acionamento chamado por agendador externo (Scheduled Deployment / cron autenticado):
 * tenta retomar um reenvio órfão imediatamente e retorna o resumo para o agendador saber
 * se avançou, se outra instância já está processando ou se já terminou.
 */
export async function triggerScheduledReencryptResume(): Promise<ReencryptCronSummary> {
  const resumed = await resumeReencryptJobIfOrphaned();
  await mutateJob((cur, nowMs) => ({
    next: {
      ...cur,
      lastCronCallAt: new Date(nowMs).toISOString(),
      lastCronResumed: resumed,
    },
    result: null,
  }));
  const state = await getReencryptJobState();
  return toReencryptCronSummary(state, resumed);
}

/** Liga o vigia que retoma o reenvio sozinho ao subir o servidor e se a instância dona cair. */
export function startReencryptResumeWatcher(): void {
  if (watcher || initialWatchTimer) return;
  const tick = () => {
    void resumeReencryptJobIfOrphaned().catch((err) => {
      console.warn('[r2-reencrypt] falha ao verificar retomada:', err instanceof Error ? err.message : err);
    });
  };
  initialWatchTimer = setTimeout(() => {
    initialWatchTimer = null;
    tick();
  }, 2_000);
  initialWatchTimer.unref();
  watcher = setInterval(tick, WATCH_INTERVAL_MS);
  watcher.unref();
}

export function stopReencryptResumeWatcher(): void {
  if (initialWatchTimer) {
    clearTimeout(initialWatchTimer);
    initialWatchTimer = null;
  }
  if (watcher) {
    clearInterval(watcher);
    watcher = null;
  }
}

async function recordReencryptAuditLog(final: PersistedJob): Promise<void> {
  await db.insert(auditLogs).values({
    userId: final.actorId && final.actorId > 0 ? final.actorId : null,
    userName: final.startedBy || 'Sistema',
    action: 'R2_LEGACY_REENCRYPT',
    entityType: 'document_object',
    entityId: final.unitId ? `unit:${final.unitId}` : 'all',
    details: {
      schemes: final.schemes,
      limit: final.limit,
      processed: final.processed,
      migrated: final.migrated,
      failed: final.failed,
      oldObjectsDeleted: final.oldObjectsDeleted,
      oldObjectsKept: final.oldObjectsKept,
      bytes: final.bytes,
      stopped: final.status === 'stopped',
      status: final.status,
      resumeCount: final.resumeCount,
      lastError: final.status === 'error' ? final.lastError : undefined,
    },
    unitId: final.unitId,
  });
}

async function releaseLeaseInDb(run: LocalRun): Promise<'released' | 'stopped' | null> {
  if (flushing) await flushing;
  const snapshot = { ...run.job, recentErrors: [...run.job.recentErrors] };
  const outcome = await mutateJob<PersistedJob | 'released' | null>((cur, nowMs) => {
    if (cur.status !== 'running' || cur.ownerId !== run.ownerId) return { next: null, result: null };
    const stopRequested = cur.stopRequested || snapshot.stopRequested;
    if (stopRequested) {
      const next: PersistedJob = {
        ...snapshot,
        status: 'stopped',
        stopRequested: true,
        finishedAt: new Date(nowMs).toISOString(),
        ownerId: null,
        heartbeatAt: null,
        resumeCount: cur.resumeCount,
        lastResumedAt: cur.lastResumedAt,
        lastCronCallAt: cur.lastCronCallAt,
        lastCronResumed: cur.lastCronResumed,
      };
      return { next, result: next };
    }
    const next: PersistedJob = {
      ...snapshot,
      status: 'running',
      stopRequested: false,
      ownerId: null,
      heartbeatAt: null,
      resumeCount: cur.resumeCount,
      lastResumedAt: cur.lastResumedAt,
      lastCronCallAt: cur.lastCronCallAt,
      lastCronResumed: cur.lastCronResumed,
    };
    return { next, result: 'released' as const };
  });
  if (!outcome) return null;
  if (outcome === 'released') return 'released';
  await recordReencryptAuditLog(outcome);
  return 'stopped';
}

/**
 * Chamado ao receber SIGTERM/SIGINT: interrompe novos itens, grava o progresso mais recente
 * e libera a concessão (ownerId/heartbeatAt = null) mantendo status="running" para que a
 * próxima instância retome imediatamente sem esperar o vencimento de LEASE_MS (~90 s).
 */
export async function releaseReencryptLeaseOnShutdown(graceMs = 3_000): Promise<boolean> {
  stopReencryptResumeWatcher();
  const run = local;
  const promise = activeRunPromise;
  if (!run) return false;

  run.shuttingDown = true;
  run.stop = true;

  if (promise) {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        promise.then(() => {
          settled = true;
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, graceMs));
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (settled) return true;
  }

  // Algum worker ainda está em transferência pesada e o prazo de encerramento esgotou:
  // marca a concessão como perdida localmente (evita sobrescrita tardia) e libera no banco agora.
  run.leaseLost = true;
  const outcome = await releaseLeaseInDb(run);
  if (outcome === 'released') {
    console.log(
      `[r2-reencrypt] concessão liberada no encerramento (${run.job.processed}/${run.job.total}); retomada imediata disponível.`
    );
  } else if (outcome === 'stopped') {
    console.log(
      `[r2-reencrypt] reenvio encerrado como interrompido no shutdown (${run.job.processed}/${run.job.total}).`
    );
  }
  return outcome !== null;
}

// ---------------------------------------------------------------------------
// Execução
// ---------------------------------------------------------------------------

function launchRun(cfg: CloudflareR2Config, job: PersistedJob) {
  const run: LocalRun = {
    ownerId: job.ownerId || instanceId,
    job: { ...job, recentErrors: [...job.recentErrors] },
    stop: false,
    shuttingDown: false,
    leaseLost: false,
    dirty: false,
  };
  local = run;
  const heartbeat = setInterval(() => void flush(run), HEARTBEAT_MS);
  heartbeat.unref();

  const p = runJob(cfg, run)
    .then(() => finish(run, null))
    .catch((err) => finish(run, err))
    .catch((err) => {
      console.error('[r2-reencrypt] falha ao gravar o fim do reenvio:', err instanceof Error ? err.message : err);
    })
    .finally(() => {
      clearInterval(heartbeat);
      if (local === run) local = null;
      if (activeRunPromise === p) activeRunPromise = null;
      localBusy = false;
    });
  activeRunPromise = p;
}

/** Grava o progresso e renova a concessão; lê pedido de interrupção feito por qualquer instância. */
let flushing: Promise<void> | null = null;
async function flush(run: LocalRun): Promise<void> {
  if (run.leaseLost) return;
  if (flushing) return flushing;
  flushing = (async () => {
    try {
      const snapshot = { ...run.job, recentErrors: [...run.job.recentErrors] };
      const outcome = await mutateJob((cur, nowMs) => {
        if (cur.status !== 'running' || cur.ownerId !== run.ownerId) return { next: null, result: 'lost' as const };
        const next: PersistedJob = {
          ...snapshot,
          status: 'running',
          stopRequested: cur.stopRequested || snapshot.stopRequested,
          ownerId: run.ownerId,
          heartbeatAt: nowMs,
          resumeCount: cur.resumeCount,
          lastResumedAt: cur.lastResumedAt,
          lastCronCallAt: cur.lastCronCallAt,
          lastCronResumed: cur.lastCronResumed,
        };
        return { next, result: next.stopRequested ? ('stop' as const) : ('ok' as const) };
      });
      if (outcome === 'lost') {
        run.leaseLost = true;
        run.stop = true;
        console.warn('[r2-reencrypt] concessão perdida para outra instância; parando aqui.');
      } else if (outcome === 'stop') {
        run.stop = true;
        run.job.stopRequested = true;
      }
    } catch (err) {
      // Banco indisponível momentaneamente: tenta de novo no próximo heartbeat.
      console.warn('[r2-reencrypt] falha ao gravar progresso:', err instanceof Error ? err.message : err);
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

async function finish(run: LocalRun, err: unknown) {
  if (flushing) await flushing;
  if (run.leaseLost) return;
  const errMsg = err ? (err instanceof Error ? err.message : String(err)) : null;
  const snapshot = { ...run.job, recentErrors: [...run.job.recentErrors] };

  if (run.shuttingDown) {
    const outcome = await mutateJob<PersistedJob | 'released' | null>((cur, nowMs) => {
      if (cur.status !== 'running' || cur.ownerId !== run.ownerId) return { next: null, result: null };
      const stopRequested = cur.stopRequested || snapshot.stopRequested;
      if (stopRequested) {
        const next: PersistedJob = {
          ...snapshot,
          stopRequested: true,
          lastError: errMsg || snapshot.lastError,
          status: 'stopped',
          finishedAt: new Date(nowMs).toISOString(),
          ownerId: null,
          heartbeatAt: null,
          resumeCount: cur.resumeCount,
          lastResumedAt: cur.lastResumedAt,
          lastCronCallAt: cur.lastCronCallAt,
          lastCronResumed: cur.lastCronResumed,
        };
        return { next, result: next };
      }
      const next: PersistedJob = {
        ...snapshot,
        status: 'running',
        stopRequested: false,
        ownerId: null,
        heartbeatAt: null,
        resumeCount: cur.resumeCount,
        lastResumedAt: cur.lastResumedAt,
        lastCronCallAt: cur.lastCronCallAt,
        lastCronResumed: cur.lastCronResumed,
      };
      return { next, result: 'released' as const };
    });
    if (outcome === 'released') {
      console.log(
        `[r2-reencrypt] concessão liberada no encerramento (${snapshot.processed}/${snapshot.total}); retomada imediata disponível.`
      );
      return;
    }
    if (!outcome) return;
    await recordReencryptAuditLog(outcome);
    return;
  }

  const final = await mutateJob((cur, nowMs) => {
    if (cur.status !== 'running' || cur.ownerId !== run.ownerId) return { next: null, result: null };
    const stopRequested = cur.stopRequested || snapshot.stopRequested;
    if (errMsg && !stopRequested) {
      // Erro inesperado (ex.: banco caiu): solta a concessão para o vigia tentar de novo,
      // até MAX_CRASHES quedas seguidas.
      const crashCount = snapshot.crashCount + 1;
      const giveUp = crashCount >= MAX_CRASHES;
      const next: PersistedJob = {
        ...snapshot,
        stopRequested,
        lastError: errMsg,
        crashCount,
        ownerId: null,
        heartbeatAt: null,
        resumeCount: cur.resumeCount,
        lastResumedAt: cur.lastResumedAt,
        lastCronCallAt: cur.lastCronCallAt,
        lastCronResumed: cur.lastCronResumed,
        status: giveUp ? 'error' : 'running',
        finishedAt: giveUp ? new Date(nowMs).toISOString() : null,
      };
      return { next, result: giveUp ? next : null };
    }
    const next: PersistedJob = {
      ...snapshot,
      // Concluído: registros que compartilhavam um objeto já migrado não aparecem mais na lista,
      // então o total contado no início pode ficar acima do processado; ajusta para a barra fechar.
      total: stopRequested ? snapshot.total : snapshot.processed,
      stopRequested,
      lastError: errMsg || snapshot.lastError,
      status: stopRequested ? 'stopped' : 'finished',
      finishedAt: new Date(nowMs).toISOString(),
      ownerId: null,
      heartbeatAt: null,
      resumeCount: cur.resumeCount,
      lastResumedAt: cur.lastResumedAt,
      lastCronCallAt: cur.lastCronCallAt,
      lastCronResumed: cur.lastCronResumed,
    };
    return { next, result: next };
  });
  if (!final) return;

  await recordReencryptAuditLog(final);
}

function pushError(job: PersistedJob, source: LegacySourceKey, documentId: number, error: string) {
  job.recentErrors.unshift({ documentId, source, error, at: new Date().toISOString() });
  if (job.recentErrors.length > MAX_RECENT_ERRORS) job.recentErrors.length = MAX_RECENT_ERRORS;
}

async function runJob(cfg: CloudflareR2Config, run: LocalRun) {
  const job = run.job;
  const pageSize = 200;
  while (!run.stop && (!job.limit || job.processed < job.limit) && job.sourceIndex < LEGACY_SOURCES.length) {
    const src = LEGACY_SOURCES[job.sourceIndex];
    const remaining = job.limit ? job.limit - job.processed : pageSize;
    const page = await listLegacyObjects(src, {
      schemes: job.schemes,
      unitId: job.unitId,
      afterId: job.cursor,
      limit: Math.min(pageSize, remaining),
    });
    if (!page.length) {
      // Fonte esgotada: passa para a próxima tabela e grava a nova posição.
      job.sourceIndex++;
      job.cursor = 0;
      await flush(run);
      continue;
    }

    // O cursor salvo só avança até o último registro cujo anterior também terminou, para que a
    // retomada nunca pule um registro que estava em andamento quando a instância caiu.
    const done = new Array<boolean>(page.length).fill(false);
    let prefix = 0;
    const markDone = (idx: number) => {
      done[idx] = true;
      while (prefix < page.length && done[prefix]) {
        job.cursor = page[prefix].id;
        prefix++;
      }
    };

    // Um único worker por objeto antigo: registros que compartilham o mesmo storage_uri
    // são migrados juntos (UPDATE por storage_uri em todas as tabelas), então os demais
    // só são contados e marcados como concluídos depois que o objeto compartilhado for tratado.
    const groupsByUri = new Map<string, number[]>();
    const groups: number[][] = [];
    page.forEach((d, idx) => {
      const existing = groupsByUri.get(d.storageUri);
      if (existing) {
        existing.push(idx);
        return;
      }
      const group = [idx];
      groupsByUri.set(d.storageUri, group);
      groups.push(group);
    });
    let next = 0;
    const worker = async () => {
      while (!run.stop && next < groups.length) {
        const group = groups[next++];
        const primaryIdx = group[0];
        const obj = page[primaryIdx];
        let outcome: ReencryptOutcome;
        try {
          // Outro registro com o mesmo objeto pode já ter sido migrado (nesta página ou em outra tabela).
          const fresh = await currentStorageUri(src, obj.id);
          if (fresh !== obj.storageUri) {
            job.processed += group.length;
            job.lastProgressAt = new Date().toISOString();
            for (const idx of group) markDone(idx);
            continue;
          }
          outcome = await reencryptLegacyObject(cfg, obj);
        } catch (err) {
          outcome = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
        }
        job.processed += group.length;
        job.lastProgressAt = new Date().toISOString();
        if (outcome.status === 'migrated') {
          job.migrated += outcome.recordsUpdated;
          job.bytes += outcome.bytes;
          job.crashCount = 0;
          if (outcome.oldObjectDeleted) job.oldObjectsDeleted++;
          if (outcome.oldObjectKept) {
            job.oldObjectsKept++;
            pushError(job, src.key, obj.id, `Migrado; ${outcome.oldObjectKept}`);
          }
        } else {
          job.failed++;
          job.lastError = outcome.error;
          pushError(job, src.key, obj.id, outcome.error);
        }
        for (const idx of group) markDone(idx);
      }
    };
    await Promise.all(Array.from({ length: Math.min(job.concurrency, groups.length) }, worker));
    if (run.stop) break;
    // Página inteira tratada: grava já (sem esperar o heartbeat).
    await flush(run);
  }
}

// ---------------------------------------------------------------------------
// Apenas para testes
// ---------------------------------------------------------------------------
export const __testing = {
  get instanceId() {
    return instanceId;
  },
  setInstanceId(id: string) {
    instanceId = id;
  },
  resetInstanceId() {
    instanceId = DEFAULT_INSTANCE_ID;
  },
  LEASE_MS,
  setStateKey(key: string) {
    stateKey = key;
  },
  resetStateKey() {
    stateKey = DEFAULT_STATE_KEY;
  },
  readJob,
  mutateJob,
  async flushActiveRun() {
    if (local) await flush(local);
  },
  killActiveRun(): Promise<void> | null {
    if (local) {
      local.leaseLost = true;
      local.stop = true;
    }
    return activeRunPromise;
  },
  waitForActiveRun(): Promise<void> | null {
    return activeRunPromise;
  },
};
