import { apiFetch, getActiveUnitHeader, getAuthToken } from '../lib/api.ts';
import { limitFolderName, limitFolderSegments } from '../utils/folderNameLimit.ts';
import {
  clearSessionCheckpoint,
  hashBrowserFile,
  isFileDoneInSession,
  listSessionCheckpoints,
  markFileDoneInSession,
  R2SessionCheckpoint,
  saveSessionCheckpoint,
  transferBrowserR2File,
} from './r2BrowserTransfer.ts';

export type { R2SessionCheckpoint };
export { clearSessionCheckpoint, listSessionCheckpoints };

export interface LookupTargetUnit {
  id: number;
  code: string;
  name: string;
  city?: string;
  state?: string;
  active?: boolean;
}

export interface MigrationBatchSummary {
  id: number;
  batchCode: string;
  title: string;
  sourceRootPath: string;
  syncMode: string;
  status: string;
  hasActiveToken?: boolean;
  totalFilesScanned: number;
  totalBytesScanned: number;
  uploadedBytes: number;
  savedBytesByDedup: number;
  createdCount: number;
  updatedContentCount: number;
  updatedPathCount: number;
  deduplicatedCount: number;
  unmatchedCount: number;
  blockedCount: number;
  failedCount: number;
  unitFilesCount?: number;
  interlinkedCount?: number;
  lastHeartbeatAt?: string | null;
  integrativeSealedAt?: string | null;
  createdAt: string;
}

export type ProcessingFileStage =
  | 'hashing'
  | 'verificando'
  | 'enviando'
  | 'concluido'
  | 'deduplicado'
  | 'erro';

export interface ProcessingFileEntry {
  id: string;
  folderPath: string;
  fileName: string;
  stage: ProcessingFileStage;
  sizeBytes: number;
}

export type MigrationIssueCategory = 'failed' | 'blocked' | 'unmatched' | 'skipped_root';

export interface MigrationIssueEntry {
  id: string;
  category: MigrationIssueCategory;
  /** Unidade (pasta da unidade ou unidade padrão) do arquivo com problema. */
  unitName?: string;
  folderPath: string;
  fileName: string;
  relativePath: string;
  sizeBytes: number;
  reason: string;
  timestamp: number;
}

export interface BrowserSyncProgress {
  running: boolean;
  cancelling: boolean;
  cancelled: boolean;
  completed: boolean;
  dryRun: boolean;
  batchId: number | null;
  batchCode: string;
  rootLabel: string;
  subfoldersCount: number;
  skippedRootFiles: number;
  totalFiles: number;
  totalKnown: boolean;
  processedFiles: number;
  resumedSkippedCount: number;
  memoryCleanupCount: number;
  uploadedBytes: number;
  created: number;
  updated: number;
  moved: number;
  deduplicated: number;
  unmatched: number;
  blocked: number;
  failed: number;
  currentTopSubfolder: string;
  subfolderIndex: number;
  totalTopSubfolders: number;
  currentFolderPath: string;
  currentFileName: string;
  lastCheckpointPath: string;
  lastCheckpointAt: number | null;
  activeFolders: string[];
  processingEntries: ProcessingFileEntry[];
  issues: MigrationIssueEntry[];
  lastError: string;
  startedAt: number;
  finishedAt: number | null;
  lastUpdatedAt: number;
}

export interface BrowserDirectoryEntry {
  kind: 'file' | 'directory';
  name: string;
  getFile?: () => Promise<File>;
  entries?: () => AsyncIterableIterator<[string, BrowserDirectoryEntry]>;
}

export interface BrowserSyncSourceItem {
  file: File;
  relativePath: string;
}

const IGNORED_BROWSER_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

function shouldIgnoreBrowserName(name: string): boolean {
  const lower = String(name || '').toLowerCase();
  if (!lower || lower.startsWith('.') || lower.startsWith('~$') || IGNORED_BROWSER_NAMES.has(lower)) {
    return true;
  }
  return /\.(?:tmp|temp|crdownload|part|lnk)$/i.test(lower);
}

function formatFsAccessError(err: unknown, isDirectory: boolean): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  const name = err instanceof DOMException || err instanceof Error ? err.name : '';
  if (name === 'NotFoundError' || /could not be found/i.test(raw)) {
    return isDirectory
      ? 'Subpasta inacessível no Windows (caminho longo acima de 260 caracteres, nome truncado 8.3/SMB ou pasta movida durante a leitura).'
      : 'Arquivo inacessível no Windows (caminho longo acima de 260 caracteres, nome truncado 8.3/SMB ou arquivo movido/removido durante a leitura).';
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return isDirectory
      ? 'Sem permissão de leitura nesta subpasta no Windows.'
      : 'Sem permissão de leitura neste arquivo no Windows.';
  }
  if (name === 'NotReadableError') {
    return isDirectory
      ? 'Subpasta temporariamente ilegível (bloqueada ou desconexão momentânea na rede).'
      : 'Arquivo bloqueado por outro programa ou falha momentânea de leitura no disco/rede.';
  }
  return raw || (isDirectory ? 'Falha ao abrir subpasta local.' : 'Falha ao ler arquivo local.');
}

export async function inspectDirectoryHandleRoot(
  dirHandle: BrowserDirectoryEntry
): Promise<{ rootName: string; immediateSubfolders: string[]; hasRootFiles: boolean }> {
  const immediateSubfolders: string[] = [];
  let hasRootFiles = false;
  if (dirHandle.entries) {
    try {
      for await (const [name, handle] of dirHandle.entries()) {
        if (shouldIgnoreBrowserName(name)) continue;
        if (handle.kind === 'directory') immediateSubfolders.push(name);
        else if (handle.kind === 'file') hasRootFiles = true;
      }
    } catch {
      // Se falhar ao inspecionar a raiz, o streaming lida item a item
    }
  }
  immediateSubfolders.sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' }));
  return { rootName: dirHandle.name || 'Pasta selecionada', immediateSubfolders, hasRootFiles };
}

