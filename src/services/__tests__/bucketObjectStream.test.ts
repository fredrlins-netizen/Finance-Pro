/**
 * Download em streaming de anexos do bucket (r2:// / bucket:// / .bin legado) com Range.
 * Rodar: bun run test:bucket-stream
 *
 * Usa o bucket local cifrado (AES-256-GCM de arquivo inteiro) numa pasta temporária e confere:
 * arquivo inteiro, intervalos (inclusive desalinhados ao bloco AES), sufixo, 416, If-Range,
 * HEAD e que um objeto adulterado não é entregue completo.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// Isola o teste: pasta temporária, sem R2 e com chave gerada na hora.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bucket-stream-'));
process.chdir(tmpDir);
for (const k of ['R2_ACCOUNT_ID', 'R2_ENDPOINT', 'CLOUDFLARE_ACCOUNT_ID']) delete process.env[k];
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const express = (await import('express')).default;
const { putBucketObject } = await import('../bucketStorage.ts');
const { streamBucketObject } = await import('../bucketObjectStream.ts');

const plain = crypto.randomBytes(9 * 1024 * 1024 + 123); // > 2 segmentos de 4 MB
let stored: { sha256Hash: string; storageUri: string };
let baseUrl = '';
let server: ReturnType<ReturnType<typeof express>['listen']>;

before(async () => {
  stored = await putBucketObject(plain, { folderPath: 't', mimeType: 'application/pdf', originalName: 'a.pdf' });
  assert.ok(stored.storageUri.startsWith('bucket://'));
  const app = express();
  app.all('/f/:hash', async (req, res) => {
    const found = await streamBucketObject(req, res, {
      sha256Hash: req.params.hash,
      storageUri: req.params.hash === stored.sha256Hash ? stored.storageUri : null,
      headers: { 'Content-Type': 'application/pdf' },
    });
    if (!found) res.status(404).json({ error: 'nao encontrado' });
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const get = (headers: Record<string, string> = {}, method = 'GET') =>
  fetch(`${baseUrl}/f/${stored.sha256Hash}`, { headers, method });

test('arquivo inteiro sai em streaming e confere byte a byte', async () => {
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), String(plain.length));
  const body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(plain));
});

test('intervalos desalinhados, atravessando segmentos, e sufixo', async () => {
  const cases: Array<[string, number, number]> = [
    ['bytes=0-0', 0, 0],
    ['bytes=5-37', 5, 37],
    ['bytes=4194300-4194400', 4194300, 4194400], // cruza a fronteira de 4 MB
    [`bytes=${plain.length - 10}-`, plain.length - 10, plain.length - 1],
    ['bytes=-17', plain.length - 17, plain.length - 1],
    ['bytes=1000-99999999999', 1000, plain.length - 1],
  ];
  for (const [range, start, end] of cases) {
    const res = await get({ Range: range });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${plain.length}`);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(plain.subarray(start, end + 1)), range);
  }
});

test('416 fora do arquivo, If-Range divergente envia tudo, HEAD sem corpo', async () => {
  const r416 = await get({ Range: `bytes=${plain.length}-` });
  assert.equal(r416.status, 416);
  assert.equal(r416.headers.get('content-range'), `bytes */${plain.length}`);
  await r416.arrayBuffer();

  const rIf = await get({ Range: 'bytes=0-9', 'If-Range': '"outro"' });
  assert.equal(rIf.status, 200);
  assert.equal(Buffer.from(await rIf.arrayBuffer()).length, plain.length);

  const rHead = await get({}, 'HEAD');
  assert.equal(rHead.status, 200);
  assert.equal(rHead.headers.get('content-length'), String(plain.length));
});

test('objeto inexistente retorna 404 sem cabeçalhos de arquivo', async () => {
  const res = await fetch(`${baseUrl}/f/${'0'.repeat(64)}`);
  assert.equal(res.status, 404);
  await res.arrayBuffer();
});

test('objeto adulterado: download completo é interrompido antes do fim', async () => {
  const h = stored.sha256Hash;
  const encPath = path.join(tmpDir, 'vault_storage', 'bucketdainvicta', 'objects', h.slice(0, 2), `${h}.enc`);
  const original = fs.readFileSync(encPath);
  const tampered = Buffer.from(original);
  tampered[tampered.length - 5] ^= 0xff;
  fs.writeFileSync(encPath, tampered);
  try {
    const res = await get();
    let received = 0;
    let failed = false;
    if (res.status === 200) {
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) received += chunk.length;
      } catch {
        failed = true;
      }
      assert.ok(failed || received < plain.length, 'o arquivo adulterado não pode chegar completo');
    } else {
      assert.equal(res.status, 502);
      await res.arrayBuffer();
    }
  } finally {
    fs.writeFileSync(encPath, original);
  }
});
