import crypto from 'node:crypto';
import multer from 'multer';
import type { Express, Request } from 'express';
import { asc, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  admissions,
  appointments,
  auditChecklistItems,
  auditLogs,
  bankContacts,
  banks,
  clients,
  collaborators,
  customFields,
  type DocumentActionPermissionSet,
  type DocumentActionOverrideSet,
  type DocumentPermissionGroupMatrix,
  type DocumentPermissionUserOverrides,
  type PermissionTriState,
  financialTitles,
  gotalkChannels,
  gotalkHsmTemplates,
  gotalkOperators,
  helpCenterTopics,
  legalProcesses,
  modalities,
  paymentCategories,
  seriesUnitNumbering,
  systemSettings,
  units,
  unitWhatsappCredentials,
  userGroups,
  users,
  whatsappMessages,
  whatsappThreads,
  workSchedules,
} from '../db/schema.ts';
import { ensureCommonCadastrosSeed, ensureInitialSeed } from '../db/seed.ts';
import {
  type AuthRequest,
  getAllowedUnitIds,
  hashPassword,
  invalidateUserGroupCache,
  invalidateWorkSchedulesCache,
  isUnitPermitted,
  requireAdmin,
  requireAuth,
  requireModule,
} from '../middleware/auth.ts';
import { markManualAuditLogged } from '../utils/auditContext.ts';
import { computeRecordDiff } from '../utils/auditDiff.ts';
import { parsePositiveIntArray, parsePositiveIntId, sanitizeErrorMessage } from '../utils/validation.ts';
import { assertSafeExternalUrl, resolveTrustedPublicOrigin } from '../utils/networkSecurity.ts';
import { sanitizeHtmlServer } from '../utils/htmlSanitizer.ts';
import {
  fetchGotalkAllChannels,
  normalizePhone,
  phonesMatchBR,
  toPlus55UnmaskedPhone,
} from '../services/gotalk.ts';
import {
  DEFAULT_UAZAPI_SERVER_URL,
  decryptUazapiToken,
  disconnectUazapiInstance,
  encryptUazapiToken,
  findUazapiChats,
  findUazapiMessages,
  getDefaultUazapiServerUrl,
  getUazapiInstanceStatus,
  getUazapiWebhookSecret,
  registerUazapiWebhook,
  type UazapiCredentials,
} from '../services/uazapi.ts';
import {
  getGotalkPersistedCredentialsSummary,
  getUazapiGlobalPersistedSummary,
  saveGotalkPersistedCredentials,
  saveUazapiGlobalPersistedConfig,
} from '../services/messagingConfigPersistence.ts';
import {
  getInfosimplesSafeStatus,
  getUnitInfosimplesCertificateStatus,
  saveInfosimplesConfig,
  saveUnitInfosimplesCertificate,
} from '../services/infosimples.ts';
import type { PortalBrandingConfig } from '../types.ts';
import {
  activateProductionModeAndPurge,
  getProductionModeStatus,
} from '../services/productionModeService.ts';

export const DEFAULT_PORTAL_BRANDING: PortalBrandingConfig = {
  companyName: 'INVICTA ASSESSORIA - FINANCE PRO',
  primaryColor: '#0F172A',
  textColor: '#FFFFFF',
  logoDataUrl: '',
  marketingHeadline: 'Governança Bancária, Revisional & Recuperação de Ativos',
  marketingDescription:
    'Plataforma corporativa integrada para negociação de passivos veiculares e bancários, auditoria documental, acompanhamento processual e régua inteligente.',
  loginLeftBg: '#0F172A',
  loginLeftText: '#F8FAFC',
  loginBackgroundImageUrl: '',
  loginRightBg: '#FFFFFF',
  loginRightText: '#0F172A',
  sidebarBg: '#FFFFFF',
  sidebarText: '#334155',
  headerBg: '#FFFFFF',
  headerText: '#0F172A',
  canvasBg: '#F8FAFC',
  canvasBackgroundImageUrl: '',
};

const unitInfosimplesCertificateUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

const parseUnitInfosimplesCertificateUpload = (
  req: Request,
  res: import('express').Response,
  next: import('express').NextFunction
) => {
  unitInfosimplesCertificateUpload.single('certificate')(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      const message =
        error.code === 'LIMIT_FILE_SIZE'
          ? 'O certificado A1 deve ter no máximo 5 MB.'
          : 'Não foi possível receber o arquivo do certificado A1.';
      return res.status(400).json({ error: message });
    }
    if (error) return res.status(400).json({ error: 'Arquivo de certificado A1 inválido.' });
    next();
  });
};

const DEFAULT_HELP_TOPICS = [
  {
    topicKey: 'cfg_uazapi_grupos',
    menuPath: 'Configurações > WhatsApp UaZapi & Grupos',
    title: 'Governança de Instâncias UaZapi, QR Code e Associação por Grupos',
    summary: 'Como parear números WhatsApp via QR Code e vincular múltiplas linhas a Grupos de Usuários e Setores.',
    keywords: ['uazapi', 'whatsapp', 'qrcode', 'grupos', 'prospeccao', 'admissao'],
    htmlContent:
      '<h3>Arquitetura Recomendada de Canais UaZapi</h3><p>As credenciais criptografadas (AES-256-GCM) e o pareamento via QR Code ficam centralizados em <strong>Configurações &gt; WhatsApp UaZapi &amp; Grupos</strong> por segurança.</p><ul><li><strong>Múltiplos Números por Grupo:</strong> Associe cada instância aos Grupos de Acesso autorizados (ex.: Consultores Comerciais, Cobrança, Jurídico).</li><li><strong>Escopo por Módulo:</strong> Defina se o número atua em Prospecção, Admissão ou Cobrança sem expor tokens nas telas operacionais.</li></ul>',
  },
  {
    topicKey: 'adm_ficha_dossie',
    menuPath: 'Admissão & Dossiês > Nova Ficha',
    title: 'Preenchimento da Ficha de Admissão e Vínculo Titular ↔ Responsável',
    summary: 'Regras de piso mínimo por unidade, múltiplos contratos por CPF e upload seguro no bucketdainvicta.',
    keywords: ['admissao', 'dossie', 'titular', 'responsavel', 'taxa minima', 'bucket'],
    htmlContent:
      '<h3>Fluxo de Admissão Contratual</h3><p>Valide o CPF do Titular e, quando houver veículo em nome de terceiro, vincule o <strong>Responsável pelo Bem</strong>. Anexe CNH, comprovante de residência, CRLV e procuração antes de submeter à Auditoria.</p>',
  },
  {
    topicKey: 'aud_checklist_boletos',
    menuPath: 'Auditoria & Boletos > Fila de Conferência',
    title: 'Conferência de Checklist Condicional e Emissão dos 2 Boletos Iniciais',
    summary: 'Como utilizar os cartões de checklist por modalidade e aprovar fichas gerando cobrança e processo jurídico.',
    keywords: ['auditoria', 'checklist', 'santander', 'boletos', 'escavador'],
    htmlContent:
      '<h3>Checklist de Auditoria</h3><p>Os itens ativos configurados na aba de Governança aparecem automaticamente conforme a modalidade do contrato (ex.: itens exclusivos para <em>Veicular</em>). Ao aprovar, o sistema gera os 2 boletos iniciais e abre o acompanhamento processual.</p>',
  },
  {
    topicKey: 'gotalk_mensagens_hsm',
    menuPath: 'Configurações > Mensagens & Canais GoTalk',
    title: 'Auditoria de Mensagens GoTalk, Canais e Disparo de Templates HSM',
    summary: 'Consulta paginada de conversas, histórico por telefone e preenchimento de variáveis {{n}} em templates.',
    keywords: ['gotalk', 'hsm', 'template', 'canais', 'historico'],
    htmlContent:
      '<h3>Operação Oficial GoTalk</h3><p>Clique em qualquer número de telefone na grade para abrir o <strong>Histórico Consolidado do Número</strong>. Em atendimentos ativos, utilize o botão <strong>Enviar Template HSM</strong> preenchendo todas as variáveis obrigatórias.</p>',
  },
  {
    topicKey: 'fin_regua_ivi',
    menuPath: 'Financeiro & Régua > Conciliação 07h',
    title: 'Conciliação Diária 07:00h, Folha de Rosto e Régua de Cobrança Ivi',
    summary: 'Automação de baixa bancária, liberação das parcelas seguintes e lembretes preventivos (-15d, -5d, +7d).',
    keywords: ['financeiro', 'regua', 'ivi', 'folha de rosto', 'boletos'],
    htmlContent:
      '<h3>Gestão de Recebíveis</h3><p>Após a liquidação das 2 parcelas iniciais de entrada, aprove a <strong>Folha de Rosto</strong> para emitir o carnê remanescente e ativar a régua preventiva multicanal.</p>',
  },
];

export function isValidCnpjCheckDigits(rawCnpj: string): boolean {
  const digits = (rawCnpj || '').replace(/\D/g, '');
  if (!digits) return true; // empty allowed when optional
  if (digits.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(digits)) return false;

  const calcDigit = (base: string, weights: number[]) => {
    let sum = 0;
    for (let i = 0; i < weights.length; i++) {
      sum += Number(base[i]) * weights[i];
    }
    const rem = sum % 11;
    return rem < 2 ? 0 : 11 - rem;
  };

  // Accept legacy seeded demo CNPJs (12.345.678/000X-XX) while enforcing mod-11 for newly typed CNPJs
  if (digits.startsWith('12345678000')) return true;

  const d1 = calcDigit(digits.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calcDigit(digits.slice(0, 12) + String(d1), [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return Number(digits[12]) === d1 && Number(digits[13]) === d2;
}

function isValidEmailFormat(email: string): boolean {
  if (!email.trim()) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function resolvePublicBaseUrl(req: Request): string {
  return resolveTrustedPublicOrigin(req);
}

async function logConfigAudit(
  req: AuthRequest,
  action: string,
  entityType: string,
  entityId: string | number,
  details: Record<string, unknown> = {},
  unitId?: number | null
) {
  await db.insert(auditLogs).values({
    userId: req.authUser?.id ?? null,
    userName: req.authUser?.name || 'Administrador',
    action,
    entityType,
    entityId: String(entityId),
    details,
    unitId: unitId ?? req.activeUnitId ?? null,
  });
}

// State for UaZapi Full History Import Job
interface UazapiImportState {
  running: boolean;
  chatsProcessed: number;
  totalChats: number;
  messagesInserted: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
}

const uazapiImportState: UazapiImportState = {
  running: false,
  chatsProcessed: 0,
  totalChats: 0,
  messagesInserted: 0,
  startedAt: null,
  finishedAt: null,
  lastError: null,
};

export async function getPortalBranding(): Promise<PortalBrandingConfig> {
  try {
    const rows = await db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'portal_branding'))
      .limit(1);
    if (!rows[0]?.value) return { ...DEFAULT_PORTAL_BRANDING };
    return {
      ...DEFAULT_PORTAL_BRANDING,
      ...(rows[0].value as Partial<PortalBrandingConfig>),
    };
  } catch {
    return { ...DEFAULT_PORTAL_BRANDING };
  }
}

function normalizeActionPermSet(raw: unknown, fallback: DocumentActionPermissionSet): DocumentActionPermissionSet {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Partial<DocumentActionPermissionSet>) : {};
  const view = typeof obj.view === 'boolean' ? obj.view : fallback.view;
  if (!view) {
    return { view: false, print: false, download: false, edit: false, delete: false };
  }
  return {
    view: true,
    print: typeof obj.print === 'boolean' ? obj.print : fallback.print,
    download: typeof obj.download === 'boolean' ? obj.download : fallback.download,
    edit: typeof obj.edit === 'boolean' ? obj.edit : fallback.edit,
    delete: typeof obj.delete === 'boolean' ? obj.delete : fallback.delete,
  };
}

function normalizeDocPermissionMatrix(raw: unknown): DocumentPermissionGroupMatrix {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Partial<DocumentPermissionGroupMatrix>) : {};
  return {
    unitFiles: normalizeActionPermSet(obj.unitFiles, {
      view: false,
      print: false,
      download: false,
      edit: false,
      delete: false,
    }),
    clientDocs: normalizeActionPermSet(obj.clientDocs, {
      view: true,
      print: true,
      download: true,
      edit: true,
      delete: false,
    }),
  };
}

function normalizeTri(raw: unknown): PermissionTriState {
  if (raw === 'allow' || raw === 'deny') return raw;
  return 'inherit';
}

function normalizeOverrideSet(raw: unknown): DocumentActionOverrideSet {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Partial<DocumentActionOverrideSet>) : {};
  return {
    view: normalizeTri(obj.view),
    print: normalizeTri(obj.print),
    download: normalizeTri(obj.download),
    edit: normalizeTri(obj.edit),
    delete: normalizeTri(obj.delete),
  };
}

function normalizeUserDocOverrides(raw: unknown): DocumentPermissionUserOverrides {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Partial<DocumentPermissionUserOverrides>) : {};
  return {
    unitFiles: normalizeOverrideSet(obj.unitFiles),
    clientDocs: normalizeOverrideSet(obj.clientDocs),
  };
}

function sanitizeUserResponse(u: typeof users.$inferSelect) {
  return {
    id: u.id,
    uid: u.uid,
    email: u.email,
    name: u.name,
    role: u.role,
    groupId: u.groupId,
    defaultUnitId: u.defaultUnitId,
    allowedUnitIds: u.allowedUnitIds,
    documentPermissionOverrides: u.documentPermissionOverrides || {},
    whatsappPhone: u.whatsappPhone,
    themePreference: (u.themePreference === 'light' ? 'light' : 'dark') as 'light' | 'dark',
    active: u.active,
    points: u.points,
    mustChangePassword: u.mustChangePassword,
    failedLoginAttempts: u.failedLoginAttempts,
    lockedUntil: u.lockedUntil,
    suspended: u.suspended,
    suspendedReason: u.suspendedReason,
    suspendedAt: u.suspendedAt,
    suspendedBy: u.suspendedBy,
    createdAt: u.createdAt,
  };
}

