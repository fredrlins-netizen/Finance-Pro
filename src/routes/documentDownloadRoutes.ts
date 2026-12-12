import type { Express } from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { auditLogs, documentObjects } from '../db/schema.ts';
import { type AuthRequest, isUnitPermitted, requireAuth } from '../middleware/auth.ts';
import { parsePositiveIntId } from '../utils/validation.ts';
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
}
