import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  decryptR2MigrationPartAsync,
  encryptR2MigrationPartAsync,
  migrationObjectKey,
  r2MigrationCipherSize,
  R2_MIGRATION_KEY_VERSION,
  R2_MIGRATION_PART_BYTES,
} from './r2MigrationSecurity.ts';
import { withBucketConcurrencySlot } from './bucketConcurrency.ts';

/** Esquema de URI para objetos enviados pela migração com criptografia por bloco (AES-256-GCM). */
export const R2_CHUNK_ENCRYPTED_SCHEME = 'r2-enc-v1://';

const VAULT_ROOT = path.resolve(process.cwd(), 'vault_storage');
const OBJECT_BUCKET_DIR = path.join(VAULT_ROOT, 'bucketdainvicta', 'objects');

try {
  if (!fs.existsSync(OBJECT_BUCKET_DIR)) {
    fs.mkdirSync(OBJECT_BUCKET_DIR, { recursive: true });
  }
} catch (err) {
  console.warn('[Storage] Diretório local vault_storage indisponível no startup:', err);
}

const BLOCKED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.svg',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.tsx',
  '.sh',
  '.bash',
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.php',
  '.vbs',
  '.dll',
  '.so',
  '.msi',
  '.com',
  '.scr',
  '.pif',
  '.jar',
  '.hta',
  '.cpl',
]);

const BLOCKED_MIME_PREFIXES = [
  'text/html',
  'application/javascript',
  'text/javascript',
  'image/svg+xml',
  'application/x-msdownload',
  'application/x-sh',
];

const INLINE_PREVIEW_MIME_PREFIXES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'audio/',
  'text/plain',
];

let r2BucketChecked: { checkedAt: number; available: boolean; bucketName: string; lastError?: string | null } | null = null;

export interface CloudflareR2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  endpoint: string;
  publicCacheDomain: string | null;
}

