/**
 * Suíte de teste de carga e capacidade com rampa progressiva de usuários simultâneos.
 *
 * Simula o uso real combinado do FinancePro:
 * - Abertura/visualização de anexos criptografados do bucket (r2-enc-v1:// com Range)
 * - Download completo de anexos com verificação de integridade SHA-256
 * - Upload streaming multipart de anexos (documentos, processos jurídicos e tarefas)
 * - Preenchimento e salvamento concorrente de formulários modais (clientes e tarefas)
 *
 * Uso:
 *   npm run test:load-capacity
 *   npm run test:load-capacity -- --smoke
 *   LOAD_STAGES=10,25,50,100,150,200 LOAD_IP_MODE=nat npm run test:load-capacity
 *   LOAD_PROFILE=heavy-uploads LOAD_STAGES=5,15,30 npm run test:load-capacity
 *   LOAD_REPORT_PATH=generated-artifacts/baseline-mixed.json npm run test:load-capacity
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import { clients, coordinatorTasks, userGroups, users } from '../src/db/schema.ts';
import { signCorporateToken } from '../src/middleware/auth.ts';
import {
  computeLatencyStats,
  DEFAULT_SLO_THRESHOLDS,
  evaluateStageSlo,
  type CapacityTelemetrySnapshot,
  type LatencyStats,
  type StageSloResult,
} from '../src/services/capacityTelemetry.ts';

type OpCategory = 'attachment_open' | 'attachment_download' | 'attachment_upload' | 'modal_form';
type ModalEndpointKey = 'clients_post' | 'clients_patch' | 'tasks_post' | 'tasks_patch';
type IpMode = 'distributed' | 'nat';
type LoadProfile = 'mixed' | 'heavy-uploads';

interface CliConfig {
  stages: number[];
  stageDurationSec: number;
  ipMode: IpMode;
  profile: LoadProfile;
  r2LatencyMs: number;
  thinkMs: number;
  targetUrl: string | null;
  reportPath: string | null;
  smoke: boolean;
}

interface StageReport {
  users: number;
  durationSec: number;
  ipMode: IpMode;
  profile: LoadProfile;
  totalRequests: number;
  throughputReqPerSec: number;
  errorCount: number;
  errorsByStatus: Record<string, number>;
  integrityChecks: number;
  integrityFailures: number;
  latencyByCategory: Record<OpCategory, LatencyStats>;
  modalLatencyByEndpoint?: Record<ModalEndpointKey, LatencyStats>;
  telemetry: CapacityTelemetrySnapshot | null;
  slo: StageSloResult;
}

interface FullCapacityReport {
  generatedAt: string;
  config: CliConfig;
  safeCeilingUsers: number;
  firstDegradedStage: number | null;
  breakingPointStage: number | null;
  stages: StageReport[];
}

function parseConfig(): CliConfig {
  const args = new Set(process.argv.slice(2));
  const smoke = args.has('--smoke') || process.env.LOAD_SMOKE === '1';

  const rawStages = process.env.LOAD_STAGES?.trim() || (smoke ? '5,10' : '10,25,50,100');
  const stages = rawStages
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1);

  const stageDurationSec = Math.max(
    3,
    Number(process.env.LOAD_STAGE_DURATION_SEC || (smoke ? 6 : 15)) || (smoke ? 6 : 15)
  );
  const ipMode: IpMode = process.env.LOAD_IP_MODE === 'nat' ? 'nat' : 'distributed';
  const profile: LoadProfile = process.env.LOAD_PROFILE === 'heavy-uploads' ? 'heavy-uploads' : 'mixed';
  const r2LatencyMs = Math.max(0, Number(process.env.LOAD_R2_LATENCY_MS ?? 15) || 0);
  const thinkMs = Math.max(0, Number(process.env.LOAD_THINK_MS ?? (smoke ? 80 : 150)) || 0);
  const targetUrl = process.env.LOAD_TARGET_URL?.trim().replace(/\/+$/, '') || null;
  const reportPath = process.env.LOAD_REPORT_PATH?.trim() || null;

  return {
    stages: stages.length ? stages : [10, 25, 50],
    stageDurationSec,
    ipMode,
    profile,
    r2LatencyMs,
    thinkMs,
    targetUrl,
    reportPath,
    smoke,
  };
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Simulador S3/R2 controlado em memória (com multipart, Range e latência configurável)
// ---------------------------------------------------------------------------
function startSimulatedR2Server(latencyMs: number): Promise<{ server: http.Server; endpoint: string; objects: Map<string, Buffer> }> {
  const BUCKET = 'bucketdainvicta';
  const objects = new Map<string, Buffer>();
  const multipartUploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const reqPath = decodeURIComponent(parsedUrl.pathname);

    if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
      res.statusCode = 403;
      return res.end();
    }

    const respondWithLatency = (fn: () => void) => {
      if (latencyMs > 0) {
        setTimeout(fn, latencyMs);
      } else {
        fn();
      }
    };

    if (reqPath === `/${BUCKET}` && req.method === 'HEAD') {
      return respondWithLatency(() => {
        res.statusCode = 200;
        res.end();
      });
    }

    // Initiate multipart upload
    if (req.method === 'POST' && parsedUrl.searchParams.has('uploads')) {
      const uploadId = `mp-${crypto.randomUUID()}`;
      multipartUploads.set(uploadId, { key: reqPath, parts: new Map() });
      return respondWithLatency(() => {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${reqPath}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
        );
      });
    }

    // Complete multipart upload
    if (req.method === 'POST' && parsedUrl.searchParams.has('uploadId')) {
      const uploadId = parsedUrl.searchParams.get('uploadId') || '';
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        respondWithLatency(() => {
          const mp = multipartUploads.get(uploadId);
          if (!mp) {
            res.statusCode = 404;
            return res.end('<Error><Code>NoSuchUpload</Code></Error>');
          }
          const ordered = [...mp.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, buf]) => buf);
          objects.set(mp.key, Buffer.concat(ordered));
          multipartUploads.delete(uploadId);
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end('<CompleteMultipartUploadResult><ETag>"combined"</ETag></CompleteMultipartUploadResult>');
        });
      });
      return;
    }

    // Upload part or single PUT
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const uploadId = parsedUrl.searchParams.get('uploadId');
        const partNumber = Number(parsedUrl.searchParams.get('partNumber'));
        respondWithLatency(() => {
          if (uploadId && Number.isInteger(partNumber) && partNumber >= 1) {
            const mp = multipartUploads.get(uploadId);
            if (!mp) {
              res.statusCode = 404;
              return res.end();
            }
            mp.parts.set(partNumber, body);
            res.writeHead(200, { ETag: `"part-${partNumber}-${body.length}"` });
            return res.end();
          }
          objects.set(reqPath, body);
          res.writeHead(200, { ETag: `"single-${body.length}"` });
          res.end();
        });
      });
      return;
    }

    if (req.method === 'DELETE') {
      const uploadId = parsedUrl.searchParams.get('uploadId');
      return respondWithLatency(() => {
        if (uploadId) {
          multipartUploads.delete(uploadId);
        } else {
          objects.delete(reqPath);
        }
        res.statusCode = 204;
        res.end();
      });
    }

    const obj = objects.get(reqPath);
    if (!obj) {
      return respondWithLatency(() => {
        res.statusCode = 404;
        res.end();
      });
    }

    if (req.method === 'HEAD') {
      return respondWithLatency(() => {
        res.writeHead(200, { 'Content-Length': String(obj.length) });
        res.end();
      });
    }

    const rangeMatch = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''));
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Math.min(Number(rangeMatch[2]), obj.length - 1);
      const slice = obj.subarray(start, end + 1);
      return respondWithLatency(() => {
        res.writeHead(206, {
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${obj.length}`,
        });
        res.end(slice);
      });
    }

    return respondWithLatency(() => {
      res.writeHead(200, { 'Content-Length': String(obj.length) });
      res.end(obj);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, endpoint: `http://127.0.0.1:${addr.port}`, objects });
    });
  });
}

async function spawnAppServer(port: number, r2Endpoint: string): Promise<{ child: ChildProcess; stderrLines: string[] }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    LOAD_TEST_TELEMETRY: '1',
    R2_ENDPOINT: r2Endpoint,
    R2_ACCESS_KEY_ID: 'loadtest',
    R2_SECRET_ACCESS_KEY: 'loadtest',
    R2_MIGRATION_MASTER_KEY_V1: crypto.randomBytes(32).toString('base64'),
  };
  delete env.R2_ACCOUNT_ID;
  delete env.CLOUDFLARE_ACCOUNT_ID;
  delete env.R2_BUCKET_NAME;
  delete env.BUCKET_DA_INVICTA;

  const stderrLines: string[] = [];
  const child = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stderr?.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) {
      stderrLines.push(text);
      if (stderrLines.length > 40) stderrLines.shift();
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Servidor de carga encerrou precocemente (code=${child.exitCode}):\n${stderrLines.join('\n')}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return { child, stderrLines };
    } catch {
      // Aguarda inicialização
    }
    await sleep(250);
  }
  child.kill('SIGTERM');
  throw new Error(`Timeout aguardando /api/health na porta ${port}:\n${stderrLines.join('\n')}`);
}

function buildMultipartBody(
  fields: Record<string, string>,
  file: { fieldName: string; fileName: string; mimeType: string; buffer: Buffer }
): { body: Buffer; contentType: string } {
  const boundary = `----FpLoad${crypto.randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [key, val] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.fileName}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`
    )
  );
  parts.push(file.buffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

interface SeedContext {
  tag: string;
  unitId: number;
  groupId: number;
  adminToken: string;
  userIds: number[];
  vuTokens: string[];
  seedClientIds: number[];
  seedTaskIdsByVu: number[];
  seedDocs: Array<{ id: number; sha256: string; sizeBytes: number; label: string }>;
}

async function seedSyntheticData(baseUrl: string, tag: string, vuPoolSize: number): Promise<SeedContext> {
  let unitId = 0;
  let groupId = 0;
  let adminToken = '';
  const userIds: number[] = [];
  const vuTokens: string[] = [];
  const seedClientIds: number[] = [];
  const seedTaskIdsByVu: number[] = [];

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);

    const u = await tx.execute(sql`
      INSERT INTO units (code, name, city, state)
      VALUES (${tag}, ${`Unidade Carga ${tag}`}, 'São Paulo', 'SP')
      RETURNING id`);
    unitId = Number((u.rows[0] as { id: number }).id);

    const [grp] = await tx
      .insert(userGroups)
      .values({
        name: `Grupo Carga ${tag}`,
        description: 'Grupo sintético para teste de carga',
        modulePermissions: {
          dashboard: true,
          clients: true,
          admissions: true,
          documents: true,
          collection: true,
          financial: true,
          legal: true,
          legalProcessos: true,
          legalEmpresa: true,
        },
      })
      .returning();
    groupId = grp.id;

    const [admin] = await tx
      .insert(users)
      .values({
        uid: `uid_lt_admin_${tag}`,
        email: `lt_admin_${tag}@loadtest.local`,
        name: `Admin Carga ${tag}`,
        role: 'admin',
        groupId: null,
        defaultUnitId: unitId,
        allowedUnitIds: [unitId],
        active: true,
        suspended: false,
        sessionVersion: 1,
      })
      .returning();
    userIds.push(admin.id);
    adminToken = signCorporateToken({
      userId: admin.id,
      uid: admin.uid,
      email: admin.email,
      role: admin.role,
      sessionVersion: admin.sessionVersion,
    });

    const distinctVus = Math.min(25, Math.max(5, vuPoolSize));
    for (let i = 0; i < distinctVus; i++) {
      const [vu] = await tx
        .insert(users)
        .values({
          uid: `uid_lt_vu_${i}_${tag}`,
          email: `lt_vu_${i}_${tag}@loadtest.local`,
          name: `Usuario Carga ${i + 1}`,
          role: 'consultant',
          groupId,
          defaultUnitId: unitId,
          allowedUnitIds: [unitId],
          active: true,
          suspended: false,
          sessionVersion: 1,
        })
        .returning();
      userIds.push(vu.id);
      vuTokens.push(
        signCorporateToken({
          userId: vu.id,
          uid: vu.uid,
          email: vu.email,
          role: vu.role,
          sessionVersion: vu.sessionVersion,
        })
      );
    }

    for (let i = 0; i < 3; i++) {
      const [c] = await tx
        .insert(clients)
        .values({
          fullName: `Cliente Seed Carga ${i + 1} ${tag}`,
          cpfCnpj: `LT${process.pid}${i}${String(Date.now()).slice(-5)}`,
          phone: '11999990000',
          unitId,
          status: 'ativo',
        })
        .returning();
      seedClientIds.push(c.id);
    }

    // Cria 1 tarefa seed própria para cada VU distinto para que edições concorrentes sejam autorizadas
    for (let i = 0; i < distinctVus; i++) {
      const vuUserId = userIds[i + 1]; // userIds[0] é o admin
      const cId = seedClientIds[i % seedClientIds.length];
      const [t] = await tx
        .insert(coordinatorTasks)
        .values({
          ownerUserId: vuUserId,
          ownerName: `Usuario Carga ${i + 1}`,
          unitId,
          clientId: cId,
          clientName: `Cliente Seed Carga ${(i % seedClientIds.length) + 1} ${tag}`,
          title: `Tarefa Seed Carga VU ${i + 1}`,
          description: 'Tarefa inicial para teste de carga',
          statusKey: 'PENDENTE',
          priority: 'media',
        })
        .returning();
      seedTaskIdsByVu.push(t.id);
    }
  });

  // Envia 3 documentos criptografados (200 KB, 2 MB e 10 MB) pela rota real /api/documents/upload
  const seedSpecs = [
    { label: '200KB', bytes: 200 * 1024, fileName: 'seed-200kb.pdf' },
    { label: '2MB', bytes: 2 * 1024 * 1024, fileName: 'seed-2mb.pdf' },
    { label: '10MB', bytes: 10 * 1024 * 1024, fileName: 'seed-10mb.pdf' },
  ];
  const seedDocs: SeedContext['seedDocs'] = [];

  for (const spec of seedSpecs) {
    const buf = Buffer.concat([Buffer.from('%PDF-1.4\n'), crypto.randomBytes(spec.bytes - 9)]);
    const expectedHash = sha256(buf);
    const mp = buildMultipartBody(
      { clientId: String(seedClientIds[0]), docCategory: 'pessoal' },
      { fieldName: 'file', fileName: spec.fileName, mimeType: 'application/pdf', buffer: buf }
    );
    const res = await fetch(`${baseUrl}/api/documents/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-unit-id': String(unitId),
        'Content-Type': mp.contentType,
      },
      body: new Uint8Array(mp.body),
    });
    if (!res.ok) {
      throw new Error(`Falha ao semear documento ${spec.label} (HTTP ${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { document: { id: number; sha256Hash: string; sizeBytes: number } };
    if (json.document.sha256Hash !== expectedHash) {
      throw new Error(`SHA-256 divergente no seed ${spec.label}`);
    }
    seedDocs.push({
      id: json.document.id,
      sha256: expectedHash,
      sizeBytes: buf.length,
      label: spec.label,
    });
  }

  return { tag, unitId, groupId, adminToken, userIds, vuTokens, seedClientIds, seedTaskIdsByVu, seedDocs };
}

async function cleanupSyntheticData(seed: SeedContext | null): Promise<void> {
  if (!seed) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.audit_skip', '1', true)`);
    await tx.execute(sql`DELETE FROM internal_messages WHERE target_unit_id = ${seed.unitId} OR target_group_id = ${seed.groupId}`);
    await tx.execute(sql`
      DELETE FROM coordinator_task_attachments
       WHERE task_id IN (SELECT id FROM coordinator_tasks WHERE unit_id = ${seed.unitId})`);
    await tx.execute(sql`DELETE FROM coordinator_tasks WHERE unit_id = ${seed.unitId}`);
    await tx.execute(sql`DELETE FROM document_objects WHERE unit_id = ${seed.unitId}`);
    await tx.execute(sql`DELETE FROM clients WHERE unit_id = ${seed.unitId}`);
    await tx.execute(sql`DELETE FROM audit_logs WHERE unit_id = ${seed.unitId}`);
    for (const uid of seed.userIds) {
      await tx.execute(sql`DELETE FROM internal_messages WHERE sender_id = ${uid} OR recipient_id = ${uid}`);
      await tx.execute(sql`DELETE FROM audit_logs WHERE user_id = ${uid}`);
      await tx.execute(sql`DELETE FROM users WHERE id = ${uid}`);
    }
    await tx.execute(sql`DELETE FROM user_groups WHERE id = ${seed.groupId}`);
    await tx.execute(sql`DELETE FROM units WHERE id = ${seed.unitId}`);
  });
}

async function runStage(
  baseUrl: string,
  seed: SeedContext,
  usersCount: number,
  config: CliConfig,
  uploadPayloads: { small: Buffer; medium: Buffer; large: Buffer }
): Promise<StageReport> {
  // Reseta picos de telemetria no servidor antes do degrau
  await fetch(`${baseUrl}/api/system/capacity-telemetry?resetPeaks=1`, {
    headers: { Authorization: `Bearer ${seed.adminToken}`, 'x-unit-id': String(seed.unitId) },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => {});

  const latencies: Record<OpCategory, number[]> = {
    attachment_open: [],
    attachment_download: [],
    attachment_upload: [],
    modal_form: [],
  };
  const modalLatencies: Record<ModalEndpointKey, number[]> = {
    clients_post: [],
    clients_patch: [],
    tasks_post: [],
    tasks_patch: [],
  };
  const errorsByStatus: Record<string, number> = {};
  let totalRequests = 0;
  let errorCount = 0;
  let integrityChecks = 0;
  let integrityFailures = 0;

  const recordError = (key: string) => {
    errorCount++;
    errorsByStatus[key] = (errorsByStatus[key] || 0) + 1;
  };

  const pickCategory = (roll: number): OpCategory => {
    if (config.profile === 'heavy-uploads') {
      if (roll < 0.5) return 'attachment_upload';
      if (roll < 0.8) return 'attachment_open';
      return 'attachment_download';
    }
    if (roll < 0.3) return 'attachment_open';
    if (roll < 0.5) return 'attachment_download';
    if (roll < 0.65) return 'attachment_upload';
    return 'modal_form';
  };

  const stageEndAt = Date.now() + config.stageDurationSec * 1000;
  let opSeq = 0;

  const runVirtualUser = async (vuIdx: number) => {
    // Rampa suave de entrada (até 1,2 s) para evitar artificialidade de 100% no mesmo milissegundo
    const staggerMs = Math.min(1_200, Math.floor((vuIdx / Math.max(1, usersCount)) * 1_200));
    if (staggerMs > 0) await sleep(staggerMs);

    const token = seed.vuTokens[vuIdx % seed.vuTokens.length];
    const ip = config.ipMode === 'nat' ? '198.51.100.77' : `198.51.100.${(vuIdx % 200) + 10}`;
    const baseHeaders: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'x-unit-id': String(seed.unitId),
      'x-forwarded-for': ip,
    };

    while (Date.now() < stageEndAt) {
      const seq = ++opSeq;
      const category = pickCategory((seq * 0.61803398875) % 1);
      let modalKey: ModalEndpointKey | null = null;
      const t0 = performance.now();
      totalRequests++;

      try {
        if (category === 'attachment_open') {
          // Abertura/visualização de anexo do bucket via Range (inclui PDF de 10 MB multi-bloco)
          const doc = seed.seedDocs[seq % seed.seedDocs.length];
          const useMidRange = doc.sizeBytes > 8 * 1024 * 1024 && seq % 2 === 0;
          const rangeHeader = useMidRange ? 'bytes=8380000-8445535' : 'bytes=0-65535';
          const url =
            seq % 3 === 0
              ? `${baseUrl}/api/bucket/objects/${doc.sha256}?inline=1`
              : `${baseUrl}/api/documents/${doc.id}/download?inline=1`;
          const res = await fetch(url, {
            headers: { ...baseHeaders, Range: rangeHeader },
            signal: AbortSignal.timeout(15_000),
          });
          await res.arrayBuffer();
          if (res.status !== 206 && res.status !== 200) {
            recordError(String(res.status));
          }
        } else if (category === 'attachment_download') {
          // Download completo de anexo (200 KB ou 2 MB) com conferência amostral de SHA-256
          const doc = seed.seedDocs[seq % 2]; // 200 KB ou 2 MB
          const res = await fetch(`${baseUrl}/api/documents/${doc.id}/download`, {
            headers: baseHeaders,
            signal: AbortSignal.timeout(20_000),
          });
          const buf = Buffer.from(await res.arrayBuffer());
          if (res.status !== 200) {
            recordError(String(res.status));
          } else if (seq % 5 === 0) {
            integrityChecks++;
            if (buf.length !== doc.sizeBytes || sha256(buf) !== doc.sha256) {
              integrityFailures++;
            }
          }
        } else if (category === 'attachment_upload') {
          // Upload streaming multipart (documentos ou anexos jurídicos)
          const payloadBuf =
            config.profile === 'heavy-uploads'
              ? seq % 3 === 0
                ? uploadPayloads.large
                : uploadPayloads.medium
              : seq % 6 === 0
                ? uploadPayloads.medium
                : uploadPayloads.small;
          const uniqueHeader = Buffer.from(`%PDF-1.4\n%LT-${seq}-${vuIdx}\n`);
          const uploadBuf = Buffer.concat([uniqueHeader, payloadBuf.subarray(uniqueHeader.length)]);

          if (seq % 3 === 0) {
            const mp = buildMultipartBody(
              { title: `Anexo Juridico Carga ${seq}` },
              { fieldName: 'file', fileName: `juridico-${seq}.pdf`, mimeType: 'application/pdf', buffer: uploadBuf }
            );
            const res = await fetch(`${baseUrl}/api/company-legal/attachments/upload`, {
              method: 'POST',
              headers: { ...baseHeaders, 'Content-Type': mp.contentType },
              body: new Uint8Array(mp.body),
              signal: AbortSignal.timeout(30_000),
            });
            await res.text();
            if (res.status !== 201 && res.status !== 200) recordError(String(res.status));
          } else {
            const clientId = seed.seedClientIds[seq % seed.seedClientIds.length];
            const mp = buildMultipartBody(
              { clientId: String(clientId), docCategory: 'pessoal' },
              { fieldName: 'file', fileName: `doc-carga-${seq}.pdf`, mimeType: 'application/pdf', buffer: uploadBuf }
            );
            const res = await fetch(`${baseUrl}/api/documents/upload`, {
              method: 'POST',
              headers: { ...baseHeaders, 'Content-Type': mp.contentType },
              body: new Uint8Array(mp.body),
              signal: AbortSignal.timeout(30_000),
            });
            await res.text();
            if (res.status !== 200 && res.status !== 201) recordError(String(res.status));
          }
        } else {
          // Formulários modais concorrentes (clientes e tarefas da coordenação)
          const modalKind = seq % 4;
          if (modalKind === 0) {
            modalKey = 'clients_post';
            const res = await fetch(`${baseUrl}/api/clients`, {
              method: 'POST',
              headers: { ...baseHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                fullName: `Cliente Modal Carga ${seq}`,
                cpfCnpj: `LTM-${process.pid}-${usersCount}-${seq}-${vuIdx}`,
                phone: '11988881111',
                city: 'São Paulo',
                state: 'SP',
                unitId: seed.unitId,
              }),
              signal: AbortSignal.timeout(15_000),
            });
            await res.text();
            if (res.status !== 200 && res.status !== 201) recordError(String(res.status));
          } else if (modalKind === 1) {
            modalKey = 'clients_patch';
            const targetClientId = seed.seedClientIds[seq % seed.seedClientIds.length];
            const res = await fetch(`${baseUrl}/api/clients/${targetClientId}`, {
              method: 'PATCH',
              headers: { ...baseHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                notes: `Atualização modal concorrente #${seq} (VU ${vuIdx})`,
              }),
              signal: AbortSignal.timeout(15_000),
            });
            await res.text();
            if (res.status !== 200) recordError(String(res.status));
          } else if (modalKind === 2) {
            modalKey = 'tasks_post';
            const targetClientId = seed.seedClientIds[seq % seed.seedClientIds.length];
            const res = await fetch(`${baseUrl}/api/collection/coordinator/tasks`, {
              method: 'POST',
              headers: { ...baseHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                title: `Tarefa Modal Carga #${seq}`,
                clientId: targetClientId,
                description: `Criada sob carga concorrente pelo VU ${vuIdx}`,
                priority: 'media',
              }),
              signal: AbortSignal.timeout(15_000),
            });
            await res.text();
            if (res.status !== 200 && res.status !== 201) recordError(String(res.status));
          } else {
            modalKey = 'tasks_patch';
            const targetTaskId = seed.seedTaskIdsByVu[vuIdx % seed.seedTaskIdsByVu.length];
            const res = await fetch(`${baseUrl}/api/collection/coordinator/tasks/${targetTaskId}`, {
              method: 'PATCH',
              headers: { ...baseHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                description: `Edição concorrente de tarefa #${seq}`,
              }),
              signal: AbortSignal.timeout(15_000),
            });
            await res.text();
            if (res.status !== 200) recordError(String(res.status));
          }
        }
      } catch (err) {
        const name = err instanceof Error ? err.name : 'Error';
        recordError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network');
      } finally {
        const elapsedMs = performance.now() - t0;
        latencies[category].push(elapsedMs);
        if (modalKey) {
          modalLatencies[modalKey].push(elapsedMs);
        }
      }

      if (config.thinkMs > 0 && Date.now() < stageEndAt) {
        await sleep(config.thinkMs);
      }
    }
  };

  const startedAt = performance.now();
  await Promise.all(Array.from({ length: usersCount }, (_, idx) => runVirtualUser(idx)));
  const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);

  // Pequena pausa para finalizar limpeza de temporários no servidor
  await sleep(500);

  let telemetry: CapacityTelemetrySnapshot | null = null;
  let serverAlive = false;
  try {
    const tRes = await fetch(`${baseUrl}/api/system/capacity-telemetry`, {
      headers: { Authorization: `Bearer ${seed.adminToken}`, 'x-unit-id': String(seed.unitId) },
      signal: AbortSignal.timeout(5_000),
    });
    if (tRes.ok) {
      telemetry = (await tRes.json()) as CapacityTelemetrySnapshot;
      serverAlive = true;
    }
  } catch {
    serverAlive = false;
  }

  const latencyByCategory: Record<OpCategory, LatencyStats> = {
    attachment_open: computeLatencyStats(latencies.attachment_open),
    attachment_download: computeLatencyStats(latencies.attachment_download),
    attachment_upload: computeLatencyStats(latencies.attachment_upload),
    modal_form: computeLatencyStats(latencies.modal_form),
  };
  const modalLatencyByEndpoint: Record<ModalEndpointKey, LatencyStats> = {
    clients_post: computeLatencyStats(modalLatencies.clients_post),
    clients_patch: computeLatencyStats(modalLatencies.clients_patch),
    tasks_post: computeLatencyStats(modalLatencies.tasks_post),
    tasks_patch: computeLatencyStats(modalLatencies.tasks_patch),
  };

  const slo = evaluateStageSlo(
    {
      totalRequests,
      errorCount,
      modalP95Ms: latencyByCategory.modal_form.p95Ms,
      attachmentOpenP95Ms: latencyByCategory.attachment_open.p95Ms,
      attachmentDownloadP95Ms: latencyByCategory.attachment_download.p95Ms,
      attachmentUploadP95Ms: latencyByCategory.attachment_upload.p95Ms,
      eventLoopP99Ms: telemetry?.eventLoop.p99Ms ?? 0,
      orphanedTempFiles: telemetry?.tempDisk.activeTempFiles ?? 0,
      integrityFailures,
      serverAlive,
    },
    DEFAULT_SLO_THRESHOLDS
  );

  return {
    users: usersCount,
    durationSec: Math.round(elapsedSec * 10) / 10,
    ipMode: config.ipMode,
    profile: config.profile,
    totalRequests,
    throughputReqPerSec: Math.round((totalRequests / elapsedSec) * 10) / 10,
    errorCount,
    errorsByStatus,
    integrityChecks,
    integrityFailures,
    latencyByCategory,
    modalLatencyByEndpoint,
    telemetry,
    slo,
  };
}

function printSummary(report: FullCapacityReport) {
  console.log('\n=== RELATÓRIO DE CARGA E CAPACIDADE ===');
  console.log(
    `Perfil: ${report.config.profile} | IP: ${report.config.ipMode} | Latência R2 simulada: ${report.config.r2LatencyMs} ms | Duração/degrau: ${report.config.stageDurationSec} s`
  );
  console.log('');
  for (const s of report.stages) {
    const statusLabel = s.slo.passed ? 'APROVADO' : 'REPROVADO';
    const poolWait = s.telemetry ? s.telemetry.pool.peakWaitingCount : '-';
    const elP99 = s.telemetry ? `${s.telemetry.eventLoop.p99Ms}ms` : '-';
    const rss = s.telemetry ? `${s.telemetry.memory.peakRssMb}MB` : '-';
    const tmp = s.telemetry ? `${s.telemetry.tempDisk.activeTempFiles} ativos (pico ${s.telemetry.tempDisk.peakTempFiles})` : '-';
    const crypto = s.telemetry?.r2CryptoPool;
    const cryptoSummary = crypto
      ? `workers=${crypto.activeWorkers}/${crypto.configuredLimit} (pico ativos=${crypto.peakActiveWorkers}, ocupados=${crypto.peakBusyWorkers}) | ` +
        `fila=${crypto.queuedJobs} (pico=${crypto.peakQueuedJobs}) | ` +
        `concluídos=${crypto.completedInWorkers} | fallbacks=${crypto.fallbackCount} | ` +
        `falhas=${crypto.workerCrashCount} | disjuntor=${crypto.circuitOpen ? 'ABERTO' : 'fechado'}`
      : '-';
    console.log(
      `[${statusLabel}] ${String(s.users).padStart(3)} VUs | ${s.totalRequests} req (${s.throughputReqPerSec} req/s) | erro ${s.slo.errorRatePct}% ${
        s.errorCount ? JSON.stringify(s.errorsByStatus) : ''
      }`
    );
    console.log(
      `           Modais p95=${s.latencyByCategory.modal_form.p95Ms}ms (p99=${s.latencyByCategory.modal_form.p99Ms}ms) | ` +
        `Abrir p95=${s.latencyByCategory.attachment_open.p95Ms}ms | ` +
        `Download p95=${s.latencyByCategory.attachment_download.p95Ms}ms | ` +
        `Upload p95=${s.latencyByCategory.attachment_upload.p95Ms}ms`
    );
    if (s.modalLatencyByEndpoint) {
      const m = s.modalLatencyByEndpoint;
      console.log(
        `           Modais detalhe p95: POST /clients=${m.clients_post.p95Ms}ms | PATCH /clients=${m.clients_patch.p95Ms}ms | POST /tasks=${m.tasks_post.p95Ms}ms | PATCH /tasks=${m.tasks_patch.p95Ms}ms`
      );
    }
    console.log(`           Pool fila pico=${poolWait} | EventLoop p99=${elP99} | RAM pico=${rss} | tmp=${tmp}`);
    console.log(`           Cripto R2: ${cryptoSummary}`);
    if (!s.slo.passed) {
      console.log(`           Violações: ${s.slo.breaches.join(' ; ')}`);
    }
  }
  console.log('');
  console.log(`Teto seguro certificado (100% SLOs): ${report.safeCeilingUsers} usuários simultâneos`);
  console.log(`Primeiro degrau degradado: ${report.firstDegradedStage ?? 'nenhum'}`);
  console.log(`Ponto de quebra (>= 5% erro ou queda): ${report.breakingPointStage ?? 'nenhum'}`);
}

async function main() {
  const config = parseConfig();
  const tag = `LT${process.pid}${crypto.randomBytes(2).toString('hex')}`;
  let r2Sim: { server: http.Server; endpoint: string; objects: Map<string, Buffer> } | null = null;
  let appChild: ChildProcess | null = null;
  let seed: SeedContext | null = null;

  const cleanup = async () => {
    if (appChild && appChild.exitCode === null) {
      appChild.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          appChild?.kill('SIGKILL');
          resolve();
        }, 4_000);
        appChild?.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    if (r2Sim) {
      r2Sim.server.closeAllConnections?.();
      r2Sim.server.close();
      r2Sim = null;
    }
    await cleanupSyntheticData(seed).catch((err) => {
      console.error('[load-capacity] falha ao limpar dados sintéticos:', err);
    });
    seed = null;
    await pool.end().catch(() => {});
  };

  try {
    let baseUrl = config.targetUrl;
    if (!baseUrl) {
      r2Sim = await startSimulatedR2Server(config.r2LatencyMs);
      const freePort = await getFreePort();
      console.log(`[load-capacity] Subindo servidor isolado na porta ${freePort} (R2 simulado em ${r2Sim.endpoint}, latência=${config.r2LatencyMs}ms)...`);
      const spawned = await spawnAppServer(freePort, r2Sim.endpoint);
      appChild = spawned.child;
      baseUrl = `http://127.0.0.1:${freePort}`;
    } else {
      console.log(`[load-capacity] Executando contra alvo externo: ${baseUrl}`);
    }

    const maxStage = Math.max(...config.stages);
    console.log(`[load-capacity] Semeando unidade sintética ${tag} (usuários, clientes, tarefas e anexos 200KB/2MB/10MB)...`);
    seed = await seedSyntheticData(baseUrl, tag, maxStage);

    const uploadPayloads = {
      small: crypto.randomBytes(200 * 1024),
      medium: crypto.randomBytes(2 * 1024 * 1024),
      large: crypto.randomBytes(9 * 1024 * 1024),
    };

    const stageReports: StageReport[] = [];
    for (const usersCount of config.stages) {
      console.log(`[load-capacity] Executando degrau: ${usersCount} usuários simultâneos (${config.stageDurationSec}s, ipMode=${config.ipMode}, profile=${config.profile})...`);
      const rep = await runStage(baseUrl, seed, usersCount, config, uploadPayloads);
      stageReports.push(rep);
      if (rep.telemetry === null) {
        console.warn('[load-capacity] Servidor deixou de responder; interrompendo degraus restantes.');
        break;
      }
    }

    let safeCeilingUsers = 0;
    let firstDegradedStage: number | null = null;
    let breakingPointStage: number | null = null;
    for (const s of stageReports) {
      if (s.slo.passed && firstDegradedStage === null) {
        safeCeilingUsers = s.users;
      } else if (!s.slo.passed && firstDegradedStage === null) {
        firstDegradedStage = s.users;
      }
      if (breakingPointStage === null && (s.telemetry === null || s.slo.errorRatePct >= 5)) {
        breakingPointStage = s.users;
      }
    }

    const fullReport: FullCapacityReport = {
      generatedAt: new Date().toISOString(),
      config,
      safeCeilingUsers,
      firstDegradedStage,
      breakingPointStage,
      stages: stageReports,
    };

    printSummary(fullReport);

    if (config.reportPath) {
      const absPath = path.resolve(process.cwd(), config.reportPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, JSON.stringify(fullReport, null, 2), 'utf8');
      console.log(`\n[load-capacity] Relatório JSON salvo em: ${config.reportPath}`);
    }
  } finally {
    await cleanup();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[load-capacity] Erro fatal:', err);
    process.exit(1);
  });
