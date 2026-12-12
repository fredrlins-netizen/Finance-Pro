import type { Request, Response, NextFunction } from 'express';
import { verifyCorporateToken } from './auth.ts';

const ALLOWED_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const BLOCKED_PATH_PATTERNS: RegExp[] = [
  // Path traversal & null bytes (raw or URL-encoded)
  /\0|%00/i,
  /(?:^|[\\/])\.\.(?:[\\/]|$)/,
  /%2e%2e/i,
  /%252e%252e/i,
  /%5c/i,
  // Dotfiles / VCS / Replit / Agent / OS metadata
  /^\/\.(?:env|git|replit|replitignore|dockerignore|agents|local|config|cache|ssh|aws|npmrc|htaccess|htpasswd|DS_Store)/i,
  /\/\.env(?:\.|$)/i,
  /\/\.git(?:\/|$)/i,
  // Sensitive project/server files & local vault
  /^\/(?:vault_storage|server\.ts|package\.json|package-lock\.json|bun\.lock|tsconfig\.json|drizzle\.config|metadata\.json|walkthrough\.md|replit\.md)(?:\/|$)/i,
  // Common automated vulnerability scanners / probes / OS files
  /^\/(?:wp-admin|wp-login\.php|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer|cgi-bin|actuator|server-status|server-info|phpinfo\.php|vendor\/phpunit|boaform|HNAP1|etc\/passwd|proc\/self)(?:\/|$)/i,
  /\.(?:env|bak|old|orig|sql|sqlite|db|pem|key|p12|pfx|crt|ini|log|sh|py|php|asp|aspx|jsp)$/i,
];

interface RateBucket {
  count: number;
  resetAt: number;
}

interface ProbeTracker {
  strikes: number;
  firstAt: number;
  bannedUntil: number;
}

const rateBuckets = new Map<string, RateBucket>();
const probeTrackers = new Map<string, ProbeTracker>();

const PROBE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const PROBE_BAN_THRESHOLD = 10; // 10 malicious probes in 5 min -> temporary ban
const PROBE_BAN_DURATION_MS = 15 * 60 * 1000; // 15 minutes

export const REENCRYPT_CRON_RATE_LIMIT = 30;
export const REENCRYPT_CRON_WINDOW_MS = 60 * 1000;

function isLoopbackIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost';
}

