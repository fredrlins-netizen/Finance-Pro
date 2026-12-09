import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { type SenatranPossuidorSnapshot, systemSettings } from '../db/schema.ts';
import { decryptUazapiToken, encryptUazapiToken } from './uazapi.ts';

export const INFOSIMPLES_SETTINGS_KEY = 'infosimples_senatran_config';
export const SENATRAN_POSSUIDOR_ENDPOINT =
  'https://api.infosimples.com/api/v2/consultas/senatran/meus-veiculos-possuidor';
export const SENATRAN_COMPLETA_ENDPOINT =
  'https://api.infosimples.com/api/v2/consultas/senatran/meus-veiculos-completa';
export const DEFAULT_SENATRAN_ENDPOINT = SENATRAN_POSSUIDOR_ENDPOINT;

export type SenatranQueryType = 'possuidor' | 'completa';

interface InfosimplesStoredConfig {
  queryType?: SenatranQueryType;
  endpointUrl?: string;
  apiTokenEncrypted?: string | null;
  loginCpfEncrypted?: string | null;
  loginSenhaEncrypted?: string | null;
  pkcs12CertEncrypted?: string | null;
  pkcs12PassEncrypted?: string | null;
  updatedAt?: string;
  updatedBy?: string;
}

export interface InfosimplesSafeStatus {
  configured: boolean;
  hasToken: boolean;
  hasGovBrLogin: boolean;
  hasPkcs12: boolean;
  queryType: SenatranQueryType;
  endpointUrl: string;
  possuidorEndpointUrl: string;
  completaEndpointUrl: string;
  loginCpfMasked: string;
  source: 'database' | 'env' | 'mixed' | 'none';
  updatedAt: string | null;
  updatedBy: string | null;
}

interface ResolvedInfosimplesCreds {
  queryType: SenatranQueryType;
  endpointUrl: string;
  token: string;
  loginCpf: string;
  loginSenha: string;
  pkcs12Cert: string;
  pkcs12Pass: string;
  source: 'database' | 'env' | 'mixed' | 'none';
  updatedAt: string | null;
  updatedBy: string | null;
}

function isAllowedInfosimplesEndpoint(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:') return false;
    return u.hostname === 'api.infosimples.com' || u.hostname.endsWith('.infosimples.com');
  } catch {
    return false;
  }
}

export function sanitizeVehiclePlate(raw: string | null | undefined): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 7);
}

export function sanitizeRenavam(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(/\D/g, '')
    .slice(0, 15);
}

export function sanitizeCpfDigits(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(/\D/g, '')
    .slice(0, 11);
}

export function sanitizeCnpjDigits(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(/\D/g, '')
    .slice(0, 14);
}

function inferQueryType(rawType?: string | null, rawUrl?: string | null): SenatranQueryType {
  if (rawType === 'completa') return 'completa';
  if (rawType === 'possuidor') return 'possuidor';
  if (rawUrl && /meus-veiculos-completa/i.test(rawUrl)) return 'completa';
  return 'possuidor';
}

