import type { Express } from 'express';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  auditLogs,
  communicationArchives,
  documentObjects,
  whatsappCallLogs,
  whatsappMessages,
  whatsappThreads,
} from '../db/schema.ts';
import { type AuthRequest, isUnitPermitted, requireAuth } from '../middleware/auth.ts';
import { parsePositiveIntId, sanitizeErrorMessage } from '../utils/validation.ts';
import {
  canPreviewInline,
  getBucketObjectBuffer,
  isChunkEncryptedStorageUri,
  sanitizeFileName,
} from '../services/bucketStorage.ts';
import { streamChunkEncryptedObject } from '../services/bucketObjectStream.ts';
import { evaluateDocumentAccess, loadFolderRulesForUser } from '../services/documentAccessService.ts';

/** Registra na auditoria um documento r2-enc-v1 que falhou na conferência de integridade. */
export async function logDocumentIntegrityFailure(
  req: AuthRequest,
  doc: { id: number; unitId: number | null; fileName?: string | null } | undefined,
  detail: string
): Promise<void> {
  await db.insert(auditLogs).values({
    userId: req.authUser?.id ?? null,
    userName: req.authUser?.name || 'Sistema',
    action: 'DOCUMENT_INTEGRITY_FAILURE',
    entityType: 'document_object',
    entityId: doc ? String(doc.id) : 'desconhecido',
    details: { detail, fileName: doc?.fileName || null },
    unitId: doc?.unitId ?? null,
  });
}

