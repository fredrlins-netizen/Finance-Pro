import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type express from 'express';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
  '100.100.100.200',
  '::1',
  '0.0.0.0',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    num = (num << 8) | n;
  }
  return num >>> 0;
}

function inCidr4(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  return (
    inCidr4(ipInt, '0.0.0.0', 8) || // "This" network
    inCidr4(ipInt, '10.0.0.0', 8) || // RFC1918
    inCidr4(ipInt, '100.64.0.0', 10) || // CGNAT RFC6598
    inCidr4(ipInt, '127.0.0.0', 8) || // Loopback
    inCidr4(ipInt, '169.254.0.0', 16) || // Link-local & cloud metadata
    inCidr4(ipInt, '172.16.0.0', 12) || // RFC1918
    inCidr4(ipInt, '192.0.0.0', 24) || // IETF protocol assignments
    inCidr4(ipInt, '192.0.2.0', 24) || // TEST-NET-1
    inCidr4(ipInt, '192.168.0.0', 16) || // RFC1918
    inCidr4(ipInt, '198.18.0.0', 15) || // Benchmarking
    inCidr4(ipInt, '198.51.100.0', 24) || // TEST-NET-2
    inCidr4(ipInt, '203.0.113.0', 24) || // TEST-NET-3
    inCidr4(ipInt, '224.0.0.0', 4) || // Multicast
    inCidr4(ipInt, '240.0.0.0', 4) // Reserved / Broadcast
  );
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .toLowerCase();
  if (!ip) return true;

  const ipType = net.isIP(ip);
  if (ipType === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (ipType !== 6) {
    return true;
  }

  // Exact special IPv6 addresses
  if (ip === '::' || ip === '::1') return true;

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice('::ffff:'.length);
    if (net.isIPv4(tail)) {
      return isPrivateOrReservedIpv4(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const mappedV4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIpv4(mappedV4);
      }
    }
    return true;
  }

  // IPv4-compatible IPv6 ::x.x.x.x
  if (ip.startsWith('::') && net.isIPv4(ip.slice(2))) {
    return isPrivateOrReservedIpv4(ip.slice(2));
  }

  // Unique local fc00::/7 (fc.. or fd..)
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  // Link-local fe80::/10 (fe8., fe9., fea., feb.)
  if (/^fe[89ab]/.test(ip)) return true;
  // Multicast ff00::/8
  if (ip.startsWith('ff')) return true;
  // Documentation prefix 2001:db8::/32
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return true;

  return false;
}

export interface AssertExternalUrlOptions {
  allowHttp?: boolean;
  allowPrivate?: boolean;
}

export async function assertSafeExternalUrl(
  rawUrl: string,
  options?: AssertExternalUrlOptions
): Promise<URL> {
  const allowHttp = options?.allowHttp !== false;
  const allowPrivate = Boolean(options?.allowPrivate);

  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('URL externa vazia.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL externa malformada.');
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && !(allowHttp && proto === 'http:')) {
    throw new Error('Protocolo de URL não permitido.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credenciais embutidas na URL não são permitidas.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new Error('Host da URL ausente.');
  }
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost')
  ) {
    throw new Error('Host interno ou reservado não permitido.');
  }

  // Reject decimal / hex / octal non-standard IPv4 notation (e.g., http://2130706433 or http://0177.0.0.1)
  if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
    throw new Error('Formato numérico de endereço IP não permitido.');
  }

  if (net.isIP(hostname) !== 0) {
    if (!allowPrivate && isPrivateOrReservedIp(hostname)) {
      throw new Error('Endereço IP privado ou reservado não permitido.');
    }
    return parsed;
  }

  let resolved: Array<{ address: string; family: number }> = [];
  try {
    resolved = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error('Não foi possível resolver o host externo com segurança.');
  }

  if (!resolved || resolved.length === 0) {
    throw new Error('Host externo sem resolução DNS válida.');
  }

  if (!allowPrivate) {
    for (const entry of resolved) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error('O destino resolve para um endereço IP privado ou reservado.');
      }
    }
  }

  return parsed;
}

export async function safeExternalFetch(
  rawUrl: string,
  init: RequestInit = {},
  options?: AssertExternalUrlOptions & { maxRedirects?: number }
): Promise<Response> {
  const maxRedirects = options?.maxRedirects ?? 3;
  let currentUrl = (await assertSafeExternalUrl(rawUrl, options)).toString();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetch(currentUrl, {
      ...init,
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || hop === maxRedirects) {
        throw new Error('Redirecionamento externo bloqueado ou excedido.');
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = (await assertSafeExternalUrl(nextUrl, options)).toString();
      continue;
    }

    return response;
  }

  throw new Error('Falha ao concluir requisição externa com segurança.');
}

const STRICT_HOST_HEADER_REGEX = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/;

export function resolveTrustedPublicOrigin(req?: express.Request): string {
  const envPublic = process.env.APP_PUBLIC_URL?.trim() || process.env.APP_URL?.trim() || '';
  if (envPublic && !envPublic.includes('MY_APP_URL')) {
    try {
      const u = new URL(envPublic);
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        return u.origin;
      }
    } catch {
      // fall through
    }
  }

  const rawHost = String(req?.headers.host || 'localhost:3000').split(',')[0].trim();
  const safeHost = STRICT_HOST_HEADER_REGEX.test(rawHost) ? rawHost : 'localhost:3000';
  const hostWithoutPort = safeHost.split(':')[0].toLowerCase();
  const isLoopback = hostWithoutPort === 'localhost' || hostWithoutPort === '127.0.0.1';
  const rawProto = String(req?.headers['x-forwarded-proto'] || req?.protocol || (isLoopback ? 'http' : 'https'))
    .split(',')[0]
    .trim()
    .toLowerCase();
  const safeProto = rawProto === 'http' && isLoopback ? 'http' : 'https';
  return `${safeProto}://${safeHost}`;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}