function maskCpfDisplay(cpf: string): string {
  const digits = sanitizeCpfDigits(cpf);
  if (digits.length !== 11) return digits ? '***' : '';
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

export async function resolveInfosimplesCredentials(): Promise<ResolvedInfosimplesCreds> {
  let dbPayload: InfosimplesStoredConfig | null = null;
  try {
    const [row] = await db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, INFOSIMPLES_SETTINGS_KEY))
      .limit(1);
    if (row?.value && typeof row.value === 'object') {
      dbPayload = row.value as InfosimplesStoredConfig;
    }
  } catch {
    dbPayload = null;
  }

  const dbToken = decryptUazapiToken(dbPayload?.apiTokenEncrypted || null) || '';
  const dbLoginCpf = decryptUazapiToken(dbPayload?.loginCpfEncrypted || null) || '';
  const dbLoginSenha = decryptUazapiToken(dbPayload?.loginSenhaEncrypted || null) || '';
  const dbPkcs12Cert = decryptUazapiToken(dbPayload?.pkcs12CertEncrypted || null) || '';
  const dbPkcs12Pass = decryptUazapiToken(dbPayload?.pkcs12PassEncrypted || null) || '';
  const dbEndpoint = typeof dbPayload?.endpointUrl === 'string' ? dbPayload.endpointUrl.trim() : '';

  const envToken = (process.env.INFOSIMPLES_API_TOKEN || '').trim();
  const envEndpoint = (process.env.INFOSIMPLES_SENATRAN_ENDPOINT || '').trim();
  const envQueryType = (process.env.INFOSIMPLES_SENATRAN_QUERY_TYPE || '').trim();
  const envLoginCpf = sanitizeCpfDigits(process.env.INFOSIMPLES_SENATRAN_LOGIN_CPF || '');
  const envLoginSenha = (process.env.INFOSIMPLES_SENATRAN_LOGIN_SENHA || '').trim();
  const envPkcs12Cert = (process.env.INFOSIMPLES_SENATRAN_PKCS12_CERT || '').trim();
  const envPkcs12Pass = (process.env.INFOSIMPLES_SENATRAN_PKCS12_PASS || '').trim();

  const token = dbToken || envToken;
  const loginCpf = sanitizeCpfDigits(dbLoginCpf || envLoginCpf);
  const loginSenha = dbLoginSenha || envLoginSenha;
  const pkcs12Cert = dbPkcs12Cert || envPkcs12Cert;
  const pkcs12Pass = dbPkcs12Pass || envPkcs12Pass;

  const queryType = inferQueryType(dbPayload?.queryType || envQueryType, dbEndpoint || envEndpoint);
  const defaultForType = queryType === 'completa' ? SENATRAN_COMPLETA_ENDPOINT : SENATRAN_POSSUIDOR_ENDPOINT;
  const candidateEndpoint = dbEndpoint || envEndpoint || defaultForType;
  const endpointUrl = isAllowedInfosimplesEndpoint(candidateEndpoint)
    ? candidateEndpoint
    : defaultForType;

  const hasDb = Boolean(dbToken || dbLoginCpf || dbLoginSenha || dbPkcs12Cert || dbEndpoint || dbPayload?.queryType);
  const hasEnv = Boolean(envToken || envLoginCpf || envLoginSenha || envPkcs12Cert || envQueryType);
  const source: ResolvedInfosimplesCreds['source'] =
    hasDb && hasEnv ? 'mixed' : hasDb ? 'database' : hasEnv ? 'env' : 'none';

  return {
    queryType,
    endpointUrl,
    token,
    loginCpf,
    loginSenha,
    pkcs12Cert,
    pkcs12Pass,
    source,
    updatedAt: dbPayload?.updatedAt || null,
    updatedBy: dbPayload?.updatedBy || null,
  };
}

export async function getInfosimplesSafeStatus(): Promise<InfosimplesSafeStatus> {
  const resolved = await resolveInfosimplesCredentials();
  const hasToken = Boolean(resolved.token);
  const hasGovBrLogin = Boolean(resolved.loginCpf && resolved.loginSenha);
  const hasPkcs12 = Boolean(resolved.pkcs12Cert && resolved.pkcs12Pass);
  return {
    configured: hasToken && (hasGovBrLogin || hasPkcs12),
    hasToken,
    hasGovBrLogin,
    hasPkcs12,
    queryType: resolved.queryType,
    endpointUrl: resolved.endpointUrl,
    possuidorEndpointUrl: SENATRAN_POSSUIDOR_ENDPOINT,
    completaEndpointUrl: SENATRAN_COMPLETA_ENDPOINT,
    loginCpfMasked: maskCpfDisplay(resolved.loginCpf),
    source: resolved.source,
    updatedAt: resolved.updatedAt,
    updatedBy: resolved.updatedBy,
  };
}

