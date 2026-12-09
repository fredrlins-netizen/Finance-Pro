import crypto from 'node:crypto';
import { toGotalkPhone } from './gotalk.ts';

/**
 * UaZapiGO V2 Official API Client (https://docs.uazapi.com/)
 * - Instance Auth header: `token: <INSTANCE_TOKEN>`
 * - Admin Auth header:    `admintoken: <ADMIN_TOKEN>`
 * - Official V2 Endpoints supported:
 *   - GET  /instance/status
 *   - POST /instance/connect       (QR Code / Pair Code)
 *   - POST /instance/disconnect
 *   - POST /instance/restart
 *   - POST /instance/init          (fallback /instance/create via admintoken)
 *   - GET  /instance/all           (discovery via admintoken)
 *   - POST /send/text              { number, text }
 *   - POST /send/media             { number, type, file, text?, docName?, mimetype? }
 *   - POST /send/menu              { number, type, text, choices, footerText? } (c/ fallback /send/text)
 *   - POST /chat/find
 *   - POST /message/find
 *   - POST /chat/check
 *   - POST /message/presence
 *   - GET|POST /webhook
 *   - POST /calls/offer
 *   - POST /calls/terminate
 */

export const DEFAULT_UAZAPI_SERVER_URL = (process.env.UAZAPI_SERVER_URL || 'https://centralhub.uazapi.com').replace(/\/$/, '');

let _lastWebhookAt: string | null = null;
let _lastError: string | null = null;
let _lastCheckAt: string | null = null;
let _lastWatchdogCycleAt: string | null = null;
let _watchdogRunning = false;
let _watchdogRecoveries = 0;
let _fallbackSyncMessages = 0;

interface UazapiGlobalOverride {
  serverUrl: string | null;
  adminToken: string | null;
  webhookSecret: string | null;
}

let _uazapiGlobalOverride: UazapiGlobalOverride = {
  serverUrl: null,
  adminToken: null,
  webhookSecret: null,
};

export function setUazapiGlobalOverride(cfg: Partial<UazapiGlobalOverride> | null): void {
  _uazapiGlobalOverride = {
    serverUrl: cfg?.serverUrl?.trim() ? cfg.serverUrl.trim().replace(/\/$/, '') : null,
    adminToken: cfg?.adminToken?.trim() || null,
    webhookSecret: cfg?.webhookSecret?.trim() || null,
  };
}

export function getDefaultUazapiServerUrl(): string {
  return (_uazapiGlobalOverride.serverUrl || process.env.UAZAPI_SERVER_URL || 'https://centralhub.uazapi.com').replace(/\/$/, '');
}

export function getUazapiAdminToken(): string | null {
  return _uazapiGlobalOverride.adminToken || process.env.UAZAPI_ADMIN_TOKEN?.trim() || null;
}

export function getUazapiWebhookSecret(): string | null {
  return _uazapiGlobalOverride.webhookSecret || process.env.UAZAPI_WEBHOOK_SECRET?.trim() || null;
}

export function markUazapiWebhookReceived(): void {
  _lastWebhookAt = new Date().toISOString();
}

export function setUazapiLastError(err: string | null): void {
  _lastError = err;
}

export function markUazapiChecked(): void {
  _lastCheckAt = new Date().toISOString();
}

export function setUazapiWatchdogRunning(running: boolean): void {
  _watchdogRunning = running;
}

export function recordUazapiWatchdogCycle(stats?: { recoveries?: number; fallbackMessages?: number }): void {
  _lastWatchdogCycleAt = new Date().toISOString();
  if (stats?.recoveries && stats.recoveries > 0) {
    _watchdogRecoveries += stats.recoveries;
  }
  if (stats?.fallbackMessages && stats.fallbackMessages > 0) {
    _fallbackSyncMessages += stats.fallbackMessages;
  }
}

export function getLastUazapiWebhookMs(): number | null {
  if (!_lastWebhookAt) return null;
  const ms = Date.parse(_lastWebhookAt);
  return Number.isFinite(ms) ? ms : null;
}

