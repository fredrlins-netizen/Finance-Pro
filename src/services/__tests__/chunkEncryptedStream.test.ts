/**
 * Download em streaming de documentos migrados (r2-enc-v1://, AES-256-GCM por bloco de 8 MB)
 * contra um servidor R2 simulado (HEAD + GET com Range).
 * Rodar: bun run test:chunk-stream
 *
 * Confere: arquivo inteiro, intervalos entre blocos, sufixo, 416, If-Range, HEAD, arquivo vazio,
 * que um intervalo pequeno não baixa o objeto inteiro do R2, e que bloco adulterado, SHA-256
 * divergente ou tamanho criptografado inválido nunca entregam o arquivo completo e sempre
 * acionam o registro de falha de integridade (DOCUMENT_INTEGRITY_FAILURE nas rotas).
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// ---------------------------------------------------------------------------
// R2 simulado: guarda objetos em memória e responde HEAD/GET (com Range) como o S3.
// ---------------------------------------------------------------------------
const BUCKET = 'bucketdainvicta';
const objects = new Map<string, Buffer>();
let servedBytes = 0;
const rangeRequests: string[] = [];

const r2Server = http.createServer((req, res) => {
  const key = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
    res.statusCode = 403;
    return res.end();
  }
  const obj = objects.get(key);
  if (!obj) {
    res.statusCode = 404;
    return res.end();
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Length': String(obj.length) });
    return res.end();
  }
  if (req.method !== 'GET') {
    res.statusCode = 405;
    return res.end();
  }
  const range = req.headers.range;
  if (range) {
    rangeRequests.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) {
      res.statusCode = 400;
      return res.end();
    }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), obj.length - 1);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${obj.length}` });
      return res.end();
    }
    const body = obj.subarray(start, end + 1);
    servedBytes += body.length;
    res.writeHead(206, { 'Content-Length': String(body.length), 'Content-Range': `bytes ${start}-${end}/${obj.length}` });
    return res.end(body);
  }
  servedBytes += obj.length;
  res.writeHead(200, { 'Content-Length': String(obj.length) });
  res.end(obj);
});
await new Promise<void>((resolve) => r2Server.listen(0, '127.0.0.1', () => resolve()));

// Isola o teste: aponta o R2 para o simulador e usa uma chave mestra gerada na hora.
for (const k of ['R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'R2_BUCKET_NAME', 'BUCKET_DA_INVICTA']) delete process.env[k];
process.env.R2_ENDPOINT = `http://127.0.0.1:${(r2Server.address() as AddressInfo).port}`;
process.env.R2_ACCESS_KEY_ID = 'teste';
process.env.R2_SECRET_ACCESS_KEY = 'teste';
process.env.R2_MIGRATION_MASTER_KEY_V1 = crypto.randomBytes(32).toString('base64');

const express = (await import('express')).default;
const { streamBucketObject, streamChunkEncryptedObject } = await import('../bucketObjectStream.ts');
const {
  decryptR2MigrationPartAsync,
  encryptR2MigrationPart,
  encryptR2MigrationPartAsync,
  getR2CryptoWorkerPoolStats,
  migrationObjectKey,
  R2_MIGRATION_PART_BYTES: P,
  shutdownR2CryptoWorkerPool,
} = await import('../r2MigrationSecurity.ts');
const { __r2CryptoPoolTesting } = await import('../r2CryptoWorkerPool.ts');

const SEALED = P + 16;
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** Cifra como o navegador faz na migração (1 bloco GCM por 8 MB; arquivo vazio = 1 bloco só com a tag). */
function seal(plain: Buffer, keyHash: string): Buffer {
  const parts: Buffer[] = [];
  const count = Math.max(1, Math.ceil(plain.length / P));
  for (let i = 0; i < count; i++) parts.push(encryptR2MigrationPart(plain.subarray(i * P, (i + 1) * P), keyHash, i + 1));
  return Buffer.concat(parts);
}

interface Doc {
  plain: Buffer;
  sha256Hash: string;
  storageUri: string;
  objectPath: string;
}

/** Grava no R2 simulado. keyHash permite cifrar com um hash diferente do conteúdo real. */
function store(plain: Buffer, keyHash = sha(plain)): Doc {
  const objectKey = migrationObjectKey(keyHash);
  const objectPath = `/${BUCKET}/${objectKey}`;
  objects.set(objectPath, seal(plain, keyHash));
  return { plain, sha256Hash: keyHash, storageUri: `r2-enc-v1://${BUCKET}/${objectKey}`, objectPath };
}