export async function saveInfosimplesConfig(params: {
  queryType?: SenatranQueryType;
  endpointUrl?: string;
  apiToken?: string;
  loginCpf?: string;
  loginSenha?: string;
  clearCredentials?: boolean;
  updatedBy: string;
}): Promise<InfosimplesSafeStatus> {
  const [existingRow] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, INFOSIMPLES_SETTINGS_KEY))
    .limit(1);
  const prev = (existingRow?.value as InfosimplesStoredConfig | undefined) || {};

  if (params.clearCredentials) {
    await db
      .insert(systemSettings)
      .values({
        key: INFOSIMPLES_SETTINGS_KEY,
        value: {
          endpointUrl: DEFAULT_SENATRAN_ENDPOINT,
          apiTokenEncrypted: null,
          loginCpfEncrypted: null,
          loginSenhaEncrypted: null,
          updatedAt: new Date().toISOString(),
          updatedBy: params.updatedBy,
        },
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: {
          value: {
            endpointUrl: DEFAULT_SENATRAN_ENDPOINT,
            apiTokenEncrypted: null,
            loginCpfEncrypted: null,
            loginSenhaEncrypted: null,
            updatedAt: new Date().toISOString(),
            updatedBy: params.updatedBy,
          },
          updatedAt: new Date(),
        },
      });
    return getInfosimplesSafeStatus();
  }

  let nextQueryType = inferQueryType(params.queryType ?? prev.queryType, params.endpointUrl ?? prev.endpointUrl);
  let nextEndpoint =
    prev.endpointUrl ||
    (nextQueryType === 'completa' ? SENATRAN_COMPLETA_ENDPOINT : SENATRAN_POSSUIDOR_ENDPOINT);

  if (params.endpointUrl !== undefined && params.endpointUrl.trim()) {
    const cleanUrl = params.endpointUrl.trim();
    if (!isAllowedInfosimplesEndpoint(cleanUrl)) {
      throw new Error('URL do endpoint InfoSimples inválida. Utilize https://api.infosimples.com/...');
    }
    nextEndpoint = cleanUrl;
    if (!params.queryType) {
      nextQueryType = inferQueryType(undefined, cleanUrl);
    }
  } else if (params.queryType) {
    nextEndpoint =
      params.queryType === 'completa' ? SENATRAN_COMPLETA_ENDPOINT : SENATRAN_POSSUIDOR_ENDPOINT;
  }

  const nextTokenEnc =
    params.apiToken !== undefined && params.apiToken.trim()
      ? encryptUazapiToken(params.apiToken.trim())
      : prev.apiTokenEncrypted ?? null;

  const cleanCpf = params.loginCpf !== undefined ? sanitizeCpfDigits(params.loginCpf) : '';
  const nextCpfEnc =
    params.loginCpf !== undefined && cleanCpf
      ? encryptUazapiToken(cleanCpf)
      : prev.loginCpfEncrypted ?? null;

  const nextSenhaEnc =
    params.loginSenha !== undefined && params.loginSenha.trim()
      ? encryptUazapiToken(params.loginSenha.trim())
      : prev.loginSenhaEncrypted ?? null;

  const nextPayload: InfosimplesStoredConfig = {
    queryType: nextQueryType,
    endpointUrl: nextEndpoint,
    apiTokenEncrypted: nextTokenEnc,
    loginCpfEncrypted: nextCpfEnc,
    loginSenhaEncrypted: nextSenhaEnc,
    pkcs12CertEncrypted: prev.pkcs12CertEncrypted ?? null,
    pkcs12PassEncrypted: prev.pkcs12PassEncrypted ?? null,
    updatedAt: new Date().toISOString(),
    updatedBy: params.updatedBy,
  };

  await db
    .insert(systemSettings)
    .values({
      key: INFOSIMPLES_SETTINGS_KEY,
      value: nextPayload as unknown as Record<string, unknown>,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: nextPayload as unknown as Record<string, unknown>,
        updatedAt: new Date(),
      },
    });

  return getInfosimplesSafeStatus();
}

export function interpretRenajudTag(raw: unknown): boolean {
  if (raw === true) return true;
  if (raw === false || raw === null || raw === undefined) return false;
  if (typeof raw === 'number') return raw > 0;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === 'object') return Object.keys(raw as Record<string, unknown>).length > 0;
  const text = String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (!text) return false;
  if (
    ['false', 'nao', 'no', '0', 'nenhum', 'nenhuma', 'inexistente', 'sem restricao', 'nada consta', '-'].includes(
      text
    )
  ) {
    return false;
  }
  return true;
}

