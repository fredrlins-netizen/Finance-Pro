import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, Response } from 'express';
import { BucketOverloadError, getBucketConcurrencyStats, withBucketConcurrencySlot } from '../bucketConcurrency.ts';
import { securityFirewallMiddleware } from '../../middleware/securityFirewall.ts';
import { signCorporateToken } from '../../middleware/auth.ts';

function makeMockReqRes(opts: { path: string; ip: string; authHeader?: string }) {
  const headers: Record<string, string> = {};
  if (opts.authHeader) headers.authorization = opts.authHeader;
  const req = {
    path: opts.path,
    originalUrl: opts.path,
    method: 'GET',
    headers,
    socket: { remoteAddress: opts.ip },
    ip: opts.ip,
    query: {},
  } as unknown as Request;

  let statusCode = 200;
  let body: unknown = null;
  const resHeaders: Record<string, string> = {};
  const res = {
    setHeader(k: string, v: string) {
      resHeaders[k.toLowerCase()] = String(v);
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;

  let nextCalled = false;
  const next = () => {
    nextCalled = true;
  };
  return { req, res, next, getState: () => ({ statusCode, body, resHeaders, nextCalled }) };
}

test('withBucketConcurrencySlot executa e libera o slot após conclusão ou erro', async () => {
  const before = getBucketConcurrencyStats();
  const out = await withBucketConcurrencySlot('upload', async () => 'ok');
  assert.equal(out, 'ok');
  await assert.rejects(
    () =>
      withBucketConcurrencySlot('stream', async () => {
        throw new Error('falha controlada');
      }),
    /falha controlada/
  );
  const after = getBucketConcurrencyStats();
  assert.equal(after.upload.active, before.upload.active);
  assert.equal(after.stream.active, before.stream.active);
  assert.equal(new BucketOverloadError('lotado', 2).statusCode, 503);
});

test('securityFirewall separa cota por usuário autenticado sob NAT sem afrouxar limite de anônimos', () => {
  const natIp = '198.51.100.77';
  const tokenUserA = signCorporateToken({ userId: 990001, uid: 'test-a', email: 'a@test.local', role: 'user', sessionVersion: 1 });
  const tokenUserB = signCorporateToken({ userId: 990002, uid: 'test-b', email: 'b@test.local', role: 'user', sessionVersion: 1 });

  // Estoura cota de 600 req/min do usuário A no IP NAT
  let lastA = 200;
  for (let i = 0; i < 601; i++) {
    const { req, res, next, getState } = makeMockReqRes({
      path: '/api/clients',
      ip: natIp,
      authHeader: `Bearer ${tokenUserA}`,
    });
    securityFirewallMiddleware(req, res, next);
    lastA = getState().statusCode;
  }
  assert.equal(lastA, 429, 'Usuário A deve ser limitado em 600 req/min');

  // Usuário B no MESMO IP NAT continua passando normalmente!
  const callB = makeMockReqRes({
    path: '/api/clients',
    ip: natIp,
    authHeader: `Bearer ${tokenUserB}`,
  });
  securityFirewallMiddleware(callB.req, callB.res, callB.next);
  assert.equal(callB.getState().nextCalled, true, 'Usuário B no mesmo IP NAT não pode sofrer 429 por causa do usuário A');

  // Tráfego anônimo (ou token forjado) em outro IP continua travado em 600 req/min por IP
  const anonIp = '198.51.100.88';
  let lastAnon = 200;
  for (let i = 0; i < 601; i++) {
    const { req, res, next, getState } = makeMockReqRes({
      path: '/api/clients',
      ip: anonIp,
      authHeader: 'Bearer corp.forged.token',
    });
    securityFirewallMiddleware(req, res, next);
    lastAnon = getState().statusCode;
  }
  assert.equal(lastAnon, 429, 'Token forjado/anônimo deve continuar limitado a 600 req/min por IP');
});