// 2 blocos completos + 1 parcial, para exercitar intervalos que atravessam fronteiras.
const big = store(crypto.randomBytes(2 * P + 12345));
const empty = store(Buffer.alloc(0));
const docs = new Map<string, Doc & { expectedSizeBytes?: number }>();
const register = (d: Doc & { expectedSizeBytes?: number }) => {
  docs.set(d.sha256Hash, d);
  return d;
};
register(big);
register(empty);

const integrityFailures: string[] = [];
let baseUrl = '';
let appServer: http.Server;

before(async () => {
  const app = express();
  // Mesmo caminho das rotas reais: streamBucketObject despacha r2-enc-v1:// para o streaming por bloco.
  app.all('/f/:hash', async (req, res) => {
    const d = docs.get(req.params.hash);
    const found = await streamBucketObject(req, res, {
      sha256Hash: req.params.hash,
      storageUri: d?.storageUri ?? `r2-enc-v1://${BUCKET}/${migrationObjectKey(req.params.hash)}`,
      headers: { 'Content-Type': 'application/pdf' },
      onIntegrityFailure: (detail) => {
        integrityFailures.push(detail);
      },
    });
    if (!found) res.status(404).json({ error: 'nao encontrado' });
  });
  // Variante usada pelo IVI: confere o tamanho cadastrado no banco.
  app.all('/sized/:hash', async (req, res) => {
    const d = docs.get(req.params.hash)!;
    const found = await streamChunkEncryptedObject(req, res, {
      sha256Hash: d.sha256Hash,
      storageUri: d.storageUri,
      expectedSizeBytes: d.expectedSizeBytes,
      headers: { 'Content-Type': 'application/pdf' },
      onIntegrityFailure: (detail) => {
        integrityFailures.push(detail);
      },
    });
    if (!found) res.status(404).json({ error: 'nao encontrado' });
  });
  await new Promise<void>((resolve) => {
    appServer = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

after(async () => {
  await shutdownR2CryptoWorkerPool();
  appServer?.close();
  r2Server.close();
});

beforeEach(() => {
  integrityFailures.length = 0;
  servedBytes = 0;
  rangeRequests.length = 0;
});

const get = (d: { sha256Hash: string }, headers: Record<string, string> = {}, method = 'GET', prefix = 'f') =>
  fetch(`${baseUrl}/${prefix}/${d.sha256Hash}`, { headers, method });

/** Lê o corpo até o fim ou até a conexão cair; nunca lança. */
async function drain(res: Response): Promise<{ received: Buffer; failed: boolean }> {
  const chunks: Buffer[] = [];
  let failed = false;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
  } catch {
    failed = true;
  }
  return { received: Buffer.concat(chunks), failed };
}

/** O documento corrompido nunca pode chegar completo: ou 502 antes do corpo, ou conexão cortada. */
async function assertNotDelivered(res: Response, expectedLength: number) {
  if (res.status === 502) {
    const body = await res.json();
    assert.match(body.error, /Integridade/);
    return;
  }
  assert.ok(res.status === 200 || res.status === 206, `status inesperado ${res.status}`);
  const { received, failed } = await drain(res);
  assert.ok(failed || received.length < expectedLength, 'o conteúdo corrompido não pode chegar completo');
}

test('arquivo inteiro sai em streaming, confere byte a byte e sem falha registrada', async () => {
  const res = await get(big);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('etag'), `"${big.sha256Hash}"`);
  assert.equal(res.headers.get('content-length'), String(big.plain.length));
  const body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(big.plain));
  assert.deepEqual(integrityFailures, []);
  // Cada bloco é pedido ao R2 com Range (nunca o objeto inteiro de uma vez).
  assert.equal(rangeRequests.length, 3);
});

test('intervalos dentro de um bloco, entre blocos, abertos e por sufixo', async () => {
  const n = big.plain.length;
  const cases: Array<[string, number, number]> = [
    ['bytes=0-0', 0, 0],
    ['bytes=5-37', 5, 37],
    [`bytes=${P - 100}-${P + 100}`, P - 100, P + 100], // cruza a fronteira bloco 1 → 2
    [`bytes=${P}-${P}`, P, P], // primeiro byte do bloco 2
    [`bytes=${P - 1}-${2 * P + 10}`, P - 1, 2 * P + 10], // atravessa três blocos
    [`bytes=${2 * P}-`, 2 * P, n - 1], // bloco final inteiro
    [`bytes=${n - 10}-`, n - 10, n - 1],
    ['bytes=-17', n - 17, n - 1],
    [`bytes=-${n + 500}`, 0, n - 1], // sufixo maior que o arquivo
    ['bytes=1000-99999999999', 1000, n - 1],
  ];
  for (const [range, start, end] of cases) {
    const res = await get(big, { Range: range });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${n}`, range);
    assert.equal(res.headers.get('content-length'), String(end - start + 1), range);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(big.plain.subarray(start, end + 1)), range);
  }
  assert.deepEqual(integrityFailures, []);
});

test('intervalo pequeno lê do R2 só o bloco necessário', async () => {
  const res = await get(big, { Range: `bytes=${P + 10}-${P + 20}` });
  assert.equal(res.status, 206);
  await res.arrayBuffer();
  assert.deepEqual(rangeRequests, [`bytes=${SEALED}-${2 * SEALED - 1}`]);
  assert.equal(servedBytes, SEALED);
});

test('416 fora do arquivo, intervalo inválido envia tudo', async () => {
  const n = big.plain.length;
  for (const range of [`bytes=${n}-`, `bytes=${n + 5}-${n + 10}`, 'bytes=-0']) {
    const r = await get(big, { Range: range });
    assert.equal(r.status, 416, range);
    assert.equal(r.headers.get('content-range'), `bytes */${n}`);
    await r.arrayBuffer();
  }
  assert.equal(servedBytes, 0, '416 não deve ler nada do R2');

  const rInv = await get(big, { Range: 'bytes=50-10' });
  assert.equal(rInv.status, 200);
  assert.equal((await rInv.arrayBuffer()).byteLength, n);
});

test('If-Range: ETag igual respeita o intervalo, diferente envia o arquivo inteiro', async () => {
  const rSame = await get(big, { Range: 'bytes=0-9', 'If-Range': `"${big.sha256Hash}"` });
  assert.equal(rSame.status, 206);
  assert.ok(Buffer.from(await rSame.arrayBuffer()).equals(big.plain.subarray(0, 10)));

  const rOther = await get(big, { Range: 'bytes=0-9', 'If-Range': '"outro"' });
  assert.equal(rOther.status, 200);
  assert.ok(Buffer.from(await rOther.arrayBuffer()).equals(big.plain));
});

test('HEAD devolve cabeçalhos sem corpo e sem baixar blocos', async () => {
  const res = await get(big, {}, 'HEAD');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(big.plain.length));
  assert.equal(rangeRequests.length, 0);
});

test('arquivo vazio: 200 com corpo vazio (tag autenticada) e Range vira 416', async () => {
  const res = await get(empty);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), '0');
  assert.equal((await res.arrayBuffer()).byteLength, 0);
  assert.equal(rangeRequests.length, 1, 'o bloco vazio (só a tag) também é conferido');
  assert.deepEqual(integrityFailures, []);

  const r416 = await get(empty, { Range: 'bytes=0-0' });
  assert.equal(r416.status, 416);
  assert.equal(r416.headers.get('content-range'), 'bytes */0');
  await r416.arrayBuffer();
});

test('arquivo vazio com tag adulterada não é entregue', async () => {
  const d = register(store(Buffer.alloc(0), sha(Buffer.from('vazio-adulterado'))));
  const obj = objects.get(d.objectPath)!;
  obj[0] ^= 0x01;
  const res = await get(d);
  await assertNotDelivered(res, 1);
  assert.equal(integrityFailures.length, 1);
});

test('objeto inexistente retorna 404 sem registrar falha', async () => {
  const res = await get({ sha256Hash: 'a'.repeat(64) });
  assert.equal(res.status, 404);
  await res.arrayBuffer();
  assert.deepEqual(integrityFailures, []);
});

test('bloco adulterado no meio: download completo é cortado e a falha é registrada', async () => {
  const plain = crypto.randomBytes(2 * P + 777);
  const d = register(store(plain));
  objects.get(d.objectPath)![SEALED + 1234] ^= 0xff; // bloco 2
  const res = await get(d);
  await assertNotDelivered(res, plain.length);
  assert.equal(integrityFailures.length, 1);
  assert.match(integrityFailures[0], /GCM/);
});

test('bloco adulterado: Range dentro dele falha, Range em outro bloco continua funcionando', async () => {
  const plain = crypto.randomBytes(2 * P + 50);
  const d = register(store(plain));
  objects.get(d.objectPath)![SEALED + 10] ^= 0x01; // bloco 2

  const bad = await get(d, { Range: `bytes=${P + 5}-${P + 20}` });
  await assertNotDelivered(bad, 16);
  assert.equal(integrityFailures.length, 1);

  // Range que começa no bloco 1 e termina no bloco 2: o bloco 1 pode sair, mas não o intervalo todo.
  const across = await get(d, { Range: `bytes=${P - 10}-${P + 10}` });
  await assertNotDelivered(across, 21);
  assert.equal(integrityFailures.length, 2);

  // Bloco 1 e bloco 3 são autenticados separadamente e seguem legíveis.
  for (const [s, e] of [[0, 99], [2 * P, 2 * P + 49]]) {
    const ok = await get(d, { Range: `bytes=${s}-${e}` });
    assert.equal(ok.status, 206);
    assert.ok(Buffer.from(await ok.arrayBuffer()).equals(plain.subarray(s, e + 1)));
  }
  assert.equal(integrityFailures.length, 2);
});

test('tag GCM do último bloco adulterada: o fim do arquivo nunca é entregue', async () => {
  const plain = crypto.randomBytes(P + 300);
  const d = register(store(plain));
  const obj = objects.get(d.objectPath)!;
  obj[obj.length - 1] ^= 0x80;
  const res = await get(d);
  await assertNotDelivered(res, plain.length);
  assert.equal(integrityFailures.length, 1);
});

test('SHA-256 divergente (arquivo de um bloco): 502 antes de qualquer byte', async () => {
  const plain = crypto.randomBytes(5000);
  // Cifrado corretamente (GCM válido), mas com o hash de outro conteúdo.
  const d = register(store(plain, sha(Buffer.from('outro conteúdo'))));
  const res = await get(d);
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /Integridade/);
  assert.equal(integrityFailures.length, 1);
  assert.match(integrityFailures[0], /SHA-256 divergente/);
});

test('SHA-256 divergente (vários blocos): o último bloco não sai e a conexão é cortada', async () => {
  const plain = crypto.randomBytes(2 * P + 99);
  const d = register(store(plain, sha(Buffer.from('mais um conteúdo'))));
  const res = await get(d);
  assert.equal(res.status, 200);
  const { received, failed } = await drain(res);
  assert.ok(failed || received.length < plain.length);
  assert.ok(received.length <= 2 * P, 'o último bloco só sai depois da conferência do SHA-256');
  assert.equal(integrityFailures.length, 1);
  assert.match(integrityFailures[0], /SHA-256 divergente/);
});

test('SHA-256 divergente não afeta intervalos (cada bloco já é autenticado pelo GCM)', async () => {
  const plain = crypto.randomBytes(P + 10);
  const d = register(store(plain, sha(Buffer.from('intervalo'))));
  const res = await get(d, { Range: 'bytes=0-99' });
  assert.equal(res.status, 206);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(plain.subarray(0, 100)));
  assert.deepEqual(integrityFailures, []);
});

test('tamanho criptografado inválido ou divergente do cadastro: 502 e falha registrada', async () => {
  // Objeto truncado: menor que uma tag GCM.
  const truncated = register(store(crypto.randomBytes(100), sha(Buffer.from('truncado'))));
  objects.set(truncated.objectPath, Buffer.alloc(10));
  const r1 = await get(truncated);
  assert.equal(r1.status, 502);
  assert.match((await r1.json()).error, /Integridade/);
  assert.equal(integrityFailures.length, 1);
  assert.match(integrityFailures[0], /tamanho criptografado inválido/);

  // Bloco completo cortado no meio (tamanho que não corresponde a nenhum arquivo válido).
  const cut = register(store(crypto.randomBytes(P + 40), sha(Buffer.from('cortado'))));
  objects.set(cut.objectPath, objects.get(cut.objectPath)!.subarray(0, SEALED + 5));
  const r2 = await get(cut);
  assert.equal(r2.status, 502);
  await r2.arrayBuffer();
  assert.equal(integrityFailures.length, 2);

  // Tamanho cadastrado no banco diferente do objeto no R2.
  const sized = register({ ...store(crypto.randomBytes(1000)), expectedSizeBytes: 999 });
  const r3 = await get(sized, {}, 'GET', 'sized');
  assert.equal(r3.status, 502);
  await r3.arrayBuffer();
  assert.equal(integrityFailures.length, 3);
  assert.match(integrityFailures[2], /tamanho divergente do cadastro/);

  sized.expectedSizeBytes = 1000;
  const r4 = await get(sized, {}, 'GET', 'sized');
  assert.equal(r4.status, 200);
  assert.ok(Buffer.from(await r4.arrayBuffer()).equals(sized.plain));
  assert.equal(integrityFailures.length, 3);
});

test('pool de worker_threads processa blocos de 8 MB em paralelo com resultado idêntico e fallback seguro', async () => {
  const beforeStats = getR2CryptoWorkerPoolStats();
  assert.ok(beforeStats.completedInWorkers > 0, 'os downloads de blocos de 8 MB anteriores devem ter usado worker_threads');

  const blockA = crypto.randomBytes(P);
  const blockB = crypto.randomBytes(P);
  const hashA = sha(blockA);
  const hashB = sha(blockB);

  const [sealedA, sealedB] = await Promise.all([
    encryptR2MigrationPartAsync(blockA, hashA, 1),
    encryptR2MigrationPartAsync(blockB, hashB, 2),
  ]);
  assert.ok(sealedA.equals(encryptR2MigrationPart(blockA, hashA, 1)));
  assert.ok(sealedB.equals(encryptR2MigrationPart(blockB, hashB, 2)));

  const [plainA, plainB] = await Promise.all([
    decryptR2MigrationPartAsync(sealedA, hashA, 1),
    decryptR2MigrationPartAsync(sealedB, hashB, 2),
  ]);
  assert.ok(plainA.equals(blockA));
  assert.ok(plainB.equals(blockB));

  // Tag adulterada rejeitada também pelo caminho de worker_threads
  const tampered = Buffer.from(sealedA);
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(
    () => decryptR2MigrationPartAsync(tampered, hashA, 1),
    /unable to authenticate|auth/i
  );

  // AbortSignal já cancelado rejeita imediatamente sem bloquear
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => decryptR2MigrationPartAsync(sealedA, hashA, 1, 1, { signal: ac.signal }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );

  // Fallback seguro quando o pool falha ao iniciar workers
  await shutdownR2CryptoWorkerPool();
  __r2CryptoPoolTesting.resetCircuitAndCounters();
  __r2CryptoPoolTesting.setForceSpawnFailure(true);
  try {
    const sealedFallback = await encryptR2MigrationPartAsync(blockA, hashA, 1);
    assert.ok(sealedFallback.equals(sealedA));
    const decryptedFallback = await decryptR2MigrationPartAsync(sealedFallback, hashA, 1);
    assert.ok(decryptedFallback.equals(blockA));
    const fallbackStats = getR2CryptoWorkerPoolStats();
    assert.ok(fallbackStats.fallbackCount >= 2, 'deve contabilizar fallback seguro quando worker falha ao iniciar');
  } finally {
    __r2CryptoPoolTesting.resetCircuitAndCounters();
  }
});

test('pool recupera automaticamente após encerramento inesperado de worker e abre disjuntor após 3 falhas consecutivas', async () => {
  const prevWorkersEnv = process.env.R2_CRYPTO_WORKERS;
  process.env.R2_CRYPTO_WORKERS = '2';
  await shutdownR2CryptoWorkerPool();
  __r2CryptoPoolTesting.resetCircuitAndCounters();

  try {
    // 1. Dispara um lote concorrente maior que o número de workers (6 blocos de 2 MB para 2 workers -> 4 na fila)
    const blockSize = 2 * 1024 * 1024;
    const blocks = Array.from({ length: 6 }, () => crypto.randomBytes(blockSize));
    const hashes = blocks.map((b) => sha(b));
    const expectedSealed = blocks.map((b, i) => encryptR2MigrationPart(b, hashes[i], i + 1));

    const batchPromises = blocks.map((b, i) => encryptR2MigrationPartAsync(b, hashes[i], i + 1));

    // Garante que há fila pendente e encerra abruptamente 1 worker ativo no meio do lote
    const statsMidBatch = getR2CryptoWorkerPoolStats();
    assert.ok(statsMidBatch.activeWorkers >= 1, 'deve haver worker ativo durante o lote concorrente');
    assert.ok(statsMidBatch.queuedJobs >= 1, 'deve haver jobs pendentes na fila durante o lote concorrente');

    const killedFirst = await __r2CryptoPoolTesting.terminateActiveWorker(true);
    assert.equal(killedFirst, true, 'deve conseguir encerrar um worker ativo');

    const batchResults = await Promise.all(batchPromises);
    for (let i = 0; i < blocks.length; i++) {
      assert.ok(batchResults[i].equals(expectedSealed[i]), `bloco #${i} deve concluir íntegro sem travar a fila`);
    }

    const afterFirstCrash = getR2CryptoWorkerPoolStats();
    assert.equal(afterFirstCrash.workerCrashCount, 1, 'deve registrar 1 falha inesperada de worker');
    assert.equal(afterFirstCrash.circuitOpen, false, '1 falha não deve abrir o disjuntor');
    assert.equal(afterFirstCrash.queuedJobs, 0, 'fila deve drenar completamente após substituição do worker');
    assert.ok(afterFirstCrash.completedInWorkers >= 1, 'jobs restantes devem continuar rodando em workers');

    // Confirma que o pool substituiu o worker morto e segue aceitando novos jobs em paralelo
    const probeResults = await Promise.all([
      encryptR2MigrationPartAsync(blocks[0], hashes[0], 1),
      encryptR2MigrationPartAsync(blocks[1], hashes[1], 2),
    ]);
    assert.ok(probeResults[0].equals(expectedSealed[0]));
    assert.ok(probeResults[1].equals(expectedSealed[1]));
    assert.equal(getR2CryptoWorkerPoolStats().activeWorkers, 2, 'pool deve repor o worker perdido até o limite configurado');

    // 2. Simula mais 2 encerramentos inesperados (total 3 na janela) -> deve abrir o disjuntor
    const extraBatch = blocks.slice(0, 4).map((b, i) => encryptR2MigrationPartAsync(b, hashes[i], i + 1));
    assert.equal(await __r2CryptoPoolTesting.terminateActiveWorker(true), true);
    assert.equal(await __r2CryptoPoolTesting.terminateActiveWorker(true), true);
    const extraResults = await Promise.all(extraBatch);
    for (let i = 0; i < extraResults.length; i++) {
      assert.ok(extraResults[i].equals(expectedSealed[i]), 'jobs durante abertura do disjuntor devem concluir via fallback');
    }

    const openStats = getR2CryptoWorkerPoolStats();
    assert.ok(openStats.workerCrashCount >= 3, 'deve contabilizar ao menos 3 falhas consecutivas');
    assert.equal(openStats.circuitOpen, true, '3 falhas consecutivas devem abrir o disjuntor');
    assert.equal(openStats.queuedJobs, 0, 'nenhum job pode ficar preso na fila com disjuntor aberto');

    // 3. Com disjuntor aberto, novos jobs concorrentes usam fallback seguro sem criar workers
    const completedBefore = openStats.completedInWorkers;
    const fallbackBefore = openStats.fallbackCount;
    const circuitResults = await Promise.all([
      encryptR2MigrationPartAsync(blocks[2], hashes[2], 3),
      decryptR2MigrationPartAsync(expectedSealed[3], hashes[3], 4),
    ]);
    assert.ok(circuitResults[0].equals(expectedSealed[2]));
    assert.ok(circuitResults[1].equals(blocks[3]));

    const afterCircuit = getR2CryptoWorkerPoolStats();
    assert.equal(afterCircuit.completedInWorkers, completedBefore, 'com disjuntor aberto não deve despachar para workers');
    assert.ok(afterCircuit.fallbackCount >= fallbackBefore + 2, 'deve contabilizar execução em fallback seguro');
  } finally {
    if (prevWorkersEnv === undefined) {
      delete process.env.R2_CRYPTO_WORKERS;
    } else {
      process.env.R2_CRYPTO_WORKERS = prevWorkersEnv;
    }
    await shutdownR2CryptoWorkerPool();
    __r2CryptoPoolTesting.resetCircuitAndCounters();
  }
});