function collectVehicleRestrictions(
  situacao: Record<string, unknown> | null | undefined,
  rootItem?: Record<string, unknown> | null
): string[] {
  const sourceObj = situacao || rootItem;
  if (!sourceObj) return [];
  const list: string[] = [];
  if (
    interpretRenajudTag(sourceObj.existe_restricao_judicial_renajud) ||
    interpretRenajudTag(sourceObj.existe_renajud) ||
    interpretRenajudTag(sourceObj.existe_restricao_renajud) ||
    interpretRenajudTag(rootItem?.existe_restricao_judicial_renajud) ||
    interpretRenajudTag(rootItem?.existe_renajud) ||
    interpretRenajudTag(rootItem?.restricao_judicial)
  ) {
    list.push('Restrição Judicial RENAJUD ativa (existe_restricao_judicial_renajud)');
  }
  if (interpretRenajudTag(sourceObj.roubo_furto) || interpretRenajudTag(sourceObj.existe_roubo_furto)) {
    list.push(`Ocorrência Roubo/Furto: ${String(sourceObj.roubo_furto ?? sourceObj.existe_roubo_furto)}`);
  }
  if (interpretRenajudTag(sourceObj.existe_restricao_pgfn) || interpretRenajudTag(sourceObj.existe_pgfn)) {
    list.push('Restrição PGFN ativa');
  }
  if (
    interpretRenajudTag(sourceObj.existe_comunicacao_venda_ativa) ||
    interpretRenajudTag(sourceObj.existe_comunicacao_venda)
  ) {
    list.push('Comunicação de Venda ativa');
  }
  if (interpretRenajudTag(sourceObj.existe_multa_renainf)) {
    list.push('Multa(s) RENAINF pendente(s)');
  }
  if (interpretRenajudTag(sourceObj.recall) || interpretRenajudTag(sourceObj.existe_recall)) {
    list.push(`Recall sinalizado: ${String(sourceObj.recall ?? sourceObj.existe_recall)}`);
  }
  for (const key of ['restricao_1', 'restricao_2', 'restricao_3', 'restricao_4', 'restricao_administrativa', 'restricao_financeira']) {
    const val = sourceObj[key];
    if (interpretRenajudTag(val)) {
      list.push(String(val).trim());
    }
  }
  for (const arrKey of ['restricoes', 'restricoes_renajud', 'restricoes_judiciais']) {
    const rawArr = sourceObj[arrKey] ?? rootItem?.[arrKey];
    if (Array.isArray(rawArr)) {
      for (const entry of rawArr) {
        if (typeof entry === 'string' && entry.trim()) list.push(entry.trim());
        else if (entry && typeof entry === 'object') {
          const text = JSON.stringify(entry);
          if (text !== '{}') list.push(text);
        }
      }
    }
  }
  return Array.from(new Set(list));
}