export function getUazapiGlobalRuntimeState() {
  const hasDbGlobal = Boolean(_uazapiGlobalOverride.serverUrl || _uazapiGlobalOverride.adminToken || _uazapiGlobalOverride.webhookSecret);
  const hasEnvGlobal = Boolean(process.env.UAZAPI_TOKEN?.trim() || process.env.UAZAPI_ADMIN_TOKEN?.trim());
  return {
    envConfigured: hasEnvGlobal || Boolean(_uazapiGlobalOverride.adminToken),
    adminTokenConfigured: Boolean(getUazapiAdminToken()),
    source: (hasDbGlobal ? 'database' : hasEnvGlobal ? 'env' : 'none') as 'database' | 'env' | 'none',
    defaultServerUrl: getDefaultUazapiServerUrl(),
    encryptionKeyDedicated: Boolean(process.env.ENCRYPTION_KEY?.trim()),
    webhookSecretConfigured: Boolean(getUazapiWebhookSecret()),
    lastWebhookAt: _lastWebhookAt,
    lastCheckAt: _lastCheckAt,
    lastError: _lastError,
    lastWatchdogCycleAt: _lastWatchdogCycleAt,
    watchdogActive: _watchdogRunning,
    watchdogRecoveries: _watchdogRecoveries,
    fallbackSyncMessages: _fallbackSyncMessages,
    supportedCapabilities: [
      'instance_status',
      'instance_connect_qr_paircode',
      'instance_disconnect_restart',
      'instance_create_admintoken',
      'instance_discover_all',
      'send_text',
      'send_media',
      'send_menu_with_text_fallback',
      'chat_check_numbers',
      'message_presence',
      'chat_and_message_find',
      'webhook_v2_auto_heal',
      'watchdog_keepalive_and_fallback_sync',
      'calls_offer_and_terminate',
    ],
  };
}

// ---------------------------------------------------------------------------
// AES-256-GCM Encryption for per-unit tokens in Cloud SQL
// ---------------------------------------------------------------------------
function deriveAesKey(): Buffer {
  const secret =
    process.env.ENCRYPTION_KEY?.trim() ||
    process.env.SQL_PASSWORD?.trim() ||
    'financepro-uazapi-local-key';
  return crypto.createHash('sha256').update(secret).digest();
}

export function encryptUazapiToken(plaintext: string): string {
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv.toString('hex'), authTag.toString('hex'), encrypted.toString('hex')].join(':');
}

export function decryptUazapiToken(stored: string | null | undefined): string | null {
  if (!stored) return null;
  try {
    const [ivHex, authTagHex, dataHex] = stored.split(':');
    if (!ivHex || !authTagHex || !dataHex) return null;
    const key = deriveAesKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Types & Helpers
// ---------------------------------------------------------------------------
export interface UazapiCredentials {
  unitId?: number;
  instanceId?: string | null;
  label?: string;
  serverUrl: string;
  token: string;
}

export interface UazapiSendResult {
  dispatched: boolean;
  provider: string;
  externalMessageId?: string | null;
  instanceIdUsed?: string | null;
  detail?: string;
}

export function isUazapiFailoverEligible(res: UazapiSendResult): boolean {
  if (res.dispatched) return false;
  // Network/auth/server/disconnected errors qualify for automatic failover to another active UaZapi instance
  return (
    res.provider === 'uazapi_network_error' ||
    res.provider === 'uazapi_api_error' ||
    res.provider === 'uazapi_local_queue'
  );
}

export function getEnvUazapiCredentials(): UazapiCredentials | null {
  const token = process.env.UAZAPI_TOKEN?.trim();
  if (!token) return null;
  return {
    instanceId: process.env.UAZAPI_INSTANCE_ID?.trim() || 'default-env',
    label: 'Instância Padrão (Secrets)',
    serverUrl: getDefaultUazapiServerUrl(),
    token,
  };
}

export async function uazapiFetch(
  creds: Pick<UazapiCredentials, 'serverUrl' | 'token'>,
  path: string,
  options: RequestInit & { allowReadRetry?: boolean } = {}
): Promise<Response> {
  const baseUrl = (creds.serverUrl || getDefaultUazapiServerUrl()).replace(/\/$/, '');
  const url = `${baseUrl}${path}`;
  const method = String(options.method || 'GET').toUpperCase();
  const shouldRetry = method === 'GET' || options.allowReadRetry === true;
  const maxAttempts = shouldRetry ? 2 : 1;

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          token: creds.token,
          ...(options.headers as Record<string, string> | undefined),
        },
        signal: options.signal ?? AbortSignal.timeout(20000),
      });
      if (shouldRetry && attempt < maxAttempts && [502, 503, 504].includes(resp.status)) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Erro de comunicação UaZapi');
}