async function readDirectoryEntriesResilient(
  dirHandle: BrowserDirectoryEntry,
  shouldCancel: () => boolean
): Promise<{ files: Array<[string, BrowserDirectoryEntry]>; dirs: Array<[string, BrowserDirectoryEntry]> }> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (shouldCancel()) return { files: [], dirs: [] };
    try {
      const files: Array<[string, BrowserDirectoryEntry]> = [];
      const dirs: Array<[string, BrowserDirectoryEntry]> = [];
      if (dirHandle.entries) {
        for await (const [name, handle] of dirHandle.entries()) {
          if (shouldCancel()) return { files: [], dirs: [] };
          if (shouldIgnoreBrowserName(name)) continue;
          if (handle.kind === 'directory') dirs.push([name, handle]);
          else if (handle.kind === 'file') files.push([name, handle]);
        }
      }
      return { files, dirs };
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
  throw lastErr;
}

async function readFileHandleResilient(handle: BrowserDirectoryEntry): Promise<File> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await handle.getFile!();
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
  throw lastErr;
}

async function* walkBrowserDirectoryHandle(
  dirHandle: BrowserDirectoryEntry,
  pathPrefix: string[],
  options: {
    subfoldersOnly: boolean;
    shouldCancel: () => boolean;
    onFolderDiscovered: (folderRel: string) => void;
    onTopSubfolderStart?: (folderName: string, index: number, total: number) => void;
    onSkippedRootFile: (fileName: string, sizeBytes: number) => void;
    onAccessError?: (info: { folderPath: string; fileName: string; relativePath: string; reason: string }) => void;
  }
): AsyncGenerator<BrowserSyncSourceItem> {
  if (!dirHandle.entries) return;
  let files: Array<[string, BrowserDirectoryEntry]> = [];
  let dirs: Array<[string, BrowserDirectoryEntry]> = [];
  try {
    const listed = await readDirectoryEntriesResilient(dirHandle, options.shouldCancel);
    files = listed.files;
    dirs = listed.dirs;
  } catch (err) {
    const folderRel = pathPrefix.length > 1 ? pathPrefix.slice(1).join('/') : pathPrefix[0] || '(raiz)';
    options.onAccessError?.({
      folderPath: folderRel,
      fileName: pathPrefix[pathPrefix.length - 1] || '(pasta)',
      relativePath: pathPrefix.join('/'),
      reason: formatFsAccessError(err, true),
    });
    return;
  }

  const cmp = (a: [string, BrowserDirectoryEntry], b: [string, BrowserDirectoryEntry]) =>
    a[0].localeCompare(b[0], 'pt-BR', { numeric: true, sensitivity: 'base' });
  files.sort(cmp);
  dirs.sort(cmp);

  const currentFolderRel = pathPrefix.length > 1 ? pathPrefix.slice(1).join('/') : pathPrefix[0] || '(raiz)';

  for (const [name, handle] of files) {
    if (options.shouldCancel()) return;
    const nextPath = [...pathPrefix, name];
    if (handle.getFile) {
      try {
        const file = await readFileHandleResilient(handle);
        if (options.subfoldersOnly && nextPath.length < 3) {
          options.onSkippedRootFile(name, file.size);
          continue;
        }
        yield { file, relativePath: nextPath.join('/') };
      } catch (err) {
        options.onAccessError?.({
          folderPath: currentFolderRel,
          fileName: name,
          relativePath: nextPath.join('/'),
          reason: formatFsAccessError(err, false),
        });
        continue;
      }
    }
  }

  const isRootLevel = pathPrefix.length === 1;
  for (let i = 0; i < dirs.length; i++) {
    if (options.shouldCancel()) return;
    const [name, handle] = dirs[i];
    const nextPath = [...pathPrefix, name];
    if (isRootLevel) {
      options.onTopSubfolderStart?.(name, i + 1, dirs.length);
    }
    if (nextPath.length >= 2) {
      options.onFolderDiscovered(nextPath.slice(1).join('/'));
    }
    try {
      yield* walkBrowserDirectoryHandle(handle, nextPath, options);
    } catch (err) {
      options.onAccessError?.({
        folderPath: nextPath.length > 1 ? nextPath.slice(1).join('/') : name,
        fileName: name,
        relativePath: nextPath.join('/'),
        reason: formatFsAccessError(err, true),
      });
    }
  }
}