export async function consultSenatranPossuidorDetalhes(params: {
  placa?: string | null;
  renavam?: string | null;
  cnpj?: string | null;
  queryType?: SenatranQueryType | null;
  loginCpf?: string | null;
  loginSenha?: string | null;
}): Promise<SenatranPossuidorSnapshot> {
  const checkedAt = new Date().toISOString();
  const placa = sanitizeVehiclePlate(params.placa);
  const renavam = sanitizeRenavam(params.renavam);
  const cnpj = sanitizeCnpjDigits(params.cnpj);
  const creds = await resolveInfosimplesCredentials();

  const effectiveMode: SenatranQueryType = params.queryType || creds.queryType || 'possuidor';
  const targetEndpoint =
    params.queryType === 'completa'
      ? SENATRAN_COMPLETA_ENDPOINT
      : params.queryType === 'possuidor'
      ? SENATRAN_POSSUIDOR_ENDPOINT
      : creds.endpointUrl;
  const serviceLabel =
    effectiveMode === 'completa'
      ? 'SENATRAN / Meus Veículos - Completa'
      : 'SENATRAN / Meus Veículos - Possuidor (Detalhes)';
  const snapshotSource =
    effectiveMode === 'completa' ? 'infosimples_senatran_completa' : 'infosimples_senatran_possuidor';

  const loginCpf = sanitizeCpfDigits(params.loginCpf) || creds.loginCpf;
  const loginSenha = String(params.loginSenha || '').trim() || creds.loginSenha;

  if (!placa || !renavam) {
    return {
      checkedAt,
      source: snapshotSource,
      endpointUsed: targetEndpoint,
      status: 'erro_consulta',
      existe_restricao_judicial_renajud: false,
      renajudRawValue: null,
      placa,
      renavam,
      iviAnnotationPtBr:
        `Consulta ${serviceLabel} não executada: informe Placa e RENAVAM válidos na ficha do veículo.`,
      apiMessage: `Placa e RENAVAM são obrigatórios para consulta ${serviceLabel}.`,
    };
  }

  if (!creds.token) {
    return {
      checkedAt,
      source: snapshotSource,
      endpointUsed: targetEndpoint,
      status: 'nao_configurado',
      existe_restricao_judicial_renajud: false,
      renajudRawValue: null,
      placa,
      renavam,
      iviAnnotationPtBr:
        'Integração InfoSimples aguardando token de API (INFOSIMPLES_API_TOKEN ou Configurações & SQL -> Unidades & Custos).',
      apiMessage: 'Token InfoSimples não configurado no servidor.',
    };
  }

  if ((!loginCpf || !loginSenha) && (!creds.pkcs12Cert || !creds.pkcs12Pass)) {
    return {
      checkedAt,
      source: snapshotSource,
      endpointUsed: targetEndpoint,
      status: 'nao_configurado',
      existe_restricao_judicial_renajud: false,
      renajudRawValue: null,
      placa,
      renavam,
      iviAnnotationPtBr:
        `Consulta ${serviceLabel} requer credenciais gov.br (login_cpf e login_senha) ou certificado PKCS12 configurados.`,
      apiMessage: `Credenciais gov.br (login_cpf/login_senha) não configuradas para ${serviceLabel}.`,
    };
  }

  const requestBody: Record<string, unknown> = {
    token: creds.token,
    placa,
    renavam,
    timeout: 600,
  };
  if (cnpj) {
    requestBody.cnpj = cnpj;
  }
  if (loginCpf && loginSenha) {
    requestBody.login_cpf = loginCpf;
    requestBody.login_senha = loginSenha;
  } else if (creds.pkcs12Cert && creds.pkcs12Pass) {
    requestBody.pkcs12_cert = creds.pkcs12Cert;
    requestBody.pkcs12_pass = creds.pkcs12Pass;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35_000);

  try {
    const resp = await fetch(targetEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    const rawText = await resp.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      return {
        checkedAt,
        source: snapshotSource,
        endpointUsed: targetEndpoint,
        status: 'erro_consulta',
        existe_restricao_judicial_renajud: false,
        renajudRawValue: null,
        placa,
        renavam,
        httpCode: resp.status,
        iviAnnotationPtBr: `Falha ao interpretar retorno HTTP ${resp.status} da InfoSimples (${serviceLabel}).`,
        apiMessage: `Resposta não-JSON (HTTP ${resp.status}).`,
      };
    }

    const apiCode = typeof parsed.code === 'number' ? parsed.code : resp.ok ? 200 : resp.status;
    const apiMessage = String(
      parsed.code_message ||
        (Array.isArray(parsed.errors) ? parsed.errors.join('; ') : '') ||
        resp.statusText ||
        ''
    );
    const siteReceipts = Array.isArray(parsed.site_receipts)
      ? parsed.site_receipts.map((u) => String(u)).filter(Boolean)
      : [];

    if (!resp.ok || apiCode !== 200) {
      return {
        checkedAt,
        source: snapshotSource,
        endpointUsed: targetEndpoint,
        status: 'erro_consulta',
        existe_restricao_judicial_renajud: false,
        renajudRawValue: null,
        placa,
        renavam,
        httpCode: resp.status,
        apiCode,
        apiMessage: apiMessage || `Código InfoSimples ${apiCode}`,
        siteReceipts,
        iviAnnotationPtBr: `Consulta ${serviceLabel} retornou código ${apiCode}: ${apiMessage || 'Erro na consulta'}.`,
      };
    }

    const rawData = parsed.data;
    const firstItem = (
      Array.isArray(rawData) ? rawData[0] : rawData && typeof rawData === 'object' ? rawData : null
    ) as Record<string, unknown> | null;

    if (!firstItem) {
      return {
        checkedAt,
        source: snapshotSource,
        endpointUsed: targetEndpoint,
        status: 'erro_consulta',
        existe_restricao_judicial_renajud: false,
        renajudRawValue: null,
        placa,
        renavam,
        httpCode: resp.status,
        apiCode,
        apiMessage: `Retorno data vazio na API InfoSimples (${serviceLabel}).`,
        siteReceipts,
        iviAnnotationPtBr: `Consulta ${serviceLabel} para placa ${placa} concluída sem payload de veículo retornado.`,
      };
    }

    const dadosVeiculo =
      (firstItem.dados_veiculo && typeof firstItem.dados_veiculo === 'object'
        ? (firstItem.dados_veiculo as Record<string, unknown>)
        : firstItem) || null;
    const situacaoVeiculo =
      (firstItem.situacao_veiculo && typeof firstItem.situacao_veiculo === 'object'
        ? (firstItem.situacao_veiculo as Record<string, unknown>)
        : firstItem) || null;

    const rawRenajud =
      situacaoVeiculo?.existe_restricao_judicial_renajud !== undefined
        ? situacaoVeiculo.existe_restricao_judicial_renajud
        : situacaoVeiculo?.existe_renajud !== undefined
        ? situacaoVeiculo.existe_renajud
        : firstItem.existe_restricao_judicial_renajud !== undefined
        ? firstItem.existe_restricao_judicial_renajud
        : firstItem.existe_renajud !== undefined
        ? firstItem.existe_renajud
        : firstItem.restricao_judicial;

    const renajudActive =
      interpretRenajudTag(rawRenajud) ||
      (Array.isArray(firstItem.restricoes_renajud) && firstItem.restricoes_renajud.length > 0);
    const restrictionsList = collectVehicleRestrictions(situacaoVeiculo, firstItem);

    const modelLabel = String(dadosVeiculo?.marca_modelo || firstItem.marca_modelo || '').trim();
    const ownerLabel = String(
      dadosVeiculo?.proprietario || dadosVeiculo?.arrendatario || firstItem.proprietario || ''
    ).trim();
    const yearLabel = [
      dadosVeiculo?.ano_fabricacao ?? firstItem.ano_fabricacao,
      dadosVeiculo?.ano_modelo ?? firstItem.ano_modelo,
    ]
      .filter(Boolean)
      .join('/');

    const summaryParts = [
      `${serviceLabel} (${placa} · RENAVAM ${renavam}${modelLabel ? ` · ${modelLabel}` : ''}${yearLabel ? ` ${yearLabel}` : ''})`,
      ownerLabel ? `Proprietário/Arrendatário: ${ownerLabel}` : '',
      renajudActive
        ? `ALERTA CRÍTICO Ivi: Tag existe_restricao_judicial_renajud = ATIVA (${String(rawRenajud ?? 'SIM')}). Há bloqueio/restrição judicial RENAJUD registrada no veículo — recomendada atenção imediata do Jurídico & Escavador.`
        : `Tag existe_restricao_judicial_renajud = NÃO. Nenhuma restrição judicial RENAJUD localizada no momento.`,
      restrictionsList.length > 0 ? `Demais apontamentos: ${restrictionsList.join('; ')}.` : '',
    ].filter(Boolean);

    return {
      checkedAt,
      source: snapshotSource,
      endpointUsed: targetEndpoint,
      status: renajudActive ? 'restricao_ativa' : 'sem_restricao',
      existe_restricao_judicial_renajud: renajudActive,
      renajudRawValue:
        typeof rawRenajud === 'boolean' || typeof rawRenajud === 'string'
          ? rawRenajud
          : rawRenajud !== undefined && rawRenajud !== null
          ? JSON.stringify(rawRenajud)
          : null,
      placa,
      renavam,
      dados_veiculo: dadosVeiculo,
      situacao_veiculo: situacaoVeiculo,
      restrictionsList,
      iviAnnotationPtBr: summaryParts.join(' '),
      httpCode: resp.status,
      apiCode,
      apiMessage: apiMessage || 'OK',
      siteReceipts,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Falha de comunicação com InfoSimples';
    return {
      checkedAt,
      source: snapshotSource,
      endpointUsed: targetEndpoint,
      status: 'erro_consulta',
      existe_restricao_judicial_renajud: false,
      renajudRawValue: null,
      placa,
      renavam,
      apiMessage: msg,
      iviAnnotationPtBr: `Falha ao consultar InfoSimples (${serviceLabel}) para ${placa}: ${msg}.`,
    };
  } finally {
    clearTimeout(timer);
  }
}
