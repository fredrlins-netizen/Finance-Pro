import type { NextFunction, Request, RequestHandler, Response } from 'express';

export interface UploadSizeLimitError {
  code?: string;
  status?: number;
  maxUploadBytes?: number;
}

export function formatUploadLimitLabel(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024);
  if (Number.isInteger(mb)) return `${mb} MB`;
  return `${mb.toFixed(1).replace(/\.0$/, '')} MB`;
}

export function buildFileTooLargeMessage(maxBytes?: number | null): string {
  if (typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0) {
    return `O arquivo enviado excede o limite máximo suportado de ${formatUploadLimitLabel(maxBytes)}.`;
  }
  return 'O arquivo enviado excede o limite máximo suportado.';
}

/**
 * Envolve um middleware do multer para responder 413 com o limite real configurado
 * na rota (em vez de uma mensagem fixa global) sempre que ocorrer LIMIT_FILE_SIZE.
 */
export function withUploadLimit(multerMiddleware: RequestHandler, maxBytes: number): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    multerMiddleware(req, res, (err?: unknown) => {
      if (!err) return next();
      const errObj = typeof err === 'object' && err !== null ? (err as UploadSizeLimitError) : null;
      if (errObj?.code === 'LIMIT_FILE_SIZE') {
        errObj.maxUploadBytes = maxBytes;
        return res.status(413).json({
          error: buildFileTooLargeMessage(maxBytes),
          code: 'LIMIT_FILE_SIZE',
          maxBytes,
        });
      }
      return next(err);
    });
  };
}

/**
 * Fallback padronizado no manipulador global de erros da API (`server.ts`)
 * caso alguma rota ainda encaminhe LIMIT_FILE_SIZE via next(err).
 */
export function handleMulterLimitError(err: unknown, res: Response): boolean {
  const errObj = typeof err === 'object' && err !== null ? (err as UploadSizeLimitError) : {};
  if (errObj.code !== 'LIMIT_FILE_SIZE') return false;
  res.status(413).json({
    error: buildFileTooLargeMessage(errObj.maxUploadBytes),
    code: 'LIMIT_FILE_SIZE',
    ...(typeof errObj.maxUploadBytes === 'number' ? { maxBytes: errObj.maxUploadBytes } : {}),
  });
  return true;
}