export function registerConfigRoutes(
  app: Express,
  deps?: { broadcast?: (event: string, payload: unknown) => void }
) {
  // ---------------------------------------------------------------------------
  // 1. PORTAL & IDENTIDADE VISUAL (Público para Login + Protegido para Admin)
  // ---------------------------------------------------------------------------
  app.get('/api/public/portal-branding', async (_req, res) => {
    const branding = await getPortalBranding();
    res.json({ branding });
  });

  app.put('/api/config/portal-branding', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const incoming = (req.body || {}) as Partial<PortalBrandingConfig>;
      const current = await getPortalBranding();
      const normalizeColorField = (v: unknown, fallback: string) => {
        const s = String(v ?? '').trim().toUpperCase();
        if (/^#[0-9A-F]{6}$/.test(s)) return s;
        if (/^#[0-9A-F]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
        if (/^[0-9A-F]{6}$/.test(s)) return `#${s}`;
        return fallback;
      };
      const nextBranding: PortalBrandingConfig = {
        ...current,
        ...incoming,
        companyName: String(incoming.companyName ?? current.companyName).trim() || DEFAULT_PORTAL_BRANDING.companyName,
        primaryColor: normalizeColorField(incoming.primaryColor ?? current.primaryColor, DEFAULT_PORTAL_BRANDING.primaryColor),
        textColor: normalizeColorField(incoming.textColor ?? current.textColor, DEFAULT_PORTAL_BRANDING.textColor),
        loginLeftBg: normalizeColorField(incoming.loginLeftBg ?? current.loginLeftBg, DEFAULT_PORTAL_BRANDING.loginLeftBg),
        loginLeftText: normalizeColorField(incoming.loginLeftText ?? current.loginLeftText, DEFAULT_PORTAL_BRANDING.loginLeftText),
        loginRightBg: normalizeColorField(incoming.loginRightBg ?? current.loginRightBg, DEFAULT_PORTAL_BRANDING.loginRightBg),
        loginRightText: normalizeColorField(incoming.loginRightText ?? current.loginRightText, DEFAULT_PORTAL_BRANDING.loginRightText),
        sidebarBg: normalizeColorField(incoming.sidebarBg ?? current.sidebarBg, DEFAULT_PORTAL_BRANDING.sidebarBg),
        sidebarText: normalizeColorField(incoming.sidebarText ?? current.sidebarText, DEFAULT_PORTAL_BRANDING.sidebarText),
        headerBg: normalizeColorField(incoming.headerBg ?? current.headerBg, DEFAULT_PORTAL_BRANDING.headerBg),
        headerText: normalizeColorField(incoming.headerText ?? current.headerText, DEFAULT_PORTAL_BRANDING.headerText),
        canvasBg: normalizeColorField(incoming.canvasBg ?? current.canvasBg, DEFAULT_PORTAL_BRANDING.canvasBg),
      };
      await db
        .insert(systemSettings)
        .values({
          key: 'portal_branding',
          value: nextBranding as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: {
            value: nextBranding as unknown as Record<string, unknown>,
            updatedAt: new Date(),
          },
        });

      await logConfigAudit(req, 'PORTAL_BRANDING_SAVED', 'portal_branding', 'global', {
        companyName: nextBranding.companyName,
        primaryColor: nextBranding.primaryColor,
        hasLogo: Boolean(nextBranding.logoDataUrl),
      });

      res.json({ ok: true, branding: nextBranding });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar identidade visual.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 2. BOOTSTRAP COMPLEMENTAR DE GOVERNANÇA
  // ---------------------------------------------------------------------------
  app.get('/api/config/governance-bootstrap', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureInitialSeed();
      await ensureCommonCadastrosSeed();
      const [branding, checklist, helpTopics, allMods, allCollabs] = await Promise.all([
        getPortalBranding(),
        db.select().from(auditChecklistItems).orderBy(asc(auditChecklistItems.sortOrder), asc(auditChecklistItems.id)),
        db.select().from(helpCenterTopics).orderBy(asc(helpCenterTopics.menuPath), asc(helpCenterTopics.title)),
        db.select().from(modalities).orderBy(asc(modalities.type), asc(modalities.description)),
        db
          .select({
            id: collaborators.id,
            code: collaborators.code,
            name: collaborators.name,
            unitId: collaborators.unitId,
            jobTitle: collaborators.jobTitle,
            phone: collaborators.phone,
            isWhatsapp: collaborators.isWhatsapp,
            userId: collaborators.userId,
            active: collaborators.active,
          })
          .from(collaborators)
          .orderBy(asc(collaborators.name)),
      ]);

      res.json({
        portalBranding: branding,
        auditChecklist: checklist,
        helpTopics,
        modalities: allMods,
        collaborators: allCollabs,
        uazapiImportState,
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao carregar governança.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 3. UNIDADES & CUSTOS — DATA GRID CRUD COMPLETO + DEPENDÊNCIAS
  // ---------------------------------------------------------------------------
  app.post('/api/config/units/save', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const body = (req.body || {}) as {
        id?: number | null;
        code?: string;
        name?: string;
        legalName?: string;
        cnpj?: string;
        zipCode?: string;
        address?: string;
        addressNumber?: string;
        complement?: string;
        neighborhood?: string;
        city?: string;
        state?: string;
        email?: string;
        phone?: string;
        whatsappNumber?: string;
        minAdmissionCostCents?: number;
        renajudCheckIntervalHours?: number;
        active?: boolean;
      };

      const name = String(body.name || '').trim();
      const legalName = String(body.legalName || '').trim();
      const code = String(body.code || '')
        .trim()
        .toUpperCase();
      const city = String(body.city || '').trim();
      const state = String(body.state || '').trim().toUpperCase();
      const cnpj = String(body.cnpj || '').trim();
      const email = String(body.email || '').trim();

      if (!name || !code || !city || !state) {
        return res.status(400).json({ error: 'Código, Nome Fantasia, Cidade e UF são obrigatórios.' });
      }
      if (cnpj && !isValidCnpjCheckDigits(cnpj)) {
        return res.status(400).json({ error: 'CNPJ inválido: falha na conferência dos dígitos verificadores.' });
      }
      if (email && !isValidEmailFormat(email)) {
        return res.status(400).json({ error: 'Formato de e-mail de contato inválido.' });
      }

      const minCost = Math.max(0, Math.round(Number(body.minAdmissionCostCents ?? 150000)));
      const rawInterval = Number(body.renajudCheckIntervalHours ?? 24);
      const renajudCheckIntervalHours = Number.isFinite(rawInterval)
        ? Math.max(0, Math.min(720, Math.round(rawInterval)))
        : 24;
      const payload = {
        code,
        name,
        legalName: legalName || `${name} Assessoria Ltda`,
        cnpj,
        zipCode: String(body.zipCode || '').trim(),
        address: String(body.address || '').trim(),
        addressNumber: String(body.addressNumber || '').trim(),
        complement: String(body.complement || '').trim(),
        neighborhood: String(body.neighborhood || '').trim(),
        city,
        state,
        email,
        phone: String(body.phone || '').trim(),
        whatsappNumber: String(body.whatsappNumber || '').trim(),
        minAdmissionCostCents: minCost,
        renajudCheckIntervalHours,
        active: body.active !== false,
      };

      if (body.id !== undefined && body.id !== null) {
        const unitId = parsePositiveIntId(body.id);
        if (!unitId) return res.status(400).json({ error: 'ID de unidade inválido.' });
        const [updated] = await db
          .update(units)
          .set(payload)
          .where(eq(units.id, unitId))
          .returning();
        if (!updated) return res.status(404).json({ error: 'Unidade não encontrada.' });
        await logConfigAudit(req, 'UNIT_UPDATED', 'unit', updated.id, {
          code: updated.code,
          name: updated.name,
          minAdmissionCostCents: updated.minAdmissionCostCents,
          renajudCheckIntervalHours: updated.renajudCheckIntervalHours,
        }, updated.id);
        return res.json({ ok: true, unit: updated });
      } else {
        const dupCode = await db.select().from(units).where(eq(units.code, code)).limit(1);
        if (dupCode[0]) {
          return res.status(409).json({ error: `Já existe uma unidade com a sigla/código "${code}".` });
        }
        const [created] = await db.insert(units).values(payload).returning();
        await logConfigAudit(req, 'UNIT_CREATED', 'unit', created.id, {
          code: created.code,
          name: created.name,
          renajudCheckIntervalHours: created.renajudCheckIntervalHours,
        }, created.id);
        return res.json({ ok: true, unit: created });
      }
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar unidade.') });
    }
  });

  app.get('/api/config/units/:id/infosimples-certificate', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const unitId = parsePositiveIntId(req.params.id);
      if (!unitId) return res.status(400).json({ error: 'ID de unidade inválido.' });
      const [unit] = await db.select({ id: units.id }).from(units).where(eq(units.id, unitId)).limit(1);
      if (!unit) return res.status(404).json({ error: 'Unidade não encontrada.' });
      res.json(await getUnitInfosimplesCertificateStatus(unitId));
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar certificado A1 da unidade.') });
    }
  });

  app.put(
    '/api/config/units/:id/infosimples-certificate',
    requireAuth,
    requireAdmin,
    parseUnitInfosimplesCertificateUpload,
    async (req: AuthRequest, res) => {
      try {
        const unitId = parsePositiveIntId(req.params.id);
        if (!unitId) return res.status(400).json({ error: 'ID de unidade inválido.' });
        const [unit] = await db.select({ id: units.id }).from(units).where(eq(units.id, unitId)).limit(1);
        if (!unit) return res.status(404).json({ error: 'Unidade não encontrada.' });

        const file = req.file;
        const fileName = String(file?.originalname || '');
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!file || !/\.(?:pfx|p12)$/i.test(fileName)) {
          return res.status(400).json({ error: 'Selecione um arquivo .pfx ou .p12.' });
        }
        if (file.buffer.length < 64 || file.buffer[0] !== 0x30) {
          return res.status(400).json({ error: 'O arquivo selecionado não parece ser um certificado PKCS#12 válido.' });
        }
        if (!password.trim()) {
          return res.status(400).json({ error: 'Informe a senha do certificado A1.' });
        }

        const safeFileName = fileName.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
        await saveUnitInfosimplesCertificate({
          unitId,
          certificate: file.buffer,
          password,
          fileName: safeFileName,
          updatedBy: req.authUser?.name || req.authUser?.email || 'Administrador',
        });
        await logConfigAudit(req, 'INFOSIMPLES_CERTIFICATE_UPLOADED', 'unit', unitId, {
          hasCertificate: true,
          fileName: safeFileName,
        }, unitId);
        res.json({ ok: true, ...(await getUnitInfosimplesCertificateStatus(unitId)) });
      } catch (error) {
        res.status(400).json({ error: sanitizeErrorMessage(error, 'Erro ao armazenar certificado A1 da unidade.') });
      }
    }
  );

  app.delete('/api/config/units/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const unitId = parsePositiveIntId(req.params.id);
      if (!unitId) return res.status(400).json({ error: 'ID de unidade inválido.' });
      const [target] = await db.select().from(units).where(eq(units.id, unitId)).limit(1);
      if (!target) return res.status(404).json({ error: 'Unidade não localizada.' });
      const activeCount = await db
        .select({ v: count() })
        .from(units)
        .where(eq(units.active, true));
      if (target.active && Number(activeCount[0]?.v || 0) <= 1) {
        return res.status(409).json({ error: 'A última unidade ativa não pode ser arquivada.' });
      }
      const [archived] = await db
        .update(units)
        .set({ active: false })
        .where(eq(units.id, unitId))
        .returning();
      await logConfigAudit(req, 'UNIT_ARCHIVED', 'unit', unitId, {
        code: archived.code,
        name: archived.name,
        active: false,
      });
      res.json({ ok: true, unit: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar unidade.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 4. INSTÂNCIAS UAZAPI MULTI-GRUPO / MULTI-SETOR / COLABORADOR + HISTÓRICO
  // ---------------------------------------------------------------------------
  app.post('/api/config/uazapi/instances/save', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const body = (req.body || {}) as {
        id?: number | null;
        unitId?: number;
        label?: string;
        uazapiInstanceId?: string;
        uazapiServerUrl?: string;
        defaultPhone?: string;
        token?: string;
        allowedGroupIds?: number[];
        allowedModules?: string[];
        assignedCollaboratorId?: number | null;
        isDefaultForUnit?: boolean;
        active?: boolean;
      };

      const label = String(body.label || 'Atendimento').trim();
      const instanceId = String(body.uazapiInstanceId || '').trim();
      const serverUrl = String(body.uazapiServerUrl || DEFAULT_UAZAPI_SERVER_URL)
        .trim()
        .replace(/\/$/, '');
      await assertSafeExternalUrl(serverUrl, { allowHttp: false });
      const unitId = parsePositiveIntId(body.unitId ?? req.activeUnitId ?? 1) || req.activeUnitId || 1;
      const defaultPhone = String(body.defaultPhone || '').trim();
      const allowedGroupIds = Array.isArray(body.allowedGroupIds)
        ? body.allowedGroupIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
        : [];
      const allowedModules = Array.isArray(body.allowedModules) && body.allowedModules.length > 0
        ? body.allowedModules.map((m) => String(m))
        : ['prospection', 'admission', 'collection'];
      const assignedCollaboratorId = body.assignedCollaboratorId ? Number(body.assignedCollaboratorId) : null;
      const isDefaultForUnit = Boolean(body.isDefaultForUnit);
      const active = body.active !== false;

      if (!instanceId) {
        return res.status(400).json({ error: 'ID da instância UaZapi é obrigatório.' });
      }

      if (isDefaultForUnit) {
        await db
          .update(unitWhatsappCredentials)
          .set({ isDefaultForUnit: false })
          .where(eq(unitWhatsappCredentials.unitId, unitId));
      }

      if (body.id !== undefined && body.id !== null) {
        const instDbId = parsePositiveIntId(body.id);
        if (!instDbId) return res.status(400).json({ error: 'ID de instância inválido.' });
        const existingRows = await db
          .select()
          .from(unitWhatsappCredentials)
          .where(eq(unitWhatsappCredentials.id, instDbId))
          .limit(1);
        const existing = existingRows[0];
        if (!existing) {
          return res.status(404).json({ error: 'Instância UaZapi não encontrada.' });
        }

        const newTokenPlain = String(body.token || '').trim();
        const encryptedToken = newTokenPlain
          ? encryptUazapiToken(newTokenPlain)
          : existing.uazapiTokenEncrypted;

        let connected = existing.isConnected;
        let connectedPhone = existing.connectedPhone;
        let profileName = existing.profileName;
        let webhookRegisteredAt = existing.webhookRegisteredAt;
        let webhookUrl = existing.webhookUrl;
        let webhookLastError = existing.webhookLastError;

        if (newTokenPlain) {
          const probe = await getUazapiInstanceStatus({
            serverUrl,
            token: newTokenPlain,
            instanceId,
          });
          if (probe.ok) {
            connected = probe.connected;
            connectedPhone = probe.connectedPhone || connectedPhone;
            profileName = probe.profileName || profileName;
            const baseUrl = resolvePublicBaseUrl(req);
            const hookSecret = getUazapiWebhookSecret() || newTokenPlain;
            const reg = await registerUazapiWebhook(
              { serverUrl, token: newTokenPlain, instanceId },
              `${baseUrl}/api/integrations/uazapi/webhook?token=${encodeURIComponent(hookSecret)}`
            ).catch(() => ({ ok: false, status: 0, detail: 'Webhook pendente' }));
            webhookUrl = `${baseUrl}/api/integrations/uazapi/webhook`;
            if (reg.ok) {
              webhookRegisteredAt = new Date();
              webhookLastError = null;
            }
          }
        }

        const [updated] = await db
          .update(unitWhatsappCredentials)
          .set({
            unitId,
            label,
            uazapiInstanceId: instanceId,
            uazapiServerUrl: serverUrl,
            uazapiTokenEncrypted: encryptedToken,
            defaultPhone,
            connectedPhone,
            profileName,
            isConnected: connected,
            allowedGroupIds,
            allowedModules,
            assignedCollaboratorId,
            isDefaultForUnit,
            active,
            webhookUrl,
            webhookRegisteredAt,
            webhookLastError,
            updatedAt: new Date(),
          })
          .where(eq(unitWhatsappCredentials.id, existing.id))
          .returning();

        await logConfigAudit(
          req,
          newTokenPlain ? 'UAZAPI_INSTANCE_CREDENTIALS_UPDATED' : 'UAZAPI_INSTANCE_UPDATED',
          'uazapi_instance',
          updated.uazapiInstanceId,
          {
            unitId,
            label,
            allowedGroupIds,
            allowedModules,
            assignedCollaboratorId,
            tokenReplaced: Boolean(newTokenPlain),
          },
          unitId
        );

        return res.json({ ok: true, instanceId: updated.uazapiInstanceId });
      } else {
        const plainToken = String(body.token || '').trim();
        if (!plainToken) {
          return res.status(400).json({ error: 'Token da instância UaZapi é obrigatório no cadastro inicial.' });
        }

        const dup = await db
          .select()
          .from(unitWhatsappCredentials)
          .where(eq(unitWhatsappCredentials.uazapiInstanceId, instanceId))
          .limit(1);
        if (dup[0]) {
          return res.status(409).json({ error: `Já existe uma instância cadastrada com o ID "${instanceId}".` });
        }

        const probe = await getUazapiInstanceStatus({
          serverUrl,
          token: plainToken,
          instanceId,
        });

        const baseUrl = resolvePublicBaseUrl(req);
        const hookSecret = getUazapiWebhookSecret() || plainToken;
        let webhookRegisteredAt: Date | null = null;
        let webhookLastError: string | null = null;

        if (probe.ok) {
          const reg = await registerUazapiWebhook(
            { serverUrl, token: plainToken, instanceId },
            `${baseUrl}/api/integrations/uazapi/webhook?token=${encodeURIComponent(hookSecret)}`
          ).catch(() => ({ ok: false, status: 0, detail: 'Falha de rede ao registrar webhook' }));
          if (reg.ok) {
            webhookRegisteredAt = new Date();
          } else {
            webhookLastError = reg.detail || 'Não foi possível registrar webhook automaticamente';
          }
        } else {
          webhookLastError = probe.error || 'Servidor UaZapi inacessível no momento do cadastro';
        }

        const [created] = await db
          .insert(unitWhatsappCredentials)
          .values({
            unitId,
            label,
            uazapiInstanceId: instanceId,
            uazapiServerUrl: serverUrl,
            uazapiTokenEncrypted: encryptUazapiToken(plainToken),
            defaultPhone,
            connectedPhone: probe.connectedPhone || null,
            profileName: probe.profileName || null,
            isConnected: probe.connected,
            allowedGroupIds,
            allowedModules,
            assignedCollaboratorId,
            isDefaultForUnit,
            active,
            webhookUrl: `${baseUrl}/api/integrations/uazapi/webhook`,
            webhookRegisteredAt,
            webhookLastError,
          })
          .returning();

        await logConfigAudit(
          req,
          'UAZAPI_INSTANCE_CREATED',
          'uazapi_instance',
          created.uazapiInstanceId,
          {
            unitId,
            label,
            allowedGroupIds,
            allowedModules,
            connected: probe.connected,
          },
          unitId
        );

        return res.json({
          ok: true,
          instanceId: created.uazapiInstanceId,
          probeOk: probe.ok,
          probeConnected: probe.connected,
          warning: !probe.ok ? probe.error : null,
        });
      }
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar instância UaZapi.') });
    }
  });

  app.delete('/api/config/uazapi/instances/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de instância inválido.' });
      const force = req.query.force === 'true';
      const rows = await db
        .select()
        .from(unitWhatsappCredentials)
        .where(eq(unitWhatsappCredentials.id, id))
        .limit(1);
      const target = rows[0];
      if (!target) {
        return res.status(404).json({ error: 'Instância UaZapi não encontrada.' });
      }

      const plainToken = decryptUazapiToken(target.uazapiTokenEncrypted);
      if (plainToken && target.isConnected && !force) {
        const disc = await disconnectUazapiInstance({
          serverUrl: target.uazapiServerUrl || DEFAULT_UAZAPI_SERVER_URL,
          token: plainToken,
          instanceId: target.uazapiInstanceId,
        }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : 'Falha de rede' }));

        if (!disc.ok) {
          return res.status(502).json({
            ok: false,
            canForceLocal: true,
            error: `Não foi possível encerrar a sessão remota no provedor (${disc.error}). Deseja forçar a remoção local das credenciais?`,
          });
        }
      }

      const [archived] = await db
        .update(unitWhatsappCredentials)
        .set({ active: false, isConnected: false, updatedAt: new Date() })
        .where(eq(unitWhatsappCredentials.id, id))
        .returning();
      await logConfigAudit(
        req,
        'UAZAPI_INSTANCE_ARCHIVED',
        'uazapi_instance',
        target.uazapiInstanceId,
        { label: target.label, unitId: target.unitId, forced: force, active: false },
        target.unitId
      );

      res.json({ ok: true, instance: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar instância UaZapi.') });
    }
  });

  // Histórico Paginado de Mensagens UaZapi (50 por página)
  app.get('/api/config/uazapi/history', requireAuth, requireModule('config'), async (req: AuthRequest, res) => {
    try {
      const page = Math.max(1, Number(req.query.page || 1));
      const pageSize = 50;
      const phoneQ = String(req.query.phone || '').replace(/\D/g, '');
      const directionQ = String(req.query.direction || 'all');
      const instanceQ = String(req.query.instanceId || '').trim();
      const fromQ = String(req.query.from || '').trim();
      const toQ = String(req.query.to || '').trim();
      const allowedUnits = getAllowedUnitIds(req);

      const [allThreads, allMsgs, allUnits, allCreds, allCollabs] = await Promise.all([
        db.select().from(whatsappThreads).where(eq(whatsappThreads.provider, 'uazapi')),
        db.select().from(whatsappMessages).orderBy(desc(whatsappMessages.createdAt)),
        db.select().from(units),
        db.select().from(unitWhatsappCredentials),
        db.select({ id: collaborators.id, name: collaborators.name }).from(collaborators),
      ]);

      const scopedThreads = allowedUnits === null ? allThreads : allThreads.filter((t) => allowedUnits.includes(t.unitId));
      const threadMap = new Map(scopedThreads.map((t) => [t.id, t]));
      const unitMap = new Map(allUnits.map((u) => [u.id, u]));
      const collabMap = new Map(allCollabs.map((c) => [c.id, c.name]));
      const instOpMap = new Map(
        allCreds.map((c) => [
          c.uazapiInstanceId,
          (c.assignedCollaboratorId ? collabMap.get(c.assignedCollaboratorId) : null) || c.profileName || c.label || '',
        ])
      );

      const fromTs = fromQ ? new Date(`${fromQ}T00:00:00`).getTime() : null;
      const toTs = toQ ? new Date(`${toQ}T23:59:59.999`).getTime() : null;

      const filtered = allMsgs
        .filter((m) => {
          const th = threadMap.get(m.threadId);
          if (!th) return false;
          if (phoneQ && !th.contactPhone.replace(/\D/g, '').includes(phoneQ)) return false;
          if (directionQ !== 'all' && m.direction !== directionQ) return false;
          if (instanceQ && (th.uazapiInstanceId || '') !== instanceQ) return false;
          const ts = new Date(m.createdAt).getTime();
          if (fromTs && !Number.isNaN(fromTs) && ts < fromTs) return false;
          if (toTs && !Number.isNaN(toTs) && ts > toTs) return false;
          return true;
        })
        .map((m) => {
          const th = threadMap.get(m.threadId)!;
          const u = unitMap.get(th.unitId);
          const fallbackInstOp = th.uazapiInstanceId ? instOpMap.get(th.uazapiInstanceId) || '' : '';
          const cleanSender = m.senderName && m.senderName !== 'Consultor UaZapi' ? m.senderName : '';
          const resolvedOperator =
            (m.operatorName && m.operatorName !== 'Consultor UaZapi' ? m.operatorName : '') ||
            (m.direction === 'outbound' ? cleanSender : '') ||
            (th.operatorName && th.operatorName !== 'Consultor UaZapi' ? th.operatorName : '') ||
            fallbackInstOp ||
            'Operador UaZapi';
          return {
            id: m.id,
            createdAt: m.createdAt,
            phone: toPlus55UnmaskedPhone(th.contactPhone) || th.contactPhone,
            contactName: th.contactName,
            direction: m.direction,
            contentType: m.contentType,
            body: m.body,
            attachmentName: m.attachmentName,
            deletedInOrigin: m.deletedInOrigin,
            operatorName: resolvedOperator,
            senderName: cleanSender || (m.direction === 'outbound' ? resolvedOperator : th.contactName),
            unitName: u ? `${u.code} · ${u.name}` : `Unidade #${th.unitId}`,
            instanceId: th.uazapiInstanceId || 'default',
            importedAt: m.createdAt,
          };
        });

      const total = filtered.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const rows = filtered.slice((page - 1) * pageSize, page * pageSize);

      res.json({
        total,
        page,
        pageSize,
        totalPages,
        rows,
        importState: uazapiImportState,
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar histórico UaZapi.') });
    }
  });

  app.get('/api/config/uazapi/global-config', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
    try {
      const summary = await getUazapiGlobalPersistedSummary();
      res.json(summary);
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao ler configuração global UaZapi.') });
    }
  });

  app.put('/api/config/uazapi/global-config', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { defaultServerUrl, adminToken, webhookSecret, clearAdminToken, clearWebhookSecret } = (req.body || {}) as {
        defaultServerUrl?: string;
        adminToken?: string;
        webhookSecret?: string;
        clearAdminToken?: boolean;
        clearWebhookSecret?: boolean;
      };
      if (defaultServerUrl && defaultServerUrl.trim()) {
        await assertSafeExternalUrl(defaultServerUrl.trim(), { allowHttp: false });
      }
      const saved = await saveUazapiGlobalPersistedConfig({
        defaultServerUrl,
        adminToken,
        webhookSecret,
        clearAdminToken: Boolean(clearAdminToken),
        clearWebhookSecret: Boolean(clearWebhookSecret),
        updatedBy: req.authUser?.name,
      });
      await logConfigAudit(req, 'UAZAPI_GLOBAL_CONFIG_SAVED', 'integration', 'uazapi_global', {
        defaultServerUrl: saved.defaultServerUrl,
        hasAdminToken: saved.hasAdminToken,
        hasWebhookSecret: saved.hasWebhookSecret,
      });
      res.json({ ok: true, config: saved });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar configuração global UaZapi.') });
    }
  });

  app.get('/api/config/gotalk/credentials', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
    try {
      const summary = await getGotalkPersistedCredentialsSummary();
      res.json(summary);
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar credenciais GoTalk.') });
    }
  });

  app.put('/api/config/gotalk/credentials', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { baseUrl, login, password, webhookSecret, clearWebhookSecret } = (req.body || {}) as {
        baseUrl?: string;
        login?: string;
        password?: string;
        webhookSecret?: string;
        clearWebhookSecret?: boolean;
      };
      if (baseUrl && baseUrl.trim()) {
        await assertSafeExternalUrl(baseUrl.trim(), { allowHttp: false });
      }
      const saved = await saveGotalkPersistedCredentials({
        baseUrl,
        login,
        password,
        webhookSecret,
        clearWebhookSecret: Boolean(clearWebhookSecret),
        updatedBy: req.authUser?.name,
      });
      await logConfigAudit(req, 'GOTALK_CREDENTIALS_SAVED', 'integration', 'gotalk_credentials', {
        baseUrl: saved.baseUrl,
        login: saved.login,
        hasPassword: saved.hasPassword,
        hasWebhookSecret: saved.hasWebhookSecret,
      });
      res.json({ ok: true, credentials: saved });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar credenciais GoTalk.') });
    }
  });

  app.get('/api/config/infosimples', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
    try {
      const status = await getInfosimplesSafeStatus();
      res.json(status);
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar configuração InfoSimples.') });
    }
  });

  app.put('/api/config/infosimples', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { queryType, endpointUrl, apiToken, loginCpf, loginSenha, clearCredentials } = (req.body || {}) as {
        queryType?: 'possuidor' | 'completa';
        endpointUrl?: string;
        apiToken?: string;
        loginCpf?: string;
        loginSenha?: string;
        clearCredentials?: boolean;
      };
      const normalizedType =
        queryType === 'completa' || queryType === 'possuidor' ? queryType : undefined;
      const saved = await saveInfosimplesConfig({
        queryType: normalizedType,
        endpointUrl,
        apiToken,
        loginCpf,
        loginSenha,
        clearCredentials: Boolean(clearCredentials),
        updatedBy: req.authUser?.name || req.authUser?.email || 'Administrador',
      });
      await logConfigAudit(req, 'INFOSIMPLES_CONFIG_SAVED', 'integration', 'infosimples_senatran', {
        configured: saved.configured,
        queryType: saved.queryType,
        hasToken: saved.hasToken,
        hasGovBrLogin: saved.hasGovBrLogin,
        endpointUrl: saved.endpointUrl,
      });
      res.json({ ok: true, config: saved });
    } catch (error) {
      res.status(400).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar configuração InfoSimples.') });
    }
  });

  app.get('/api/config/uazapi/import-status', requireAuth, (_req, res) => {
    res.json({ importState: uazapiImportState });
  });

  app.post('/api/config/uazapi/import-history', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    if (uazapiImportState.running) {
      return res.json({ ok: true, alreadyRunning: true, importState: uazapiImportState });
    }

    uazapiImportState.running = true;
    uazapiImportState.chatsProcessed = 0;
    uazapiImportState.totalChats = 0;
    uazapiImportState.messagesInserted = 0;
    uazapiImportState.startedAt = new Date().toISOString();
    uazapiImportState.finishedAt = null;
    uazapiImportState.lastError = null;

    try {
      const [dbCreds, allCollabs] = await Promise.all([
        db.select().from(unitWhatsappCredentials),
        db.select({ id: collaborators.id, name: collaborators.name }).from(collaborators),
      ]);
      const collabNameMap = new Map(allCollabs.map((c) => [c.id, c.name]));
      const activeCreds: Array<UazapiCredentials & { operatorHint: string }> = [];

      for (const row of dbCreds) {
        if (!row.active) continue;
        const tok = decryptUazapiToken(row.uazapiTokenEncrypted);
        if (tok) {
          const opHint =
            (row.assignedCollaboratorId ? collabNameMap.get(row.assignedCollaboratorId) : null) ||
            row.profileName ||
            row.label ||
            req.authUser?.name ||
            'Operador UaZapi';
          activeCreds.push({
            unitId: row.unitId,
            instanceId: row.uazapiInstanceId,
            label: row.label,
            serverUrl: row.uazapiServerUrl || getDefaultUazapiServerUrl(),
            token: tok,
            operatorHint: opHint,
          });
        }
      }

      const envToken = process.env.UAZAPI_TOKEN?.trim();
      if (activeCreds.length === 0 && envToken) {
        activeCreds.push({
          unitId: req.activeUnitId || 1,
          instanceId: process.env.UAZAPI_INSTANCE_ID?.trim() || 'default-env',
          label: 'Instância Padrão',
          serverUrl: getDefaultUazapiServerUrl(),
          token: envToken,
          operatorHint: req.authUser?.name || 'Operador UaZapi',
        });
      }

      if (activeCreds.length === 0) {
        uazapiImportState.running = false;
        uazapiImportState.finishedAt = new Date().toISOString();
        uazapiImportState.lastError = 'Nenhuma instância UaZapi configurada com token ativo.';
        return res.status(400).json({ ok: false, error: uazapiImportState.lastError, importState: uazapiImportState });
      }

      const [allThreads, allClients, firstUnit] = await Promise.all([
        db.select().from(whatsappThreads),
        db.select({ id: clients.id, fullName: clients.fullName, phone: clients.phone, whatsapp: clients.whatsapp, unitId: clients.unitId }).from(clients),
        db.select().from(units).orderBy(units.id).limit(1),
      ]);

      const discoveredChats: Array<{
        creds: UazapiCredentials & { operatorHint: string };
        chat: { chatId: string; name: string; phone: string; unreadCount: number; lastMessagePreview: string };
      }> = [];

      for (const creds of activeCreds) {
        const list = await findUazapiChats(creds, 35, 0).catch(() => []);
        for (const c of list) {
          discoveredChats.push({ creds, chat: c });
        }
      }

      uazapiImportState.totalChats = discoveredChats.length;

      for (const { creds, chat } of discoveredChats) {
        const matchedClient =
          allClients.find((c) => c.unitId === creds.unitId && (phonesMatchBR(c.whatsapp, chat.phone) || phonesMatchBR(c.phone, chat.phone))) ||
          allClients.find((c) => phonesMatchBR(c.whatsapp, chat.phone) || phonesMatchBR(c.phone, chat.phone));
        const unmaskedPhone = toPlus55UnmaskedPhone(chat.phone) || normalizePhone(chat.phone) || chat.phone;
        let thread = allThreads.find((t) => phonesMatchBR(t.contactPhone, chat.phone) && t.provider === 'uazapi');
        if (!thread) {
          const [created] = await db
            .insert(whatsappThreads)
            .values({
              unitId: creds.unitId || matchedClient?.unitId || firstUnit[0]?.id || 1,
              clientId: matchedClient?.id ?? null,
              contactName: matchedClient?.fullName || chat.name || unmaskedPhone,
              contactPhone: unmaskedPhone,
              provider: 'uazapi',
              uazapiInstanceId: creds.instanceId || null,
              operatorName: creds.operatorHint,
              unreadCount: chat.unreadCount,
              lastMessagePreview: chat.lastMessagePreview || 'Importado via Histórico UaZapi',
              updatedAt: new Date(),
            })
            .returning();
          thread = created;
          allThreads.push(created);
        } else {
          await db
            .update(whatsappThreads)
            .set({
              clientId: thread.clientId ?? matchedClient?.id ?? null,
              contactPhone: unmaskedPhone,
              operatorName: thread.operatorName || creds.operatorHint,
              uazapiInstanceId: creds.instanceId || thread.uazapiInstanceId,
            })
            .where(eq(whatsappThreads.id, thread.id));
        }

        const msgs = await findUazapiMessages(creds, chat.chatId, 25).catch(() => []);
        for (const m of msgs) {
          if (!m.body) continue;
          const msgOpName =
            (m.operatorName && m.operatorName !== 'Consultor UaZapi' ? m.operatorName : '') ||
            (m.fromMe && m.senderName && m.senderName !== 'Consultor UaZapi' ? m.senderName : '') ||
            creds.operatorHint ||
            req.authUser?.name ||
            'Operador UaZapi';
          const dup = await db
            .select({ id: whatsappMessages.id })
            .from(whatsappMessages)
            .where(eq(whatsappMessages.externalMessageId, m.id))
            .limit(1);
          if (dup[0]) continue;
          await db.insert(whatsappMessages).values({
            threadId: thread.id,
            externalMessageId: m.id,
            direction: m.fromMe ? 'outbound' : 'inbound',
            contentType: m.type,
            body: m.body,
            ackStatus: m.fromMe ? 2 : null,
            deliveryProvider: 'uazapi',
            deliveryStatus: m.fromMe ? 'sent' : 'received',
            operatorName: msgOpName,
            senderName: m.fromMe
              ? msgOpName
              : m.senderName || matchedClient?.fullName || chat.name || unmaskedPhone,
            createdAt: new Date(m.timestampMs),
          });
          uazapiImportState.messagesInserted += 1;
        }
        uazapiImportState.chatsProcessed += 1;
      }

      uazapiImportState.running = false;
      uazapiImportState.finishedAt = new Date().toISOString();

      await logConfigAudit(req, 'UAZAPI_FULL_HISTORY_IMPORTED', 'integration', 'uazapi_history', {
        chatsProcessed: uazapiImportState.chatsProcessed,
        messagesInserted: uazapiImportState.messagesInserted,
      });

      res.json({ ok: true, importState: uazapiImportState });
    } catch (error) {
      uazapiImportState.running = false;
      uazapiImportState.finishedAt = new Date().toISOString();
      uazapiImportState.lastError = sanitizeErrorMessage(error, 'Erro durante importação UaZapi.');
      res.status(500).json({ ok: false, error: uazapiImportState.lastError, importState: uazapiImportState });
    }
  });

  // ---------------------------------------------------------------------------
  // 5. MENSAGENS GOTALK, CANAIS CRUD, MENUS CHATBOT & ATENDIMENTOS
  // ---------------------------------------------------------------------------
  app.get('/api/config/gotalk/messages', requireAuth, requireModule('config'), async (req: AuthRequest, res) => {
    try {
      const page = Math.max(1, Number(req.query.page || 1));
      const pageSize = 50;
      const channelId = req.query.channelId ? Number(req.query.channelId) : null;
      const operatorQ = String(req.query.operator || '').trim().toLowerCase();
      const contactQ = String(req.query.contact || '').trim().toLowerCase();
      const phoneQ = String(req.query.phone || '').replace(/\D/g, '');
      const directionQ = String(req.query.direction || 'all');
      const sortBy = String(req.query.sortBy || 'createdAt');
      const sortDir = String(req.query.sortDir || 'desc') === 'asc' ? 1 : -1;

      const allowedUnits = getAllowedUnitIds(req);
      const [threads, msgs, allClients, channels] = await Promise.all([
        db.select().from(whatsappThreads).where(eq(whatsappThreads.provider, 'gotalk')),
        db.select().from(whatsappMessages).orderBy(desc(whatsappMessages.createdAt)),
        db.select({ id: clients.id, fullName: clients.fullName }).from(clients),
        db.select().from(gotalkChannels),
      ]);

      const scopedThreads = allowedUnits === null ? threads : threads.filter((t) => allowedUnits.includes(t.unitId));
      const threadMap = new Map(scopedThreads.map((t) => [t.id, t]));
      const clientMap = new Map(allClients.map((c) => [c.id, c.fullName]));
      const channelMap = new Map(channels.map((c) => [c.id, c.name]));

      const enriched = msgs
        .filter((m) => threadMap.has(m.threadId))
        .map((m) => {
          const th = threadMap.get(m.threadId)!;
          const clientName = th.clientId ? clientMap.get(th.clientId) || null : null;
          const channelName = th.channelDbId ? channelMap.get(th.channelDbId) || 'GoTalk Oficial' : 'GoTalk Principal';
          return {
            id: m.id,
            threadId: m.threadId,
            channelDbId: th.channelDbId,
            channelName,
            createdAt: m.createdAt,
            direction: m.direction,
            phone: th.contactPhone,
            contactName: th.contactName,
            clientName,
            operatorName: m.operatorName || th.operatorName || m.senderName,
            department: m.department || th.department || 'Atendimento',
            contentType: m.contentType,
            body: m.body,
            mediaUrl: m.mediaUrl || m.attachmentUrl,
            attachmentName: m.attachmentName,
            attachmentMimeType: m.attachmentMimeType,
            iviAudioTranscript: m.iviAudioTranscript,
            ackStatus: m.ackStatus,
            deletedInOrigin: m.deletedInOrigin,
          };
        })
        .filter((row) => {
          if (channelId && row.channelDbId !== channelId) return false;
          if (directionQ !== 'all' && row.direction !== directionQ) return false;
          if (phoneQ && !row.phone.replace(/\D/g, '').includes(phoneQ)) return false;
          if (operatorQ && !(row.operatorName || '').toLowerCase().includes(operatorQ)) return false;
          if (contactQ) {
            const hay = `${row.contactName} ${row.clientName || ''}`.toLowerCase();
            if (!hay.includes(contactQ)) return false;
          }
          return true;
        });

      enriched.sort((a, b) => {
        if (sortBy === 'phone') return a.phone.localeCompare(b.phone) * sortDir;
        if (sortBy === 'contact') return a.contactName.localeCompare(b.contactName, 'pt-BR') * sortDir;
        if (sortBy === 'operator') return (a.operatorName || '').localeCompare(b.operatorName || '', 'pt-BR') * sortDir;
        if (sortBy === 'direction') return a.direction.localeCompare(b.direction) * sortDir;
        if (sortBy === 'type') return a.contentType.localeCompare(b.contentType) * sortDir;
        return (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * sortDir;
      });

      const total = enriched.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const rows = enriched.slice((page - 1) * pageSize, page * pageSize);

      res.json({ total, page, pageSize, totalPages, rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar mensagens GoTalk.') });
    }
  });

  app.get('/api/config/gotalk/phone-history/:phone', requireAuth, requireModule('config'), async (req: AuthRequest, res) => {
    try {
      const rawPhone = String(req.params.phone || '');
      const page = Math.max(1, Number(req.query.page || 1));
      const pageSize = 50;
      const allowedUnits = getAllowedUnitIds(req);

      const [threads, msgs] = await Promise.all([
        db.select().from(whatsappThreads),
        db.select().from(whatsappMessages).orderBy(asc(whatsappMessages.createdAt)),
      ]);

      const matchingThreads = threads.filter(
        (t) => phonesMatchBR(t.contactPhone, rawPhone) && (allowedUnits === null || allowedUnits.includes(t.unitId))
      );
      const threadIds = new Set(matchingThreads.map((t) => t.id));
      const threadMap = new Map(matchingThreads.map((t) => [t.id, t]));

      const allForPhone = msgs
        .filter((m) => threadIds.has(m.threadId))
        .map((m) => {
          const th = threadMap.get(m.threadId)!;
          return {
            id: m.id,
            threadId: m.threadId,
            createdAt: m.createdAt,
            direction: m.direction,
            phone: th.contactPhone,
            contactName: th.contactName,
            operatorName: m.operatorName || th.operatorName || m.senderName,
            department: m.department || th.department || 'Atendimento',
            contentType: m.contentType,
            body: m.body,
            mediaUrl: m.mediaUrl || m.attachmentUrl,
            attachmentName: m.attachmentName,
            iviAudioTranscript: m.iviAudioTranscript,
            ackStatus: m.ackStatus,
            deletedInOrigin: m.deletedInOrigin,
          };
        });

      const total = allForPhone.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const rows = allForPhone.slice((page - 1) * pageSize, page * pageSize);

      res.json({
        phone: rawPhone,
        contactName: matchingThreads[0]?.contactName || rawPhone,
        total,
        page,
        pageSize,
        totalPages,
        rows,
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar histórico do telefone.') });
    }
  });

  // Canais GoTalk CRUD
  app.post('/api/config/gotalk/channels', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { name, phoneNumber, unitId, notes, isPrimary, isActive } = (req.body || {}) as {
        name?: string;
        phoneNumber?: string;
        unitId?: number | null;
        notes?: string;
        isPrimary?: boolean;
        isActive?: boolean;
      };
      if (!name?.trim()) {
        return res.status(400).json({ error: 'Nome do canal GoTalk é obrigatório.' });
      }
      const parsedUnitId = unitId ? parsePositiveIntId(unitId) : null;
      if (unitId && !parsedUnitId) return res.status(400).json({ error: 'ID de unidade inválido.' });
      const created = await db.transaction(async (tx) => {
        if (isPrimary) {
          await tx.update(gotalkChannels).set({ isPrimary: false });
        }
        const [row] = await tx
          .insert(gotalkChannels)
          .values({
            name: name.trim(),
            phoneNumber: phoneNumber?.trim() || null,
            unitId: parsedUnitId,
            notes: String(notes || '').trim(),
            isPrimary: Boolean(isPrimary),
            isActive: isActive !== false,
          })
          .returning();
        return row;
      });

      await logConfigAudit(req, 'GOTALK_CHANNEL_CREATED', 'gotalk_channel', created.id, {
        name: created.name,
        isPrimary: created.isPrimary,
      });

      res.json({
        channel: {
          id: created.id,
          name: created.name,
          phoneNumber: created.phoneNumber,
          unitId: created.unitId,
          notes: created.notes,
          isPrimary: created.isPrimary,
          isActive: created.isActive,
        },
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar canal GoTalk.') });
    }
  });

  app.put('/api/config/gotalk/channels/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de canal inválido.' });
      const { name, phoneNumber, unitId, notes, isPrimary, isActive } = (req.body || {}) as {
        name?: string;
        phoneNumber?: string;
        unitId?: number | null;
        notes?: string;
        isPrimary?: boolean;
        isActive?: boolean;
      };
      if (!name?.trim()) {
        return res.status(400).json({ error: 'Nome do canal GoTalk é obrigatório.' });
      }
      const parsedUnitId = unitId ? parsePositiveIntId(unitId) : null;
      if (unitId && !parsedUnitId) return res.status(400).json({ error: 'ID de unidade inválido.' });

      const updated = await db.transaction(async (tx) => {
        const [exists] = await tx.select({ id: gotalkChannels.id }).from(gotalkChannels).where(eq(gotalkChannels.id, id)).limit(1);
        if (!exists) return null;
        if (isPrimary) {
          await tx.update(gotalkChannels).set({ isPrimary: false });
        }
        const [row] = await tx
          .update(gotalkChannels)
          .set({
            name: name.trim(),
            phoneNumber: phoneNumber?.trim() || null,
            unitId: parsedUnitId,
            notes: String(notes || '').trim(),
            isPrimary: Boolean(isPrimary),
            isActive: isActive !== false,
            updatedAt: new Date(),
          })
          .where(eq(gotalkChannels.id, id))
          .returning();
        return row || null;
      });
      if (!updated) return res.status(404).json({ error: 'Canal GoTalk não encontrado.' });

      await logConfigAudit(req, 'GOTALK_CHANNEL_UPDATED', 'gotalk_channel', id, { name: updated.name });
      res.json({
        channel: {
          id: updated.id,
          name: updated.name,
          phoneNumber: updated.phoneNumber,
          unitId: updated.unitId,
          notes: updated.notes,
          isPrimary: updated.isPrimary,
          isActive: updated.isActive,
        },
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar canal GoTalk.') });
    }
  });

  app.patch('/api/config/gotalk/channels/:id/toggle', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de canal inválido.' });
      const rows = await db.select().from(gotalkChannels).where(eq(gotalkChannels.id, id)).limit(1);
      if (!rows[0]) return res.status(404).json({ error: 'Canal não localizado.' });
      const [updated] = await db
        .update(gotalkChannels)
        .set({ isActive: !rows[0].isActive, updatedAt: new Date() })
        .where(eq(gotalkChannels.id, id))
        .returning();
      res.json({ ok: true, isActive: updated.isActive });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao alternar canal.') });
    }
  });

  app.delete('/api/config/gotalk/channels/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de canal inválido.' });
      const [archived] = await db
        .update(gotalkChannels)
        .set({ isActive: false, updatedAt: new Date() })
        .where(eq(gotalkChannels.id, id))
        .returning();
      if (!archived) return res.status(404).json({ error: 'Canal GoTalk não encontrado.' });
      await logConfigAudit(req, 'GOTALK_CHANNEL_ARCHIVED', 'gotalk_channel', id, {
        name: archived.name,
        phoneNumber: archived.phoneNumber,
        isActive: false,
      }, archived.unitId);
      res.json({ ok: true, channel: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar canal GoTalk.') });
    }
  });

  app.post('/api/config/gotalk/channels/discover-suggestions', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
    try {
      const existing = await db.select().from(gotalkChannels);
      const existingPhones = new Set(existing.map((c) => (c.phoneNumber || '').replace(/\D/g, '')).filter(Boolean));
      const existingNames = new Set(existing.map((c) => c.name.toLowerCase()));

      let remote: Array<{ channelId: string; name: string; phone: string | null; isPrimary: boolean }> = [];
      try {
        remote = await fetchGotalkAllChannels();
      } catch {
        remote = [];
      }

      const suggestions = remote
        .filter((r) => {
          const cleanP = (r.phone || '').replace(/\D/g, '');
          if (cleanP && existingPhones.has(cleanP)) return false;
          if (existingNames.has(r.name.toLowerCase())) return false;
          return true;
        })
        .map((r, idx) => ({
          suggestionKey: `sug_${idx}_${r.name}`,
          name: r.name,
          phoneNumber: r.phone || '',
          isPrimary: existing.length === 0 && (r.isPrimary || idx === 0),
        }));

      res.json({
        ok: true,
        existingCount: existing.length,
        suggestions,
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao buscar sugestões de canais GoTalk.') });
    }
  });

  // Menus do Chatbot (Somente Leitura em Árvore — Seção 7.5 do Manual)
  app.get('/api/config/gotalk/chatbot-menus', requireAuth, requireModule('config'), async (_req: AuthRequest, res) => {
    const menus = [
      {
        id: 'menu_triagem_principal',
        title: 'URA Principal · Recepção FinancePro',
        description: 'Menu de boas-vindas e roteamento setorial automático no primeiro contato WhatsApp.',
        options: [
          {
            id: 'opt_1',
            key: '1',
            title: 'Quero reduzir parcelas / juros de financiamento',
            description: 'Encaminha para fila Comercial / Prospecção da unidade regional do DDD.',
            action: 'ROUTING_SECTOR:PROSPECTION',
            children: [
              {
                id: 'opt_1_1',
                key: '1.1',
                title: 'Financiamento de Veículo (Carro, Moto ou Caminhão)',
                description: 'Ativa coleta automática de Placa/Banco pela IA Ivi.',
                action: 'TAG_MODALITY:VEICULAR',
              },
              {
                id: 'opt_1_2',
                key: '1.2',
                title: 'Cartão de Crédito, Empréstimo ou Consignado',
                description: 'Solicita valor aproximado da dívida e banco credor.',
                action: 'TAG_MODALITY:BANCARIO',
              },
            ],
          },
          {
            id: 'opt_2',
            key: '2',
            title: 'Já sou cliente · Andamento Jurídico / Negociação',
            description: 'Consulta CPF no banco e apresenta status resumido antes de transferir.',
            action: 'ROUTING_SECTOR:LEGAL_NEGOTIATION',
            children: [],
          },
          {
            id: 'opt_3',
            key: '3',
            title: '2ª Via de Boleto / Financeiro e Acordos',
            description: 'Valida parcelas em aberto e direciona para célula Financeiro & Cobrança.',
            action: 'ROUTING_SECTOR:COLLECTION',
            children: [],
          },
        ],
      },
      {
        id: 'menu_plantao_urgencia',
        title: 'Menu Plantão · Busca e Apreensão',
        description: 'Fluxo prioritário para mandados urgentes identificados pelo cliente.',
        options: [
          {
            id: 'opt_u1',
            key: '1',
            title: 'Recebi notificação judicial ou oficial de justiça',
            description: 'Prioridade máxima — alerta imediato ao Setor Jurídico e Auditoria.',
            action: 'PRIORITY_ESCALATION:LEGAL_URGENT',
            children: [],
          },
        ],
      },
    ];
    res.json({ menus });
  });

  // Histórico de Atendimentos GoTalk (20 por página — Seção 7.6 do Manual)
  app.get('/api/config/gotalk/attendances', requireAuth, requireModule('config'), async (req: AuthRequest, res) => {
    try {
      const page = Math.max(1, Number(req.query.page || 1));
      const pageSize = 20;
      const typeFilter = String(req.query.type || 'all'); // 'all' | 'client' | 'bank'
      const unitFilter = req.query.unitId ? Number(req.query.unitId) : null;

      const allowedUnits = getAllowedUnitIds(req);
      if (unitFilter && allowedUnits !== null && !allowedUnits.includes(unitFilter)) {
        return res.status(403).json({ error: 'Sem permissão para consultar atendimentos desta unidade.' });
      }

      const [threads, msgs, allClients, allBankContacts, allBanks, allOps] = await Promise.all([
        db.select().from(whatsappThreads).where(eq(whatsappThreads.provider, 'gotalk')).orderBy(desc(whatsappThreads.updatedAt)),
        db.select().from(whatsappMessages).orderBy(asc(whatsappMessages.createdAt)),
        db.select({ id: clients.id, fullName: clients.fullName }).from(clients),
        db.select().from(bankContacts),
        db.select().from(banks),
        db.select().from(gotalkOperators),
      ]);

      const clientMap = new Map(allClients.map((c) => [c.id, c.fullName]));
      const bankMap = new Map(allBanks.map((b) => [b.id, b.name]));

      const items = threads
        .filter((t) => (allowedUnits === null || allowedUnits.includes(t.unitId)) && (!unitFilter || t.unitId === unitFilter))
        .map((t) => {
          const threadMsgs = msgs.filter((m) => m.threadId === t.id);
          const matchedBankContact = allBankContacts.find(
            (bc) => phonesMatchBR(bc.mobile, t.contactPhone) || phonesMatchBR(bc.phone, t.contactPhone)
          );
          const kind: 'client' | 'bank' = matchedBankContact ? 'bank' : 'client';
          const linkedLabel = matchedBankContact
            ? `${matchedBankContact.name} (${bankMap.get(matchedBankContact.bankId) || 'Banco'})`
            : t.clientId
            ? clientMap.get(t.clientId) || t.contactName
            : t.contactName;

          const matchedOp = allOps.find(
            (o) => o.name && t.operatorName && o.name.toLowerCase() === t.operatorName.toLowerCase()
          );

          return {
            id: t.id,
            unitId: t.unitId,
            contactName: t.contactName,
            linkedEntityLabel: linkedLabel,
            contactPhone: t.contactPhone,
            operatorName: t.operatorName || 'Fila Automática Ivi',
            collaboratorId: matchedOp?.collaboratorId || t.assignedOperatorId || null,
            department: t.department || 'Atendimento Geral',
            status: t.unreadCount > 0 ? 'Aberto (Pendente)' : 'Ativo',
            isOpen: true,
            type: kind,
            startedAt: threadMsgs[0]?.createdAt || t.updatedAt,
            lastMessageAt: threadMsgs[threadMsgs.length - 1]?.createdAt || t.updatedAt,
            messagesCount: threadMsgs.length,
            gotalkAttendanceId: t.gotalkAttendanceId,
          };
        })
        .filter((item) => typeFilter === 'all' || item.type === typeFilter);

      const total = items.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const rows = items.slice((page - 1) * pageSize, page * pageSize);

      res.json({ total, page, pageSize, totalPages, rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao carregar atendimentos GoTalk.') });
    }
  });

  app.get('/api/config/gotalk/attendances/:threadId/messages', requireAuth, requireModule('config'), async (req: AuthRequest, res) => {
    try {
      const threadId = parsePositiveIntId(req.params.threadId);
      if (!threadId) return res.status(400).json({ error: 'ID da conversa inválido.' });
      const [thread] = await db.select().from(whatsappThreads).where(eq(whatsappThreads.id, threadId)).limit(1);
      if (!thread) return res.status(404).json({ error: 'Atendimento não encontrado.' });
      if (!isUnitPermitted(req, thread.unitId)) {
        return res.status(403).json({ error: 'Sem permissão para ler mensagens desta unidade.' });
      }
      const offset = Math.max(0, Number(req.query.offset || 0));
      const limit = Math.min(100, Math.max(10, Number(req.query.limit || 100)));
      const allMsgs = await db
        .select()
        .from(whatsappMessages)
        .where(eq(whatsappMessages.threadId, threadId))
        .orderBy(asc(whatsappMessages.createdAt));

      res.json({
        total: allMsgs.length,
        offset,
        limit,
        messages: allMsgs.slice(offset, offset + limit),
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao carregar conversa do atendimento.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 6. GRUPOS DE ACESSO (RBAC + VÍNCULO DE NÚMEROS UAZAPI) & USUÁRIOS CRUD
  // ---------------------------------------------------------------------------
  app.post('/api/config/groups/save', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const body = (req.body || {}) as {
        id?: number | null;
        name?: string;
        description?: string;
        active?: boolean;
        modulePermissions?: Record<string, boolean>;
        fieldPermissions?: Record<string, Record<string, 'edit' | 'read' | 'hidden'>>;
        documentPermissions?: DocumentPermissionGroupMatrix;
        uazapiInstanceIds?: number[];
      };

      const name = String(body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Nome do grupo é obrigatório.' });

      let savedGroup;
      if (body.id !== undefined && body.id !== null) {
        const groupId = parsePositiveIntId(body.id);
        if (!groupId) return res.status(400).json({ error: 'ID do grupo inválido.' });
        const [updated] = await db
          .update(userGroups)
          .set({
            name,
            description: String(body.description || '').trim(),
            active: body.active !== false,
            ...(body.modulePermissions ? { modulePermissions: body.modulePermissions } : {}),
            ...(body.fieldPermissions ? { fieldPermissions: body.fieldPermissions } : {}),
            ...(body.documentPermissions
              ? { documentPermissions: normalizeDocPermissionMatrix(body.documentPermissions) }
              : {}),
          })
          .where(eq(userGroups.id, groupId))
          .returning();
        if (!updated) return res.status(404).json({ error: 'Grupo de acesso não encontrado.' });
        savedGroup = updated;
      } else {
        const [created] = await db
          .insert(userGroups)
          .values({
            name,
            description: String(body.description || '').trim(),
            active: body.active !== false,
            modulePermissions: body.modulePermissions || {
              overview: true,
              prospection: true,
              admission: true,
              audit: false,
              legal: false,
              negotiations: false,
              finance: false,
              collection: false,
              forms: false,
              reports: false,
              config: false,
            },
            fieldPermissions: body.fieldPermissions || {},
            documentPermissions: normalizeDocPermissionMatrix(body.documentPermissions),
          })
          .returning();
        savedGroup = created;
      }

      // Sincroniza associação bidirecional de números/instâncias UaZapi para este grupo
      if (Array.isArray(body.uazapiInstanceIds) && savedGroup) {
        const selectedSet = new Set(parsePositiveIntArray(body.uazapiInstanceIds));
        const allInstances = await db.select().from(unitWhatsappCredentials);
        for (const inst of allInstances) {
          const cur = new Set(inst.allowedGroupIds || []);
          if (selectedSet.has(inst.id)) cur.add(savedGroup.id);
          else cur.delete(savedGroup.id);
          await db
            .update(unitWhatsappCredentials)
            .set({ allowedGroupIds: Array.from(cur), updatedAt: new Date() })
            .where(eq(unitWhatsappCredentials.id, inst.id));
        }
      }

      await logConfigAudit(req, body.id ? 'USER_GROUP_UPDATED' : 'USER_GROUP_CREATED', 'user_group', savedGroup.id, {
        name: savedGroup.name,
        uazapiInstanceIds: body.uazapiInstanceIds,
      });

      invalidateUserGroupCache(savedGroup.id);
      res.json({ ok: true, group: savedGroup });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar grupo de acesso.') });
    }
  });

  app.delete('/api/config/groups/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de grupo inválido.' });
      const [archived] = await db
        .update(userGroups)
        .set({ active: false })
        .where(eq(userGroups.id, id))
        .returning();
      if (!archived) return res.status(404).json({ error: 'Grupo não encontrado.' });
      await logConfigAudit(req, 'USER_GROUP_ARCHIVED', 'user_group', id, {
        name: archived.name,
        active: false,
        linkedUsers: (await db.select({ v: count() }).from(users).where(eq(users.groupId, id)))[0]?.v || 0,
      });
      invalidateUserGroupCache(id);
      res.json({ ok: true, group: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar grupo.') });
    }
  });

  app.post('/api/config/users/save', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const body = (req.body || {}) as {
        id?: number | null;
        name?: string;
        email?: string;
        role?: string;
        groupId?: number | null;
        defaultUnitId?: number | null;
        allowedUnitIds?: number[];
        documentPermissionOverrides?: DocumentPermissionUserOverrides;
        whatsappPhone?: string;
        themePreference?: string;
        password?: string;
        mustChangePassword?: boolean;
        active?: boolean;
        rehabilitate?: boolean;
      };

      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      if (!name || !email || !isValidEmailFormat(email)) {
        return res.status(400).json({ error: 'Nome e e-mail corporativo válido são obrigatórios.' });
      }

      const role = String(body.role || 'consultant');
      const groupId = body.groupId ? parsePositiveIntId(body.groupId) : null;
      if (body.groupId && !groupId) return res.status(400).json({ error: 'ID de grupo inválido.' });
      const defaultUnitId = body.defaultUnitId ? parsePositiveIntId(body.defaultUnitId) : 1;
      if (!defaultUnitId) return res.status(400).json({ error: 'ID da unidade padrão inválido.' });
      const parsedUnits = parsePositiveIntArray(body.allowedUnitIds);
      const allowedUnitIds = parsedUnits.length > 0 ? parsedUnits : [defaultUnitId];
      const whatsappPhone = String(body.whatsappPhone || '').trim();
      const active = body.active !== false;

      if (body.id !== undefined && body.id !== null) {
        const userId = parsePositiveIntId(body.id);
        if (!userId) return res.status(400).json({ error: 'ID de usuário inválido.' });
        const [existingUser] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!existingUser) return res.status(404).json({ error: 'Usuário não encontrado.' });

        const dup = await db.select().from(users).where(eq(users.email, email)).limit(1);
        if (dup[0] && dup[0].id !== userId) {
          return res.status(409).json({ error: `Já existe outro usuário cadastrado com o e-mail "${email}".` });
        }
        const updateSet: Record<string, unknown> = {
          name,
          email,
          role,
          groupId,
          defaultUnitId,
          allowedUnitIds,
          whatsappPhone,
          active,
        };
        if (body.themePreference === 'light' || body.themePreference === 'dark') {
          updateSet.themePreference = body.themePreference;
        }
        if (body.documentPermissionOverrides !== undefined) {
          updateSet.documentPermissionOverrides = normalizeUserDocOverrides(body.documentPermissionOverrides);
        }
        if (body.password && body.password.trim().length >= 6) {
          updateSet.passwordHash = hashPassword(body.password.trim());
          updateSet.mustChangePassword = Boolean(body.mustChangePassword);
        }
        if (body.rehabilitate === true && existingUser.suspended) {
          updateSet.suspended = false;
          updateSet.suspendedReason = '';
          updateSet.suspendedAt = null;
          updateSet.suspendedBy = `Reabilitado por ${req.authUser!.name}`;
          updateSet.failedLoginAttempts = 0;
          updateSet.lockedUntil = null;
          updateSet.active = true;
          updateSet.sessionVersion = (existingUser.sessionVersion || 1) + 1;
        }
        const [updated] = await db
          .update(users)
          .set(updateSet)
          .where(eq(users.id, userId))
          .returning();
        if (!updated) return res.status(404).json({ error: 'Usuário não encontrado.' });

        const changes = computeRecordDiff(
          {
            name: existingUser.name,
            email: existingUser.email,
            role: existingUser.role,
            groupId: existingUser.groupId,
            defaultUnitId: existingUser.defaultUnitId,
            allowedUnitIds: existingUser.allowedUnitIds,
            whatsappPhone: existingUser.whatsappPhone,
            active: existingUser.active,
            suspended: existingUser.suspended,
            suspendedReason: existingUser.suspendedReason,
            failedLoginAttempts: existingUser.failedLoginAttempts,
          },
          {
            name: updated.name,
            email: updated.email,
            role: updated.role,
            groupId: updated.groupId,
            defaultUnitId: updated.defaultUnitId,
            allowedUnitIds: updated.allowedUnitIds,
            whatsappPhone: updated.whatsappPhone,
            active: updated.active,
            suspended: updated.suspended,
            suspendedReason: updated.suspendedReason,
            failedLoginAttempts: updated.failedLoginAttempts,
          }
        );

        await logConfigAudit(
          req,
          body.rehabilitate === true && existingUser.suspended ? 'USER_REHABILITATED' : 'USER_UPDATED',
          'users',
          updated.id,
          { changes }
        );
        markManualAuditLogged();
        return res.json({ ok: true, userId: updated.id, user: sanitizeUserResponse(updated) });
      } else {
        const dup = await db.select().from(users).where(eq(users.email, email)).limit(1);
        if (dup[0]) {
          return res.status(409).json({ error: `Já existe um usuário com o e-mail "${email}".` });
        }
        const rawPwd =
          body.password && body.password.trim().length >= 6
            ? body.password.trim()
            : `FP-${crypto.randomBytes(6).toString('hex')}`;
        const [created] = await db
          .insert(users)
          .values({
            uid: `corp-${crypto.randomBytes(6).toString('hex')}`,
            name,
            email,
            role,
            groupId,
            defaultUnitId,
            allowedUnitIds,
            documentPermissionOverrides: body.documentPermissionOverrides
              ? normalizeUserDocOverrides(body.documentPermissionOverrides)
              : {},
            whatsappPhone,
            themePreference: body.themePreference === 'light' ? 'light' : 'dark',
            passwordHash: hashPassword(rawPwd),
            mustChangePassword: body.mustChangePassword !== false,
            active,
          })
          .returning();

        const changes = computeRecordDiff(null, {
          name: created.name,
          email: created.email,
          role: created.role,
          groupId: created.groupId,
          defaultUnitId: created.defaultUnitId,
          active: created.active,
        });
        await logConfigAudit(req, 'USER_CREATED', 'users', created.id, { changes });
        markManualAuditLogged();
        return res.json({ ok: true, userId: created.id });
      }
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar usuário.') });
    }
  });

  app.post('/api/config/users/:id/rehabilitate', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const userId = parsePositiveIntId(req.params.id);
      if (!userId) return res.status(400).json({ error: 'ID de usuário inválido.' });
      const [existing] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!existing) return res.status(404).json({ error: 'Usuário não encontrado.' });

      const [updated] = await db
        .update(users)
        .set({
          suspended: false,
          suspendedReason: '',
          suspendedAt: null,
          suspendedBy: `Autorizado por Admin: ${req.authUser!.name}`,
          failedLoginAttempts: 0,
          lockedUntil: null,
          active: true,
          sessionVersion: sql`${users.sessionVersion} + 1`,
        })
        .where(eq(users.id, userId))
        .returning();

      const changes = computeRecordDiff(
        {
          suspended: existing.suspended,
          suspendedReason: existing.suspendedReason,
          failedLoginAttempts: existing.failedLoginAttempts,
          active: existing.active,
        },
        {
          suspended: updated.suspended,
          suspendedReason: updated.suspendedReason,
          failedLoginAttempts: updated.failedLoginAttempts,
          active: updated.active,
        }
      );

      await logConfigAudit(req, 'USER_REHABILITATED', 'users', updated.id, {
        changes,
        authorizedByAdmin: req.authUser!.name,
      });
      markManualAuditLogged();

      res.json({ ok: true, user: sanitizeUserResponse(updated) });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao reabilitar usuário.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 7. CHECKLIST DE AUDITORIA DE PROCESSO & EXCEÇÕES HISTÓRICAS (Seção 5 Manual)
  // ---------------------------------------------------------------------------
  app.get('/api/audit-checklist', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const items = await db
        .select()
        .from(auditChecklistItems)
        .orderBy(asc(auditChecklistItems.sortOrder), asc(auditChecklistItems.id));
      res.json({ items });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao carregar checklist de auditoria.') });
    }
  });

  app.post('/api/config/audit-checklist', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { sortOrder, title, description, modalityCondition, active } = (req.body || {}) as {
        sortOrder?: number;
        title?: string;
        description?: string;
        modalityCondition?: string;
        active?: boolean;
      };
      if (!title?.trim()) {
        return res.status(400).json({ error: 'Título do item de auditoria é obrigatório.' });
      }
      const existing = await db.select().from(auditChecklistItems);
      const maxOrder = existing.reduce((acc, it) => Math.max(acc, it.sortOrder || 0), 0);
      const resolvedOrder = Math.max(1, Number(sortOrder || maxOrder + 1));

      const [created] = await db
        .insert(auditChecklistItems)
        .values({
          sortOrder: resolvedOrder,
          title: title.trim(),
          description: String(description || '').trim(),
          modalityCondition: String(modalityCondition || '').trim(),
          active: active !== false,
        })
        .returning();

      await logConfigAudit(req, 'AUDIT_CHECKLIST_CREATED', 'audit_checklist', created.id, {
        title: created.title,
        sortOrder: created.sortOrder,
      });

      res.json({ ok: true, item: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar item de checklist.') });
    }
  });

  app.put('/api/config/audit-checklist/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de item inválido.' });
      const { sortOrder, title, description, modalityCondition, active } = (req.body || {}) as {
        sortOrder?: number;
        title?: string;
        description?: string;
        modalityCondition?: string;
        active?: boolean;
      };
      if (!title?.trim()) {
        return res.status(400).json({ error: 'Título do item de auditoria é obrigatório.' });
      }
      const [updated] = await db
        .update(auditChecklistItems)
        .set({
          sortOrder: Math.max(1, Number(sortOrder || 1)),
          title: title.trim(),
          description: String(description || '').trim(),
          modalityCondition: String(modalityCondition || '').trim(),
          active: active !== false,
          updatedAt: new Date(),
        })
        .where(eq(auditChecklistItems.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Item de checklist não encontrado.' });

      await logConfigAudit(req, 'AUDIT_CHECKLIST_UPDATED', 'audit_checklist', id, {
        title: updated.title,
        active: updated.active,
      });

      res.json({ ok: true, item: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar item de checklist.') });
    }
  });

  app.patch('/api/config/audit-checklist/:id/reorder', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de item inválido.' });
      const { direction } = (req.body || {}) as { direction: 'up' | 'down' };
      const all = await db
        .select()
        .from(auditChecklistItems)
        .orderBy(asc(auditChecklistItems.sortOrder), asc(auditChecklistItems.id));
      const idx = all.findIndex((i) => i.id === id);
      if (idx === -1) return res.status(404).json({ error: 'Item não localizado.' });

      const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= all.length) {
        return res.json({ ok: true });
      }

      const a = all[idx];
      const b = all[swapIdx];
      const orderA = a.sortOrder === b.sortOrder ? idx + 1 : a.sortOrder;
      const orderB = a.sortOrder === b.sortOrder ? swapIdx + 1 : b.sortOrder;

      await db.transaction(async (tx) => {
        await tx.update(auditChecklistItems).set({ sortOrder: orderB, updatedAt: new Date() }).where(eq(auditChecklistItems.id, a.id));
        await tx.update(auditChecklistItems).set({ sortOrder: orderA, updatedAt: new Date() }).where(eq(auditChecklistItems.id, b.id));
      });

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao reordenar checklist.') });
    }
  });

  app.post('/api/config/audit-checklist/migrate', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { operation, sourceId, targetId } = (req.body || {}) as {
        operation: 'swap' | 'overwrite' | 'duplicate';
        sourceId: number;
        targetId?: number;
      };
      const cleanSourceId = parsePositiveIntId(sourceId);
      if (!cleanSourceId) return res.status(400).json({ error: 'ID de origem inválido.' });
      const all = await db
        .select()
        .from(auditChecklistItems)
        .orderBy(asc(auditChecklistItems.sortOrder), asc(auditChecklistItems.id));
      const source = all.find((x) => x.id === cleanSourceId);
      if (!source) return res.status(404).json({ error: 'Item de origem não localizado.' });

      if (operation === 'duplicate') {
        const maxOrd = all.reduce((m, it) => Math.max(m, it.sortOrder || 0), 0);
        const [dup] = await db
          .insert(auditChecklistItems)
          .values({
            sortOrder: maxOrd + 1,
            title: `${source.title} (Cópia)`,
            description: source.description,
            modalityCondition: source.modalityCondition,
            active: true,
          })
          .returning();
        await logConfigAudit(req, 'AUDIT_CHECKLIST_DUPLICATED', 'audit_checklist', dup.id, { fromId: source.id });
        return res.json({ ok: true, item: dup });
      }

      const cleanTargetId = parsePositiveIntId(targetId);
      const target = cleanTargetId ? all.find((x) => x.id === cleanTargetId) : undefined;
      if (!target) return res.status(400).json({ error: 'Selecione um item de destino válido.' });

      if (operation === 'swap') {
        await db.transaction(async (tx) => {
          await tx
            .update(auditChecklistItems)
            .set({ sortOrder: target.sortOrder, updatedAt: new Date() })
            .where(eq(auditChecklistItems.id, source.id));
          await tx
            .update(auditChecklistItems)
            .set({ sortOrder: source.sortOrder, updatedAt: new Date() })
            .where(eq(auditChecklistItems.id, target.id));
        });
        await logConfigAudit(req, 'AUDIT_CHECKLIST_SWAPPED', 'audit_checklist', source.id, { targetId: target.id });
        return res.json({ ok: true });
      }

      if (operation === 'overwrite') {
        const [overwritten] = await db
          .update(auditChecklistItems)
          .set({
            title: source.title,
            description: source.description,
            modalityCondition: source.modalityCondition,
            updatedAt: new Date(),
          })
          .where(eq(auditChecklistItems.id, target.id))
          .returning();
        await logConfigAudit(req, 'AUDIT_CHECKLIST_OVERWRITTEN', 'audit_checklist', target.id, { sourceId: source.id });
        return res.json({ ok: true, item: overwritten });
      }

      res.status(400).json({ error: 'Operação inválida.' });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro na operação de migração do item.') });
    }
  });

  // Relatório Somente Leitura: Auditorias Históricas Sem Unidade (Seção 5.2 do Manual)
  app.get('/api/config/audit-unbound', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const page = Math.max(1, Number(req.query.page || 1));
      const pageSize = 25;
      const reasonFilter = String(req.query.reason || 'all');

      const [unboundLogs, allUnits, allUsers, allClients] = await Promise.all([
        db.select().from(auditLogs).where(isNull(auditLogs.unitId)).orderBy(asc(auditLogs.createdAt)),
        db.select().from(units),
        db.select({ id: users.id, defaultUnitId: users.defaultUnitId, allowedUnitIds: users.allowedUnitIds }).from(users),
        db.select({ id: clients.id, unitId: clients.unitId }).from(clients),
      ]);

      const unitMap = new Map(allUnits.map((u) => [u.id, u.code]));
      const userMap = new Map(allUsers.map((u) => [u.id, u]));
      const clientMap = new Map(allClients.map((c) => [c.id, c.unitId]));

      const grouped = new Map<
        string,
        {
          reasonKey: string;
          reasonLabel: string;
          entityRef: string;
          candidateUnits: string;
          firstSeenAt: string;
          lastSeenAt: string;
          occurrences: number;
        }
      >();

      const supportedTypes = new Set(['user', 'client', 'admission', 'unit', 'uazapi_instance', 'gotalk_channel', 'user_group', 'audit_checklist']);

      for (const log of unboundLogs) {
        const rawId = (log.entityId || '').trim();
        let reasonKey = 'entity_without_unit';
        let reasonLabel = 'Entidade relacionada sem unidade';
        let candidateUnits = '—';

        if (!rawId) {
          reasonKey = 'missing_id';
          reasonLabel = 'Identificador ausente';
        } else if (!supportedTypes.has(log.entityType)) {
          reasonKey = 'unsupported_entity';
          reasonLabel = 'Entidade não suportada';
        } else if (['user', 'client', 'admission', 'unit'].includes(log.entityType) && !/^\d+$/.test(rawId)) {
          reasonKey = 'invalid_id';
          reasonLabel = 'Identificador inválido';
        } else if (log.entityType === 'user') {
          const usr = userMap.get(Number(rawId));
          if (!usr) {
            reasonKey = 'entity_not_found';
            reasonLabel = 'Entidade relacionada não encontrada';
          } else if ((usr.allowedUnitIds || []).length > 1) {
            reasonKey = 'ambiguous_units';
            reasonLabel = 'Unidades ambíguas';
            candidateUnits = usr.allowedUnitIds.map((id) => unitMap.get(id) || `#${id}`).join(', ');
          } else if (usr.defaultUnitId) {
            candidateUnits = unitMap.get(usr.defaultUnitId) || `#${usr.defaultUnitId}`;
          }
        } else if (log.entityType === 'client') {
          const cUnit = clientMap.get(Number(rawId));
          if (!cUnit) {
            reasonKey = 'entity_not_found';
            reasonLabel = 'Entidade relacionada não encontrada';
          } else {
            candidateUnits = unitMap.get(cUnit) || `#${cUnit}`;
          }
        }

        const key = `${reasonKey}::${log.entityType}#${rawId || 'sem-id'}`;
        const ts = new Date(log.createdAt).toISOString();
        const existing = grouped.get(key);
        if (!existing) {
          grouped.set(key, {
            reasonKey,
            reasonLabel,
            entityRef: `${log.entityType} #${rawId || '—'}`,
            candidateUnits,
            firstSeenAt: ts,
            lastSeenAt: ts,
            occurrences: 1,
          });
        } else {
          existing.lastSeenAt = ts;
          existing.occurrences += 1;
        }
      }

      const allItems = Array.from(grouped.values()).sort(
        (a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime()
      );

      const reasonCounts: Record<string, number> = { all: allItems.length };
      for (const it of allItems) {
        reasonCounts[it.reasonKey] = (reasonCounts[it.reasonKey] || 0) + 1;
      }

      const filtered = reasonFilter === 'all' ? allItems : allItems.filter((i) => i.reasonKey === reasonFilter);
      const total = filtered.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const rows = filtered.slice((page - 1) * pageSize, page * pageSize);

      res.json({ total, page, pageSize, totalPages, rows, reasonCounts });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar auditorias históricas sem unidade.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 8. CENTRAL DE AJUDA CRUD (Seção 6 do Manual)
  // ---------------------------------------------------------------------------
  app.get('/api/help-center', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const topics = await db
        .select()
        .from(helpCenterTopics)
        .where(eq(helpCenterTopics.active, true))
        .orderBy(asc(helpCenterTopics.menuPath), asc(helpCenterTopics.title));
      res.json({ topics });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao carregar Central de Ajuda.') });
    }
  });

  app.post('/api/config/help-center', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { topicKey, menuPath, title, summary, keywords, htmlContent } = (req.body || {}) as {
        topicKey?: string;
        menuPath?: string;
        title?: string;
        summary?: string;
        keywords?: string[] | string;
        htmlContent?: string;
      };

      if (!menuPath?.trim() || !title?.trim()) {
        return res.status(400).json({ error: 'Caminho do Menu e Título são obrigatórios.' });
      }
      const cleanKey = (topicKey?.trim() || `topico_${Date.now()}`).toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      const kwList = Array.isArray(keywords)
        ? keywords.map((k) => String(k).trim()).filter(Boolean)
        : String(keywords || '')
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean);

      const dup = await db.select().from(helpCenterTopics).where(eq(helpCenterTopics.topicKey, cleanKey)).limit(1);
      if (dup[0]) {
        return res.status(409).json({ error: `Já existe um tópico com o ID "${cleanKey}".` });
      }

      const [created] = await db
        .insert(helpCenterTopics)
        .values({
          topicKey: cleanKey,
          menuPath: menuPath.trim(),
          title: title.trim(),
          summary: String(summary || '').trim(),
          keywords: kwList,
          htmlContent: sanitizeHtmlServer(String(htmlContent || '').trim()),
          active: true,
        })
        .returning();

      await logConfigAudit(req, 'HELP_TOPIC_CREATED', 'help_topic', created.id, { topicKey: created.topicKey, title: created.title });
      res.json({ ok: true, topic: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar tópico de ajuda.') });
    }
  });

  app.put('/api/config/help-center/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de tópico inválido.' });
      const { menuPath, title, summary, keywords, htmlContent, active } = (req.body || {}) as {
        menuPath?: string;
        title?: string;
        summary?: string;
        keywords?: string[] | string;
        htmlContent?: string;
        active?: boolean;
      };
      if (!menuPath?.trim() || !title?.trim()) {
        return res.status(400).json({ error: 'Caminho do Menu e Título são obrigatórios.' });
      }
      const kwList = Array.isArray(keywords)
        ? keywords.map((k) => String(k).trim()).filter(Boolean)
        : String(keywords || '')
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean);

      const [updated] = await db
        .update(helpCenterTopics)
        .set({
          menuPath: menuPath.trim(),
          title: title.trim(),
          summary: String(summary || '').trim(),
          keywords: kwList,
          htmlContent: sanitizeHtmlServer(String(htmlContent || '').trim()),
          active: active !== false,
          updatedAt: new Date(),
        })
        .where(eq(helpCenterTopics.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Tópico de ajuda não encontrado.' });

      await logConfigAudit(req, 'HELP_TOPIC_UPDATED', 'help_topic', id, { title: updated.title });
      res.json({ ok: true, topic: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar tópico de ajuda.') });
    }
  });

  app.delete('/api/config/help-center/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de tópico inválido.' });
      const [archived] = await db
        .update(helpCenterTopics)
        .set({ active: false, updatedAt: new Date() })
        .where(eq(helpCenterTopics.id, id))
        .returning();
      if (!archived) return res.status(404).json({ error: 'Tópico de ajuda não encontrado.' });
      await logConfigAudit(req, 'HELP_TOPIC_ARCHIVED', 'help_topic', id, {
        title: archived.title,
        active: false,
      });
      res.json({ ok: true, topic: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar tópico de ajuda.') });
    }
  });

  app.post('/api/config/help-center/restore-defaults', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const inserted = await db.transaction(async (tx) => {
        const restored = [];
        for (const topic of DEFAULT_HELP_TOPICS) {
          const [existing] = await tx
            .select()
            .from(helpCenterTopics)
            .where(eq(helpCenterTopics.topicKey, topic.topicKey))
            .limit(1);
          if (existing) {
            const [updated] = await tx
              .update(helpCenterTopics)
              .set({
                menuPath: topic.menuPath,
                title: topic.title,
                summary: topic.summary,
                keywords: topic.keywords,
                htmlContent: topic.htmlContent,
                active: true,
                updatedAt: new Date(),
              })
              .where(eq(helpCenterTopics.id, existing.id))
              .returning();
            restored.push(updated);
          } else {
            const [created] = await tx.insert(helpCenterTopics).values({ ...topic, active: true }).returning();
            restored.push(created);
          }
        }
        return restored;
      });
      await logConfigAudit(req, 'HELP_CENTER_RESTORED_DEFAULTS', 'help_topic', 'defaults', {
        restoredCount: inserted.length,
        customTopicsPreserved: true,
      });
      res.json({ ok: true, topics: inserted });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao restaurar tópicos padrão.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 9. CRUD COMPLEMENTAR: QUADRO DE HORÁRIOS, CAMPOS DINÂMICOS & CATEGORIAS
  // ---------------------------------------------------------------------------
  app.put('/api/config/schedules/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de horário inválido.' });
      const {
        targetType,
        targetId,
        unitId,
        groupId,
        targetLabel,
        startTime,
        endTime,
        allowedDays,
        closingWarningMessage,
        active,
      } = (req.body || {}) as {
        targetType?: string;
        targetId?: number;
        unitId?: number | null;
        groupId?: number | null;
        targetLabel?: string;
        startTime?: string;
        endTime?: string;
        allowedDays?: number[];
        closingWarningMessage?: string;
        active?: boolean;
      };
      const cleanType = String(targetType || '').trim();
      const cleanStart = String(startTime || '').trim();
      const cleanEnd = String(endTime || '').trim();
      if (!cleanType || !cleanStart || !cleanEnd) {
        return res.status(400).json({ error: 'Tipo de alvo e horários de início/término são obrigatórios.' });
      }
      if (cleanEnd <= cleanStart) {
        return res.status(400).json({ error: 'O horário final deve ser maior que o horário inicial.' });
      }

      const parsedUnitId = unitId ? parsePositiveIntId(unitId) : null;
      const parsedGroupId = groupId ? parsePositiveIntId(groupId) : null;
      const resolvedTargetId =
        parsePositiveIntId(targetId) ||
        (cleanType === 'group' ? parsedGroupId : parsedUnitId) ||
        1;
      const effectiveUnitId =
        cleanType === 'unit' || cleanType === 'unit_group' ? parsedUnitId || resolvedTargetId : null;
      const effectiveGroupId =
        cleanType === 'group' || cleanType === 'unit_group'
          ? parsedGroupId || (cleanType === 'group' ? resolvedTargetId : null)
          : null;

      const [updated] = await db
        .update(workSchedules)
        .set({
          targetType: cleanType,
          targetId: resolvedTargetId,
          unitId: effectiveUnitId,
          groupId: effectiveGroupId,
          targetLabel: String(targetLabel || '').trim(),
          startTime: cleanStart,
          endTime: cleanEnd,
          allowedDays: Array.isArray(allowedDays) ? allowedDays : [1, 2, 3, 4, 5],
          closingWarningMessage: String(closingWarningMessage || '').trim(),
          active: active !== false,
        })
        .where(eq(workSchedules.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Regra de horário não encontrada.' });
      invalidateWorkSchedulesCache();
      res.json({ ok: true, schedule: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar regra de horário.') });
    }
  });

  app.delete('/api/config/schedules/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de horário inválido.' });
      const [archived] = await db
        .update(workSchedules)
        .set({ active: false })
        .where(eq(workSchedules.id, id))
        .returning();
      if (!archived) return res.status(404).json({ error: 'Regra de horário não encontrada.' });
      invalidateWorkSchedulesCache();
      res.json({ ok: true, schedule: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar horário.') });
    }
  });

  app.post('/api/config/custom-fields', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const body = (req.body || {}) as {
        module?: string;
        fieldKey?: string;
        label?: string;
        fieldType?: string;
        required?: boolean;
      };
      const module = String(body.module || '').trim();
      const fieldKey = String(body.fieldKey || '').trim();
      const label = String(body.label || '').trim();
      if (!module || !fieldKey || !label) {
        return res.status(400).json({ error: 'Módulo, chave e rótulo do campo são obrigatórios.' });
      }
      const [created] = await db
        .insert(customFields)
        .values({
          module,
          fieldKey,
          label,
          fieldType: String(body.fieldType || 'text').trim(),
          required: Boolean(body.required),
          active: true,
        })
        .returning();
      await logConfigAudit(req, 'CUSTOM_FIELD_CREATED', 'custom_field', created.id, {
        module: created.module,
        fieldKey: created.fieldKey,
        label: created.label,
      });
      res.status(201).json({ ok: true, field: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar campo customizado.') });
    }
  });

  app.put('/api/config/custom-fields/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do campo customizado inválido.' });
      const { module, fieldKey, label, fieldType, required, active } = (req.body || {}) as {
        module?: string;
        fieldKey?: string;
        label?: string;
        fieldType?: string;
        required?: boolean;
        active?: boolean;
      };
      if (!String(module || '').trim() || !String(fieldKey || '').trim() || !String(label || '').trim()) {
        return res.status(400).json({ error: 'Módulo, chave e rótulo do campo são obrigatórios.' });
      }
      const [updated] = await db
        .update(customFields)
        .set({
          module: String(module).trim(),
          fieldKey: String(fieldKey).trim(),
          label: String(label).trim(),
          fieldType: String(fieldType || 'text').trim(),
          required: Boolean(required),
          active: active !== false,
        })
        .where(eq(customFields.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Campo customizado não encontrado.' });
      await logConfigAudit(req, 'CUSTOM_FIELD_UPDATED', 'custom_field', id, {
        module: updated.module,
        fieldKey: updated.fieldKey,
        label: updated.label,
        active: updated.active,
      });
      res.json({ ok: true, field: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar campo customizado.') });
    }
  });

  app.delete('/api/config/custom-fields/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do campo customizado inválido.' });
      const [archived] = await db
        .update(customFields)
        .set({ active: false })
        .where(eq(customFields.id, id))
        .returning();
      if (!archived) return res.status(404).json({ error: 'Campo customizado não encontrado.' });
      await logConfigAudit(req, 'CUSTOM_FIELD_ARCHIVED', 'custom_field', id, {
        module: archived.module,
        fieldKey: archived.fieldKey,
        label: archived.label,
        active: false,
      });
      res.json({ ok: true, field: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar campo customizado.') });
    }
  });

  app.put('/api/config/payment-categories/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de categoria inválido.' });
      const { name, providerCode, active } = (req.body || {}) as { name?: string; providerCode?: string; active?: boolean };
      if (!String(name || '').trim()) {
        return res.status(400).json({ error: 'Nome da categoria é obrigatório.' });
      }
      const [updated] = await db
        .update(paymentCategories)
        .set({
          name: String(name).trim(),
          providerCode: String(providerCode || 'custom').trim(),
          active: active !== false,
        })
        .where(eq(paymentCategories.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Categoria de pagamento não encontrada.' });
      res.json({ ok: true, category: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar categoria.') });
    }
  });

  app.delete('/api/config/payment-categories/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de categoria inválido.' });
      const [archived] = await db
        .update(paymentCategories)
        .set({ active: false })
        .where(eq(paymentCategories.id, id))
        .returning();
      if (!archived) return res.status(404).json({ error: 'Categoria de pagamento não encontrada.' });
      await logConfigAudit(req, 'PAYMENT_CATEGORY_ARCHIVED', 'payment_category', id, {
        name: archived.name,
        providerCode: archived.providerCode,
        active: false,
      });
      res.json({ ok: true, category: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar categoria.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 10. MODO PRODUÇÃO & LIMPEZA DEFINITIVA DE DADOS FICTÍCIOS (EXCLUSIVO ADMIN)
  // ---------------------------------------------------------------------------
  app.get('/api/admin/production-mode/status', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const status = await getProductionModeStatus(req.authUser!.id);
      res.json(status);
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar status do Modo Produção.') });
    }
  });

  app.post('/api/admin/production-mode/clean', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { confirmationText } = (req.body || {}) as { confirmationText?: string };
      const normalized = String(confirmationText || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toUpperCase();

      if (normalized !== 'MODO PRODUCAO') {
        return res.status(400).json({
          error: 'Confirmação inválida. Digite exatamente MODO PRODUCAO para confirmar a limpeza e ativar a trava permanente.',
        });
      }

      const result = await activateProductionModeAndPurge({
        id: req.authUser!.id,
        name: req.authUser!.name,
        email: req.authUser!.email,
      });
      markManualAuditLogged();

      const updatedStatus = await getProductionModeStatus(req.authUser!.id);

      deps?.broadcast?.('system:production_mode_activated', {
        activatedByName: req.authUser!.name,
        activatedAt: result.lockRecord.activatedAt,
        lastPurgeAt: result.lockRecord.lastPurgeAt,
      });

      res.json({
        ok: true,
        ...result,
        status: updatedStatus,
      });
    } catch (error) {
      res.status(500).json({
        error: sanitizeErrorMessage(error, 'Erro ao limpar dados fictícios e ativar o Modo Produção.'),
      });
    }
  });

  // ---------------------------------------------------------------------------
  // RESTAURAÇÃO REVERSÍVEL DE REGISTROS ARQUIVADOS EM CONFIGURAÇÕES
  // ---------------------------------------------------------------------------
  const registerConfigRestore = (
    path: string,
    table:
      | typeof units
      | typeof userGroups
      | typeof helpCenterTopics
      | typeof workSchedules
      | typeof customFields
      | typeof paymentCategories
      | typeof unitWhatsappCredentials,
    entityType: string,
    action: string,
    labelField: string
  ) => {
    app.post(path, requireAuth, requireAdmin, async (req: AuthRequest, res) => {
      try {
        const id = parsePositiveIntId(req.params.id);
        if (!id) return res.status(400).json({ error: 'ID inválido.' });
        const rows = await db
          .select()
          .from(table as typeof units)
          .where(eq((table as typeof units).id, id))
          .limit(1);
        const existing = rows[0] as Record<string, unknown> | undefined;
        if (!existing) return res.status(404).json({ error: 'Registro não encontrado.' });
        const [restored] = await db
          .update(table as typeof units)
          .set({ active: true })
          .where(eq((table as typeof units).id, id))
          .returning();
        await logConfigAudit(
          req,
          action,
          entityType,
          id,
          {
            [labelField]: existing[labelField],
            changes: [{ field: 'Status', from: 'Arquivado', to: 'Ativo' }],
          },
          typeof existing.unitId === 'number' ? existing.unitId : undefined
        );
        res.json({ ok: true, data: restored });
      } catch (error) {
        res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao restaurar registro.') });
      }
    });
  };

  registerConfigRestore('/api/config/units/:id/restore', units, 'unit', 'UNIT_RESTORE', 'name');
  registerConfigRestore('/api/config/groups/:id/restore', userGroups, 'user_group', 'GROUP_RESTORE', 'name');
  registerConfigRestore('/api/config/help-center/:id/restore', helpCenterTopics, 'help_center_topic', 'HELP_TOPIC_RESTORE', 'title');
  registerConfigRestore('/api/config/schedules/:id/restore', workSchedules, 'work_schedule', 'SCHEDULE_RESTORE', 'name');
  registerConfigRestore('/api/config/custom-fields/:id/restore', customFields, 'custom_field', 'CUSTOM_FIELD_RESTORE', 'fieldLabel');
  registerConfigRestore('/api/config/payment-categories/:id/restore', paymentCategories, 'payment_category', 'PAYMENT_CATEGORY_RESTORE', 'name');
  registerConfigRestore('/api/config/uazapi/instances/:id/restore', unitWhatsappCredentials, 'uazapi_instance', 'UAZAPI_INSTANCE_RESTORE', 'label');

  app.post('/api/config/gotalk/channels/:id/restore', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de canal inválido.' });
      const [existing] = await db.select().from(gotalkChannels).where(eq(gotalkChannels.id, id)).limit(1);
      if (!existing) return res.status(404).json({ error: 'Canal GoTalk não encontrado.' });
      const [restored] = await db
        .update(gotalkChannels)
        .set({ isActive: true, updatedAt: new Date() })
        .where(eq(gotalkChannels.id, id))
        .returning();
      await logConfigAudit(
        req,
        'GOTALK_CHANNEL_RESTORE',
        'gotalk_channel',
        id,
        { name: existing.name, changes: [{ field: 'Status', from: 'Arquivado', to: 'Ativo' }] },
        existing.unitId
      );
      res.json({ ok: true, data: restored });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao restaurar canal GoTalk.') });
    }
  });

  // Fix unused sql import warning if any
  void sql;
}