function pickStringId(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

function extractJidPhone(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const clean = raw.split(':')[0].split('@')[0].replace(/\D/g, '');
    return clean || null;
  }
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    if (typeof o.user === 'string') {
      const clean = o.user.split(':')[0].replace(/\D/g, '');
      return clean || null;
    }
  }
  return null;
}

export interface UazapiInstanceStatusParsed {
  ok: boolean;
  httpStatus: number;
  connected: boolean;
  loggedIn: boolean;
  instanceId: string | null;
  instanceName: string | null;
  profileName: string | null;
  connectedPhone: string | null;
  qrCode: string | null;
  pairCode: string | null;
  rawStatusText: string | null;
  error?: string;
}

export function parseUazapiStatusPayload(data: Record<string, unknown>, httpStatus = 200): UazapiInstanceStatusParsed {
  const inst = (data.instance && typeof data.instance === 'object' ? data.instance : {}) as Record<string, unknown>;
  const st = (data.status && typeof data.status === 'object' ? data.status : {}) as Record<string, unknown>;

  const openStates = ['open', 'connected', 'online'];
  const instStatus = String(inst.status || inst.state || data.state || (typeof data.status === 'string' ? data.status : '')).toLowerCase();
  const connected =
    data.connected === true ||
    st.connected === true ||
    st.loggedIn === true ||
    inst.connected === true ||
    openStates.includes(instStatus);

  const loggedIn = st.loggedIn === true || data.loggedIn === true || connected;
  const connectedPhone =
    extractJidPhone(st.jid) ||
    extractJidPhone(data.jid) ||
    extractJidPhone(inst.owner) ||
    extractJidPhone(inst.phoneNumber) ||
    extractJidPhone(inst.phone) ||
    extractJidPhone(data.phone) ||
    null;

  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    httpStatus,
    connected,
    loggedIn,
    instanceId: pickStringId(inst.id, data.instanceId, inst.name, data.instanceName),
    instanceName: pickStringId(inst.name, data.instanceName),
    profileName: pickStringId(inst.profileName, data.profileName),
    connectedPhone,
    qrCode: pickStringId(inst.qrcode, data.qrcode, data.qrBase64, data.code),
    pairCode: pickStringId(inst.paircode, data.paircode, data.pairingCode),
    rawStatusText: instStatus || null,
  };
}

export async function getUazapiInstanceStatus(creds: UazapiCredentials): Promise<UazapiInstanceStatusParsed> {
  try {
    const resp = await uazapiFetch(creds, '/instance/status', { method: 'GET' });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    markUazapiChecked();
    if (!resp.ok) {
      const errMsg = String(data.message || data.error || `HTTP ${resp.status}`);
      setUazapiLastError(errMsg);
      return {
        ok: false,
        httpStatus: resp.status,
        connected: false,
        loggedIn: false,
        instanceId: creds.instanceId || null,
        instanceName: null,
        profileName: null,
        connectedPhone: null,
        qrCode: null,
        pairCode: null,
        rawStatusText: null,
        error: resp.status === 401 ? 'Token UaZapi inválido ou expirado (HTTP 401).' : errMsg,
      };
    }
    setUazapiLastError(null);
    return parseUazapiStatusPayload(data, resp.status);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erro de conexão com servidor UaZapi';
    setUazapiLastError(msg);
    return {
      ok: false,
      httpStatus: 0,
      connected: false,
      loggedIn: false,
      instanceId: creds.instanceId || null,
      instanceName: null,
      profileName: null,
      connectedPhone: null,
      qrCode: null,
      pairCode: null,
      rawStatusText: null,
      error: msg,
    };
  }
}