export function registerDocumentDownloadRoutes(app: Express) {
  app.get('/api/documents/:id/download', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID de documento inválido.' });
      const rows = await db.select().from(documentObjects).where(eq(documentObjects.id, id)).limit(1);
      const doc = rows[0];
      if (!doc || doc.deletedAt) return res.status(404).json({ error: 'Documento não encontrado ou na lixeira.' });
      if (!isUnitPermitted(req, doc.unitId)) {
        return res.status(403).json({ error: 'ACL negada: sem concessão para acessar este anexo.' });
      }

      const isPreview = req.query.preview === '1';
      const isPrintMode = req.query.mode === 'print';
      const accessContext =
        req.query.context === 'unit_browser'
          ? 'unit_browser'
          : req.query.context === 'client_dossier'
          ? 'client_dossier'
          : doc.scope === 'unit'
          ? 'unit_browser'
          : 'direct';

      const rules = await loadFolderRulesForUser(doc.unitId);
      const eff = evaluateDocumentAccess({
        authUser: req.authUser!,
        doc,
        folderRules: rules,
        context: accessContext,
      });

      if (!eff.view) {
        await db.insert(auditLogs).values({
          userId: req.authUser!.id,
          userName: req.authUser!.name,
          action: 'DOCUMENT_ACCESS_DENIED',
          entityType: 'document_object',
          entityId: String(id),
          details: { actionRequested: 'view', fileName: doc.fileName },
          unitId: doc.unitId,
        });
        return res.status(403).json({ error: 'Permissão negada: seu perfil não pode visualizar este documento.' });
      }

      if (isPrintMode && !eff.print) {
        await db.insert(auditLogs).values({
          userId: req.authUser!.id,
          userName: req.authUser!.name,
          action: 'DOCUMENT_ACCESS_DENIED',
          entityType: 'document_object',
          entityId: String(id),
          details: { actionRequested: 'print', fileName: doc.fileName },
          unitId: doc.unitId,
        });
        return res.status(403).json({ error: 'Permissão negada: impressão desabilitada para este arquivo.' });
      }

      if (!isPreview && !isPrintMode && !eff.download) {
        await db.insert(auditLogs).values({
          userId: req.authUser!.id,
          userName: req.authUser!.name,
          action: 'DOCUMENT_ACCESS_DENIED',
          entityType: 'document_object',
          entityId: String(id),
          details: { actionRequested: 'download', fileName: doc.fileName },
          unitId: doc.unitId,
        });
        return res.status(403).json({
          error: 'Permissão negada: download bloqueado. Utilize o leitor interno protegido.',
        });
      }

      const etag = `"${doc.sha256Hash}"`;
      if (req.headers['if-none-match'] === etag && !isPrintMode) {
        return res.status(304).end();
      }

      const isChunkEncrypted = isChunkEncryptedStorageUri(doc.storageUri);
      const buf = isChunkEncrypted ? null : await getBucketObjectBuffer(doc.sha256Hash, doc.storageUri);
      const safeName = sanitizeFileName(doc.fileName);
      const disposition =
        isPrintMode || (isPreview && canPreviewInline(doc.mimeType)) ? 'inline' : 'attachment';

      if (isPrintMode) {
        await db.insert(auditLogs).values({
          userId: req.authUser!.id,
          userName: req.authUser!.name,
          action: 'DOCUMENT_PRINT',
          entityType: 'document_object',
          entityId: String(id),
          details: { fileName: doc.fileName, unitFolderPath: doc.unitFolderPath },
          unitId: doc.unitId,
        });
      } else if (!isPreview) {
        await db.insert(auditLogs).values({
          userId: req.authUser!.id,
          userName: req.authUser!.name,
          action: 'DOCUMENT_DOWNLOAD',
          entityType: 'document_object',
          entityId: String(id),
          details: { fileName: doc.fileName, unitFolderPath: doc.unitFolderPath },
          unitId: doc.unitId,
        });
      }

      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Document-Print-Allowed', eff.print ? '1' : '0');
      res.setHeader('X-Document-Download-Allowed', eff.download ? '1' : '0');

      // Documentos migrados (r2-enc-v1://): streaming por bloco com suporte a Range, sem carregar o arquivo inteiro.
      if (isChunkEncrypted) {
        const found = await streamChunkEncryptedObject(req, res, {
          sha256Hash: doc.sha256Hash,
          storageUri: doc.storageUri,
          expectedSizeBytes: Number(doc.sizeBytes) > 0 ? Number(doc.sizeBytes) : null,
          headers: {
            'Content-Type': doc.mimeType || 'application/octet-stream',
            'Content-Disposition': `${disposition}; filename="${safeName}"`,
          },
          onIntegrityFailure: (detail) => logDocumentIntegrityFailure(req, doc, detail),
        });
        if (!found) return res.status(404).json({ error: 'Conteúdo binário não localizado no bucket.' });
        return;
      }

      if (buf) {
        res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
        res.setHeader('Content-Length', String(buf.length));
        res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
        return res.send(buf);
      }

      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `inline; filename="${safeName}.txt"`);
      res.send(`FinancePro Bucket Object (${doc.storageUri})\nPasta: ${doc.folderPath}\nArquivo: ${doc.fileName}\nSHA-256: ${doc.sha256Hash}\nCategoria: ${doc.docCategory}\nEnviado por: ${doc.uploadedBy}`);
    } catch (error) {
      console.error('Download doc error:', error);
      res.status(500).json({ error: 'Erro ao baixar documento do bucket.' });
    }
  });

  // Download direto por SHA-256 (anexos de WhatsApp/negociações sem documento de cliente vinculado, arquivos de comunicação e gravações)
  app.get('/api/bucket/objects/:sha256', requireAuth, async (req: AuthRequest, res) => {
    try {
      const cleanHash = String(req.params.sha256 || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
      if (cleanHash.length !== 64) return res.status(400).json({ error: 'SHA-256 inválido.' });

      const isAdmin = req.authUser!.role === 'admin';
      const allowedUnits = req.authUser!.allowedUnitIds || [];

      // Verifica primeiro em document_objects (1 conexão) para evitar multiplicar checkouts simultâneos no pool.
      const matchingDocs = await db
        .select()
        .from(documentObjects)
        .where(eq(documentObjects.sha256Hash, cleanHash));
      const activeDocs = matchingDocs.filter((d) => !d.deletedAt);
      const allowedDoc = activeDocs.find((d) => isAdmin || allowedUnits.includes(d.unitId));

      let docAccessDenied = false;
      let permittedDoc = allowedDoc;
      if (!isAdmin && allowedDoc) {
        const rules = await loadFolderRulesForUser(allowedDoc.unitId);
        const eff = evaluateDocumentAccess({
          authUser: req.authUser!,
          doc: allowedDoc,
          folderRules: rules,
          context: allowedDoc.scope === 'unit' ? 'unit_browser' : 'direct',
        });
        if (!eff.view) {
          permittedDoc = undefined;
          docAccessDenied = true;
        }
      }

      let matchingArchives: Array<typeof communicationArchives.$inferSelect> = [];
      let matchingCallLogs: Array<typeof whatsappCallLogs.$inferSelect> = [];
      let matchingMsgs: Array<typeof whatsappMessages.$inferSelect> = [];
      let allowedArchive: (typeof communicationArchives.$inferSelect) | undefined;
      let allowedCall: (typeof whatsappCallLogs.$inferSelect) | undefined;
      let allowedMsg: (typeof whatsappMessages.$inferSelect) | undefined;

      // Somente consulta as tabelas secundárias se não houver documento permitido (mantendo 1 conexão por vez).
      if (!permittedDoc) {
        matchingArchives = await db
          .select()
          .from(communicationArchives)
          .where(eq(communicationArchives.sha256Hash, cleanHash));
        allowedArchive = matchingArchives.find((a) => isAdmin || allowedUnits.includes(a.unitId));

        if (!allowedArchive) {
          matchingCallLogs = await db
            .select()
            .from(whatsappCallLogs)
            .where(eq(whatsappCallLogs.recordingSha256, cleanHash));
          allowedCall = matchingCallLogs.find((c) => isAdmin || allowedUnits.includes(c.unitId));
        }

        if (!allowedArchive && !allowedCall) {
          matchingMsgs = await db
            .select()
            .from(whatsappMessages)
            .where(eq(whatsappMessages.mediaSha256, cleanHash));
          if (matchingMsgs.length > 0) {
            if (isAdmin) {
              allowedMsg = matchingMsgs[0];
            } else {
              const threadIds = Array.from(new Set(matchingMsgs.map((m) => m.threadId)));
              const threads =
                threadIds.length > 0
                  ? await db
                      .select({ id: whatsappThreads.id, unitId: whatsappThreads.unitId })
                      .from(whatsappThreads)
                      .where(inArray(whatsappThreads.id, threadIds))
                  : [];
              const allowedThreadIds = new Set(threads.filter((t) => allowedUnits.includes(t.unitId)).map((t) => t.id));
              allowedMsg = matchingMsgs.find((m) => allowedThreadIds.has(m.threadId));
            }
          }
        }
      }

      const hasAnyRecord =
        activeDocs.length > 0 || matchingArchives.length > 0 || matchingCallLogs.length > 0 || matchingMsgs.length > 0;
      const hasAnyAllowed = Boolean(permittedDoc || allowedArchive || allowedCall || allowedMsg);

      if (!isAdmin && hasAnyRecord && !hasAnyAllowed) {
        return res.status(403).json({
          error: docAccessDenied
            ? 'ACL negada: acesso restrito a este documento.'
            : 'ACL negada: objeto pertencente a outra unidade.',
        });
      }
      if (!isAdmin && !hasAnyRecord) {
        return res.status(404).json({ error: 'Objeto não localizado no bucket.' });
      }

      const storageUri =
        permittedDoc?.storageUri ||
        allowedArchive?.storageUri ||
        allowedCall?.recordingStorageUri ||
        allowedMsg?.mediaStorageUri ||
        null;

      const etag = `"${cleanHash}"`;
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      const isChunkEncrypted = isChunkEncryptedStorageUri(storageUri);
      const buf = isChunkEncrypted ? null : await getBucketObjectBuffer(cleanHash, storageUri);
      if (!isChunkEncrypted && !buf) return res.status(404).json({ error: 'Objeto não localizado no bucket.' });

      const rawMime =
        permittedDoc?.mimeType ||
        allowedArchive?.mimeType ||
        allowedCall?.recordingMimeType ||
        allowedMsg?.attachmentMimeType ||
        'application/octet-stream';
      const lowerMime = String(rawMime).toLowerCase();
      const isDangerousActiveMime =
        lowerMime.includes('svg') ||
        lowerMime.includes('html') ||
        lowerMime.includes('javascript') ||
        lowerMime.includes('xml');
      const mime = isDangerousActiveMime ? 'application/octet-stream' : rawMime;
      const fileName = sanitizeFileName(
        permittedDoc?.fileName ||
          allowedArchive?.fileName ||
          allowedCall?.recordingFileName ||
          allowedMsg?.attachmentName ||
          String(req.query.name || `${cleanHash}.bin`)
      );
      const disposition =
        !isDangerousActiveMime && req.query.preview === '1' && canPreviewInline(mime) ? 'inline' : 'attachment';

      if (isChunkEncrypted) {
        const knownSize = permittedDoc ? Number(permittedDoc.sizeBytes) : Number(allowedArchive?.sizeBytes);
        const found = await streamChunkEncryptedObject(req, res, {
          sha256Hash: cleanHash,
          storageUri: storageUri!,
          expectedSizeBytes: knownSize > 0 ? knownSize : null,
          headers: {
            'Content-Type': mime,
            'Cache-Control': 'no-store, no-cache, must-revalidate, private',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `${disposition}; filename="${fileName}"`,
          },
          onIntegrityFailure: (detail) => logDocumentIntegrityFailure(req, permittedDoc, detail),
        });
        if (!found) return res.status(404).json({ error: 'Objeto não localizado no bucket.' });
        return;
      }

      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', String(buf!.length));
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);
      return res.send(buf);
    } catch (error) {
      res.status(500).json({ error: sanitizeErrorMessage(error, 'Erro ao ler objeto do bucket.') });
    }
  });
}
