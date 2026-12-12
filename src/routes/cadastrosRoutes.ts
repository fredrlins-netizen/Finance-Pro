import type { Express } from 'express';
import { and, asc, count, desc, eq, ilike, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  admissions,
  appointments,
  auditLogs,
  bankContacts,
  banks,
  bankServices,
  clientAssetLinks,
  clients,
  collaborators,
  departments,
  documentObjects,
  febrabanBanks,
  financialTitles,
  legalProcesses,
  measurementUnits,
  modalities,
  products,
  rolesCatalog,
  scheduleBlocks,
  seriesCatalog,
  seriesUnitNumbering,
  systemSettings,
  units,
} from '../db/schema.ts';
import { ensureCommonCadastrosSeed } from '../db/seed.ts';
import { type AuthRequest, getAllowedUnitIds, isUnitPermitted, requireAnyModule, requireAuth } from '../middleware/auth.ts';
import { evaluateDocumentAccess, loadFolderRulesForUser } from '../services/documentAccessService.ts';
import { syncClientLegalAndEscavadorStatus } from '../services/legalSync.ts';
import { getEntityTypeAliases, normalizeAuditLogRecord } from '../utils/auditDiff.ts';
import { parsePositiveIntId, sanitizeErrorMessage } from '../utils/validation.ts';

async function logAudit(
  req: AuthRequest,
  action: string,
  entityType: string,
  entityId: string | number,
  details: Record<string, unknown>,
  unitId?: number | null
) {
  await db.insert(auditLogs).values({
    userId: req.authUser?.id ?? null,
    userName: req.authUser?.name || 'Sistema',
    action,
    entityType,
    entityId: String(entityId),
    details,
    unitId: unitId ?? req.activeUnitId ?? 1,
  });
}

async function getMaritalStatusesList(): Promise<string[]> {
  const row = await db.select().from(systemSettings).where(eq(systemSettings.key, 'cad_marital_statuses')).limit(1);
  const raw = (row[0]?.value as { options?: unknown } | undefined)?.options;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((v) => String(v)).filter(Boolean);
  }
  return ['Solteiro(a)', 'Casado(a)', 'Divorciado(a)', 'Viúvo(a)', 'União Estável', 'Separado(a)'];
}