export async function connectUazapiInstance(
  creds: UazapiCredentials,
  phone?: string
): Promise<UazapiInstanceStatusParsed> {
  const body: Record<string, unknown> = {};
  if (phone) body.phone = toGotalkPhone(phone);

  const resp = await uazapiFetch(creds, '/instance/connect', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;

  if (resp.status === 404 || resp.status === 409) {
    // Some UaZapi versions return 404/409 on /instance/connect when already connected
    const statusCheck = await getUazapiInstanceStatus(creds);
    if (statusCheck.connected) return statusCheck;
  }

  if (!resp.ok) {
    const errMsg = String(data.message || data.error || `HTTP ${resp.status}`);
    return {
      ...parseUazapiStatusPayload(data, resp.status),
      ok: false,
      error: errMsg,
    };
  }

  return parseUazapiStatusPayload(data, resp.status);
}

export async function disconnectUazapiInstance(creds: UazapiCredentials): Promise<{ ok: boolean; error?: string }> {
  const resp = await uazapiFetch(creds, '/instance/disconnect', { method: 'POST' });
  if (!resp.ok) {
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: false, error: String(data.message || data.error || `HTTP ${resp.status}`) };
  }
  return { ok: true };
}

export async function restartUazapiInstance(creds: UazapiCredentials): Promise<{ ok: boolean; detail?: string }> {
  try {
    const resp = await uazapiFetch(creds, '/instance/restart', { method: 'POST' });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      return { ok: false, detail: String(data.message || data.error || `HTTP ${resp.status}`) };
    }
    return { ok: true, detail: 'Instância UaZapi reiniciada com sucesso.' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'Erro ao reiniciar instância UaZapi' };
  }
}