export function extractClientIp(req: { ip?: string; headers?: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }): string {
  const rawForwarded = req.headers?.['x-forwarded-for'];
  if (typeof rawForwarded === 'string' && rawForwarded.trim()) {
    return rawForwarded.split(',')[0].trim();
  }
  if (Array.isArray(rawForwarded) && rawForwarded[0]) {
    return rawForwarded[0].split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function pruneFirewallMaps(now = Date.now()) {
  if (rateBuckets.size > 10_000) {
    for (const [key, bucket] of rateBuckets.entries()) {
      if (now > bucket.resetAt) rateBuckets.delete(key);
    }
  }
  if (probeTrackers.size > 5_000) {
    for (const [ip, tracker] of probeTrackers.entries()) {
      if (tracker.bannedUntil > 0 && now > tracker.bannedUntil) {
        probeTrackers.delete(ip);
      } else if (tracker.bannedUntil === 0 && now - tracker.firstAt > PROBE_WINDOW_MS) {
        probeTrackers.delete(ip);
      }
    }
  }
}

export function isIpTemporarilyBanned(ip: string, now = Date.now()): boolean {
  if (!ip || ip === 'unknown' || isLoopbackIp(ip)) return false;
  const tracker = probeTrackers.get(ip);
  if (!tracker || tracker.bannedUntil === 0) return false;
  if (now > tracker.bannedUntil) {
    probeTrackers.delete(ip);
    return false;
  }
  return true;
}

function recordMaliciousProbe(ip: string, now = Date.now()): boolean {
  if (!ip || ip === 'unknown' || isLoopbackIp(ip)) return false;
  pruneFirewallMaps(now);
  const existing = probeTrackers.get(ip);
  if (!existing || now - existing.firstAt > PROBE_WINDOW_MS) {
    probeTrackers.set(ip, { strikes: 1, firstAt: now, bannedUntil: 0 });
    return false;
  }
  existing.strikes += 1;
  if (existing.strikes >= PROBE_BAN_THRESHOLD) {
    existing.bannedUntil = now + PROBE_BAN_DURATION_MS;
    console.warn(`[SecurityFirewall] IP ${ip} temporariamente bloqueado por ${PROBE_BAN_DURATION_MS / 60000} min (${existing.strikes} tentativas suspeitas).`);
    return true;
  }
  return false;
}

function consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
  pruneFirewallMaps(now);
  const existing = rateBuckets.get(key);
  if (!existing || now > existing.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  existing.count += 1;
  if (existing.count > limit) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function isSensitiveOrMaliciousPath(rawUrl: string, pathname: string): boolean {
  const isProd = process.env.NODE_ENV === 'production';
  // Never block legitimate /api/* routes unless they contain traversal or null bytes
  if (pathname.startsWith('/api/')) {
    return /\0|%00|(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e|%252e%252e/i.test(rawUrl);
  }
  // In production, block direct access to /node_modules/
  if (isProd && /^\/node_modules(?:\/|$)/i.test(pathname)) {
    return true;
  }
  // Allow standard Vite dev/module paths and built assets
  if (
    pathname.startsWith('/assets/') ||
    (!isProd &&
      (pathname.startsWith('/@vite/') ||
        pathname.startsWith('/@react-refresh') ||
        pathname.startsWith('/@fs/') ||
        pathname.startsWith('/@id/') ||
        pathname.startsWith('/src/') ||
        pathname.startsWith('/node_modules/')))
  ) {
    return /\0|%00|(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e/i.test(rawUrl);
  }
  // Allow public PWA/static assets
  if (pathname === '/manifest.webmanifest' || pathname === '/sw.js' || pathname === '/registerSW.js' || pathname === '/favicon.ico') {
    return false;
  }
  return BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(pathname) || pattern.test(rawUrl));
}

export function securityFirewallMiddleware(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  const ip = extractClientIp(req);

  // 1. Reject temporarily banned IPs immediately
  if (isIpTemporarilyBanned(ip, now)) {
    res.setHeader('Retry-After', '900');
    return res.status(403).json({ error: 'Acesso temporariamente bloqueado pelo firewall de segurança.' });
  }

  // 2. HTTP method allowlist (blocks TRACE, TRACK, CONNECT, WebDAV, etc.)
  if (!ALLOWED_HTTP_METHODS.has(req.method.toUpperCase())) {
    recordMaliciousProbe(ip, now);
    res.setHeader('Allow', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    return res.status(405).json({ error: 'Método HTTP não permitido.' });
  }

  // 3. Block path traversal, null bytes, dotfiles, and sensitive machine/config file probes
  const rawUrl = req.originalUrl || req.url || '/';
  const pathname = req.path || '/';
  if (isSensitiveOrMaliciousPath(rawUrl, pathname)) {
    recordMaliciousProbe(ip, now);
    return res.status(403).json({ error: 'Acesso negado pela política de segurança.' });
  }

  // 4. Tiered rate limiting on API & public endpoints (never blocks loopback health checks)
  if (!isLoopbackIp(ip) && pathname.startsWith('/api/')) {
    if (pathname === '/api/auth/forgot-password') {
      const check = consumeRateLimit(`waf:forgot:${ip}`, 10, 15 * 60 * 1000, now);
      if (!check.allowed) {
        res.setHeader('Retry-After', String(check.retryAfterSec));
        return res.status(429).json({ error: 'Muitas solicitações de recuperação de senha. Aguarde alguns minutos.' });
      }
    } else if (pathname === '/api/auth/captcha') {
      const check = consumeRateLimit(`waf:captcha:${ip}`, 40, 60 * 1000, now);
      if (!check.allowed) {
        res.setHeader('Retry-After', String(check.retryAfterSec));
        return res.status(429).json({ error: 'Muitas solicitações de CAPTCHA. Aguarde 1 minuto.' });
      }
    } else if (
      pathname.startsWith('/api/gotalk/webhook') ||
      pathname.startsWith('/api/integrations/gotalk/webhook') ||
      pathname.startsWith('/api/uazapi/webhook') ||
      pathname.startsWith('/api/integrations/uazapi/webhook') ||
      pathname.startsWith('/api/santander/webhooks/')
    ) {
      const check = consumeRateLimit(`waf:webhook:${ip}`, 300, 60 * 1000, now);
      if (!check.allowed) {
        res.setHeader('Retry-After', String(check.retryAfterSec));
        return res.status(429).json({ error: 'Taxa máxima de webhook excedida.' });
      }
    } else if (/^\/api\/migration\/legacy-storage\/reencrypt\/cron\/?$/.test(pathname)) {
      const check = consumeRateLimit(`waf:reencrypt-cron:${ip}`, REENCRYPT_CRON_RATE_LIMIT, REENCRYPT_CRON_WINDOW_MS, now);
      if (!check.allowed) {
        res.setHeader('Retry-After', String(check.retryAfterSec));
        return res.status(429).json({
          error: 'Muitas tentativas no acionamento agendado do reenvio. Aguarde antes de tentar novamente.',
        });
      }
    } else if (/^\/api\/migration(?:\/|$)/.test(pathname)) {
      // Separate bounded budget. Authentication/agent scope is still enforced by the routes.
      const check = consumeRateLimit(`waf:migration:${ip}`, 600, 60 * 1000, now);
      if (!check.allowed) {
        res.setHeader('Retry-After', String(check.retryAfterSec));
        return res.status(429).json({ error: 'Limite temporário da migração. O agente deve aguardar e retomar.' });
      }
    } else if (pathname !== '/api/health') {
      // Sessões corporativas com assinatura HMAC válida são contabilizadas por usuário (600 req/min/usuário)
      // com teto corporativo amplo por IP (6.000 req/min) para evitar falsos 429 em escritórios sob NAT.
      // Requisições anônimas ou com token inválido continuam estritamente limitadas a 600 req/min por IP.
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const corpToken = authHeader.startsWith('Bearer corp.') ? authHeader.slice(7).trim() : '';
      const verifiedCorp = corpToken ? verifyCorporateToken(corpToken) : null;
      if (verifiedCorp) {
        const userCheck = consumeRateLimit(`waf:api:user:${verifiedCorp.userId}`, 600, 60 * 1000, now);
        if (!userCheck.allowed) {
          res.setHeader('Retry-After', String(userCheck.retryAfterSec));
          return res.status(429).json({ error: 'Muitas requisições em sequência. Tente novamente em instantes.' });
        }
        const natCheck = consumeRateLimit(`waf:api:nat:${ip}`, 6000, 60 * 1000, now);
        if (!natCheck.allowed) {
          res.setHeader('Retry-After', String(natCheck.retryAfterSec));
          return res.status(429).json({ error: 'Limite temporário de requisições da rede excedido. Aguarde instantes.' });
        }
      } else {
        const check = consumeRateLimit(`waf:api:${ip}`, 600, 60 * 1000, now);
        if (!check.allowed) {
          res.setHeader('Retry-After', String(check.retryAfterSec));
          return res.status(429).json({ error: 'Muitas requisições em sequência. Tente novamente em instantes.' });
        }
      }
    }
  }

  return next();
}