export function sanitizeWindowsPath(rawPath: string): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (/^[A-Za-z]:\\?$/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}\\`;
  }
  return trimmed.replace(/[\\/]+$/, '');
}

function normalizeToken(text: string): string {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
}

function normalizeAlphaNum(text: string): string {
  return normalizeToken(text).replace(/[^A-Z0-9]/g, '');
}

export function matchUnitFromFolderName(
  folderName: string,
  units: LookupTargetUnit[]
): LookupTargetUnit | null {
  const raw = String(folderName || '').trim();
  const fullNorm = normalizeAlphaNum(raw);
  if (!fullNorm || units.length === 0) return null;

  const splitTokens = normalizeToken(raw)
    .split(/[-–—_:/\\[\]()\s]+/)
    .map((t) => normalizeAlphaNum(t))
    .filter(Boolean);

  for (const unit of units) {
    const codeNorm = normalizeAlphaNum(unit.code);
    if (codeNorm && (fullNorm === codeNorm || splitTokens.includes(codeNorm))) {
      return unit;
    }
  }

  for (const unit of units) {
    const cityNorm = normalizeAlphaNum(unit.city || '');
    const nameNorm = normalizeAlphaNum(unit.name || '');
    if (
      (cityNorm.length >= 4 && fullNorm.includes(cityNorm)) ||
      (nameNorm.length >= 4 && fullNorm.includes(nameNorm))
    ) {
      return unit;
    }
  }

  return null;
}

export function detectUnitTailFolder(
  rawPath: string,
  units: LookupTargetUnit[]
): { matchedUnitLabel: string; suggestedParent: string; unit: LookupTargetUnit } | null {
  const clean = sanitizeWindowsPath(rawPath);
  if (!clean) return null;
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 1) return null;

  const tail = parts[parts.length - 1];
  const matched = matchUnitFromFolderName(tail, units);
  if (!matched) return null;
  const parent = parts.length > 1 ? parts.slice(0, -1).join('\\') : '';
  return {
    matchedUnitLabel: `${matched.code} · ${matched.name}`,
    suggestedParent: parent,
    unit: matched,
  };
}

const MIME_BY_EXT_BROWSER: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
};

function guessBrowserMime(file: File): string {
  if (file.type && file.type.trim()) return file.type.trim();
  const idx = file.name.lastIndexOf('.');
  const ext = idx >= 0 ? file.name.slice(idx).toLowerCase() : '';
  return MIME_BY_EXT_BROWSER[ext] || 'application/octet-stream';
}

async function computeBrowserSha256(file: File): Promise<string> {
  return hashBrowserFile(file, activeAbortController?.signal);
}

const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function isNetworkOrCorsTypeError(err: unknown): boolean {
  return (
    err instanceof TypeError ||
    (err instanceof Error && /failed to fetch|networkerror|load failed/i.test(err.message))
  );
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && (err.name === 'AbortError' || /cancelada pelo usuário/i.test(err.message)))
  );
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options?: { maxAttempts?: number; shouldCancel?: () => boolean; signal?: AbortSignal }
): Promise<Response> {
  const maxAttempts = options?.maxAttempts ?? 4;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options?.shouldCancel?.() || options?.signal?.aborted) {
      throw new DOMException('Operação cancelada pelo usuário.', 'AbortError');
    }
    try {
      const resp = await fetch(url, { ...init, signal: options?.signal ?? init.signal });
      if (RETRYABLE_HTTP_STATUS.has(resp.status) && attempt < maxAttempts) {
        const waitMs = Math.min(8000, 600 * Math.pow(2, attempt - 1));
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return resp;
    } catch (err) {
      if (isAbortError(err) || options?.shouldCancel?.() || options?.signal?.aborted) {
        throw err;
      }
      lastErr = err;
      if (attempt >= maxAttempts) throw err;
      const waitMs = Math.min(8000, 600 * Math.pow(2, attempt - 1));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Falha de rede após múltiplas tentativas.');
}

async function apiFetchWithRetry<T>(
  path: string,
  init: RequestInit = {},
  options?: { maxAttempts?: number; shouldCancel?: () => boolean; signal?: AbortSignal }
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? 4;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options?.shouldCancel?.() || options?.signal?.aborted) {
      throw new DOMException('Operação cancelada pelo usuário.', 'AbortError');
    }
    try {
      return await apiFetch<T>(path, { ...init, signal: options?.signal ?? init.signal });
    } catch (err) {
      if (isAbortError(err) || options?.shouldCancel?.() || options?.signal?.aborted) {
        throw err;
      }
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable =
        isNetworkOrCorsTypeError(err) ||
        /\b(408|425|429|500|502|503|504)\b|timeout|econnreset|socket|temporariamente/i.test(msg);
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      const waitMs = Math.min(8000, 650 * Math.pow(2, attempt - 1));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Falha na comunicação com o servidor.');
}

// =========================================================================
// Singleton Background State & Subscribers (persists across route changes)
// =========================================================================

let currentSyncState: BrowserSyncProgress | null = null;
let externalBatchActive = false;
let cancelRequested = false;
let activeAbortController: AbortController | null = null;

const syncListeners = new Set<() => void>();
const externalActiveListeners = new Set<() => void>();
const batchUpdateCallbacks = new Set<(batchId: number | null, finished: boolean) => void>();

function emitSync() {
  syncListeners.forEach((l) => l());
}

function notifyActivityStamp() {
  try {
    localStorage.setItem('fp_last_activity_at', String(Date.now()));
  } catch {
    // ignore
  }
}

export function subscribeR2Sync(listener: () => void): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

export function getR2SyncSnapshot(): BrowserSyncProgress | null {
  return currentSyncState;
}

export function subscribeR2ExternalActive(listener: () => void): () => void {
  externalActiveListeners.add(listener);
  return () => {
    externalActiveListeners.delete(listener);
  };
}

export function getR2ExternalActiveSnapshot(): boolean {
  return externalBatchActive;
}

export function setR2ExternalBatchActive(active: boolean): void {
  if (externalBatchActive === active) return;
  externalBatchActive = active;
  if (active) notifyActivityStamp();
  externalActiveListeners.forEach((l) => l());
}

export function isR2MigrationIdleSuspended(): boolean {
  return Boolean(currentSyncState?.running || externalBatchActive);
}

export function subscribeR2BatchUpdates(cb: (batchId: number | null, finished: boolean) => void): () => void {
  batchUpdateCallbacks.add(cb);
  return () => {
    batchUpdateCallbacks.delete(cb);
  };
}

function emitBatchUpdate(batchId: number | null, finished: boolean) {
  batchUpdateCallbacks.forEach((cb) => {
    try {
      cb(batchId, finished);
    } catch {
      // ignore listener errors
    }
  });
}

export function dismissR2SyncBanner(): void {
  if (currentSyncState?.running) return;
  currentSyncState = null;
  emitSync();
}

export async function cancelBrowserFolderSync(explicitBatchId?: number | null): Promise<void> {
  const batchIdToCancel = explicitBatchId ?? currentSyncState?.batchId ?? null;

  if (currentSyncState?.running) {
    cancelRequested = true;
    currentSyncState = {
      ...currentSyncState,
      cancelling: true,
      lastUpdatedAt: Date.now(),
    };
    emitSync();
    try {
      activeAbortController?.abort();
    } catch {
      // ignore
    }
  }

  if (batchIdToCancel) {
    try {
      await apiFetch(`/api/migration/batches/${batchIdToCancel}/cancel`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      emitBatchUpdate(batchIdToCancel, true);
    } catch {
      // best effort backend status mark
    }
  }
}

export interface StartBrowserFolderSyncParams {
  filesToUpload?: File[];
  directoryHandle?: BrowserDirectoryEntry;
  subfoldersOnly?: boolean;
  selectedRootName: string;
  subfoldersCount: number;
  skippedRootFiles: number;
  explicitUnitId: number | null;
  targetUnits: LookupTargetUnit[];
  selectedBatch: MigrationBatchSummary | null;
  syncMode: 'incremental' | 'mirror_review';
  fallbackSourcePath: string;
  dryRun: boolean;
  onToast?: (msg: string) => void;
  onBatchCreated?: (batch: MigrationBatchSummary) => void;
}

export async function startBrowserFolderSync(params: StartBrowserFolderSyncParams): Promise<void> {
  const {
    filesToUpload = [],
    directoryHandle,
    subfoldersOnly = false,
    selectedRootName,
    subfoldersCount,
    skippedRootFiles,
    explicitUnitId,
    targetUnits,
    selectedBatch,
    syncMode,
    fallbackSourcePath,
    dryRun,
    onToast,
    onBatchCreated,
  } = params;

  const isStreamingDir = Boolean(directoryHandle);
  if (!isStreamingDir && filesToUpload.length === 0) return;
  if (currentSyncState?.running) {
    onToast?.('Já existe um envio R2 em andamento em segundo plano.');
    return;
  }

  let targetBatch =
    selectedBatch && selectedBatch.status !== 'cancelado' ? selectedBatch : null;
  if (!targetBatch) {
    try {
      const createdRes = await apiFetch<{ batch: MigrationBatchSummary }>('/api/migration/batches', {
        method: 'POST',
        body: JSON.stringify({
          title: selectedRootName ? `Envio Direto: ${selectedRootName}` : 'Envio Direto R2',
          syncMode,
          sourceRootPath: selectedRootName || sanitizeWindowsPath(fallbackSourcePath),
          targetUnitIds: explicitUnitId ? [explicitUnitId] : [],
        }),
      });
      targetBatch = createdRes.batch;
      onBatchCreated?.(targetBatch);
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Erro ao criar sessão automática de envio.');
      return;
    }
  }

  const explicitUnit = explicitUnitId
    ? targetUnits.find((u) => u.id === explicitUnitId) || null
    : null;
  const rootUnitMatch = selectedRootName ? matchUnitFromFolderName(selectedRootName, targetUnits) : null;
  const soleUnit = targetUnits.length === 1 ? targetUnits[0] : null;
  const fallbackUnit = explicitUnit || rootUnitMatch || soleUnit;

  cancelRequested = false;
  activeAbortController = new AbortController();
  const signal = activeAbortController.signal;
  const shouldCancel = () => cancelRequested || signal.aborted;

  const sessionKey = `batch:${targetBatch.id}`;

  const counters: BrowserSyncProgress = {
    running: true,
    cancelling: false,
    cancelled: false,
    completed: false,
    dryRun,
    batchId: targetBatch.id,
    batchCode: targetBatch.batchCode,
    rootLabel: selectedRootName || 'Pasta selecionada',
    subfoldersCount,
    skippedRootFiles,
    totalFiles: isStreamingDir ? 0 : filesToUpload.length,
    totalKnown: !isStreamingDir,
    processedFiles: 0,
    resumedSkippedCount: 0,
    memoryCleanupCount: 0,
    uploadedBytes: 0,
    created: 0,
    updated: 0,
    moved: 0,
    deduplicated: 0,
    unmatched: 0,
    blocked: 0,
    failed: 0,
    currentTopSubfolder: '',
    subfolderIndex: 0,
    totalTopSubfolders: 0,
    currentFolderPath: selectedRootName || '',
    currentFileName: '',
    lastCheckpointPath: '',
    lastCheckpointAt: null,
    activeFolders: [],
    processingEntries: [],
    issues: [],
    lastError: '',
    startedAt: Date.now(),
    finishedAt: null,
    lastUpdatedAt: Date.now(),
  };

  let lastCommit = 0;
  const commitState = (force = false) => {
    if (!force && Date.now() - lastCommit < 200) return;
    lastCommit = Date.now();
    counters.lastUpdatedAt = Date.now();
    currentSyncState = {
      ...counters,
      activeFolders: [...counters.activeFolders],
      processingEntries: counters.processingEntries.map((e) => ({ ...e })),
      issues: [...counters.issues],
    };
    emitSync();
  };

  // Identifica a unidade do arquivo pela mesma regra usada no manifesto de envio
  const resolveIssueUnitLabel = (relativePath: string): string => {
    const parts = String(relativePath || '').split('/').filter(Boolean);
    const childUnit = parts.length >= 3 ? matchUnitFromFolderName(parts[1], targetUnits) : null;
    const unit = childUnit || fallbackUnit;
    if (unit) return `${unit.code} - ${unit.name}`;
    if (parts.length >= 3) return limitFolderName(parts[1]);
    return selectedRootName || '(não identificada)';
  };

  // Falhas que ainda não têm item no servidor (leitura/SHA-256, pacote) vão para o log persistente.
  const pendingServerLogs: Array<Record<string, string>> = [];
  const queueServerLog = (folderPath: string, fileName: string, relativePath: string, reason: string) => {
    pendingServerLogs.push({
      status: 'failed', sourcePath: relativePath, unitName: resolveIssueUnitLabel(relativePath),
      folderPath, fileName, reason: String(reason || '').slice(0, 1000),
    });
  };
  const flushServerLogs = async () => {
    if (dryRun || !targetBatch || pendingServerLogs.length === 0) return;
    const entries = pendingServerLogs.splice(0, 100);
    try {
      await apiFetch(`/api/migration/batches/${targetBatch.id}/logs`, { method: 'POST', body: JSON.stringify({ entries }) });
    } catch {
      pendingServerLogs.unshift(...entries); // tenta novamente no próximo pacote
    }
  };

  const recordIssue = (
    category: MigrationIssueCategory,
    folderPath: string,
    fileName: string,
    relativePath: string,
    sizeBytes: number,
    reason: string
  ) => {
    const id = `${category}:${relativePath}`;
    const filtered = counters.issues.filter((e) => e.id !== id);
    counters.issues = [
      {
        id,
        category,
        unitName: resolveIssueUnitLabel(relativePath),
        folderPath: folderPath || '(raiz)',
        fileName,
        relativePath,
        sizeBytes,
        reason,
        timestamp: Date.now(),
      },
      ...filtered,
    ].slice(0, 500);
  };

  const persistCheckpoint = async (
    status: R2SessionCheckpoint['status'],
    lastFilePath?: string,
    lastFolder?: string
  ) => {
    if (lastFilePath) counters.lastCheckpointPath = lastFilePath;
    if (lastFolder) counters.currentFolderPath = lastFolder;
    counters.lastCheckpointAt = Date.now();
    await saveSessionCheckpoint({
      sessionKey,
      batchId: targetBatch!.id,
      batchCode: targetBatch!.batchCode,
      rootLabel: counters.rootLabel,
      lastFolder: lastFolder || counters.currentFolderPath || counters.rootLabel,
      lastFilePath: lastFilePath || counters.lastCheckpointPath || '',
      processedCount: counters.processedFiles,
      createdCount: counters.created,
      updatedCount: counters.updated,
      deduplicatedCount: counters.deduplicated,
      failedCount: counters.failed,
      ignoredCount: counters.blocked + counters.skippedRootFiles,
      updatedAt: counters.lastCheckpointAt,
      status,
    });
  };

  const sleepCancellable = async (ms: number) => {
    if (shouldCancel() || ms <= 0) return;
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        window.clearTimeout(timer);
        resolve();
      };
      const timer = window.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  const releaseTransientMemory = async (pauseMs = 800) => {
    counters.processingEntries = counters.processingEntries.slice(0, 4);
    counters.activeFolders = counters.activeFolders.slice(0, 4);
    counters.memoryCleanupCount++;
    commitState(true);
    await sleepCancellable(pauseMs);
  };

  const pushActiveFolder = (folderPath: string) => {
    const clean = folderPath || '(raiz)';
    counters.currentFolderPath = clean;
    const deduped = [clean, ...counters.activeFolders.filter((f) => f !== clean)];
    counters.activeFolders = deduped.slice(0, 6);
  };

  const upsertProcessingEntry = (
    id: string,
    folderPath: string,
    fileName: string,
    stage: ProcessingFileStage,
    sizeBytes: number
  ) => {
    const cleanFolder = folderPath || '(raiz)';
    counters.currentFolderPath = cleanFolder;
    counters.currentFileName = fileName;
    pushActiveFolder(cleanFolder);
    const filtered = counters.processingEntries.filter((e) => e.id !== id);
    counters.processingEntries = [
      { id, folderPath: cleanFolder, fileName, stage, sizeBytes },
      ...filtered,
    ].slice(0, 8);
    commitState();
  };

  commitState(true);
  notifyActivityStamp();

  const handleBeforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', handleBeforeUnload);

  // Keep backend session alive while migration runs even without mouse/keyboard input
  const keepAliveTimer = window.setInterval(() => {
    notifyActivityStamp();
    apiFetch('/api/auth/activity', { method: 'POST' }).catch(() => {});
  }, 90_000);

  // Carga reduzida para evitar sobrecarga no bucket R2 e no Replit
  const CHUNK_SIZE = 40; // menos idas ao servidor por arquivo (manifesto aceita até 100)
  const UPLOAD_CONCURRENCY = 4; // ~4 arquivos x 2 blocos de 8 MB (cifrado + original) ≈ 128 MB no pico
  const FILE_BREATHE_MS = 40;
  const CHUNK_BREATHE_MS = 120;
  const CLEANUP_EVERY_FILES = 48;
  const token = getAuthToken();
  let r2CorsBlocked = false;
  let chunkIndex = 0;
  let filesSinceCleanup = 0;
  let lastUiRefreshAt = Date.now();

  // Nunca deixa um pacote com erro interromper a fila: registra os arquivos em "Falhas" e segue
  const processChunkSafely = async (slice: BrowserSyncSourceItem[]) => {
    try {
      await processChunk(slice);
    } catch (err) {
      if (shouldCancel()) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      counters.lastError = msg;
      for (const item of slice) {
        const rel = item.relativePath || item.file.webkitRelativePath || item.file.name;
        const folder = rel.includes('/') ? rel.split('/').slice(1, -1).map(limitFolderName).join('/') : selectedRootName;
        counters.failed++;
        recordIssue('failed', folder, item.file.name, rel, item.file.size, msg);
        upsertProcessingEntry(rel, folder, item.file.name, 'erro', item.file.size);
      }
      counters.processedFiles += slice.length;
      if (counters.totalFiles < counters.processedFiles) counters.totalFiles = counters.processedFiles;
      commitState(true);
    }
  };

  const processChunk = async (slice: BrowserSyncSourceItem[]) => {
    if (shouldCancel() || slice.length === 0) return;
    chunkIndex++;

    // Pula arquivos já confirmados no checkpoint local desta sessão sem ler RAM nem chamar servidor
    const pendingSlice: BrowserSyncSourceItem[] = [];
    for (const item of slice) {
      if (shouldCancel()) return;
      const rel = item.relativePath || item.file.webkitRelativePath || item.file.name;
      if (!dryRun && (await isFileDoneInSession(targetBatch!.id, rel, item.file.size, item.file.lastModified))) {
        counters.resumedSkippedCount++;
        counters.deduplicated++;
        counters.processedFiles++;
        if (counters.totalFiles < counters.processedFiles) counters.totalFiles = counters.processedFiles;
        continue;
      }
      pendingSlice.push(item);
    }

    if (pendingSlice.length === 0) {
      commitState();
      return;
    }

    let lastRelInChunk = '';
    let lastFolderInChunk = '';

    for (let chunkAttempt = 1; chunkAttempt <= 3; chunkAttempt++) {
      if (shouldCancel()) return;
      try {
        const manifest: Array<{
          unitFolderName: string;
          pathSegmentsFromUnit: string[];
          fileName: string;
          legacySourcePath: string;
          displayFolderPath: string;
          mimeType: string;
          sizeBytes: number;
          sha256Hash: string;
          sourceMtimeMs: number;
          _file: File;
        }> = [];

        for (const item of pendingSlice) {
          if (shouldCancel()) break;
          const f = item.file;
          const rel = item.relativePath || f.webkitRelativePath || f.name;
          const parts = rel.split('/').filter(Boolean);
          const childUnitMatch =
            parts.length >= 3 ? matchUnitFromFolderName(parts[1], targetUnits) : null;

          let unitFolderName = selectedRootName;
          let pathSegmentsFromUnit: string[] = parts.length >= 2 ? parts.slice(1) : [f.name];

          if (childUnitMatch && parts.length >= 3) {
            unitFolderName = parts[1];
            pathSegmentsFromUnit = parts.slice(2);
          } else if (fallbackUnit) {
            unitFolderName = fallbackUnit.code;
            pathSegmentsFromUnit = parts.length >= 2 ? parts.slice(1) : [f.name];
          }

          if (pathSegmentsFromUnit.length === 0) pathSegmentsFromUnit = [f.name];

          // Pastas com mais de 260 caracteres viram 258 (corte da direita para a esquerda) antes do envio ao R2.
          unitFolderName = limitFolderName(unitFolderName);
          pathSegmentsFromUnit = limitFolderSegments(pathSegmentsFromUnit);

          const folderParts = parts.slice(1, -1).map(limitFolderName);
          const displayFolderPath = folderParts.length > 0 ? folderParts.join('/') : limitFolderName(selectedRootName);
          lastRelInChunk = rel;
          lastFolderInChunk = displayFolderPath;
          upsertProcessingEntry(rel, displayFolderPath, f.name, 'hashing', f.size);

          try {
            const sha256Hash = await computeBrowserSha256(f);
            manifest.push({
              unitFolderName,
              pathSegmentsFromUnit,
              fileName: f.name,
              legacySourcePath: rel,
              displayFolderPath,
              mimeType: guessBrowserMime(f),
              sizeBytes: f.size,
              sha256Hash,
              sourceMtimeMs: f.lastModified,
              _file: f,
            });
          } catch (hashErr) {
            if (shouldCancel()) throw hashErr;
            const reason = formatFsAccessError(hashErr, false);
            counters.failed++;
            counters.lastError = reason;
            recordIssue('failed', displayFolderPath, f.name, rel, f.size, reason);
            queueServerLog(displayFolderPath, f.name, rel, reason);
            upsertProcessingEntry(rel, displayFolderPath, f.name, 'erro', f.size);
          }
        }

        if (shouldCancel() || manifest.length === 0) break;

        for (const item of manifest) {
          upsertProcessingEntry(
            item.legacySourcePath,
            item.displayFolderPath,
            item.fileName,
            'verificando',
            item.sizeBytes
          );
        }

        const diffRes = await apiFetchWithRetry<{
          decisions: Array<{
            legacySourcePath: string;
            action: string;
            reason?: string;
            itemId?: number;
            uploadMode?: 'r2_multipart' | 'r2_presigned' | 'server_fallback';
            presignedPutUrl?: string;
            objectKey?: string;
            uploadId?: string;
            storageUri?: string;
            deduplicatedInstant?: boolean;
          }>;
        }>(
          `/api/migration/batches/${targetBatch!.id}/manifest-diff`,
          {
            method: 'POST',
            body: JSON.stringify({
              sourceRootPath: selectedRootName || targetBatch!.sourceRootPath,
              dryRun,
              resumable: true,
              fallbackUnitId: fallbackUnit?.id,
              preferServerFallback: r2CorsBlocked,
              files: manifest.map(({ _file, displayFolderPath: _dfp, ...rest }) => rest),
            }),
          },
          { maxAttempts: 4, shouldCancel, signal }
        );

        const uploadQueue: Array<{
          decision: (typeof diffRes.decisions)[number];
          source: (typeof manifest)[number];
        }> = [];

        for (const d of diffRes.decisions || []) {
          const source = manifest.find((m) => m.legacySourcePath === d.legacySourcePath);
          if (d.action === 'unchanged') {
            counters.deduplicated++;
            if (source) {
              if (!dryRun) {
                await markFileDoneInSession(targetBatch!.id, source.legacySourcePath, source.sizeBytes, source._file.lastModified);
              }
              upsertProcessingEntry(
                source.legacySourcePath,
                source.displayFolderPath,
                source.fileName,
                'deduplicado',
                source.sizeBytes
              );
            }
          } else if (d.action === 'update_path') {
            counters.moved++;
            if (source) {
              if (!dryRun) {
                await markFileDoneInSession(targetBatch!.id, source.legacySourcePath, source.sizeBytes, source._file.lastModified);
              }
              upsertProcessingEntry(
                source.legacySourcePath,
                source.displayFolderPath,
                source.fileName,
                'concluido',
                source.sizeBytes
              );
            }
          } else if (d.action === 'error') {
            // Falha registrada no servidor: entra em "Falhas" e a fila continua.
            counters.failed++;
            if (source) {
              const reason = (d as { errorMessage?: string }).errorMessage || d.reason || 'Falha ao preparar o envio.';
              recordIssue('failed', source.displayFolderPath, source.fileName, source.legacySourcePath, source.sizeBytes, reason);
              upsertProcessingEntry(source.legacySourcePath, source.displayFolderPath, source.fileName, 'erro', source.sizeBytes);
            }
          } else if (d.action === 'blocked_ext') {
            counters.blocked++;
            if (source) {
              recordIssue(
                'blocked',
                source.displayFolderPath,
                source.fileName,
                source.legacySourcePath,
                source.sizeBytes,
                d.reason || 'Extensão ignorada/bloqueada pela política do cofre R2.'
              );
            }
          } else if (d.action === 'unmatched_unit' || d.action === 'unmatched_contract') {
            counters.unmatched++;
            if (source) {
              recordIssue(
                'unmatched',
                source.displayFolderPath,
                source.fileName,
                source.legacySourcePath,
                source.sizeBytes,
                d.reason ||
                  (d.action === 'unmatched_unit'
                    ? 'Unidade não identificada pelo nome da pasta.'
                    : 'Contrato/dossiê não identificado automaticamente.')
              );
            }
          } else if (d.action === 'create' || d.action === 'update_content') {
            if (dryRun || d.deduplicatedInstant) {
              if (d.action === 'update_content') counters.updated++;
              else counters.created++;
              if (source) {
                if (!dryRun) {
                  await markFileDoneInSession(targetBatch!.id, source.legacySourcePath, source.sizeBytes, source._file.lastModified);
                }
                upsertProcessingEntry(
                  source.legacySourcePath,
                  source.displayFolderPath,
                  source.fileName,
                  d.deduplicatedInstant ? 'deduplicado' : 'concluido',
                  source.sizeBytes
                );
              }
            } else if (source) {
              uploadQueue.push({ decision: d, source });
            }
          }
        }

        if (!dryRun && uploadQueue.length > 0) {
          const committedItems: Array<{
            itemId: number;
            storageUri?: string;
            success: boolean;
            errorMessage?: string;
          }> = [];

          // Envio paralelo moderado: poucos arquivos ao mesmo tempo, direto do navegador para o R2
          let uploadCursor = 0;
          const uploadOne = async (entry: (typeof uploadQueue)[number]) => {
            if (shouldCancel()) return;
            const { decision, source } = entry;
            const itemId = Number(decision.itemId || 0);
            upsertProcessingEntry(
              source.legacySourcePath,
              source.displayFolderPath,
              source.fileName,
              'enviando',
              source.sizeBytes
            );
            try {
              if (decision.uploadMode === 'r2_multipart') {
                await transferBrowserR2File({
                  file: source._file,
                  hash: source.sha256Hash,
                  batchId: targetBatch!.id,
                  itemId,
                  signal,
                });
              } else if (
                decision.uploadMode === 'r2_presigned' &&
                decision.presignedPutUrl &&
                !r2CorsBlocked
              ) {
                let directOk = false;
                try {
                  const putResp = await fetchWithRetry(
                    decision.presignedPutUrl,
                    {
                      method: 'PUT',
                      headers: { 'content-type': source.mimeType || 'application/octet-stream' },
                      body: source._file,
                    },
                    { maxAttempts: 3, shouldCancel, signal }
                  );
                  if (!putResp.ok) throw new Error(`R2 PutObject HTTP ${putResp.status}`);
                  committedItems.push({ itemId, storageUri: decision.storageUri, success: true });
                  directOk = true;
                } catch (directErr) {
                  if (isAbortError(directErr)) throw directErr;
                  if (isNetworkOrCorsTypeError(directErr)) {
                    r2CorsBlocked = true;
                  }
                  if (source._file.size <= 28 * 1024 * 1024) {
                    const fbResp = await fetchWithRetry(
                      `/api/migration/batches/${targetBatch!.id}/upload-fallback/${itemId}`,
                      {
                        method: 'PUT',
                        headers: {
                          'x-unit-id': String(getActiveUnitHeader()),
                          ...(token ? { Authorization: `Bearer ${token}` } : {}),
                          'content-type': source.mimeType || 'application/octet-stream',
                        },
                        body: source._file,
                      },
                      { maxAttempts: 4, shouldCancel, signal }
                    );
                    if (!fbResp.ok) {
                      const errData = await fbResp.json().catch(() => ({}));
                      throw new Error(
                        (errData as { error?: string }).error || `Upload HTTP ${fbResp.status}`
                      );
                    }
                    directOk = true;
                  } else {
                    throw directErr;
                  }
                }
                if (!directOk) throw new Error('Falha no envio do arquivo.');
              } else {
                const fbResp = await fetchWithRetry(
                  `/api/migration/batches/${targetBatch!.id}/upload-fallback/${itemId}`,
                  {
                    method: 'PUT',
                    headers: {
                      'x-unit-id': String(getActiveUnitHeader()),
                      ...(token ? { Authorization: `Bearer ${token}` } : {}),
                      'content-type': source.mimeType || 'application/octet-stream',
                    },
                    body: source._file,
                  },
                  { maxAttempts: 4, shouldCancel, signal }
                );
                if (!fbResp.ok) {
                  const errData = await fbResp.json().catch(() => ({}));
                  throw new Error(
                    (errData as { error?: string }).error || `Upload HTTP ${fbResp.status}`
                  );
                }
              }

              counters.uploadedBytes += source.sizeBytes;
              if (decision.action === 'update_content') counters.updated++;
              else counters.created++;

              await markFileDoneInSession(
                targetBatch!.id,
                source.legacySourcePath,
                source.sizeBytes,
                source._file.lastModified
              );

              upsertProcessingEntry(
                source.legacySourcePath,
                source.displayFolderPath,
                source.fileName,
                'concluido',
                source.sizeBytes
              );
              await sleepCancellable(FILE_BREATHE_MS);
            } catch (err) {
              // Só interrompe se o usuário cancelou; qualquer outra falha vai para "Falhas" e a fila segue
              if (shouldCancel()) {
                return;
              }
              const errMsg = err instanceof Error ? err.message : String(err);
              counters.failed++;
              counters.lastError = errMsg;
              recordIssue(
                'failed',
                source.displayFolderPath,
                source.fileName,
                source.legacySourcePath,
                source.sizeBytes,
                errMsg
              );
              committedItems.push({
                itemId,
                success: false,
                errorMessage: errMsg,
              });
              upsertProcessingEntry(
                source.legacySourcePath,
                source.displayFolderPath,
                source.fileName,
                'erro',
                source.sizeBytes
              );
              // Marca ponto de parada e libera memória transitória antes de continuar (sem derrubar a fila)
              try {
                await persistCheckpoint('error', source.legacySourcePath, source.displayFolderPath);
                await releaseTransientMemory(1000);
              } catch {
                // best effort
              }
            }
          };
          await Promise.all(
            Array.from({ length: Math.min(UPLOAD_CONCURRENCY, uploadQueue.length) }, async () => {
              while (uploadCursor < uploadQueue.length && !shouldCancel()) {
                await uploadOne(uploadQueue[uploadCursor++]);
              }
            })
          );

          const needCommit = committedItems.filter((c) => c.storageUri || !c.success);
          if (needCommit.length > 0 && !shouldCancel()) {
            await apiFetchWithRetry(
              `/api/migration/batches/${targetBatch!.id}/commit-items`,
              {
                method: 'POST',
                body: JSON.stringify({ items: needCommit }),
              },
              { maxAttempts: 4, shouldCancel, signal }
            );
          }
        }
        break; // pacote concluído com sucesso
      } catch (chunkErr) {
        if (shouldCancel()) return;
        const msg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
        counters.lastError = msg;
        // Marca o ponto de parada, limpa memória transitória e tenta retomar automaticamente
        try {
          await persistCheckpoint('error', lastRelInChunk, lastFolderInChunk);
          await releaseTransientMemory(chunkAttempt * 3000);
        } catch {
          // best effort
        }
        if (chunkAttempt >= 3) {
          counters.failed += pendingSlice.length;
          for (const item of pendingSlice) {
            const rel = item.relativePath || item.file.webkitRelativePath || item.file.name;
            const folder = rel.includes('/') ? rel.split('/').slice(1, -1).join('/') : selectedRootName;
            recordIssue('failed', folder, item.file.name, rel, item.file.size, msg);
            queueServerLog(folder, item.file.name, rel, msg);
          }
        }
      }
    }
    await flushServerLogs();

    if (shouldCancel()) return;

    counters.processedFiles += pendingSlice.length;
    filesSinceCleanup += pendingSlice.length;
    if (counters.totalFiles < counters.processedFiles) {
      counters.totalFiles = counters.processedFiles;
    }

    // Salva o ponto de parada atualizado após cada pacote pequeno
    await persistCheckpoint('running', lastRelInChunk, lastFolderInChunk);

    // Limpeza periódica de memória transitória e respiro entre pacotes
    if (filesSinceCleanup >= CLEANUP_EVERY_FILES) {
      filesSinceCleanup = 0;
      await releaseTransientMemory(1000);
    } else {
      commitState(true);
      await sleepCancellable(CHUNK_BREATHE_MS);
    }

    notifyActivityStamp();

    const now = Date.now();
    if (
      chunkIndex % 4 === 0 ||
      now - lastUiRefreshAt >= 4500 ||
      (counters.totalKnown && counters.processedFiles >= counters.totalFiles)
    ) {
      lastUiRefreshAt = now;
      emitBatchUpdate(targetBatch!.id, false);
    }
  };

  try {
    if (directoryHandle) {
      const discoveredFolders = new Set<string>();
      let buffer: BrowserSyncSourceItem[] = [];
      for await (const item of walkBrowserDirectoryHandle(directoryHandle, [selectedRootName || directoryHandle.name], {
        subfoldersOnly,
        shouldCancel,
        onFolderDiscovered: (folderRel) => {
          if (!discoveredFolders.has(folderRel)) {
            discoveredFolders.add(folderRel);
            counters.subfoldersCount = discoveredFolders.size;
            commitState();
          }
        },
        onTopSubfolderStart: (folderName, index, total) => {
          counters.currentTopSubfolder = folderName;
          counters.subfolderIndex = index;
          counters.totalTopSubfolders = total;
          commitState(true);
        },
        onSkippedRootFile: (fileName, sizeBytes) => {
          counters.skippedRootFiles++;
          recordIssue(
            'skipped_root',
            selectedRootName || '(raiz)',
            fileName,
            `${selectedRootName || ''}/${fileName}`,
            sizeBytes,
            'Arquivo solto na pasta raiz (opção de enviar somente subpastas marcada).'
          );
        },
        onAccessError: ({ folderPath, fileName, relativePath, reason }) => {
          counters.failed++;
          counters.lastError = `${fileName}: ${reason}`;
          recordIssue('failed', folderPath, fileName, relativePath, 0, reason);
          upsertProcessingEntry(relativePath, folderPath, fileName, 'erro', 0);
        },
      })) {
        if (shouldCancel()) break;
        counters.totalFiles++;
        buffer.push(item);
        if (buffer.length >= CHUNK_SIZE) {
          const toRun = buffer;
          buffer = [];
          await processChunkSafely(toRun);
        }
      }
      if (!shouldCancel() && buffer.length > 0) {
        await processChunkSafely(buffer);
      }
      counters.totalKnown = true;
      if (counters.totalFiles === 0 && !shouldCancel()) {
        onToast?.(
          counters.skippedRootFiles > 0
            ? `A pasta "${selectedRootName}" possui apenas ${counters.skippedRootFiles} arquivo(s) na raiz. Desmarque a opção de ignorar raiz para enviá-los.`
            : 'Nenhum arquivo válido encontrado na pasta selecionada.'
        );
      }
    } else {
      // Ordena sequencialmente por subpasta e arquivo para manter ordem determinística de retomada
      const sortedItems: BrowserSyncSourceItem[] = filesToUpload
        .map((file) => ({
          file,
          relativePath: file.webkitRelativePath || (selectedRootName ? `${selectedRootName}/${file.name}` : file.name),
        }))
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'pt-BR', { numeric: true, sensitivity: 'base' }));

      const topFolders: string[] = [];
      for (const it of sortedItems) {
        const parts = it.relativePath.split('/').filter(Boolean);
        if (parts.length >= 3 && !topFolders.includes(parts[1])) {
          topFolders.push(parts[1]);
        }
      }
      counters.totalTopSubfolders = topFolders.length;

      for (let offset = 0; offset < sortedItems.length; offset += CHUNK_SIZE) {
        if (shouldCancel()) break;
        const slice = sortedItems.slice(offset, offset + CHUNK_SIZE);
        const firstParts = slice[0]?.relativePath.split('/').filter(Boolean) || [];
        if (firstParts.length >= 3) {
          counters.currentTopSubfolder = firstParts[1];
          counters.subfolderIndex = Math.max(1, topFolders.indexOf(firstParts[1]) + 1);
        }
        await processChunkSafely(slice);
      }
    }

    if (shouldCancel()) {
      counters.cancelled = true;
      counters.cancelling = false;
      await persistCheckpoint('paused');
      try {
        await apiFetch(`/api/migration/batches/${targetBatch.id}/cancel`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
      } catch {
        // best effort
      }
      emitBatchUpdate(targetBatch.id, true);
      onToast?.('Ponto de parada salvo. Quando quiser continuar, selecione a mesma pasta e clique em Retomar.');
    } else if (!dryRun && counters.failed === 0) {
      const finalResult = await apiFetchWithRetry<{ batch: { status: string } }>(
        `/api/migration/batches/${targetBatch.id}/finalize`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
        { maxAttempts: 4 }
      );
      counters.completed = finalResult.batch?.status === 'concluido';
      await persistCheckpoint(counters.completed ? 'completed' : 'paused');
      if (!counters.completed) counters.lastError = 'O lote ainda possui pendências. Confira a aba Falhas & Ignorados.';
      emitBatchUpdate(targetBatch.id, true);
      onToast?.(
        counters.completed
          ? `Envio concluído: ${counters.created} novos, ${counters.updated} atualizados, ${counters.deduplicated} deduplicados.`
          : counters.lastError
      );
    } else if (dryRun) {
      counters.completed = true;
      emitBatchUpdate(targetBatch.id, true);
      onToast?.(
        `Simulação concluída: ${counters.created} seriam criados, ${counters.unmatched} sem contrato identificado.`
      );
    } else {
      await persistCheckpoint('error');
      counters.lastError = `${counters.failed} arquivo(s) com falha. Avalie na aba "Falhas & Ignorados" ou clique em Retomar de Onde Parou.`;
      onToast?.(counters.lastError);
      emitBatchUpdate(targetBatch.id, true);
    }
  } catch (err) {
    if (shouldCancel() || isAbortError(err)) {
      counters.cancelled = true;
      onToast?.('Processo de envio cancelado pelo usuário.');
    } else {
      counters.lastError = err instanceof Error ? err.message : 'Falha no envio pelo navegador.';
      onToast?.(counters.lastError);
    }
  } finally {
    window.removeEventListener('beforeunload', handleBeforeUnload);
    window.clearInterval(keepAliveTimer);
    activeAbortController = null;
    counters.running = false;
    counters.cancelling = false;
    counters.finishedAt = Date.now();
    commitState(true);
    notifyActivityStamp();
    apiFetch('/api/auth/activity', { method: 'POST' }).catch(() => {});
  }
}