export async function syncFebrabanBanksFromBrasilApi(): Promise<{ ok: boolean; count: number; detail?: string }> {
  try {
    const res = await fetch('https://brasilapi.com.br/api/banks/v1', {
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      return { ok: false, count: 0, detail: `BrasilAPI retornou HTTP ${res.status}` };
    }
    const list = (await res.json()) as Array<{ code?: number | null; name?: string; fullName?: string; ispb?: string }>;
    if (!Array.isArray(list)) {
      return { ok: false, count: 0, detail: 'Formato inesperado da BrasilAPI.' };
    }
    const valid = list
      .filter((b) => b && b.code !== null && b.code !== undefined && (b.name || b.fullName))
      .map((b) => ({
        code: String(b.code).padStart(3, '0'),
        name: String(b.name || b.fullName || '').trim(),
        fullName: String(b.fullName || b.name || '').trim(),
        ispb: String(b.ispb || '').trim(),
      }));

    for (const item of valid) {
      await db
        .insert(febrabanBanks)
        .values({
          code: item.code,
          name: item.name,
          fullName: item.fullName,
          ispb: item.ispb,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: febrabanBanks.code,
          set: {
            name: item.name,
            fullName: item.fullName,
            ispb: item.ispb,
            updatedAt: new Date(),
          },
        });
    }
    return { ok: true, count: valid.length };
  } catch (err) {
    return { ok: false, count: 0, detail: sanitizeErrorMessage(err, 'Erro ao consultar BrasilAPI.') };
  }
}

export function registerCadastrosRoutes(
  app: Express,
  broadcast?: (event: string, data: unknown) => void
) {
  // ---------------------------------------------------------------------------
  // BOOTSTRAP CENTRAL (Alimenta Cadastros Comuns & Admissão & Dossiês)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/bootstrap', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const [
        allBanks,
        allServices,
        allContacts,
        allFebraban,
        allModalities,
        allSeries,
        allSeriesNum,
        allCollabs,
        allRoles,
        allDepts,
        maritalStatuses,
      ] = await Promise.all([
        db.select().from(banks).orderBy(asc(banks.name)),
        db.select().from(bankServices).orderBy(asc(bankServices.id)),
        db.select().from(bankContacts).orderBy(asc(bankContacts.id)),
        db.select().from(febrabanBanks).orderBy(asc(febrabanBanks.name)),
        db.select().from(modalities).orderBy(asc(modalities.type), asc(modalities.description)),
        db.select().from(seriesCatalog).orderBy(asc(seriesCatalog.sigla)),
        db.select().from(seriesUnitNumbering).orderBy(asc(seriesUnitNumbering.id)),
        db.select().from(collaborators).orderBy(asc(collaborators.name)),
        db.select().from(rolesCatalog).orderBy(asc(rolesCatalog.sortOrder), asc(rolesCatalog.name)),
        db.select().from(departments).orderBy(asc(departments.name)),
        getMaritalStatusesList(),
      ]);

      const banksWithChildren = allBanks.map((b) => ({
        ...b,
        services: allServices.filter((s) => s.bankId === b.id),
        contacts: allContacts.filter((c) => c.bankId === b.id),
      }));

      const seriesWithUnits = allSeries.map((s) => ({
        ...s,
        unitNumbering: allSeriesNum.filter((n) => n.seriesId === s.id),
      }));

      res.json({
        banks: banksWithChildren,
        febrabanBanks: allFebraban,
        modalities: allModalities,
        series: seriesWithUnits,
        collaborators: allCollabs,
        roles: allRoles,
        departments: allDepts,
        maritalStatuses,
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao carregar Cadastros Comuns.') });
    }
  });

  // ---------------------------------------------------------------------------
  // CONSULTA CEP (ViaCEP Server Proxy)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/cep/:cep', requireAuth, async (req: AuthRequest, res) => {
    try {
      const cleanCep = String(req.params.cep || '').replace(/\D/g, '');
      if (cleanCep.length !== 8) {
        return res.status(400).json({ error: 'CEP inválido. Informe os 8 dígitos.' });
      }
      const resp = await fetch(`https://viacep.com.br/ws/${cleanCep}/json/`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        return res.status(502).json({ error: `ViaCEP respondeu HTTP ${resp.status}.` });
      }
      const data = (await resp.json()) as {
        erro?: boolean;
        cep?: string;
        logradouro?: string;
        complemento?: string;
        bairro?: string;
        localidade?: string;
        uf?: string;
      };
      if (data.erro) {
        return res.status(404).json({ error: 'CEP não localizado na base dos Correios (ViaCEP).' });
      }
      res.json({
        zipCode: data.cep || cleanCep,
        address: data.logradouro || '',
        complement: data.complemento || '',
        neighborhood: data.bairro || '',
        city: data.localidade || '',
        state: data.uf || '',
      });
    } catch (error) {
      res.status(502).json({ error: sanitizeErrorMessage(error, 'Falha ao consultar ViaCEP.') });
    }
  });

  // ---------------------------------------------------------------------------
  // HISTÓRICO DE AUDITORIA POR ENTIDADE OU ROTINA (Acumulativo · Normalizado com Labels)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/audit/:entityType/:entityId', requireAuth, async (req: AuthRequest, res) => {
    try {
      const rawEntityType = String(req.params.entityType || '').trim();
      const rawEntityId = String(req.params.entityId || '').trim();
      const rawLimit = Number(req.query.limit || 2000);
      const limit = Number.isFinite(rawLimit) ? Math.min(2000, Math.max(50, Math.floor(rawLimit))) : 2000;
      const allowedUnits = getAllowedUnitIds(req);

      const isAllTypes = !rawEntityType || rawEntityType.toLowerCase() === 'all';
      const isAllIds = !rawEntityId || rawEntityId.toLowerCase() === 'all' || rawEntityId.toLowerCase() === 'module';

      const aliases = isAllTypes
        ? []
        : Array.from(
            new Set(
              rawEntityType
                .split(',')
                .map((part) => part.trim())
                .filter(Boolean)
                .flatMap((part) => getEntityTypeAliases(part))
            )
          );

      const conditions = [];
      if (!isAllTypes && aliases.length > 0) {
        conditions.push(inArray(auditLogs.entityType, aliases));
      } else if (!isAllTypes) {
        conditions.push(eq(auditLogs.entityType, rawEntityType));
      }
      if (!isAllIds) {
        conditions.push(eq(auditLogs.entityId, rawEntityId));
      }
      if (allowedUnits !== null) {
        if (allowedUnits.length === 0) {
          return res.json({ logs: [], total: 0 });
        }
        conditions.push(or(inArray(auditLogs.unitId, allowedUnits), isNull(auditLogs.unitId)));
      }

      const rows = await db
        .select()
        .from(auditLogs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(limit);

      res.json({ logs: rows.map((r) => normalizeAuditLogRecord(r)), total: rows.length });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao consultar auditoria.') });
    }
  });

  // ---------------------------------------------------------------------------
  // ESTADOS CIVIS (Modal Gerenciar Estados Civis)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/marital-statuses', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      res.json({ options: await getMaritalStatusesList() });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar estados civis.') });
    }
  });

  app.post('/api/cadastros/marital-statuses', requireAuth, requireAnyModule('cad_clientes', 'config'), async (req: AuthRequest, res) => {
    try {
      const label = String((req.body || {}).label || '').trim();
      if (!label) return res.status(400).json({ error: 'Informe a descrição do estado civil.' });
      const current = await getMaritalStatusesList();
      if (!current.some((x) => x.toLowerCase() === label.toLowerCase())) {
        const next = [...current, label];
        await db
          .insert(systemSettings)
          .values({ key: 'cad_marital_statuses', value: { options: next }, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: systemSettings.key,
            set: { value: { options: next }, updatedAt: new Date() },
          });
        await logAudit(req, 'MARITAL_STATUS_CREATE', 'marital_status', label, { label });
        return res.json({ options: next });
      }
      res.json({ options: current });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao salvar estado civil.') });
    }
  });

  app.delete('/api/cadastros/marital-statuses/:label', requireAuth, requireAnyModule('cad_clientes', 'config'), async (req: AuthRequest, res) => {
    try {
      const label = decodeURIComponent(String(req.params.label || '')).trim();
      const current = await getMaritalStatusesList();
      const next = current.filter((x) => x.toLowerCase() !== label.toLowerCase());
      await db
        .insert(systemSettings)
        .values({ key: 'cad_marital_statuses', value: { options: next }, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: { options: next }, updatedAt: new Date() },
        });
      await logAudit(req, 'MARITAL_STATUS_DELETE', 'marital_status', label, { label });
      res.json({ options: next });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao remover estado civil.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 1. CLIENTES (Paginado 50/pág + filtros + bloqueio + verificação de dependências)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/clients', requireAuth, async (req: AuthRequest, res) => {
    try {
      const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
      const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '50'), 10) || 50));
      const q = String(req.query.q || '').trim().toLowerCase();
      const qDigits = q.replace(/\D/g, '');
      const personNature = String(req.query.personNature || '').trim().toUpperCase();
      const status = String(req.query.status || '').trim().toLowerCase();
      const city = String(req.query.city || '').trim().toLowerCase();
      const state = String(req.query.state || '').trim().toUpperCase();
      const cpfFilter = String(req.query.cpfCnpj || '').trim().replace(/\D/g, '');
      const docFilter = String(req.query.docFilter || '').trim().toLowerCase(); // '' | 'with_docs' | 'without_docs'
      const docQuery = String(req.query.docQuery || '').trim().toLowerCase();
      const sortKey = String(req.query.sortKey || 'fullName');
      const sortDir = String(req.query.sortDir || 'asc') === 'desc' ? 'desc' : 'asc';
      const allowedUnitIds = getAllowedUnitIds(req);

      const [allClients, allDocs, allAdms, allFolderRules] = await Promise.all([
        db.select().from(clients).orderBy(desc(clients.id)),
        db
          .select({
            id: documentObjects.id,
            unitId: documentObjects.unitId,
            scope: documentObjects.scope,
            isInterlinked: documentObjects.isInterlinked,
            clientId: documentObjects.clientId,
            admissionId: documentObjects.admissionId,
            fileName: documentObjects.fileName,
            docCategory: documentObjects.docCategory,
            folderPath: documentObjects.folderPath,
            unitFolderPath: documentObjects.unitFolderPath,
            relativeSubpath: documentObjects.relativeSubpath,
            integrativeCode: documentObjects.integrativeCode,
          })
          .from(documentObjects)
          .where(isNull(documentObjects.deletedAt)),
        db
          .select({ id: admissions.id, clientId: admissions.clientId, assetOwnerId: admissions.assetOwnerId })
          .from(admissions),
        loadFolderRulesForUser(),
      ]);

      const admClientMap = new Map<number, number[]>();
      const admissionsCountByClient = new Map<number, number>();
      for (const a of allAdms) {
        const targets: number[] = [];
        if (a.clientId) targets.push(a.clientId);
        if (a.assetOwnerId && a.assetOwnerId !== a.clientId) targets.push(a.assetOwnerId);
        admClientMap.set(a.id, targets);
        for (const cid of targets) {
          admissionsCountByClient.set(cid, (admissionsCountByClient.get(cid) || 0) + 1);
        }
      }

      const docsByClient = new Map<number, { count: number; hayParts: string[]; sampleNames: string[] }>();
      const attachDocToClient = (cid: number, d: (typeof allDocs)[number]) => {
        let entry = docsByClient.get(cid);
        if (!entry) {
          entry = { count: 0, hayParts: [], sampleNames: [] };
          docsByClient.set(cid, entry);
        }
        entry.count += 1;
        if (entry.sampleNames.length < 4 && d.fileName) {
          entry.sampleNames.push(d.fileName);
        }
        entry.hayParts.push(
          [
            d.fileName,
            d.docCategory,
            d.folderPath,
            d.unitFolderPath,
            d.relativeSubpath,
            d.integrativeCode || '',
          ]
            .join(' ')
            .toLowerCase()
        );
      };

      for (const d of allDocs) {
        if (allowedUnitIds && !allowedUnitIds.includes(d.unitId)) continue;
        const owners = !d.clientId && d.admissionId ? admClientMap.get(d.admissionId) || [] : [];
        const eff = evaluateDocumentAccess({
          authUser: req.authUser!,
          doc: {
            ...d,
            clientId: d.clientId ?? owners[0] ?? null,
          },
          folderRules: allFolderRules,
          context: 'client_dossier',
        });
        if (!eff.view) continue;
        if (d.clientId) {
          attachDocToClient(d.clientId, d);
        } else if (owners.length > 0) {
          for (const cid of owners) attachDocToClient(cid, d);
        }
      }

      const filtered = allClients.filter((c) => {
        if (allowedUnitIds && !allowedUnitIds.includes(c.unitId)) return false;
        if (personNature && (c.personNature || 'PF').toUpperCase() !== personNature) return false;
        if (status && (c.status || 'ativo').toLowerCase() !== status) return false;
        if (city && !c.city.toLowerCase().includes(city)) return false;
        if (state && c.state.toUpperCase() !== state) return false;
        if (cpfFilter && !c.cpfCnpj.replace(/\D/g, '').includes(cpfFilter)) return false;

        const docMeta = docsByClient.get(c.id);
        const docsCount = docMeta?.count || 0;
        const docHaystack = docMeta ? docMeta.hayParts.join(' ') : '';

        if (docFilter === 'with_docs' && docsCount === 0) return false;
        if (docFilter === 'without_docs' && docsCount > 0) return false;
        if (docQuery && !docHaystack.includes(docQuery)) return false;

        if (q) {
          const matchText =
            c.fullName.toLowerCase().includes(q) ||
            String(c.id).includes(q) ||
            c.cpfCnpj.toLowerCase().includes(q) ||
            c.phone.toLowerCase().includes(q) ||
            c.city.toLowerCase().includes(q) ||
            (q.length >= 2 && docHaystack.includes(q));
          const matchDigits =
            qDigits.length >= 2 &&
            (c.cpfCnpj.replace(/\D/g, '').includes(qDigits) || c.phone.replace(/\D/g, '').includes(qDigits));
          if (!matchText && !matchDigits) return false;
        }
        return true;
      });

      filtered.sort((a, b) => {
        const valA = String((a as Record<string, unknown>)[sortKey] ?? '').toLowerCase();
        const valB = String((b as Record<string, unknown>)[sortKey] ?? '').toLowerCase();
        const cmp = valA.localeCompare(valB, 'pt-BR');
        return sortDir === 'desc' ? -cmp : cmp;
      });

      const total = filtered.length;
      const offset = (page - 1) * limit;
      const pageItems = filtered.slice(offset, offset + limit).map((c) => {
        const docMeta = docsByClient.get(c.id);
        return {
          ...c,
          docsCount: docMeta?.count || 0,
          docsSampleNames: docMeta?.sampleNames || [],
          admissionsCount: admissionsCountByClient.get(c.id) || 0,
        };
      });

      res.json({
        data: pageItems,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar clientes.') });
    }
  });

  app.post('/api/cadastros/clients/:id/block', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do cliente inválido.' });
      const { status, reason } = (req.body || {}) as { status?: 'suspenso' | 'cancelado'; reason?: string };
      const targetStatus = status === 'cancelado' ? 'cancelado' : 'suspenso';
      if (!String(reason || '').trim()) {
        return res.status(400).json({ error: 'Informe o motivo do bloqueio/suspensão.' });
      }
      const [existing] = await db.select({ id: clients.id, unitId: clients.unitId }).from(clients).where(eq(clients.id, id)).limit(1);
      if (!existing) return res.status(404).json({ error: 'Cliente não encontrado.' });
      if (!isUnitPermitted(req, existing.unitId)) return res.status(403).json({ error: 'Unidade do cliente não autorizada.' });

      const synced = await syncClientLegalAndEscavadorStatus({
        clientId: id,
        targetStatus,
        reason: String(reason).trim(),
        actorUserId: req.authUser?.id ?? null,
        actorUserName: req.authUser?.name || 'Usuário',
        unitId: req.activeUnitId,
        originLabel: 'Cadastro de Clientes',
        cancelFutureTitles: targetStatus === 'cancelado',
      });
      if (!synced) return res.status(404).json({ error: 'Cliente não encontrado.' });

      await logAudit(req, 'CLIENT_BLOCK', 'client', id, {
        status: targetStatus,
        reason: String(reason).trim(),
        affectedProcessesCount: synced.affectedProcessesCount,
        escavadorMonitored: synced.escavadorMonitored,
      }, synced.client.unitId);

      broadcast?.('legal:update', { clientId: id, status: targetStatus, escavadorMonitored: synced.escavadorMonitored });
      res.json({
        client: synced.client,
        affectedProcessesCount: synced.affectedProcessesCount,
        escavadorMonitored: synced.escavadorMonitored,
        escavadorActionSummary: synced.escavadorActionSummary,
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao bloquear cliente.') });
    }
  });

  app.post('/api/cadastros/clients/:id/unblock', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (req.authUser!.role !== 'admin') {
        return res.status(403).json({ error: 'Apenas administradores podem desbloquear um cliente restrito.' });
      }
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do cliente inválido.' });
      const { reason } = (req.body || {}) as { reason?: string };
      const synced = await syncClientLegalAndEscavadorStatus({
        clientId: id,
        targetStatus: 'ativo',
        reason: String(reason || '').trim() || 'Desbloqueio administrativo · retorno ao status normal',
        actorUserId: req.authUser?.id ?? null,
        actorUserName: req.authUser?.name || 'Administrador',
        unitId: req.activeUnitId,
        originLabel: 'Cadastro de Clientes',
      });
      if (!synced) return res.status(404).json({ error: 'Cliente não encontrado.' });

      await logAudit(req, 'CLIENT_UNBLOCK', 'client', id, {
        restoredStatus: 'ativo',
        affectedProcessesCount: synced.affectedProcessesCount,
        escavadorMonitored: synced.escavadorMonitored,
      }, synced.client.unitId);

      broadcast?.('legal:update', { clientId: id, status: 'ativo', escavadorMonitored: synced.escavadorMonitored });
      res.json({
        client: synced.client,
        affectedProcessesCount: synced.affectedProcessesCount,
        escavadorMonitored: synced.escavadorMonitored,
        escavadorActionSummary: synced.escavadorActionSummary,
      });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao desbloquear cliente.') });
    }
  });

  app.delete('/api/cadastros/clients/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do cliente inválido.' });
      const rows = await db.select().from(clients).where(eq(clients.id, id)).limit(1);
      const client = rows[0];
      if (!client) return res.status(404).json({ error: 'Cliente não encontrado.' });
      if (!isUnitPermitted(req, client.unitId)) {
        return res.status(403).json({ error: 'Unidade do cliente não autorizada.' });
      }

      const [archived] = await db
        .update(clients)
        .set({ status: 'arquivado' })
        .where(eq(clients.id, id))
        .returning();
      await logAudit(req, 'CLIENT_ARCHIVE', 'client', id, {
        fullName: client.fullName,
        oldStatus: client.status,
        newStatus: archived.status,
      }, client.unitId);
      res.json({ ok: true, client: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar cliente.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 2. CARGOS (roles_catalog)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/roles', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const rows = await db.select().from(rolesCatalog).orderBy(asc(rolesCatalog.sortOrder), asc(rolesCatalog.name));
      res.json({ data: rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar cargos.') });
    }
  });

  app.post('/api/cadastros/roles', requireAuth, requireAnyModule('cad_cargos', 'config'), async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as { name?: string; participatesInScheduleQueue?: boolean; sortOrder?: number; active?: boolean };
      if (!b.name?.trim()) return res.status(400).json({ error: 'Nome do cargo é obrigatório.' });
      const [created] = await db
        .insert(rolesCatalog)
        .values({
          name: b.name.trim(),
          participatesInScheduleQueue: b.participatesInScheduleQueue !== false,
          sortOrder: Number(b.sortOrder || 0),
          active: b.active !== false,
        })
        .returning();
      await logAudit(req, 'ROLE_CREATE', 'role', created.id, { name: created.name, fila: created.participatesInScheduleQueue });
      res.status(201).json({ data: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar cargo.') });
    }
  });

  app.put('/api/cadastros/roles/:id', requireAuth, requireAnyModule('cad_cargos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do cargo inválido.' });
      const b = (req.body || {}) as { name?: string; participatesInScheduleQueue?: boolean; sortOrder?: number; active?: boolean };
      if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Nome do cargo é obrigatório.' });
      const updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(rolesCatalog)
          .set({
            name: String(b.name).trim(),
            participatesInScheduleQueue: b.participatesInScheduleQueue !== false,
            sortOrder: Number(b.sortOrder || 0),
            active: b.active !== false,
          })
          .where(eq(rolesCatalog.id, id))
          .returning();
        if (!row) return null;
        await tx.update(collaborators).set({ jobTitle: row.name }).where(eq(collaborators.roleId, id));
        return row;
      });
      if (!updated) return res.status(404).json({ error: 'Cargo não encontrado.' });
      await logAudit(req, 'ROLE_UPDATE', 'role', id, { name: updated.name, fila: updated.participatesInScheduleQueue });
      res.json({ data: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar cargo.') });
    }
  });

  app.delete('/api/cadastros/roles/:id', requireAuth, requireAnyModule('cad_cargos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do cargo inválido.' });
      const rows = await db.select().from(rolesCatalog).where(eq(rolesCatalog.id, id)).limit(1);
      const role = rows[0];
      if (!role) return res.status(404).json({ error: 'Cargo não encontrado.' });
      const [archived] = await db
        .update(rolesCatalog)
        .set({ active: false })
        .where(eq(rolesCatalog.id, id))
        .returning();
      await logAudit(req, 'ROLE_ARCHIVE', 'role', id, { name: role.name, active: false });
      res.json({ ok: true, data: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar cargo.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 3. DEPARTAMENTOS (Fonte única PostgreSQL: sincroniza Tela + Colaboradores)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/departments', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const rows = await db.select().from(departments).orderBy(asc(departments.name));
      res.json({ data: rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar departamentos.') });
    }
  });

  app.post('/api/cadastros/departments', requireAuth, requireAnyModule('cad_departamentos', 'config'), async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as { code?: string; name?: string; managerName?: string; status?: string };
      if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Nome do departamento é obrigatório.' });
      const [created] = await db
        .insert(departments)
        .values({
          code: String(b.code || '').trim(),
          name: String(b.name).trim().toUpperCase(),
          managerName: String(b.managerName || '').trim(),
          status: b.status === 'INATIVO' ? 'INATIVO' : 'ATIVO',
        })
        .returning();
      await logAudit(req, 'DEPARTMENT_CREATE', 'department', created.id, { code: created.code, name: created.name });
      res.status(201).json({ data: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar departamento.') });
    }
  });

  app.put('/api/cadastros/departments/:id', requireAuth, requireAnyModule('cad_departamentos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do departamento inválido.' });
      const b = (req.body || {}) as { code?: string; name?: string; managerName?: string; status?: string };
      if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Nome do departamento é obrigatório.' });
      const [updated] = await db
        .update(departments)
        .set({
          code: String(b.code || '').trim(),
          name: String(b.name).trim().toUpperCase(),
          managerName: String(b.managerName || '').trim(),
          status: b.status === 'INATIVO' ? 'INATIVO' : 'ATIVO',
        })
        .where(eq(departments.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Departamento não encontrado.' });
      await logAudit(req, 'DEPARTMENT_UPDATE', 'department', id, { code: updated.code, name: updated.name, status: updated.status });
      res.json({ data: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar departamento.') });
    }
  });

  app.delete('/api/cadastros/departments/:id', requireAuth, requireAnyModule('cad_departamentos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do departamento inválido.' });
      const rows = await db.select().from(departments).where(eq(departments.id, id)).limit(1);
      const dept = rows[0];
      if (!dept) return res.status(404).json({ error: 'Departamento não encontrado.' });
      const [archived] = await db
        .update(departments)
        .set({ status: 'INATIVO' })
        .where(eq(departments.id, id))
        .returning();
      await logAudit(req, 'DEPARTMENT_ARCHIVE', 'department', id, { name: dept.name, status: archived.status });
      res.json({ ok: true, data: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar departamento.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 4. COLABORADORES (Árvore por Unidade -> Cargo + Câmera + CEP)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/collaborators', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const rows = await db.select().from(collaborators).orderBy(asc(collaborators.name));
      res.json({ data: rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar colaboradores.') });
    }
  });

  app.post('/api/cadastros/collaborators', requireAuth, async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as Record<string, unknown>;
      const name = String(b.name || '').trim();
      const unitId = parsePositiveIntId(b.unitId);
      if (!name) return res.status(400).json({ error: 'Nome completo é obrigatório.' });
      if (!unitId) return res.status(400).json({ error: 'Unidade inválida ou obrigatória.' });
      if (!isUnitPermitted(req, unitId)) return res.status(403).json({ error: 'Unidade não autorizada para este usuário.' });

      let roleId: number | null = null;
      if (b.roleId !== undefined && b.roleId !== null && b.roleId !== '') {
        roleId = parsePositiveIntId(b.roleId);
        if (!roleId) return res.status(400).json({ error: 'ID de cargo inválido.' });
      }
      let departmentId: number | null = null;
      if (b.departmentId !== undefined && b.departmentId !== null && b.departmentId !== '') {
        departmentId = parsePositiveIntId(b.departmentId);
        if (!departmentId) return res.status(400).json({ error: 'ID de departamento inválido.' });
      }
      let userId: number | null = null;
      if (b.userId !== undefined && b.userId !== null && b.userId !== '') {
        userId = parsePositiveIntId(b.userId);
        if (!userId) return res.status(400).json({ error: 'ID de usuário inválido.' });
      }

      let jobTitle = String(b.jobTitle || '').trim();
      if (roleId) {
        const rRows = await db.select().from(rolesCatalog).where(eq(rolesCatalog.id, roleId)).limit(1);
        if (rRows[0]) jobTitle = rRows[0].name;
      }

      const participatesQueue = b.participatesInScheduleQueue === true;

      const [created] = await db
        .insert(collaborators)
        .values({
          code: String(b.code || '').trim(),
          name,
          active: b.active !== false,
          participatesInScheduleQueue: participatesQueue,
          unitId,
          roleId,
          jobTitle,
          departmentId,
          userId,
          email: String(b.email || '').trim(),
          phone: String(b.phone || '').trim(),
          isWhatsapp: Boolean(b.isWhatsapp),
          birthDate: String(b.birthDate || '').trim(),
          maritalStatus: String(b.maritalStatus || '').trim(),
          photoUrl: String(b.photoUrl || ''),
          zipCode: String(b.zipCode || '').trim(),
          address: String(b.address || '').trim(),
          addressNumber: String(b.addressNumber || '').trim(),
          complement: String(b.complement || '').trim(),
          neighborhood: String(b.neighborhood || '').trim(),
          city: String(b.city || '').trim(),
          state: String(b.state || '').trim().toUpperCase(),
          notes: String(b.notes || '').trim(),
        })
        .returning();
      await logAudit(
        req,
        'COLLABORATOR_CREATE',
        'collaborator',
        created.id,
        {
          name: created.name,
          jobTitle: created.jobTitle,
          participatesInScheduleQueue: created.participatesInScheduleQueue,
        },
        unitId
      );
      res.status(201).json({ data: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar colaborador.') });
    }
  });

  app.put('/api/cadastros/collaborators/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do colaborador inválido.' });
      const b = (req.body || {}) as Record<string, unknown>;
      const name = String(b.name || '').trim();
      const unitId = parsePositiveIntId(b.unitId);
      if (!name) return res.status(400).json({ error: 'Nome completo é obrigatório.' });
      if (!unitId) return res.status(400).json({ error: 'Unidade inválida ou obrigatória.' });

      const [existing] = await db.select().from(collaborators).where(eq(collaborators.id, id)).limit(1);
      if (!existing) return res.status(404).json({ error: 'Colaborador não encontrado.' });
      if (!isUnitPermitted(req, existing.unitId) || !isUnitPermitted(req, unitId)) {
        return res.status(403).json({ error: 'Unidade do colaborador não autorizada.' });
      }

      let roleId: number | null = null;
      if (b.roleId !== undefined && b.roleId !== null && b.roleId !== '') {
        roleId = parsePositiveIntId(b.roleId);
        if (!roleId) return res.status(400).json({ error: 'ID de cargo inválido.' });
      }
      let departmentId: number | null = null;
      if (b.departmentId !== undefined && b.departmentId !== null && b.departmentId !== '') {
        departmentId = parsePositiveIntId(b.departmentId);
        if (!departmentId) return res.status(400).json({ error: 'ID de departamento inválido.' });
      }
      let userId: number | null = null;
      if (b.userId !== undefined && b.userId !== null && b.userId !== '') {
        userId = parsePositiveIntId(b.userId);
        if (!userId) return res.status(400).json({ error: 'ID de usuário inválido.' });
      }

      let jobTitle = String(b.jobTitle || '').trim();
      if (roleId) {
        const rRows = await db.select().from(rolesCatalog).where(eq(rolesCatalog.id, roleId)).limit(1);
        if (rRows[0]) jobTitle = rRows[0].name;
      }

      const participatesQueue = b.participatesInScheduleQueue === true;

      const [updated] = await db
        .update(collaborators)
        .set({
          code: String(b.code || '').trim(),
          name,
          active: b.active !== false,
          participatesInScheduleQueue: participatesQueue,
          unitId,
          roleId,
          jobTitle,
          departmentId,
          userId,
          email: String(b.email || '').trim(),
          phone: String(b.phone || '').trim(),
          isWhatsapp: Boolean(b.isWhatsapp),
          birthDate: String(b.birthDate || '').trim(),
          maritalStatus: String(b.maritalStatus || '').trim(),
          photoUrl: String(b.photoUrl || ''),
          zipCode: String(b.zipCode || '').trim(),
          address: String(b.address || '').trim(),
          addressNumber: String(b.addressNumber || '').trim(),
          complement: String(b.complement || '').trim(),
          neighborhood: String(b.neighborhood || '').trim(),
          city: String(b.city || '').trim(),
          state: String(b.state || '').trim().toUpperCase(),
          notes: String(b.notes || '').trim(),
        })
        .where(eq(collaborators.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Colaborador não encontrado.' });

      await logAudit(
        req,
        'COLLABORATOR_UPDATE',
        'collaborator',
        id,
        {
          name: updated.name,
          jobTitle: updated.jobTitle,
          active: updated.active,
          participatesInScheduleQueue: updated.participatesInScheduleQueue,
        },
        unitId
      );
      res.json({ data: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar colaborador.') });
    }
  });

  app.patch('/api/cadastros/collaborators/:id/queue-flag', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do colaborador inválido.' });
      const [existing] = await db.select().from(collaborators).where(eq(collaborators.id, id)).limit(1);
      if (!existing) return res.status(404).json({ error: 'Colaborador não encontrado.' });
      if (!isUnitPermitted(req, existing.unitId)) {
        return res.status(403).json({ error: 'Unidade do colaborador não autorizada.' });
      }
      const b = (req.body || {}) as { participatesInScheduleQueue?: boolean };
      const flag = b.participatesInScheduleQueue === true;
      const [updated] = await db
        .update(collaborators)
        .set({ participatesInScheduleQueue: flag })
        .where(eq(collaborators.id, id))
        .returning();

      await logAudit(
        req,
        'COLLABORATOR_QUEUE_FLAG',
        'collaborator',
        id,
        { name: updated.name, participatesInScheduleQueue: flag },
        updated.unitId
      );
      res.json({ data: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar flag Participa da Fila.') });
    }
  });

  app.delete('/api/cadastros/collaborators/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do colaborador inválido.' });
      const rows = await db.select().from(collaborators).where(eq(collaborators.id, id)).limit(1);
      const colab = rows[0];
      if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });
      if (!isUnitPermitted(req, colab.unitId)) {
        return res.status(403).json({ error: 'Unidade do colaborador não autorizada.' });
      }

      const [archived] = await db
        .update(collaborators)
        .set({ active: false, participatesInScheduleQueue: false })
        .where(eq(collaborators.id, id))
        .returning();
      await logAudit(req, 'COLLABORATOR_ARCHIVE', 'collaborator', id, {
        name: colab.name,
        active: false,
        participatesInScheduleQueue: false,
      }, colab.unitId);
      res.json({ ok: true, data: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar colaborador.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 5. BANCOS + FEBRABAN (BrasilAPI) + SUBGRADES (Serviços & Contatos)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/febraban-banks', requireAuth, async (req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      if (req.query.refresh === '1') {
        await syncFebrabanBanksFromBrasilApi();
      }
      const rows = await db.select().from(febrabanBanks).orderBy(asc(febrabanBanks.name));
      res.json({ banks: rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar bancos FEBRABAN.') });
    }
  });

  app.get('/api/cadastros/banks', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const [allBanks, allServices, allContacts] = await Promise.all([
        db.select().from(banks).orderBy(asc(banks.name)),
        db.select().from(bankServices).orderBy(asc(bankServices.id)),
        db.select().from(bankContacts).orderBy(asc(bankContacts.id)),
      ]);
      const data = allBanks.map((b) => ({
        ...b,
        services: allServices.filter((s) => s.bankId === b.id),
        contacts: allContacts.filter((c) => c.bankId === b.id),
      }));
      res.json({ data });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar bancos.') });
    }
  });

  app.post('/api/cadastros/banks', requireAuth, requireAnyModule('cad_bancos', 'config'), async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as {
        code?: string;
        name?: string;
        febrabanCode?: string;
        status?: string;
        notes?: string;
        services?: Array<{ name: string; modalityId?: number | null; modalityDescription?: string; negotiationPercent?: string | number; defaultInstallments?: number }>;
        contacts?: Array<{ name: string; sector?: string; phone?: string; mobile?: string; isWhatsapp?: boolean; email?: string }>;
      };
      if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Nome do banco é obrigatório.' });

      const result = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(banks)
          .values({
            code: String(b.code || '').trim(),
            name: String(b.name).trim(),
            febrabanCode: String(b.febrabanCode || '').trim(),
            status: b.status === 'INATIVO' ? 'INATIVO' : 'ATIVO',
            notes: String(b.notes || '').trim(),
          })
          .returning();

        const srvRows = Array.isArray(b.services) ? b.services.filter((s) => String(s?.name || '').trim()) : [];
        if (srvRows.length > 0) {
          const allMods = await tx.select().from(modalities);
          await tx.insert(bankServices).values(
            srvRows.map((s) => {
              const mod = s.modalityId ? allMods.find((m) => m.id === Number(s.modalityId)) : null;
              return {
                bankId: created.id,
                name: String(s.name).trim(),
                modalityId: mod?.id || null,
                modalityDescription: mod?.description || s.modalityDescription || '',
                negotiationPercent: String(s.negotiationPercent ?? '45').replace(',', '.'),
                defaultInstallments: Math.max(1, Number(s.defaultInstallments || 12)),
              };
            })
          );
        }

        const ctcRows = Array.isArray(b.contacts) ? b.contacts.filter((c) => String(c?.name || '').trim()) : [];
        if (ctcRows.length > 0) {
          await tx.insert(bankContacts).values(
            ctcRows.map((c) => ({
              bankId: created.id,
              name: String(c.name).trim(),
              sector: String(c.sector || '').trim(),
              phone: String(c.phone || '').trim(),
              mobile: String(c.mobile || '').trim(),
              isWhatsapp: Boolean(c.isWhatsapp),
              email: String(c.email || '').trim(),
            }))
          );
        }

        const [savedServices, savedContacts] = await Promise.all([
          tx.select().from(bankServices).where(eq(bankServices.bankId, created.id)),
          tx.select().from(bankContacts).where(eq(bankContacts.bankId, created.id)),
        ]);

        return { created, savedServices, savedContacts };
      });

      await logAudit(req, 'BANK_CREATE', 'bank', result.created.id, {
        name: result.created.name,
        febrabanCode: result.created.febrabanCode,
        servicesCount: result.savedServices.length,
        contactsCount: result.savedContacts.length,
      });
      res.status(201).json({ data: { ...result.created, services: result.savedServices, contacts: result.savedContacts } });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar banco.') });
    }
  });

  app.put('/api/cadastros/banks/:id', requireAuth, requireAnyModule('cad_bancos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do banco inválido.' });
      const b = (req.body || {}) as {
        code?: string;
        name?: string;
        febrabanCode?: string;
        status?: string;
        notes?: string;
        services?: Array<{ name: string; modalityId?: number | null; modalityDescription?: string; negotiationPercent?: string | number; defaultInstallments?: number }>;
        contacts?: Array<{ name: string; sector?: string; phone?: string; mobile?: string; isWhatsapp?: boolean; email?: string }>;
      };
      if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Nome do banco é obrigatório.' });

      const result = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(banks)
          .set({
            code: String(b.code || '').trim(),
            name: String(b.name).trim(),
            febrabanCode: String(b.febrabanCode || '').trim(),
            status: b.status === 'INATIVO' ? 'INATIVO' : 'ATIVO',
            notes: String(b.notes || '').trim(),
          })
          .where(eq(banks.id, id))
          .returning();
        if (!updated) return null;

        await tx.delete(bankServices).where(eq(bankServices.bankId, id));
        const srvRows = Array.isArray(b.services) ? b.services.filter((s) => String(s?.name || '').trim()) : [];
        if (srvRows.length > 0) {
          const allMods = await tx.select().from(modalities);
          await tx.insert(bankServices).values(
            srvRows.map((s) => {
              const mod = s.modalityId ? allMods.find((m) => m.id === Number(s.modalityId)) : null;
              return {
                bankId: id,
                name: String(s.name).trim(),
                modalityId: mod?.id || null,
                modalityDescription: mod?.description || s.modalityDescription || '',
                negotiationPercent: String(s.negotiationPercent ?? '45').replace(',', '.'),
                defaultInstallments: Math.max(1, Number(s.defaultInstallments || 12)),
              };
            })
          );
        }

        await tx.delete(bankContacts).where(eq(bankContacts.bankId, id));
        const ctcRows = Array.isArray(b.contacts) ? b.contacts.filter((c) => String(c?.name || '').trim()) : [];
        if (ctcRows.length > 0) {
          await tx.insert(bankContacts).values(
            ctcRows.map((c) => ({
              bankId: id,
              name: String(c.name).trim(),
              sector: String(c.sector || '').trim(),
              phone: String(c.phone || '').trim(),
              mobile: String(c.mobile || '').trim(),
              isWhatsapp: Boolean(c.isWhatsapp),
              email: String(c.email || '').trim(),
            }))
          );
        }

        const [savedServices, savedContacts] = await Promise.all([
          tx.select().from(bankServices).where(eq(bankServices.bankId, id)),
          tx.select().from(bankContacts).where(eq(bankContacts.bankId, id)),
        ]);

        return { updated, savedServices, savedContacts };
      });

      if (!result) return res.status(404).json({ error: 'Banco não encontrado.' });

      await logAudit(req, 'BANK_UPDATE', 'bank', id, {
        name: result.updated.name,
        febrabanCode: result.updated.febrabanCode,
        servicesCount: result.savedServices.length,
        contactsCount: result.savedContacts.length,
      });
      res.json({ data: { ...result.updated, services: result.savedServices, contacts: result.savedContacts } });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar banco.') });
    }
  });

  app.delete('/api/cadastros/banks/:id', requireAuth, requireAnyModule('cad_bancos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do banco inválido.' });
      const rows = await db.select().from(banks).where(eq(banks.id, id)).limit(1);
      const bank = rows[0];
      if (!bank) return res.status(404).json({ error: 'Banco não encontrado.' });

      const [archived] = await db.update(banks).set({ status: 'INATIVO' }).where(eq(banks.id, id)).returning();
      await logAudit(req, 'BANK_ARCHIVE', 'bank', id, { name: bank.name, status: archived.status });
      res.json({ ok: true, data: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar banco.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 6. MODALIDADES
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/modalities', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const rows = await db.select().from(modalities).orderBy(asc(modalities.type), asc(modalities.description));
      res.json({ data: rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar modalidades.') });
    }
  });

  app.post('/api/cadastros/modalities', requireAuth, requireAnyModule('cad_modalidades', 'config'), async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as { type?: string; description?: string; hasVehicleSection?: boolean; active?: boolean };
      if (!b.type?.trim() || !b.description?.trim()) {
        return res.status(400).json({ error: 'Tipo e Descrição da modalidade são obrigatórios.' });
      }
      const [created] = await db
        .insert(modalities)
        .values({
          type: b.type.trim(),
          description: b.description.trim(),
          hasVehicleSection: b.hasVehicleSection !== undefined ? Boolean(b.hasVehicleSection) : /ve[ií]culo/i.test(b.description),
          active: b.active !== false,
        })
        .returning();
      await logAudit(req, 'MODALITY_CREATE', 'modality', created.id, { type: created.type, description: created.description });
      res.status(201).json({ data: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar modalidade.') });
    }
  });

  app.put('/api/cadastros/modalities/:id', requireAuth, requireAnyModule('cad_modalidades', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID da modalidade inválido.' });
      const b = (req.body || {}) as { type?: string; description?: string; hasVehicleSection?: boolean; active?: boolean };
      if (!String(b.type || '').trim() || !String(b.description || '').trim()) {
        return res.status(400).json({ error: 'Tipo e Descrição da modalidade são obrigatórios.' });
      }
      const [updated] = await db
        .update(modalities)
        .set({
          type: String(b.type).trim(),
          description: String(b.description).trim(),
          hasVehicleSection: Boolean(b.hasVehicleSection),
          active: b.active !== false,
        })
        .where(eq(modalities.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Modalidade não encontrada.' });
      await logAudit(req, 'MODALITY_UPDATE', 'modality', id, { type: updated.type, description: updated.description });
      res.json({ data: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar modalidade.') });
    }
  });

  app.delete('/api/cadastros/modalities/:id', requireAuth, requireAnyModule('cad_modalidades', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID da modalidade inválido.' });
      const rows = await db.select().from(modalities).where(eq(modalities.id, id)).limit(1);
      const mod = rows[0];
      if (!mod) return res.status(404).json({ error: 'Modalidade não encontrada.' });

      const [archived] = await db.update(modalities).set({ active: false }).where(eq(modalities.id, id)).returning();
      await logAudit(req, 'MODALITY_ARCHIVE', 'modality', id, { description: mod.description, active: false });
      res.json({ ok: true, data: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar modalidade.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 7. PRODUTOS & UNIDADES DE MEDIDA (Modal de Unidade inline)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/measurement-units', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const rows = await db.select().from(measurementUnits).orderBy(asc(measurementUnits.name));
      res.json({ data: rows });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar unidades de medida.') });
    }
  });

  app.post('/api/cadastros/measurement-units', requireAuth, requireAnyModule('cad_produtos', 'config'), async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as { name?: string; conversionFactor?: string | number };
      const name = String(b.name || '').trim().toUpperCase().slice(0, 5);
      if (!name) return res.status(400).json({ error: 'Sigla da unidade de medida (até 5 caracteres) é obrigatória.' });
      const [created] = await db
        .insert(measurementUnits)
        .values({
          name,
          conversionFactor: String(b.conversionFactor || '1').replace(',', '.'),
        })
        .returning();
      await logAudit(req, 'MEASUREMENT_UNIT_CREATE', 'measurement_unit', created.id, { name: created.name });
      res.status(201).json({ data: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar unidade de medida.') });
    }
  });

  app.put('/api/cadastros/measurement-units/:id', requireAuth, requireAnyModule('cad_produtos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID da unidade de medida inválido.' });
      const b = (req.body || {}) as { name?: string; conversionFactor?: string | number };
      const name = String(b.name || '').trim().toUpperCase().slice(0, 5);
      if (!name) return res.status(400).json({ error: 'Sigla da unidade de medida é obrigatória.' });
      const [updated] = await db
        .update(measurementUnits)
        .set({
          name,
          conversionFactor: String(b.conversionFactor || '1').replace(',', '.'),
        })
        .where(eq(measurementUnits.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Unidade de medida não encontrada.' });
      await logAudit(req, 'MEASUREMENT_UNIT_UPDATE', 'measurement_unit', id, { name: updated.name });
      res.json({ data: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar unidade de medida.') });
    }
  });

  app.get('/api/cadastros/products', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const [allProds, allMu] = await Promise.all([
        db.select().from(products).orderBy(asc(products.description)),
        db.select().from(measurementUnits),
      ]);
      const data = allProds.map((p) => ({
        ...p,
        unitName: allMu.find((u) => u.id === p.unitId)?.name || '',
      }));
      res.json({ data });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar produtos.') });
    }
  });

  app.post('/api/cadastros/products', requireAuth, requireAnyModule('cad_produtos', 'config'), async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as { type?: string; description?: string; unitId?: number | null; active?: boolean };
      if (!String(b.description || '').trim()) return res.status(400).json({ error: 'Descrição do produto/serviço é obrigatória.' });
      let unitId: number | null = null;
      if (b.unitId !== undefined && b.unitId !== null && b.unitId !== ('' as unknown)) {
        unitId = parsePositiveIntId(b.unitId);
        if (!unitId) return res.status(400).json({ error: 'ID da unidade de medida inválido.' });
      }
      const [created] = await db
        .insert(products)
        .values({
          type: b.type === 'MATERIAL' ? 'MATERIAL' : 'SERVICO',
          description: String(b.description).trim(),
          unitId,
          active: b.active !== false,
        })
        .returning();
      await logAudit(req, 'PRODUCT_CREATE', 'product', created.id, { type: created.type, description: created.description });
      res.status(201).json({ data: created });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar produto.') });
    }
  });

  app.put('/api/cadastros/products/:id', requireAuth, requireAnyModule('cad_produtos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do produto inválido.' });
      const b = (req.body || {}) as { type?: string; description?: string; unitId?: number | null; active?: boolean };
      if (!String(b.description || '').trim()) return res.status(400).json({ error: 'Descrição do produto/serviço é obrigatória.' });
      let unitId: number | null = null;
      if (b.unitId !== undefined && b.unitId !== null && b.unitId !== ('' as unknown)) {
        unitId = parsePositiveIntId(b.unitId);
        if (!unitId) return res.status(400).json({ error: 'ID da unidade de medida inválido.' });
      }
      const [updated] = await db
        .update(products)
        .set({
          type: b.type === 'MATERIAL' ? 'MATERIAL' : 'SERVICO',
          description: String(b.description).trim(),
          unitId,
          active: b.active !== false,
        })
        .where(eq(products.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Produto não encontrado.' });
      await logAudit(req, 'PRODUCT_UPDATE', 'product', id, { type: updated.type, description: updated.description });
      res.json({ data: updated });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar produto.') });
    }
  });

  app.delete('/api/cadastros/products/:id', requireAuth, requireAnyModule('cad_produtos', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID do produto inválido.' });
      const rows = await db.select().from(products).where(eq(products.id, id)).limit(1);
      if (!rows[0]) return res.status(404).json({ error: 'Produto não encontrado.' });
      const [archived] = await db.update(products).set({ active: false }).where(eq(products.id, id)).returning();
      await logAudit(req, 'PRODUCT_ARCHIVE', 'product', id, { description: rows[0].description, active: false });
      res.json({ ok: true, data: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar produto.') });
    }
  });

  // ---------------------------------------------------------------------------
  // 8. SÉRIE / NÚMEROS (Persistência completa da subgrade por Unidade!)
  // ---------------------------------------------------------------------------
  app.get('/api/cadastros/series', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await ensureCommonCadastrosSeed();
      const [allSeries, allUnitNums] = await Promise.all([
        db.select().from(seriesCatalog).orderBy(asc(seriesCatalog.sigla)),
        db.select().from(seriesUnitNumbering).orderBy(asc(seriesUnitNumbering.id)),
      ]);
      const data = allSeries.map((s) => ({
        ...s,
        unitNumbering: allUnitNums.filter((n) => n.seriesId === s.id),
      }));
      res.json({ data });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao listar séries.') });
    }
  });

  app.post('/api/cadastros/series', requireAuth, requireAnyModule('cad_series', 'config'), async (req: AuthRequest, res) => {
    try {
      const b = (req.body || {}) as {
        sigla?: string;
        description?: string;
        generalNumber?: number;
        isDefault?: boolean;
        active?: boolean;
        unitNumbering?: Array<{ unitId: number; currentNumber: number }>;
      };
      const sigla = String(b.sigla || '').trim().toUpperCase().slice(0, 10);
      if (!sigla || !String(b.description || '').trim()) {
        return res.status(400).json({ error: 'Sigla e Descrição da série são obrigatórias.' });
      }

      const unitRows = Array.isArray(b.unitNumbering)
        ? b.unitNumbering
            .map((n) => ({
              unitId: parsePositiveIntId(n?.unitId),
              currentNumber: Math.max(1, Number(n?.currentNumber || 1)),
            }))
            .filter((n): n is { unitId: number; currentNumber: number } => n.unitId !== null)
        : [];

      const { created, savedUnits } = await db.transaction(async (tx) => {
        if (b.isDefault) {
          await tx.update(seriesCatalog).set({ isDefault: false });
        }
        const [ins] = await tx
          .insert(seriesCatalog)
          .values({
            sigla,
            description: String(b.description).trim(),
            generalNumber: Math.max(1, Number(b.generalNumber || 1)),
            isDefault: Boolean(b.isDefault),
            active: b.active !== false,
          })
          .returning();

        if (unitRows.length > 0) {
          await tx.insert(seriesUnitNumbering).values(
            unitRows.map((n) => ({
              seriesId: ins.id,
              unitId: n.unitId,
              currentNumber: n.currentNumber,
            }))
          );
        }

        const su = await tx.select().from(seriesUnitNumbering).where(eq(seriesUnitNumbering.seriesId, ins.id));
        return { created: ins, savedUnits: su };
      });

      await logAudit(req, 'SERIES_CREATE', 'series', created.id, { sigla: created.sigla, generalNumber: created.generalNumber, unitsCount: savedUnits.length });
      res.status(201).json({ data: { ...created, unitNumbering: savedUnits } });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao criar série.') });
    }
  });

  app.put('/api/cadastros/series/:id', requireAuth, requireAnyModule('cad_series', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID da série inválido.' });
      const b = (req.body || {}) as {
        sigla?: string;
        description?: string;
        generalNumber?: number;
        isDefault?: boolean;
        active?: boolean;
        unitNumbering?: Array<{ unitId: number; currentNumber: number }>;
      };
      const sigla = String(b.sigla || '').trim().toUpperCase().slice(0, 10);
      if (!sigla || !String(b.description || '').trim()) {
        return res.status(400).json({ error: 'Sigla e Descrição da série são obrigatórias.' });
      }

      const unitRows = Array.isArray(b.unitNumbering)
        ? b.unitNumbering
            .map((n) => ({
              unitId: parsePositiveIntId(n?.unitId),
              currentNumber: Math.max(1, Number(n?.currentNumber || 1)),
            }))
            .filter((n): n is { unitId: number; currentNumber: number } => n.unitId !== null)
        : [];

      const result = await db.transaction(async (tx) => {
        if (b.isDefault) {
          await tx.update(seriesCatalog).set({ isDefault: false });
        }
        const [updated] = await tx
          .update(seriesCatalog)
          .set({
            sigla,
            description: String(b.description).trim(),
            generalNumber: Math.max(1, Number(b.generalNumber || 1)),
            isDefault: Boolean(b.isDefault),
            active: b.active !== false,
          })
          .where(eq(seriesCatalog.id, id))
          .returning();
        if (!updated) return null;

        await tx.delete(seriesUnitNumbering).where(eq(seriesUnitNumbering.seriesId, id));
        if (unitRows.length > 0) {
          await tx.insert(seriesUnitNumbering).values(
            unitRows.map((n) => ({
              seriesId: id,
              unitId: n.unitId,
              currentNumber: n.currentNumber,
            }))
          );
        }

        const savedUnits = await tx.select().from(seriesUnitNumbering).where(eq(seriesUnitNumbering.seriesId, id));
        return { updated, savedUnits };
      });

      if (!result) return res.status(404).json({ error: 'Série não encontrada.' });

      await logAudit(req, 'SERIES_UPDATE', 'series', id, { sigla: result.updated.sigla, generalNumber: result.updated.generalNumber, unitsCount: result.savedUnits.length });
      res.json({ data: { ...result.updated, unitNumbering: result.savedUnits } });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao atualizar série.') });
    }
  });

  app.delete('/api/cadastros/series/:id', requireAuth, requireAnyModule('cad_series', 'config'), async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID da série inválido.' });
      const rows = await db.select().from(seriesCatalog).where(eq(seriesCatalog.id, id)).limit(1);
      const s = rows[0];
      if (!s) return res.status(404).json({ error: 'Série não encontrada.' });

      const [archived] = await db
        .update(seriesCatalog)
        .set({ active: false, isDefault: false })
        .where(eq(seriesCatalog.id, id))
        .returning();
      await logAudit(req, 'SERIES_ARCHIVE', 'series', id, { sigla: s.sigla, active: false });
      res.json({ ok: true, data: archived });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao arquivar série.') });
    }
  });

  // ---------------------------------------------------------------------------
  // RESTAURAÇÃO REVERSÍVEL DE REGISTROS ARQUIVADOS EM CADASTROS
  // ---------------------------------------------------------------------------
  app.post('/api/cadastros/clients/:id/restore', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de cliente inválido.' });
      const [existing] = await db.select().from(clients).where(eq(clients.id, id)).limit(1);
      if (!existing) return res.status(404).json({ error: 'Cliente não encontrado.' });
      if (!isUnitPermitted(req, existing.unitId)) return res.status(403).json({ error: 'Unidade não autorizada.' });
      const [restored] = await db.update(clients).set({ status: 'ativo' }).where(eq(clients.id, id)).returning();
      await logAudit(req, 'CLIENT_RESTORE', 'client', id, {
        fullName: existing.fullName,
        changes: [{ field: 'Status', from: existing.status || 'arquivado', to: 'ativo' }],
      }, existing.unitId);
      res.json({ ok: true, data: restored });
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao restaurar cliente.') });
    }
  });

  const registerActiveRestore = (
    path: string,
    moduleKey: string,
    table: typeof rolesCatalog | typeof departments | typeof collaborators | typeof banks | typeof modalities | typeof products | typeof seriesCatalog,
    entityType: string,
    action: string,
    labelField: string,
    checkUnit = false
  ) => {
    app.post(path, requireAuth, requireAnyModule(moduleKey, 'config'), async (req: AuthRequest, res) => {
      try {
        const id = parsePositiveIntId(req.params.id);
        if (!id) return res.status(400).json({ error: 'ID inválido.' });
        const rows = await db.select().from(table as typeof rolesCatalog).where(eq((table as typeof rolesCatalog).id, id)).limit(1);
        const existing = rows[0] as Record<string, unknown> | undefined;
        if (!existing) return res.status(404).json({ error: 'Registro não encontrado.' });
        if (checkUnit && typeof existing.unitId === 'number' && !isUnitPermitted(req, existing.unitId)) {
          return res.status(403).json({ error: 'Unidade não autorizada.' });
        }
        const [restored] = await db
          .update(table as typeof rolesCatalog)
          .set({ active: true })
          .where(eq((table as typeof rolesCatalog).id, id))
          .returning();
        await logAudit(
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

  registerActiveRestore('/api/cadastros/roles/:id/restore', 'cad_cargos', rolesCatalog, 'roles_catalog', 'ROLE_RESTORE', 'name');
  registerActiveRestore('/api/cadastros/departments/:id/restore', 'cad_departamentos', departments, 'department', 'DEPARTMENT_RESTORE', 'name');
  registerActiveRestore('/api/cadastros/collaborators/:id/restore', 'cad_colaboradores', collaborators, 'collaborator', 'COLLABORATOR_RESTORE', 'name', true);
  registerActiveRestore('/api/cadastros/banks/:id/restore', 'cad_bancos', banks, 'bank', 'BANK_RESTORE', 'name');
  registerActiveRestore('/api/cadastros/modalities/:id/restore', 'cad_modalidades', modalities, 'modality', 'MODALITY_RESTORE', 'description');
  registerActiveRestore('/api/cadastros/products/:id/restore', 'cad_produtos', products, 'product', 'PRODUCT_RESTORE', 'name');
  registerActiveRestore('/api/cadastros/series/:id/restore', 'cad_series', seriesCatalog, 'series', 'SERIES_RESTORE', 'sigla');
}