export async function createUazapiInstance(params: {
  serverUrl?: string;
  adminToken: string;
  name: string;
  systemName?: string;
}): Promise<{
  ok: boolean;
  httpStatus: number;
  instance?: UazapiAdminDiscoveredInstance;
  error?: string;
}> {
  const baseUrl = (params.serverUrl || getDefaultUazapiServerUrl()).replace(/\/$/, '');
  const cleanName = params.name.trim();
  if (!cleanName) {
    return { ok: false, httpStatus: 400, error: 'Informe o nome da nova instância UaZapi.' };
  }
  const payload = {
    name: cleanName,
    systemName: params.systemName || 'financepro',
  };

  for (const endpoint of ['/instance/init', '/instance/create']) {
    try {
      const resp = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          admintoken: params.adminToken.trim(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      if (resp.status === 404 || resp.status === 405) continue;
      const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (!resp.ok) {
        return {
          ok: false,
          httpStatus: resp.status,
          error: String(data.message || data.error || `HTTP ${resp.status}`),
        };
      }
      const instObj = (data.instance && typeof data.instance === 'object' ? data.instance : data) as Record<string, unknown>;
      const id = pickStringId(instObj.id, data.id, instObj.name, cleanName) || cleanName;
      const token = pickStringId(data.token, instObj.token);
      if (!token) {
        return {
          ok: false,
          httpStatus: resp.status,
          error: 'Instância criada no servidor UaZapi, mas o token não foi retornado na resposta.',
        };
      }
      return {
        ok: true,
        httpStatus: resp.status,
        instance: {
          id,
          name: pickStringId(instObj.name, cleanName) || id,
          token,
          status: String(instObj.status || 'disconnected').toLowerCase(),
          connected: false,
          profileName: pickStringId(instObj.profileName),
          ownerPhone: null,
        },
      };
    } catch (err) {
      return {
        ok: false,
        httpStatus: 0,
        error: err instanceof Error ? err.message : 'Erro ao criar instância no servidor UaZapi',
      };
    }
  }
  return {
    ok: false,
    httpStatus: 404,
    error: 'Servidor UaZapi não disponibilizou /instance/init ou /instance/create.',
  };
}

export async function sendUazapiText(
  creds: UazapiCredentials | null,
  phone: string,
  text: string
): Promise<UazapiSendResult> {
  if (!creds?.token) {
    return {
      dispatched: false,
      provider: 'uazapi_local_queue',
      instanceIdUsed: creds?.instanceId || null,
      detail: 'UAZAPI_TOKEN não configurado — mensagem salva na fila local.',
    };
  }
  const number = toGotalkPhone(phone);
  try {
    const resp = await uazapiFetch(creds, '/send/text', {
      method: 'POST',
      body: JSON.stringify({ number, text }),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const errMsg = String(data.message || data.error || `UaZapi HTTP ${resp.status}`);
      setUazapiLastError(errMsg);
      return {
        dispatched: false,
        provider: 'uazapi_api_error',
        instanceIdUsed: creds.instanceId || null,
        detail: errMsg,
      };
    }
    const keyObj = (data.key && typeof data.key === 'object' ? data.key : null) as Record<string, unknown> | null;
    const idObj = (data.id && typeof data.id === 'object' ? data.id : null) as Record<string, unknown> | null;
    const externalMessageId = pickStringId(keyObj?.id, idObj?.id, data.messageid, data.id);
    setUazapiLastError(null);
    return {
      dispatched: true,
      provider: 'uazapi_v2',
      externalMessageId,
      instanceIdUsed: creds.instanceId || null,
      detail: 'Enviado via UaZapi V2 (/send/text).',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erro de rede UaZapi';
    setUazapiLastError(msg);
    return {
      dispatched: false,
      provider: 'uazapi_network_error',
      instanceIdUsed: creds.instanceId || null,
      detail: msg,
    };
  }
}

export async function sendUazapiMedia(
  creds: UazapiCredentials | null,
  params: {
    phone: string;
    type: 'image' | 'video' | 'document' | 'audio' | 'ptt' | 'sticker';
    file: string; // URL or base64 data URI
    caption?: string;
    fileName?: string;
    mimeType?: string;
  }
): Promise<UazapiSendResult> {
  if (!creds?.token) {
    return {
      dispatched: false,
      provider: 'uazapi_local_queue',
      instanceIdUsed: creds?.instanceId || null,
      detail: 'UAZAPI_TOKEN não configurado — mídia salva localmente.',
    };
  }
  const number = toGotalkPhone(params.phone);
  const body: Record<string, unknown> = {
    number,
    type: params.type,
    file: params.file,
  };
  if (params.caption) body.text = params.caption;
  if (params.fileName) body.docName = params.fileName;
  if (params.mimeType) body.mimetype = params.mimeType;

  try {
    const resp = await uazapiFetch(creds, '/send/media', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const errMsg = String(data.message || data.error || `UaZapi Media HTTP ${resp.status}`);
      return {
        dispatched: false,
        provider: 'uazapi_api_error',
        instanceIdUsed: creds.instanceId || null,
        detail: errMsg,
      };
    }
    const keyObj = (data.key && typeof data.key === 'object' ? data.key : null) as Record<string, unknown> | null;
    const idObj = (data.id && typeof data.id === 'object' ? data.id : null) as Record<string, unknown> | null;
    const externalMessageId = pickStringId(keyObj?.id, idObj?.id, data.messageid, data.id);
    return {
      dispatched: true,
      provider: 'uazapi_v2_media',
      externalMessageId,
      instanceIdUsed: creds.instanceId || null,
      detail: 'Mídia enviada via UaZapi V2 (/send/media).',
    };
  } catch (err) {
    return {
      dispatched: false,
      provider: 'uazapi_network_error',
      instanceIdUsed: creds.instanceId || null,
      detail: err instanceof Error ? err.message : 'Erro ao enviar mídia via UaZapi',
    };
  }
}

export async function sendUazapiMenu(
  creds: UazapiCredentials | null,
  params: {
    phone: string;
    type?: 'button' | 'list' | 'poll';
    text: string;
    choices: string[];
    footerText?: string;
    listButton?: string;
  }
): Promise<UazapiSendResult> {
  if (!creds?.token) {
    return {
      dispatched: false,
      provider: 'uazapi_local_queue',
      instanceIdUsed: creds?.instanceId || null,
      detail: 'UAZAPI_TOKEN não configurado.',
    };
  }
  const number = toGotalkPhone(params.phone);
  try {
    const resp = await uazapiFetch(creds, '/send/menu', {
      method: 'POST',
      body: JSON.stringify({
        number,
        type: params.type || 'button',
        text: params.text,
        choices: params.choices,
        ...(params.footerText ? { footerText: params.footerText } : {}),
        ...(params.listButton ? { listButton: params.listButton } : {}),
      }),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (resp.ok) {
      const keyObj = (data.key && typeof data.key === 'object' ? data.key : null) as Record<string, unknown> | null;
      const idObj = (data.id && typeof data.id === 'object' ? data.id : null) as Record<string, unknown> | null;
      return {
        dispatched: true,
        provider: 'uazapi_v2_menu',
        externalMessageId: pickStringId(keyObj?.id, idObj?.id, data.messageid, data.id),
        instanceIdUsed: creds.instanceId || null,
        detail: 'Menu interativo enviado via UaZapi V2 (/send/menu).',
      };
    }
    // Clean fallback to plain text when instance blocks interactive buttons
    const fallbackText = [
      params.text,
      '',
      ...params.choices.map((c, idx) => `${idx + 1}. ${c.split('|')[0]}`),
      ...(params.footerText ? ['', params.footerText] : []),
    ].join('\n');
    return await sendUazapiText(creds, params.phone, fallbackText);
  } catch {
    return await sendUazapiText(creds, params.phone, params.text);
  }
}

export async function checkUazapiWhatsappNumbers(
  creds: UazapiCredentials,
  phones: string[]
): Promise<{
  ok: boolean;
  results: Array<{ query: string; isInWhatsapp: boolean; jid: string | null; verifiedName: string | null }>;
  error?: string;
}> {
  const cleanNumbers = Array.from(
    new Set(
      phones
        .map((p) => toGotalkPhone(p))
        .filter((n) => n && n.length >= 10)
    )
  ).slice(0, 50);
  if (cleanNumbers.length === 0) {
    return { ok: true, results: [] };
  }
  try {
    const resp = await uazapiFetch(creds, '/chat/check', {
      method: 'POST',
      allowReadRetry: true,
      body: JSON.stringify({ numbers: cleanNumbers }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      const msg =
        data && typeof data === 'object'
          ? String((data as Record<string, unknown>).message || (data as Record<string, unknown>).error || `HTTP ${resp.status}`)
          : `HTTP ${resp.status}`;
      return { ok: false, results: [], error: msg };
    }
    const list = Array.isArray(data)
      ? data
      : data && typeof data === 'object'
      ? ((data as Record<string, unknown>).results || (data as Record<string, unknown>).data || [])
      : [];
    const results = (Array.isArray(list) ? list : []).map((item) => {
      const o = (item || {}) as Record<string, unknown>;
      return {
        query: String(o.query || o.number || o.phone || ''),
        isInWhatsapp: Boolean(o.isInWhatsapp ?? o.exists ?? o.isBusiness ?? false),
        jid: pickStringId(o.jid, o.wa_chatid),
        verifiedName: pickStringId(o.verifiedName, o.name, o.pushName),
      };
    });
    return { ok: true, results };
  } catch (err) {
    return {
      ok: false,
      results: [],
      error: err instanceof Error ? err.message : 'Erro ao validar números no UaZapi (/chat/check)',
    };
  }
}

export async function sendUazapiPresence(
  creds: UazapiCredentials,
  phone: string,
  presence: 'composing' | 'recording' | 'paused',
  delayMs = 1500
): Promise<{ ok: boolean }> {
  const number = toGotalkPhone(phone);
  if (!number) return { ok: false };
  try {
    const resp = await uazapiFetch(creds, '/message/presence', {
      method: 'POST',
      body: JSON.stringify({ number, presence, delay: delayMs }),
    });
    return { ok: resp.ok };
  } catch {
    return { ok: false };
  }
}

export async function findUazapiChats(
  creds: UazapiCredentials,
  limit = 20,
  offset = 0
): Promise<
  Array<{
    chatId: string;
    name: string;
    phone: string;
    unreadCount: number;
    lastMessagePreview: string;
    lastMessageTimestampMs: number | null;
  }>
> {
  const resp = await uazapiFetch(creds, '/chat/find', {
    method: 'POST',
    allowReadRetry: true,
    body: JSON.stringify({ limit, offset, compact: true, sort: '-wa_lastMsgTimestamp' }),
  });
  if (!resp.ok) return [];
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  const list = (Array.isArray(data) ? data : data.chats || data.data || []) as Array<Record<string, unknown>>;
  return list
    .map((c) => {
      const chatId = String(c.wa_chatid || c.chatid || c.jid || c.id || '').trim();
      if (!chatId || chatId.endsWith('@g.us') || c.wa_isGroup === true) return null;
      const phone = chatId.split('@')[0].replace(/\D/g, '');
      if (!phone) return null;
      const rawTs = Number(c.wa_lastMsgTimestamp || c.lastMsgTimestamp || c.updatedAt || 0);
      const lastMessageTimestampMs = rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : null;
      return {
        chatId,
        name: String(c.wa_contactName || c.wa_name || c.name || c.pushName || phone).trim(),
        phone,
        unreadCount: Number(c.wa_unreadCount || c.unreadCount || 0),
        lastMessagePreview: String(c.wa_lastMessageText || c.lastMessageText || c.lastText || '').slice(0, 70),
        lastMessageTimestampMs,
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));
}

export async function findUazapiMessages(
  creds: UazapiCredentials,
  chatid: string,
  limit = 30
): Promise<
  Array<{
    id: string;
    fromMe: boolean;
    type: string;
    body: string;
    timestampMs: number;
    senderName?: string;
    operatorName?: string;
  }>
> {
  const resp = await uazapiFetch(creds, '/message/find', {
    method: 'POST',
    allowReadRetry: true,
    body: JSON.stringify({ chatid, limit, offset: 0 }),
  });
  if (!resp.ok) return [];
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  const list = (Array.isArray(data) ? data : data.messages || data.data || []) as Array<Record<string, unknown>>;
  return list
    .map((m) => {
      const id = pickStringId(m.messageid, m.id, (m.key as Record<string, unknown> | undefined)?.id);
      if (!id) return null;
      const mt = String(m.messageType || m.type || '').toLowerCase();
      const type = mt.includes('audio') || mt.includes('ptt')
        ? 'audio'
        : mt.includes('image')
        ? 'image'
        : mt.includes('document')
        ? 'document'
        : 'text';
      const ts = Number(m.messageTimestamp || m.timestamp || 0);
      const timestampMs = ts > 0 && ts < 1e12 ? ts * 1000 : ts || Date.now();
      const userObj = m.user && typeof m.user === 'object' ? (m.user as Record<string, unknown>) : undefined;
      const agentObj = m.agent && typeof m.agent === 'object' ? (m.agent as Record<string, unknown>) : undefined;
      const fromMe = m.fromMe === true || (m.key as Record<string, unknown> | undefined)?.fromMe === true;
      const explicitOperator = pickStringId(
        m.operatorName,
        m.agentName,
        m.attendantName,
        m.userName,
        userObj?.name,
        agentObj?.name,
        m.author,
        fromMe ? m.senderName : undefined,
        fromMe ? m.pushName : undefined
      );
      const senderCandidate = pickStringId(
        m.senderName,
        m.pushName,
        m.notifyName,
        m.fromName,
        m.contactName
      );
      return {
        id,
        fromMe,
        type,
        body: String(m.text || m.body || m.caption || m.content || (type !== 'text' ? `[${type.toUpperCase()}]` : '')).trim(),
        timestampMs,
        senderName: senderCandidate || undefined,
        operatorName: explicitOperator || undefined,
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));
}

export async function registerUazapiWebhook(
  creds: UazapiCredentials,
  webhookUrl: string
): Promise<{ ok: boolean; status: number; detail?: string }> {
  const resp = await uazapiFetch(creds, '/webhook', {
    method: 'POST',
    body: JSON.stringify({
      enabled: true,
      url: webhookUrl,
      events: ['messages', 'messages_update', 'connection', 'call'],
      excludeMessages: ['wasSentByApi'],
      addUrlEvents: false,
      addUrlTypesMessages: false,
    }),
  });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      detail: String(data.message || data.error || `HTTP ${resp.status}`),
    };
  }
  return { ok: true, status: resp.status };
}

export async function getUazapiWebhookConfig(creds: UazapiCredentials): Promise<{ ok: boolean; webhooks: unknown }> {
  const resp = await uazapiFetch(creds, '/webhook', { method: 'GET' });
  const data = await resp.json().catch(() => null);
  return { ok: resp.ok, webhooks: data };
}

export interface UazapiAdminDiscoveredInstance {
  id: string;
  name: string;
  token: string;
  status: string;
  connected: boolean;
  profileName: string | null;
  ownerPhone: string | null;
}

export async function fetchUazapiInstancesWithAdminToken(
  serverUrl: string,
  adminToken: string
): Promise<{ ok: boolean; httpStatus: number; instances: UazapiAdminDiscoveredInstance[]; error?: string }> {
  const baseUrl = (serverUrl || getDefaultUazapiServerUrl()).replace(/\/$/, '');
  try {
    const resp = await fetch(`${baseUrl}/instance/all`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        admintoken: adminToken.trim(),
      },
      signal: AbortSignal.timeout(20000),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !Array.isArray(data)) {
      const msg =
        data && typeof data === 'object'
          ? String((data as Record<string, unknown>).message || (data as Record<string, unknown>).error || `HTTP ${resp.status}`)
          : `HTTP ${resp.status}`;
      return { ok: false, httpStatus: resp.status, instances: [], error: msg };
    }
    const instances: UazapiAdminDiscoveredInstance[] = data
      .map((item) => {
        const o = (item || {}) as Record<string, unknown>;
        const id = pickStringId(o.id, o.name);
        const token = pickStringId(o.token);
        if (!id || !token) return null;
        const st = String(o.status || '').toLowerCase();
        return {
          id,
          name: pickStringId(o.name) || id,
          token,
          status: st || 'unknown',
          connected: st === 'connected' || st === 'open' || st === 'online',
          profileName: pickStringId(o.profileName),
          ownerPhone: extractJidPhone(o.owner) || extractJidPhone(o.jid) || null,
        };
      })
      .filter((x): x is UazapiAdminDiscoveredInstance => Boolean(x));

    return { ok: true, httpStatus: resp.status, instances };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 0,
      instances: [],
      error: err instanceof Error ? err.message : 'Erro ao consultar /instance/all no UaZapi',
    };
  }
}

export interface UazapiCallResult {
  dispatched: boolean;
  callId: string | null;
  status: 'initiated' | 'ringing' | 'ended' | 'failed';
  detail: string;
  fromNumber?: string | null;
  unsupportedByApi?: boolean;
}

export async function makeUazapiCall(
  creds: UazapiCredentials | null,
  phone: string,
  isVideo = false
): Promise<UazapiCallResult> {
  if (!creds?.token) {
    return {
      dispatched: false,
      callId: null,
      status: 'failed',
      detail: 'Nenhuma instância UaZapi conectada ou token não configurado para esta unidade.',
      unsupportedByApi: true,
    };
  }
  const number = toGotalkPhone(phone);
  if (!number || number.length < 10) {
    return {
      dispatched: false,
      callId: null,
      status: 'failed',
      detail: 'Número de telefone inválido para discagem UaZapi.',
    };
  }
  const to = `${number}@s.whatsapp.net`;
  try {
    const resp = await uazapiFetch(creds, '/calls/offer', {
      method: 'POST',
      body: JSON.stringify({ to, number, isVideo }),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const errMsg = String(data.message || data.error || `UaZapi /calls/offer HTTP ${resp.status}`);
      const unsupportedByApi =
        resp.status === 404 ||
        resp.status === 405 ||
        resp.status === 501 ||
        /not found|not implemented|not supported|não suportad|rota/i.test(errMsg);
      setUazapiLastError(errMsg);
      return {
        dispatched: false,
        callId: null,
        status: 'failed',
        detail: errMsg,
        unsupportedByApi,
      };
    }
    const callId = pickStringId(
      data.callId,
      data.id,
      (data.call as Record<string, unknown> | undefined)?.id,
      (data.data as Record<string, unknown> | undefined)?.callId
    );
    setUazapiLastError(null);
    return {
      dispatched: true,
      callId: callId || `uaz-call-${Date.now()}`,
      status: 'initiated',
      detail: 'Chamada de voz disparada pela API UaZapi (/calls/offer).',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erro de comunicação com UaZapi (/calls/offer)';
    setUazapiLastError(msg);
    return {
      dispatched: false,
      callId: null,
      status: 'failed',
      detail: msg,
    };
  }
}

export async function terminateUazapiCall(
  creds: UazapiCredentials | null,
  callId: string
): Promise<{ ok: boolean; detail: string }> {
  if (!creds?.token) {
    return { ok: false, detail: 'Instância UaZapi não configurada.' };
  }
  try {
    const resp = await uazapiFetch(creds, '/calls/terminate', {
      method: 'POST',
      body: JSON.stringify({ callId }),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      return {
        ok: false,
        detail: String(data.message || data.error || `UaZapi /calls/terminate HTTP ${resp.status}`),
      };
    }
    return { ok: true, detail: 'Chamada encerrada via UaZapi.' };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : 'Erro ao encerrar chamada na UaZapi',
    };
  }
}