export function getCloudflareR2Config(): CloudflareR2Config | null {
  const accountId = process.env.R2_ACCOUNT_ID?.trim() || '';
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim() || '';
  const customEndpoint = process.env.R2_ENDPOINT?.trim().replace(/\/+$/, '') || '';
  if (!accessKeyId || !secretAccessKey || (!accountId && !customEndpoint)) {
    return null;
  }
  const bucketName =
    process.env.R2_BUCKET_NAME?.trim() ||
    process.env.BUCKET_DA_INVICTA?.trim() ||
    'bucketdainvicta';
  const endpoint = customEndpoint || `https://${accountId}.r2.cloudflarestorage.com`;
  const publicCacheDomain = process.env.R2_PUBLIC_CACHE_DOMAIN?.trim().replace(/\/+$/, '') || null;

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    endpoint,
    publicCacheDomain,
  };
}

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(rawPath: string): string {
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return normalized
    .split('/')
    .map((seg, idx) => (idx === 0 ? '' : encodeRfc3986(seg)))
    .join('/');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

export function signR2Request(params: {
  method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
  endpoint: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: Buffer;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const region = params.region || 'auto';
  const service = 's3';
  const now = params.now || new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const endpointUrl = new URL(params.endpoint);
  const basePath = endpointUrl.pathname.replace(/\/+$/, '');
  const canonicalUri = encodeS3Path(`${basePath}${params.path.startsWith('/') ? params.path : `/${params.path}`}`);

  const queryEntries = Object.entries(params.query || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)); // SigV4 exige ordenação por byte
  const canonicalQueryString = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const payloadBuf = params.body || Buffer.alloc(0);
  const payloadHash = crypto.createHash('sha256').update(payloadBuf).digest('hex');

  const normalizedHeaders: Record<string, string> = {
    host: endpointUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  for (const [k, v] of Object.entries(params.headers || {})) {
    const lk = k.toLowerCase().trim();
    if (lk && lk !== 'authorization') {
      normalizedHeaders[lk] = String(v).trim().replace(/\s+/g, ' ');
    }
  }

  const sortedHeaderKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const canonicalRequestHash = crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, canonicalRequestHash].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `${endpointUrl.origin}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`;
  return {
    url,
    headers: {
      ...normalizedHeaders,
      authorization,
    },
  };
}

/**
 * Generates an AWS Signature Version 4 Presigned URL for Cloudflare R2 S3 API
 * (https://developers.cloudflare.com/r2/api/s3/api/). Expires between 1s and 7 days (604800s).
 */
export function createR2PresignedUrl(params: {
  method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
  endpoint: string;
  bucketName: string;
  objectKey: string;
  query?: Record<string, string>;
  expiresSeconds?: number;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  now?: Date;
}): string {
  const region = params.region || 'auto';
  const service = 's3';
  const now = params.now || new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const expires = Math.max(1, Math.min(604800, Math.floor(params.expiresSeconds ?? 3600)));

  const endpointUrl = new URL(params.endpoint);
  const basePath = endpointUrl.pathname.replace(/\/+$/, '');
  const pathSuffix = `/${params.bucketName}/${params.objectKey.replace(/^\/+/, '')}`;
  const canonicalUri = encodeS3Path(`${basePath}${pathSuffix}`);
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const allQuery: Record<string, string> = {
    ...(params.query || {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${params.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };

  const canonicalQueryString = Object.entries(allQuery)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) // SigV4 exige ordenação por byte (maiúsculas antes de minúsculas)
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalHeaders = `host:${endpointUrl.host}\n`;
  const signedHeaders = 'host';
  const payloadHash = 'UNSIGNED-PAYLOAD';

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const canonicalRequestHash = crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, canonicalRequestHash].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return `${endpointUrl.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

export async function getActiveR2ConfigForMigration(): Promise<CloudflareR2Config | null> {
  return resolveActiveR2Bucket();
}

export async function initiateR2MultipartUpload(
  cfg: CloudflareR2Config,
  objectKey: string
): Promise<string> {
  const pathSuffix = `/${cfg.bucketName}/${objectKey.replace(/^\/+/, '')}`;
  // Nenhum nome, pasta ou hash do arquivo vai para os metadados do R2 (proteção LGPD).
  const signed = signR2Request({
    method: 'POST',
    endpoint: cfg.endpoint,
    path: pathSuffix,
    query: { uploads: '' },
    headers: {
      'content-type': 'application/octet-stream',
      'x-amz-meta-cipher': 'aes-256-gcm-chunk-v1',
    },
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') reqHeaders.set(k, v);
  }
  const res = await fetch(signed.url, {
    method: 'POST',
    headers: reqHeaders,
    signal: AbortSignal.timeout(30000),
  });
  const xml = await res.text();
  if (!res.ok) {
    throw new Error(`Falha ao iniciar Multipart Upload no R2 (HTTP ${res.status}): ${xml.slice(0, 200)}`);
  }
  const match = xml.match(/<UploadId>([^<]+)<\/UploadId>/);
  if (!match?.[1]) {
    throw new Error('Resposta Multipart Upload do R2 não retornou UploadId.');
  }
  return match[1];
}

export async function uploadR2MultipartPart(
  cfg: CloudflareR2Config,
  objectKey: string,
  uploadId: string,
  partNumber: number,
  body: Buffer
): Promise<{ partNumber: number; etag: string }> {
  const pathSuffix = `/${cfg.bucketName}/${objectKey.replace(/^\/+/, '')}`;
  const signed = signR2Request({
    method: 'PUT',
    endpoint: cfg.endpoint,
    path: pathSuffix,
    query: { partNumber: String(partNumber), uploadId },
    body,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') reqHeaders.set(k, v);
  }
  const res = await fetch(signed.url, {
    method: 'PUT',
    headers: reqHeaders,
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Falha ao enviar parte #${partNumber} do Multipart Upload no R2 (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
  const etag = (res.headers.get('etag') || res.headers.get('ETag') || '').trim();
  if (!etag) {
    throw new Error(`Parte #${partNumber} do Multipart Upload no R2 não retornou ETag.`);
  }
  return { partNumber, etag };
}

export type R2MultipartErrorCode =
  | 'NO_SUCH_UPLOAD'
  | 'INVALID_PART'
  | 'SIZE_MISMATCH'
  | 'R2_HTTP_ERROR';

export class R2MultipartError extends Error {
  readonly code: R2MultipartErrorCode;
  readonly httpStatus?: number;
  readonly providerCode?: string;

  constructor(
    message: string,
    opts: { code: R2MultipartErrorCode; httpStatus?: number; providerCode?: string }
  ) {
    super(message);
    this.name = 'R2MultipartError';
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.providerCode = opts.providerCode;
  }
}

export async function completeR2MultipartUpload(
  cfg: CloudflareR2Config,
  objectKey: string,
  uploadId: string,
  parts: Array<{ partNumber: number; etag: string }>
): Promise<void> {
  const sortedParts = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const bodyXml =
    '<CompleteMultipartUpload>' +
    sortedParts
      .map((p) => {
        const cleanEtag = p.etag.replace(/[<>&]/g, '');
        return `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${cleanEtag}</ETag></Part>`;
      })
      .join('') +
    '</CompleteMultipartUpload>';
  const bodyBuf = Buffer.from(bodyXml, 'utf8');
  const pathSuffix = `/${cfg.bucketName}/${objectKey.replace(/^\/+/, '')}`;
  const signed = signR2Request({
    method: 'POST',
    endpoint: cfg.endpoint,
    path: pathSuffix,
    query: { uploadId },
    headers: { 'content-type': 'application/xml' },
    body: bodyBuf,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') reqHeaders.set(k, v);
  }
  const res = await fetch(signed.url, {
    method: 'POST',
    headers: reqHeaders,
    body: new Uint8Array(bodyBuf),
    signal: AbortSignal.timeout(60000),
  });
  const txt = await res.text();
  if (!res.ok || /<Error[\s>]/.test(txt)) {
    const providerCode = txt.match(/<Code>([^<]+)<\/Code>/)?.[1]?.trim();
    const providerMsg = txt.match(/<Message>([^<]+)<\/Message>/)?.[1]?.trim();
    let code: R2MultipartErrorCode = 'R2_HTTP_ERROR';
    if (res.status === 404 || providerCode === 'NoSuchUpload') {
      code = 'NO_SUCH_UPLOAD';
    } else if (
      providerCode === 'InvalidPart' ||
      providerCode === 'InvalidPartOrder' ||
      providerCode === 'EntityTooSmall'
    ) {
      code = 'INVALID_PART';
    }
    const detail = providerCode
      ? `${providerCode}${providerMsg ? `: ${providerMsg}` : ''}`
      : txt.slice(0, 200);
    throw new R2MultipartError(
      `Falha ao concluir Multipart Upload no R2 (HTTP ${res.status}): ${detail}`,
      { code, httpStatus: res.status, providerCode }
    );
  }
}

// Check remote size before registering a direct upload. ETag is not a SHA-256 checksum.
export async function verifyMigrationR2Object(cfg: CloudflareR2Config, objectKey: string, size: number) {
  const res = await fetchR2Signed(cfg, 'HEAD', cfg.bucketName, objectKey);
  if (res.status === 404) return false;
  if (!res.ok) {
    throw new R2MultipartError(`Falha ao conferir objeto R2 (HTTP ${res.status}).`, {
      code: 'R2_HTTP_ERROR',
      httpStatus: res.status,
    });
  }
  const actualRaw = res.headers.get('content-length');
  const actual = Number(actualRaw);
  if (actual !== size || !res.headers.has('content-length')) {
    throw new R2MultipartError(
      `O tamanho armazenado no R2 (${actualRaw ?? 'desconhecido'}) não corresponde ao esperado (${size}).`,
      { code: 'SIZE_MISMATCH', httpStatus: res.status }
    );
  }
  return true;
}

export async function listMigrationR2Parts(cfg: CloudflareR2Config, objectKey: string, uploadId: string) {
  const parts: Array<{ partNumber: number; etag: string; size: number }> = [];
  let marker = '';
  for (let page = 0; page < 11; page++) {
    const signed = signR2Request({
      method: 'GET', endpoint: cfg.endpoint,
      path: `/${cfg.bucketName}/${objectKey}`,
      query: { uploadId, 'max-parts': '1000', ...(marker ? { 'part-number-marker': marker } : {}) },
      accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, region: 'auto',
    });
    const res = await fetch(signed.url, {
      headers: Object.fromEntries(Object.entries(signed.headers).filter(([k]) => k !== 'host')),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 404) return null; // Expired / aborted upload; start a new one.
    const xml = await res.text();
    if (!res.ok || /<Error[\s>]/.test(xml)) throw new Error(`Falha ao retomar partes R2 (HTTP ${res.status}).`);
    for (const match of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
      const partNumber = Number(match[1].match(/<PartNumber>(\d+)<\/PartNumber>/)?.[1]);
      const etag = (match[1].match(/<ETag>([\s\S]*?)<\/ETag>/)?.[1] || '').replace(/&quot;/g, '"');
      const size = Number(match[1].match(/<Size>(\d+)<\/Size>/)?.[1]);
      if (!partNumber || !etag || !Number.isSafeInteger(size)) throw new Error('Resposta de partes R2 inválida.');
      parts.push({ partNumber, etag, size });
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return parts;
    const next = xml.match(/<NextPartNumberMarker>(\d+)<\/NextPartNumberMarker>/)?.[1];
    if (!next || next === marker) throw new Error('Paginação de partes R2 inválida.');
    marker = next;
  }
  throw new Error('Quantidade de partes R2 acima do limite.');
}

export async function abortR2MultipartUpload(
  cfg: CloudflareR2Config,
  objectKey: string,
  uploadId: string
): Promise<void> {
  const pathSuffix = `/${cfg.bucketName}/${objectKey.replace(/^\/+/, '')}`;
  const signed = signR2Request({
    method: 'DELETE',
    endpoint: cfg.endpoint,
    path: pathSuffix,
    query: { uploadId },
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') reqHeaders.set(k, v);
  }
  await fetch(signed.url, {
    method: 'DELETE',
    headers: reqHeaders,
    signal: AbortSignal.timeout(15000),
  }).catch(() => {});
}

async function fetchR2Signed(
  cfg: CloudflareR2Config,
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
  bucketName: string,
  objectKey?: string,
  body?: Buffer,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
  timeoutMs = 30000
): Promise<Response> {
  const pathSuffix = objectKey ? `/${bucketName}/${objectKey.replace(/^\/+/, '')}` : `/${bucketName}`;
  const signed = signR2Request({
    method,
    endpoint: cfg.endpoint,
    path: pathSuffix,
    headers: extraHeaders,
    body,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });

  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') {
      reqHeaders.set(k, v);
    }
  }

  return fetch(signed.url, {
    method,
    headers: reqHeaders,
    body: body ? new Uint8Array(body) : undefined,
    signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
  });
}

async function resolveActiveR2Bucket(forceRefresh = false): Promise<CloudflareR2Config | null> {
  const cfg = getCloudflareR2Config();
  if (!cfg) return null;

  const cacheTtlMs = r2BucketChecked?.available ? 5 * 60 * 1000 : 30 * 1000;
  if (
    !forceRefresh &&
    r2BucketChecked &&
    r2BucketChecked.bucketName === cfg.bucketName &&
    Date.now() - r2BucketChecked.checkedAt < cacheTtlMs
  ) {
    return r2BucketChecked.available ? cfg : null;
  }

  try {
    const res = await fetchR2Signed(cfg, 'HEAD', cfg.bucketName);
    if (res.ok) {
      r2BucketChecked = { checkedAt: Date.now(), available: true, bucketName: cfg.bucketName, lastError: null };
      return cfg;
    }
    const detail = `Cloudflare R2 respondeu HTTP ${res.status} para o bucket "${cfg.bucketName}".`;
    r2BucketChecked = { checkedAt: Date.now(), available: false, bucketName: cfg.bucketName, lastError: detail };
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erro ao conectar na API S3 do Cloudflare R2.';
    r2BucketChecked = { checkedAt: Date.now(), available: false, bucketName: cfg.bucketName, lastError: msg };
    return null;
  }
}

async function r2ObjectExists(cfg: CloudflareR2Config, bucketName: string, objectKey: string): Promise<boolean> {
  const res = await fetchR2Signed(cfg, 'HEAD', bucketName, objectKey);
  if (res.ok) return true;
  if (res.status === 404) return false;
  throw new Error(`Falha ao consultar objeto no R2 (HTTP ${res.status}).`);
}

async function r2PutEncryptedObject(
  cfg: CloudflareR2Config,
  bucketName: string,
  objectKey: string,
  sealed: Buffer,
  _meta?: unknown
): Promise<void> {
  const res = await fetchR2Signed(cfg, 'PUT', bucketName, objectKey, sealed, {
    'content-type': 'application/octet-stream',
    // Nome, pasta e hash ficam apenas no banco; o R2 recebe só o conteúdo criptografado.
    'x-amz-meta-cipher': 'AES-256-GCM',
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Erro no PutObject Cloudflare R2 (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
}

async function r2GetObjectBuffer(cfg: CloudflareR2Config, bucketName: string, objectKey: string): Promise<Buffer | null> {
  const res = await fetchR2Signed(cfg, 'GET', bucketName, objectKey);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Erro no GetObject Cloudflare R2 (HTTP ${res.status}).`);
  }
  const arr = await res.arrayBuffer();
  return Buffer.from(arr);
}

async function r2HeadObjectSize(cfg: CloudflareR2Config, bucketName: string, objectKey: string): Promise<number | null> {
  const res = await fetchR2Signed(cfg, 'HEAD', bucketName, objectKey);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Erro no HeadObject Cloudflare R2 (HTTP ${res.status}).`);
  const rawLen = (res.headers.get('content-length') || '').trim();
  const len = Number(rawLen);
  if (!/^\d+$/.test(rawLen) || !Number.isSafeInteger(len)) throw new Error('Cloudflare R2 não informou o tamanho do objeto.');
  return len;
}

/** Lê apenas o intervalo [start, end] (inclusivo) de um objeto do R2. */
async function r2GetObjectRange(
  cfg: CloudflareR2Config,
  bucketName: string,
  objectKey: string,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<Buffer> {
  const res = await fetchR2Signed(cfg, 'GET', bucketName, objectKey, undefined, { range: `bytes=${start}-${end}` }, signal);
  if (res.status !== 206 && res.status !== 200) {
    throw new Error(`Erro no GetObject (Range) Cloudflare R2 (HTTP ${res.status}).`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  // Se o R2 ignorar o Range (HTTP 200), recorta localmente para não corromper o bloco.
  const slice = res.status === 200 ? buf.subarray(start, end + 1) : buf;
  if (slice.length !== end - start + 1) {
    throw new Error('Cloudflare R2 devolveu um bloco com tamanho inesperado.');
  }
  return slice;
}

/** Referência aberta de um objeto r2-enc-v1:// com o tamanho original já calculado. */
export interface ChunkEncryptedObjectHandle {
  cfg: CloudflareR2Config;
  bucketName: string;
  objectKey: string;
  sha256Hash: string;
  plainSize: number;
  partCount: number;
}

export function isChunkEncryptedStorageUri(storageUri?: string | null): boolean {
  return Boolean(storageUri && storageUri.startsWith(R2_CHUNK_ENCRYPTED_SCHEME));
}

/**
 * Consulta o tamanho do objeto criptografado por bloco (HEAD) sem baixar o conteúdo.
 * Retorna null se o objeto não existir no R2.
 */
export async function openChunkEncryptedObject(
  sha256Hash: string,
  storageUri: string,
  expectedPlainSize?: number | null
): Promise<ChunkEncryptedObjectHandle | null> {
  const cleanHash = String(sha256Hash || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanHash)) throw new Error('SHA-256 inválido para abrir o documento criptografado.');
  if (!isChunkEncryptedStorageUri(storageUri)) throw new Error('Documento não usa criptografia por bloco.');
  const cfg = getCloudflareR2Config();
  if (!cfg) throw new Error('Cloudflare R2 não configurado para abrir o documento criptografado.');
  const raw = storageUri.slice(R2_CHUNK_ENCRYPTED_SCHEME.length);
  const slash = raw.indexOf('/');
  if (slash <= 0) throw new Error('Referência de objeto criptografado inválida.');
  const bucketName = raw.slice(0, slash);
  const objectKey = raw.slice(slash + 1);

  const cipherSize = await r2HeadObjectSize(cfg, bucketName, objectKey);
  if (cipherSize === null) return null;
  const sealedPart = R2_MIGRATION_PART_BYTES + 16;
  const partCount = Math.max(1, Math.ceil(cipherSize / sealedPart));
  const plainSize = cipherSize - partCount * 16;
  const lastSealed = cipherSize - (partCount - 1) * sealedPart;
  if (plainSize < 0 || lastSealed < 16 || r2MigrationCipherSize(plainSize) !== cipherSize) {
    throw new Error('Integridade do documento R2 não confirmada (tamanho criptografado inválido).');
  }
  if (expectedPlainSize != null && Number(expectedPlainSize) !== plainSize) {
    throw new Error('Integridade do documento R2 não confirmada (tamanho divergente do cadastro).');
  }
  return { cfg, bucketName, objectKey, sha256Hash: cleanHash, plainSize, partCount };
}

/**
 * Descriptografa em streaming o intervalo [start, end] (inclusivo, em bytes do arquivo original).
 * Cada bloco é lido do R2 com Range (8 MB + 16 bytes de tag GCM), autenticado e recortado.
 * Mantém no máximo dois blocos em memória (o atual e o próximo, pré-carregado).
 */
export async function* readChunkEncryptedRange(
  handle: ChunkEncryptedObjectHandle,
  start: number,
  end: number,
  signal?: AbortSignal
): AsyncGenerator<{ data: Buffer; partNumber: number; isLast: boolean }> {
  const P = R2_MIGRATION_PART_BYTES;
  const sealedPart = P + 16;
  // Arquivo vazio: ainda existe 1 bloco (só a tag) que precisa ser autenticado.
  const firstPart = handle.plainSize === 0 ? 1 : Math.floor(start / P) + 1;
  const lastPart = handle.plainSize === 0 ? 1 : Math.floor(end / P) + 1;
  if (handle.plainSize > 0 && (start < 0 || end < start || end >= handle.plainSize)) {
    throw new Error('Intervalo solicitado fora do documento.');
  }

  const fetchPart = async (part: number): Promise<Buffer> => {
    const plainLen = Math.min(P, handle.plainSize - (part - 1) * P);
    const cipherStart = (part - 1) * sealedPart;
    const sealed = await r2GetObjectRange(
      handle.cfg,
      handle.bucketName,
      handle.objectKey,
      cipherStart,
      cipherStart + Math.max(0, plainLen) + 16 - 1,
      signal
    );
    return decryptR2MigrationPartAsync(sealed, handle.sha256Hash, part, R2_MIGRATION_KEY_VERSION, {
      signal,
      transferInput: true,
    });
  };

  let next: Promise<Buffer> | null = fetchPart(firstPart);
  for (let part = firstPart; part <= lastPart; part++) {
    if (signal?.aborted) {
      next?.catch(() => {});
      return;
    }
    const current = await next!;
    next = part < lastPart ? fetchPart(part + 1) : null;
    next?.catch(() => {}); // evita rejeição não tratada se o consumidor parar antes
    const partStart = (part - 1) * P;
    const from = part === firstPart ? start - partStart : 0;
    const to = part === lastPart ? end - partStart + 1 : current.length;
    yield { data: handle.plainSize === 0 ? current : current.subarray(from, to), partNumber: part, isLast: part === lastPart };
  }
}

async function r2DeleteObject(cfg: CloudflareR2Config, bucketName: string, objectKey: string): Promise<void> {
  const res = await fetchR2Signed(cfg, 'DELETE', bucketName, objectKey);
  if (!res.ok && res.status !== 404 && res.status !== 204) {
    throw new Error(`Erro no DeleteObject Cloudflare R2 (HTTP ${res.status}).`);
  }
}

function parseR2Uri(storageUri: string, cleanHash: string, defaultBucket: string): { bucketName: string; objectKey: string; encrypted: boolean } {
  const isPlainS3 = storageUri.startsWith('r2-s3://');
  const raw = storageUri.slice(isPlainS3 ? 'r2-s3://'.length : 'r2://'.length);
  const slashIdx = raw.indexOf('/');
  if (slashIdx > 0) {
    return {
      bucketName: raw.slice(0, slashIdx),
      objectKey: raw.slice(slashIdx + 1),
      encrypted: !isPlainS3,
    };
  }
  return {
    bucketName: defaultBucket,
    objectKey: isPlainS3
      ? `bucketdainvicta/objects/${cleanHash.slice(0, 2)}/${cleanHash}.bin`
      : `bucketdainvicta/objects/${cleanHash.slice(0, 2)}/${cleanHash}.enc`,
    encrypted: !isPlainS3,
  };
}

// ---------------------------------------------------------------------------
// Reenvio de objetos legados em texto puro (r2-s3://) para o formato r2-enc-v1://
// ---------------------------------------------------------------------------

/** Lê o objeto legado r2-s3:// (texto puro) inteiro. Retorna null se não existir mais no R2. */
export async function readLegacyPlainR2Object(cfg: CloudflareR2Config, storageUri: string, sha256Hash: string): Promise<Buffer | null> {
  if (!storageUri.startsWith('r2-s3://')) throw new Error('Documento não está no formato legado r2-s3://.');
  const { bucketName, objectKey } = parseR2Uri(storageUri, sha256Hash.toLowerCase(), cfg.bucketName);
  const res = await fetchR2Signed(cfg, 'GET', bucketName, objectKey, undefined, undefined, undefined, 180_000);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Erro ao baixar objeto legado do R2 (HTTP ${res.status}).`);
  return Buffer.from(await res.arrayBuffer());
}

/** Apaga o objeto legado r2-s3:// do R2 (não mexe em nenhum arquivo local). */
export async function deleteLegacyPlainR2Object(cfg: CloudflareR2Config, storageUri: string, sha256Hash: string): Promise<void> {
  if (!storageUri.startsWith('r2-s3://')) throw new Error('Somente objetos legados r2-s3:// podem ser apagados por esta rotina.');
  const { bucketName, objectKey } = parseR2Uri(storageUri, sha256Hash.toLowerCase(), cfg.bucketName);
  await r2DeleteObject(cfg, bucketName, objectKey);
}

/** Tamanho do objeto no R2 (HEAD) ou null se não existir. */
export async function headR2ObjectSize(cfg: CloudflareR2Config, bucketName: string, objectKey: string): Promise<number | null> {
  return r2HeadObjectSize(cfg, bucketName, objectKey);
}

/**
 * Grava um objeto já cifrado por bloco (concatenação dos blocos AES-256-GCM, mesmo layout do
 * Multipart da migração) numa chave opaca. Nenhum nome, pasta ou hash vai para os metadados.
 */
export async function putChunkEncryptedObject(cfg: CloudflareR2Config, objectKey: string, sealed: Buffer): Promise<void> {
  const res = await fetchR2Signed(cfg, 'PUT', cfg.bucketName, objectKey, sealed, {
    'content-type': 'application/octet-stream',
    'x-amz-meta-cipher': 'aes-256-gcm-chunk-v1',
  }, undefined, 180_000);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Erro ao gravar objeto criptografado no R2 (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
}

function deriveBucketAesKey(): Buffer {
  const secret =
    process.env.ENCRYPTION_KEY?.trim() ||
    process.env.SQL_PASSWORD?.trim() ||
    'financepro-uazapi-local-key';
  return crypto.createHash('sha256').update(`bucketdainvicta-object-v1:${secret}`).digest();
}

export async function tryProvisionCloudBucket(preferredName?: string): Promise<{
  ok: boolean;
  bucketName: string;
  created: boolean;
  detail: string;
}> {
  const r2Cfg = getCloudflareR2Config();
  if (!r2Cfg) {
    return {
      ok: false,
      bucketName: preferredName || process.env.R2_BUCKET_NAME?.trim() || process.env.BUCKET_DA_INVICTA?.trim() || 'bucketdainvicta',
      created: false,
      detail: 'Credenciais Cloudflare R2 (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) não configuradas.',
    };
  }
  const activeR2 = await resolveActiveR2Bucket(true);
  if (activeR2) {
    return {
      ok: true,
      bucketName: activeR2.bucketName,
      created: false,
      detail: `Cloudflare R2 bucket "${activeR2.bucketName}" ativo e acessível via S3 API privada.`,
    };
  }
  return {
    ok: false,
    bucketName: r2Cfg.bucketName,
    created: false,
    detail: r2BucketChecked?.lastError || 'Cloudflare R2 configurado, mas sem resposta válida no HeadBucket.',
  };
}

export function sanitizeFileName(name: string): string {
  const base = path.basename(String(name || 'arquivo').trim()).replace(/[\r\n\0<>:"/\\|?*]+/g, '_');
  return base.slice(0, 180) || 'arquivo.bin';
}

export function validateUploadFile(
  fileName: string,
  mimeType: string,
  sizeBytes: number,
  maxBytes = 25 * 1024 * 1024
): string | null {
  if (!sizeBytes || sizeBytes <= 0) return 'O arquivo enviado está vazio.';
  if (sizeBytes > maxBytes) {
    const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    return `O arquivo excede o limite máximo de ${maxMb} MB por anexo.`;
  }

  const ext = path.extname(fileName || '').toLowerCase();
  if (BLOCKED_EXTENSIONS.has(ext)) {
    return `Tipo de arquivo não permitido por segurança (${ext}).`;
  }
  const lowerMime = String(mimeType || '').toLowerCase();
  if (BLOCKED_MIME_PREFIXES.some((prefix) => lowerMime.startsWith(prefix))) {
    return `MIME type bloqueado por política de segurança (${lowerMime}).`;
  }
  return null;
}

export function canPreviewInline(mimeType: string): boolean {
  const lower = String(mimeType || '').toLowerCase();
  return INLINE_PREVIEW_MIME_PREFIXES.some((p) => lower.startsWith(p));
}

function getLocalEncryptedPath(sha256: string): string {
  const clean = sha256.replace(/[^a-f0-9]/gi, '').toLowerCase();
  const shardDir = path.join(OBJECT_BUCKET_DIR, clean.slice(0, 2) || '00');
  if (!fs.existsSync(shardDir)) {
    fs.mkdirSync(shardDir, { recursive: true });
  }
  return path.join(shardDir, `${clean}.enc`);
}

function getLegacyPlainPath(sha256: string): string {
  const clean = sha256.replace(/[^a-f0-9]/gi, '').toLowerCase();
  return path.join(VAULT_ROOT, `${clean}.bin`);
}

function encryptBuffer(plain: Buffer): Buffer {
  const key = deriveBucketAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]);
}

function decryptBuffer(payload: Buffer): Buffer {
  if (payload.length < 28) {
    throw new Error('Objeto cifrado inválido no bucket.');
  }
  const iv = payload.subarray(0, 12);
  const authTag = payload.subarray(12, 28);
  const ciphertext = payload.subarray(28);
  const key = deriveBucketAesKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// ---------------------------------------------------------------------------
// Leitura em streaming de objetos r2:// / r2-s3:// / bucket:// (um único AES-256-GCM por arquivo)
// ---------------------------------------------------------------------------

/** Tamanho dos segmentos lidos do R2/disco por vez (memória constante por download). */
const BUCKET_STREAM_SEGMENT_BYTES = 4 * 1024 * 1024;
/** Cabeçalho do formato selado: IV (12) + tag GCM (16). */
const SEALED_HEADER_BYTES = 28;

/** Origem física já localizada: lê bytes armazenados [start, end] (inclusivo) em segmentos. */
type StoredByteSource = {
  storedSize: number;
  readStored: (start: number, end: number, signal?: AbortSignal) => AsyncGenerator<Buffer>;
};

function r2StoredSource(cfg: CloudflareR2Config, bucketName: string, objectKey: string, storedSize: number): StoredByteSource {
  return {
    storedSize,
    async *readStored(start, end, signal) {
      if (end < start) return;
      const fetchSeg = (from: number) =>
        r2GetObjectRange(cfg, bucketName, objectKey, from, Math.min(end, from + BUCKET_STREAM_SEGMENT_BYTES - 1), signal);
      let pos = start;
      let next: Promise<Buffer> | null = fetchSeg(pos);
      while (next) {
        if (signal?.aborted) {
          next.catch(() => {});
          return;
        }
        const current: Buffer = await next;
        pos += current.length;
        next = pos <= end ? fetchSeg(pos) : null;
        next?.catch(() => {}); // evita rejeição solta se o consumidor parar antes
        yield current;
      }
    },
  };
}

function localStoredSource(filePath: string, storedSize: number): StoredByteSource {
  return {
    storedSize,
    async *readStored(start, end, signal) {
      if (end < start) return;
      const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 1024 * 1024 });
      try {
        for await (const chunk of stream) {
          if (signal?.aborted) return;
          yield chunk as Buffer;
        }
      } finally {
        stream.destroy();
      }
    },
  };
}

/** Objeto aberto para leitura por intervalo, já com o tamanho original calculado. */
export interface BucketObjectReader {
  sha256Hash: string;
  plainSize: number;
  backend: 'r2' | 'local';
  /**
   * Lê o intervalo [start, end] do arquivo original. Com `authenticate` (arquivo inteiro), objetos
   * AES-GCM têm a tag conferida antes de o último pedaço ser entregue (isLast=true).
   * Intervalos parciais de objetos GCM são decifrados em modo CTR (o GCM só autentica o arquivo inteiro).
   */
  readRange: (
    start: number,
    end: number,
    opts: { signal?: AbortSignal; authenticate: boolean }
  ) => AsyncGenerator<{ data: Buffer; isLast: boolean }>;
}

/** Extrai o SHA-256 de uma URI r2:// ou bucket:// gerada por putBucketObject (…/<hash>[.enc]). */
export function sha256FromBucketUri(storageUri?: string | null): string | null {
  const m = /([a-f0-9]{64})(?:\.enc|\.bin)?$/i.exec(String(storageUri || '').trim());
  return m ? m[1].toLowerCase() : null;
}

/** Acrescenta `isLast` a um iterador, segurando um pedaço de antecedência. */
async function* markLast(source: AsyncGenerator<Buffer>): AsyncGenerator<{ data: Buffer; isLast: boolean }> {
  let pending: Buffer | null = null;
  for await (const chunk of source) {
    if (pending) yield { data: pending, isLast: false };
    pending = chunk;
  }
  yield { data: pending ?? Buffer.alloc(0), isLast: true };
}

function makeSealedReader(src: StoredByteSource, sha256Hash: string, backend: 'r2' | 'local'): BucketObjectReader {
  const plainSize = src.storedSize - SEALED_HEADER_BYTES;
  if (plainSize < 0) throw new Error('Integridade do objeto não confirmada (objeto cifrado truncado).');
  let header: Promise<{ iv: Buffer; tag: Buffer }> | null = null;
  const readHeader = (signal?: AbortSignal) => {
    header ??= (async () => {
      const parts: Buffer[] = [];
      for await (const c of src.readStored(0, SEALED_HEADER_BYTES - 1, signal)) parts.push(c);
      const buf = Buffer.concat(parts);
      if (buf.length !== SEALED_HEADER_BYTES) throw new Error('Integridade do objeto não confirmada (cabeçalho cifrado inválido).');
      return { iv: buf.subarray(0, 12), tag: buf.subarray(12, 28) };
    })();
    return header;
  };

  return {
    sha256Hash,
    plainSize,
    backend,
    async *readRange(start, end, { signal, authenticate }) {
      const { iv, tag } = await readHeader(signal);
      const key = deriveBucketAesKey();
      if (authenticate) {
        if (start !== 0 || end !== plainSize - 1) throw new Error('A autenticação GCM exige o arquivo inteiro.');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        let pending: Buffer | null = null;
        for await (const chunk of src.readStored(SEALED_HEADER_BYTES, src.storedSize - 1, signal)) {
          const out = decipher.update(chunk);
          if (out.length === 0) continue;
          if (pending) yield { data: pending, isLast: false };
          pending = out;
        }
        if (signal?.aborted) return;
        // final() lança erro se a tag não conferir: o último pedaço nunca sai sem autenticação.
        const tail = decipher.final();
        const last = pending ? (tail.length ? Buffer.concat([pending, tail]) : pending) : tail;
        yield { data: last, isLast: true };
        return;
      }
      if (start < 0 || end < start || end >= plainSize) throw new Error('Intervalo solicitado fora do documento.');
      // GCM = CTR com contador inicial 2 (IV de 12 bytes). Alinha ao bloco AES de 16 bytes.
      const firstBlock = Math.floor(start / 16);
      const counter = Buffer.alloc(16);
      iv.copy(counter, 0);
      counter.writeUInt32BE((2 + firstBlock) >>> 0, 12);
      const ctr = crypto.createDecipheriv('aes-256-ctr', key, counter);
      let skip = start - firstBlock * 16;
      const stored = src.readStored(SEALED_HEADER_BYTES + firstBlock * 16, SEALED_HEADER_BYTES + end, signal);
      yield* markLast(
        (async function* () {
          for await (const chunk of stored) {
            let out = ctr.update(chunk);
            if (skip > 0) {
              const cut = Math.min(skip, out.length);
              out = out.subarray(cut);
              skip -= cut;
            }
            if (out.length) yield out;
          }
        })()
      );
    },
  };
}

function makePlainReader(src: StoredByteSource, sha256Hash: string, backend: 'r2' | 'local'): BucketObjectReader {
  return {
    sha256Hash,
    plainSize: src.storedSize,
    backend,
    async *readRange(start, end, { signal }) {
      if (src.storedSize === 0) {
        yield { data: Buffer.alloc(0), isLast: true };
        return;
      }
      if (start < 0 || end < start || end >= src.storedSize) throw new Error('Intervalo solicitado fora do documento.');
      yield* markLast(src.readStored(start, end, signal));
    },
  };
}

/**
 * Localiza um objeto r2:// / r2-s3:// / bucket:// (mesma ordem de busca de getBucketObjectBuffer)
 * sem baixá-lo, para envio em streaming. Retorna null se não existir em nenhum lugar.
 * Não atende r2-enc-v1:// (use openChunkEncryptedObject).
 */
export async function openBucketObjectReader(sha256Hash: string, storageUri?: string | null): Promise<BucketObjectReader | null> {
  const cleanHash = String(sha256Hash || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanHash)) return null;
  if (isChunkEncryptedStorageUri(storageUri)) throw new Error('Use openChunkEncryptedObject para documentos r2-enc-v1://.');

  // 1. Cloudflare R2
  if (storageUri && (storageUri.startsWith('r2://') || storageUri.startsWith('r2-s3://'))) {
    const r2Cfg = getCloudflareR2Config();
    if (r2Cfg) {
      const { bucketName, objectKey, encrypted } = parseR2Uri(storageUri, cleanHash, r2Cfg.bucketName);
      const size = await r2HeadObjectSize(r2Cfg, bucketName, objectKey).catch((err) => {
        console.warn('[Storage] HEAD no R2 falhou; tentando cópia local:', err instanceof Error ? err.message : err);
        return null;
      });
      if (size !== null) {
        const src = r2StoredSource(r2Cfg, bucketName, objectKey, size);
        return encrypted ? makeSealedReader(src, cleanHash, 'r2') : makePlainReader(src, cleanHash, 'r2');
      }
    }
  }

  // 2. Bucket local cifrado
  const encPath = getLocalEncryptedPath(cleanHash);
  if (fs.existsSync(encPath)) {
    return makeSealedReader(localStoredSource(encPath, fs.statSync(encPath).size), cleanHash, 'local');
  }

  // 3. Legado .bin em texto puro
  const legacyPath = getLegacyPlainPath(cleanHash);
  if (fs.existsSync(legacyPath)) {
    return makePlainReader(localStoredSource(legacyPath, fs.statSync(legacyPath).size), cleanHash, 'local');
  }
  return null;
}

export interface BucketPutResult {
  sha256Hash: string;
  storageUri: string;
  backend: 'cloudflare_r2' | 'local_encrypted_bucket';
  deduplicated: boolean;
  sizeBytes: number;
}

export async function putBucketObject(
  buffer: Buffer,
  opts: { folderPath: string; mimeType: string; originalName: string }
): Promise<BucketPutResult> {
  const sha256Hash = crypto.createHash('sha256').update(buffer).digest('hex');

  // 1. Cloudflare R2 (Private S3-compatible bucket with AWS SigV4 + AES-256-GCM + SHA-256 CAS)
  const r2Cfg = await resolveActiveR2Bucket();
  if (r2Cfg) {
    try {
      const objectKey = `bucketdainvicta/objects/${sha256Hash.slice(0, 2)}/${sha256Hash}.enc`;
      const exists = await r2ObjectExists(r2Cfg, r2Cfg.bucketName, objectKey);
      if (!exists) {
        const sealed = encryptBuffer(buffer);
        await r2PutEncryptedObject(r2Cfg, r2Cfg.bucketName, objectKey, sealed, {
          sha256: sha256Hash,
          originalName: sanitizeFileName(opts.originalName),
          originalMime: opts.mimeType,
          logicalFolder: opts.folderPath,
        });
      }
      return {
        sha256Hash,
        storageUri: `r2://${r2Cfg.bucketName}/${objectKey}`,
        backend: 'cloudflare_r2',
        deduplicated: exists,
        sizeBytes: buffer.length,
      };
    } catch (err) {
      r2BucketChecked = {
        checkedAt: Date.now(),
        available: false,
        bucketName: r2Cfg.bucketName,
        lastError: err instanceof Error ? err.message : 'Erro ao gravar objeto no Cloudflare R2.',
      };
    }
  }

  // 2. Local High-Performance Sharded & Encrypted Object Bucket (AES-256-GCM + SHA-256 CAS)
  const targetPath = getLocalEncryptedPath(sha256Hash);
  const alreadyExists = fs.existsSync(targetPath);
  if (!alreadyExists) {
    const sealed = encryptBuffer(buffer);
    fs.writeFileSync(targetPath, sealed);
  }

  return {
    sha256Hash,
    storageUri: `bucket://bucketdainvicta/objects/${sha256Hash.slice(0, 2)}/${sha256Hash}`,
    backend: 'local_encrypted_bucket',
    deduplicated: alreadyExists,
    sizeBytes: buffer.length,
  };
}

/** Calcula SHA-256 e tamanho de um arquivo em disco via stream (memória constante). */
async function hashFileSha256(filePath: string): Promise<{ sha256Hash: string; sizeBytes: number }> {
  const hasher = crypto.createHash('sha256');
  let sizeBytes = 0;
  const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hasher.update(buf);
    sizeBytes += buf.length;
  }
  return { sha256Hash: hasher.digest('hex'), sizeBytes };
}

/** Lê exatamente `length` bytes de um FileHandle a partir de `position`, lidando com leituras parciais. */
async function readExactBytes(fh: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buf, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      throw new Error('Fim inesperado ao ler arquivo temporário para envio.');
    }
    offset += bytesRead;
  }
  return buf;
}

/** Envia um arquivo em disco para o R2 no formato r2-enc-v1:// (bloco a bloco via Multipart quando > 8 MB). */
async function uploadFileChunkEncryptedToR2(
  cfg: CloudflareR2Config,
  filePath: string,
  sha256Hash: string,
  sizeBytes: number
): Promise<{ objectKey: string; deduplicated: boolean }> {
  const objectKey = migrationObjectKey(sha256Hash);
  const expectedCipherSize = r2MigrationCipherSize(sizeBytes);
  const existingSize = await r2HeadObjectSize(cfg, cfg.bucketName, objectKey);
  if (existingSize === expectedCipherSize) {
    return { objectKey, deduplicated: true };
  }

  const partSize = R2_MIGRATION_PART_BYTES;
  const partCount = Math.max(1, Math.ceil(sizeBytes / partSize));
  const fh = await fs.promises.open(filePath, 'r');
  try {
    if (partCount === 1) {
      const plain = await readExactBytes(fh, 0, sizeBytes);
      const sealed = await encryptR2MigrationPartAsync(plain, sha256Hash, 1, R2_MIGRATION_KEY_VERSION, {
        transferInput: true,
      });
      await putChunkEncryptedObject(cfg, objectKey, sealed);
      return { objectKey, deduplicated: false };
    }

    const uploadId = await initiateR2MultipartUpload(cfg, objectKey);
    const parts: Array<{ partNumber: number; etag: string }> = [];
    try {
      for (let partNumber = 1; partNumber <= partCount; partNumber++) {
        const position = (partNumber - 1) * partSize;
        const plainLen = Math.min(partSize, sizeBytes - position);
        const plainChunk = await readExactBytes(fh, position, plainLen);
        const sealedPart = await encryptR2MigrationPartAsync(plainChunk, sha256Hash, partNumber, R2_MIGRATION_KEY_VERSION, {
          transferInput: true,
        });
        const uploaded = await uploadR2MultipartPart(cfg, objectKey, uploadId, partNumber, sealedPart);
        parts.push(uploaded);
      }
      await completeR2MultipartUpload(cfg, objectKey, uploadId, parts);
    } catch (err) {
      await abortR2MultipartUpload(cfg, objectKey, uploadId);
      throw err;
    }
    return { objectKey, deduplicated: false };
  } finally {
    await fh.close();
  }
}

/** Grava um arquivo em disco no bucket local cifrado em streaming (sem carregar o arquivo inteiro na memória). */
async function writeLocalEncryptedFileFromStream(filePath: string, sha256Hash: string): Promise<boolean> {
  const targetPath = getLocalEncryptedPath(sha256Hash);
  if (fs.existsSync(targetPath)) {
    return true;
  }

  const tmpPath = `${targetPath}.tmp.${crypto.randomUUID()}`;
  const key = deriveBucketAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  const outFh = await fs.promises.open(tmpPath, 'w');
  let closed = false;
  try {
    // Cabeçalho de 28 bytes: IV (12) + espaço reservado para authTag (16), preenchido ao final.
    const placeholderHeader = Buffer.alloc(SEALED_HEADER_BYTES);
    iv.copy(placeholderHeader, 0);
    await outFh.write(placeholderHeader, 0, SEALED_HEADER_BYTES, 0);

    let writePos = SEALED_HEADER_BYTES;
    const readStream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    for await (const chunk of readStream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const enc = cipher.update(buf);
      if (enc.length > 0) {
        await outFh.write(enc, 0, enc.length, writePos);
        writePos += enc.length;
      }
    }

    const tail = cipher.final();
    if (tail.length > 0) {
      await outFh.write(tail, 0, tail.length, writePos);
      writePos += tail.length;
    }

    const authTag = cipher.getAuthTag();
    await outFh.write(authTag, 0, 16, 12);
    await outFh.close();
    closed = true;
    await fs.promises.rename(tmpPath, targetPath);
    return false;
  } catch (err) {
    if (!closed) {
      await outFh.close().catch(() => {});
    }
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function hasR2MigrationMasterKey(): boolean {
  const raw = process.env.R2_MIGRATION_MASTER_KEY_V1?.trim();
  if (!raw) return false;
  try {
    const key = Buffer.from(raw, 'base64');
    return key.length === 32 && key.toString('base64').replace(/=+$/, '') === raw.replace(/=+$/, '');
  } catch {
    return false;
  }
}

/**
 * Armazena um arquivo a partir de um caminho em disco sem carregá-lo inteiro na memória.
 * Quando o Cloudflare R2 e a chave mestra estão ativos, sobe em blocos de 8 MB cifrados com
 * AES-256-GCM (formato r2-enc-v1://, usando Multipart Upload para múltiplos blocos), o que
 * mantém uso de memória limitado (~8–16 MB) e autentica pedidos Range por bloco no download.
 * Sem R2 ativo, grava no bucket local cifrado também em streaming.
 */
export async function putBucketObjectFromFile(
  filePath: string,
  _opts: { folderPath: string; mimeType: string; originalName: string }
): Promise<BucketPutResult> {
  return withBucketConcurrencySlot('upload', async () => {
    const { sha256Hash, sizeBytes } = await hashFileSha256(filePath);

    const r2Cfg = await resolveActiveR2Bucket();
    if (r2Cfg && hasR2MigrationMasterKey()) {
      try {
        const { objectKey, deduplicated } = await uploadFileChunkEncryptedToR2(r2Cfg, filePath, sha256Hash, sizeBytes);
        return {
          sha256Hash,
          storageUri: `${R2_CHUNK_ENCRYPTED_SCHEME}${r2Cfg.bucketName}/${objectKey}`,
          backend: 'cloudflare_r2',
          deduplicated,
          sizeBytes,
        };
      } catch (err) {
        r2BucketChecked = {
          checkedAt: Date.now(),
          available: false,
          bucketName: r2Cfg.bucketName,
          lastError: err instanceof Error ? err.message : 'Erro ao gravar objeto cifrado por bloco no Cloudflare R2.',
        };
      }
    }

    const alreadyExists = await writeLocalEncryptedFileFromStream(filePath, sha256Hash);
    return {
      sha256Hash,
      storageUri: `bucket://bucketdainvicta/objects/${sha256Hash.slice(0, 2)}/${sha256Hash}`,
      backend: 'local_encrypted_bucket',
      deduplicated: alreadyExists,
      sizeBytes,
    };
  });
}

export async function getBucketObjectBuffer(
  sha256Hash: string,
  storageUri?: string | null
): Promise<Buffer | null> {
  const cleanHash = sha256Hash.replace(/[^a-f0-9]/gi, '').toLowerCase();
  if (!cleanHash) return null;

  // 0. Objetos da migração criptografados por bloco: só o servidor (com a chave mestra) os abre.
  if (storageUri && storageUri.startsWith(R2_CHUNK_ENCRYPTED_SCHEME)) {
    // Uso interno (ex.: análise por IA) que precisa do arquivo inteiro; leitura por bloco evita
    // manter ao mesmo tempo o objeto criptografado e o texto puro na memória.
    const handle = await openChunkEncryptedObject(cleanHash, storageUri);
    if (!handle) return null;
    const plain = Buffer.allocUnsafe(handle.plainSize);
    const hasher = crypto.createHash('sha256');
    let written = 0;
    if (handle.plainSize === 0) {
      for await (const _ of readChunkEncryptedRange(handle, 0, 0)) { /* autentica a tag do bloco vazio */ }
    } else {
      for await (const { data } of readChunkEncryptedRange(handle, 0, handle.plainSize - 1)) {
        data.copy(plain, written);
        hasher.update(data);
        written += data.length;
      }
    }
    if (hasher.digest('hex') !== cleanHash) {
      throw new Error('Integridade do documento R2 não confirmada (SHA-256 divergente).');
    }
    return plain;
  }

  // 1. Try Cloudflare R2 if storageUri starts with r2:// or r2-s3://
  if (storageUri && (storageUri.startsWith('r2://') || storageUri.startsWith('r2-s3://'))) {
    const r2Cfg = getCloudflareR2Config();
    if (r2Cfg) {
      const { bucketName, objectKey, encrypted } = parseR2Uri(storageUri, cleanHash, r2Cfg.bucketName);
      const raw = await r2GetObjectBuffer(r2Cfg, bucketName, objectKey).catch(() => null);
      if (raw) {
        return encrypted ? decryptBuffer(raw) : raw;
      }
    }
  }

  // 2. Try encrypted sharded local object bucket
  const encPath = getLocalEncryptedPath(cleanHash);
  if (fs.existsSync(encPath)) {
    const sealed = fs.readFileSync(encPath);
    return decryptBuffer(sealed);
  }

  // 3. Fallback to legacy unencrypted .bin if migrated from older version
  const legacyPath = getLegacyPlainPath(cleanHash);
  if (fs.existsSync(legacyPath)) {
    return fs.readFileSync(legacyPath);
  }

  return null;
}

export async function deletePhysicalBucketObjectIfUnreferenced(
  sha256Hash: string,
  storageUri?: string | null
): Promise<void> {
  const cleanHash = sha256Hash.replace(/[^a-f0-9]/gi, '').toLowerCase();
  if (!cleanHash) return;

  if (storageUri && storageUri.startsWith(R2_CHUNK_ENCRYPTED_SCHEME)) {
    const r2Cfg = getCloudflareR2Config();
    const raw = storageUri.slice(R2_CHUNK_ENCRYPTED_SCHEME.length);
    const slash = raw.indexOf('/');
    if (r2Cfg && slash > 0) await r2DeleteObject(r2Cfg, raw.slice(0, slash), raw.slice(slash + 1)).catch(() => {});
    return;
  }

  if (storageUri && (storageUri.startsWith('r2://') || storageUri.startsWith('r2-s3://'))) {
    const r2Cfg = getCloudflareR2Config();
    if (r2Cfg) {
      const { bucketName, objectKey } = parseR2Uri(storageUri, cleanHash, r2Cfg.bucketName);
      await r2DeleteObject(r2Cfg, bucketName, objectKey).catch(() => {});
    }
  }

  const encPath = getLocalEncryptedPath(cleanHash);
  if (fs.existsSync(encPath)) {
    fs.unlinkSync(encPath);
  }
  const legacyPath = getLegacyPlainPath(cleanHash);
  if (fs.existsSync(legacyPath)) {
    fs.unlinkSync(legacyPath);
  }
}

let bucketRuntimeStatsCache: {
  expiresAt: number;
  value: {
    bucketName: string;
    backend: 'cloudflare_r2' | 'local_encrypted_bucket';
    encryption: 'AES-256-GCM';
    deduplication: 'SHA-256 CAS';
    physicalObjectsCount: number;
    physicalBytesUsed: number;
    r2Configured: boolean;
    r2Endpoint: string | null;
    r2CacheDomain: string | null;
    lastError: string | null;
  };
} | null = null;

export async function getBucketRuntimeStats(): Promise<{
  bucketName: string;
  backend: 'cloudflare_r2' | 'local_encrypted_bucket';
  encryption: 'AES-256-GCM';
  deduplication: 'SHA-256 CAS';
  physicalObjectsCount: number;
  physicalBytesUsed: number;
  r2Configured: boolean;
  r2Endpoint: string | null;
  r2CacheDomain: string | null;
  lastError: string | null;
}> {
  const now = Date.now();
  if (bucketRuntimeStatsCache && now < bucketRuntimeStatsCache.expiresAt) {
    return bucketRuntimeStatsCache.value;
  }
  const r2Cfg = getCloudflareR2Config();
  const activeR2 = r2Cfg ? await resolveActiveR2Bucket() : null;

  let physicalObjectsCount = 0;
  let physicalBytesUsed = 0;

  if (fs.existsSync(OBJECT_BUCKET_DIR)) {
    const shards = fs.readdirSync(OBJECT_BUCKET_DIR, { withFileTypes: true });
    for (const s of shards) {
      if (!s.isDirectory()) continue;
      const shardPath = path.join(OBJECT_BUCKET_DIR, s.name);
      for (const file of fs.readdirSync(shardPath, { withFileTypes: true })) {
        if (file.isFile() && file.name.endsWith('.enc')) {
          physicalObjectsCount++;
          physicalBytesUsed += fs.statSync(path.join(shardPath, file.name)).size;
        }
      }
    }
  }

  if (fs.existsSync(VAULT_ROOT)) {
    for (const f of fs.readdirSync(VAULT_ROOT, { withFileTypes: true })) {
      if (f.isFile() && f.name.endsWith('.bin')) {
        physicalObjectsCount++;
        physicalBytesUsed += fs.statSync(path.join(VAULT_ROOT, f.name)).size;
      }
    }
  }

  const backend: 'cloudflare_r2' | 'local_encrypted_bucket' = activeR2
    ? 'cloudflare_r2'
    : 'local_encrypted_bucket';

  const result = {
    bucketName: activeR2 ? activeR2.bucketName : r2Cfg?.bucketName || 'bucketdainvicta',
    backend,
    encryption: 'AES-256-GCM' as const,
    deduplication: 'SHA-256 CAS' as const,
    physicalObjectsCount,
    physicalBytesUsed,
    r2Configured: Boolean(r2Cfg),
    r2Endpoint: r2Cfg?.endpoint || null,
    r2CacheDomain: r2Cfg?.publicCacheDomain || null,
    lastError: activeR2 ? null : r2BucketChecked?.lastError || null,
  };
  bucketRuntimeStatsCache = { expiresAt: Date.now() + 10_000, value: result };
  return result;
}

function unescapeXmlText(val: string): string {
  return String(val || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function escapeXmlText(val: string): string {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function listR2ObjectKeysBatch(
  cfg: CloudflareR2Config,
  continuationToken?: string
): Promise<{ keys: string[]; isTruncated: boolean; nextContinuationToken?: string }> {
  const query: Record<string, string> = {
    'list-type': '2',
    'max-keys': '1000',
  };
  if (continuationToken) {
    query['continuation-token'] = continuationToken;
  }
  const signed = signR2Request({
    method: 'GET',
    endpoint: cfg.endpoint,
    path: `/${cfg.bucketName}`,
    query,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') reqHeaders.set(k, v);
  }
  const res = await fetch(signed.url, {
    method: 'GET',
    headers: reqHeaders,
    signal: AbortSignal.timeout(30000),
  });
  const xml = await res.text();
  if (!res.ok) {
    throw new Error(`Falha ao listar objetos no Cloudflare R2 (HTTP ${res.status}): ${xml.slice(0, 200)}`);
  }
  const keys: string[] = [];
  const keyMatches = xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g);
  for (const m of keyMatches) {
    if (m[1] !== undefined) keys.push(unescapeXmlText(m[1]));
  }
  const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const nextMatch = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
  const nextContinuationToken = nextMatch?.[1] ? unescapeXmlText(nextMatch[1]) : undefined;
  return { keys, isTruncated, nextContinuationToken };
}

async function deleteR2KeysBatch(cfg: CloudflareR2Config, keys: string[]): Promise<number> {
  if (keys.length === 0) return 0;
  const bodyXml =
    '<Delete><Quiet>true</Quiet>' +
    keys.map((k) => `<Object><Key>${escapeXmlText(k)}</Key></Object>`).join('') +
    '</Delete>';
  const bodyBuf = Buffer.from(bodyXml, 'utf8');
  const contentMd5 = crypto.createHash('md5').update(bodyBuf).digest('base64');
  const signed = signR2Request({
    method: 'POST',
    endpoint: cfg.endpoint,
    path: `/${cfg.bucketName}`,
    query: { delete: '' },
    headers: {
      'content-type': 'application/xml',
      'content-md5': contentMd5,
    },
    body: bodyBuf,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') reqHeaders.set(k, v);
  }
  const res = await fetch(signed.url, {
    method: 'POST',
    headers: reqHeaders,
    body: new Uint8Array(bodyBuf),
    signal: AbortSignal.timeout(60000),
  });
  if (res.ok) {
    return keys.length;
  }
  // Fallback: delete individually if batch DeleteObjects is rejected
  let deleted = 0;
  for (const key of keys) {
    await r2DeleteObject(cfg, cfg.bucketName, key);
    deleted++;
  }
  return deleted;
}

async function abortAllR2MultipartUploads(cfg: CloudflareR2Config): Promise<number> {
  let aborted = 0;
  const signed = signR2Request({
    method: 'GET',
    endpoint: cfg.endpoint,
    path: `/${cfg.bucketName}`,
    query: { uploads: '' },
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: 'auto',
  });
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) {
    if (k !== 'host') reqHeaders.set(k, v);
  }
  const res = await fetch(signed.url, {
    method: 'GET',
    headers: reqHeaders,
    signal: AbortSignal.timeout(20000),
  }).catch(() => null);
  if (!res || !res.ok) return 0;
  const xml = await res.text().catch(() => '');
  const uploadMatches = xml.matchAll(/<Upload>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<UploadId>([\s\S]*?)<\/UploadId>[\s\S]*?<\/Upload>/g);
  for (const m of uploadMatches) {
    const key = m[1] ? unescapeXmlText(m[1]) : '';
    const uploadId = m[2] ? unescapeXmlText(m[2]) : '';
    if (key && uploadId) {
      await abortR2MultipartUpload(cfg, key, uploadId);
      aborted++;
    }
  }
  return aborted;
}

export async function purgeAllBucketObjects(): Promise<{
  bucketName: string;
  r2Configured: boolean;
  r2Purged: boolean;
  r2DeletedCount: number;
  r2AbortedUploads: number;
  localDeletedCount: number;
  r2Error: string | null;
}> {
  const r2Cfg = getCloudflareR2Config();
  const bucketName = r2Cfg?.bucketName || 'bucketdainvicta';
  let r2Purged = false;
  let r2DeletedCount = 0;
  let r2AbortedUploads = 0;
  let r2Error: string | null = null;

  if (r2Cfg) {
    try {
      const activeR2 = await resolveActiveR2Bucket(true);
      const targetCfg = activeR2 || r2Cfg;
      let continuationToken: string | undefined = undefined;
      for (let page = 0; page < 500; page++) {
        const listed = await listR2ObjectKeysBatch(targetCfg, continuationToken);
        if (listed.keys.length > 0) {
          r2DeletedCount += await deleteR2KeysBatch(targetCfg, listed.keys);
        }
        if (!listed.isTruncated || !listed.nextContinuationToken) {
          break;
        }
        continuationToken = listed.nextContinuationToken;
      }
      r2AbortedUploads = await abortAllR2MultipartUploads(targetCfg);
      r2Purged = true;
    } catch (err) {
      r2Error = err instanceof Error ? err.message : 'Erro ao limpar objetos do Cloudflare R2.';
    }
  }

  let localDeletedCount = 0;
  if (fs.existsSync(OBJECT_BUCKET_DIR)) {
    const shards = fs.readdirSync(OBJECT_BUCKET_DIR, { withFileTypes: true });
    for (const s of shards) {
      const shardPath = path.join(OBJECT_BUCKET_DIR, s.name);
      if (s.isDirectory()) {
        const inner = fs.readdirSync(shardPath, { withFileTypes: true });
        localDeletedCount += inner.filter((f) => f.isFile()).length;
        fs.rmSync(shardPath, { recursive: true, force: true });
      } else if (s.isFile()) {
        fs.unlinkSync(shardPath);
        localDeletedCount++;
      }
    }
  }
  if (fs.existsSync(VAULT_ROOT)) {
    for (const f of fs.readdirSync(VAULT_ROOT, { withFileTypes: true })) {
      if (f.isFile() && f.name.endsWith('.bin')) {
        fs.unlinkSync(path.join(VAULT_ROOT, f.name));
        localDeletedCount++;
      }
    }
  }

  return {
    bucketName,
    r2Configured: Boolean(r2Cfg),
    r2Purged,
    r2DeletedCount,
    r2AbortedUploads,
    localDeletedCount,
    r2Error,
  };
}

