import { readFileSync } from 'node:fs';

export function buildWindowsR2AgentScript(params: {
  serverUrl: string;
  batchId: number;
  batchCode: string;
  agentToken: string;
  syncMode: string;
}): string {
  const safeServer = params.serverUrl.replace(/\/+$/, '');
  return `#!/usr/bin/env node
/**
 * Invicta / FinancePro — Agente Local de Migração & Sincronização 70 GB -> Cloudflare R2 (bucketdainvicta)
 * Lote: ${params.batchCode} (#${params.batchId}) | Modo: ${params.syncMode}
 *
 * Requisitos: Node.js 22+ (zero dependências externas)
 * Uso no Windows (PowerShell ou CMD):
 *   node invicta-r2-sync-${params.batchCode}.mjs --dir "D:\\Dados_Unidades"
 * Opções úteis:
 *   --concurrency 2     Número de uploads simultâneos (padrão: 2, máximo: 4)
 *   --dry-run           Apenas analisa pastas, vínculos e deduplicação sem enviar bytes
 *   --force-rescan      Ignora checkpoint local e revalida todos os hashes com o servidor
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const CONFIG = {
  serverUrl: ${JSON.stringify(safeServer)},
  batchId: ${params.batchId},
  batchCode: ${JSON.stringify(params.batchCode)},
  agentToken: ${JSON.stringify(params.agentToken)},
  syncMode: ${JSON.stringify(params.syncMode)},
  partSizeBytes: 8 * 1024 * 1024, // 8 MiB (R2 S3 Multipart: min 5 MiB, max 5 GiB, max 10k partes)
  multipartThresholdBytes: 32 * 1024 * 1024, // >= 32 MiB usa Multipart Upload S3
  manifestChunkSize: 100,
};

const MIME_BY_EXT = {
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
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.rtf': 'application/rtf',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.eml': 'message/rfc822',
  '.msg': 'application/vnd.ms-outlook',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
};

function parseArgs(argv) {
  const args = {
    dir: '',
    unit: '',
    cookie: process.env.INVICTA_PROXY_COOKIE || '',
    concurrency: 2,
    dryRun: false,
    forceRescan: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--dir' && argv[i + 1]) args.dir = argv[++i];
    else if (k === '--unit' && argv[i + 1]) args.unit = argv[++i];
    else if (k === '--cookie' && argv[i + 1]) args.cookie = argv[++i];
    else if (k === '--concurrency' && argv[i + 1]) args.concurrency = Math.max(1, Math.min(4, Number(argv[++i]) || 2));
    else if (k === '--dry-run') args.dryRun = true;
    else if (k === '--force-rescan') args.forceRescan = true;
    else if (k === '--server' && argv[i + 1]) CONFIG.serverUrl = argv[++i].replace(/\\/+$/, '');
    else if (k === '--token' && argv[i + 1]) CONFIG.agentToken = argv[++i];
  }
  if (args.cookie) CONFIG.proxyCookie = args.cookie;
  return args;
}

function normalizeTokenCli(raw) {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim();
}

function matchUnitForFolder(folderName, unitsList) {
  const raw = String(folderName || '').trim();
  const fullNorm = normalizeTokenCli(raw);
  if (!fullNorm || !Array.isArray(unitsList)) return null;
  const parts = raw
    .split(/[-–—_:/\\\\\\[\\]()\\s]+/)
    .map((p) => normalizeTokenCli(p))
    .filter(Boolean);
  for (const u of unitsList) {
    const codeNorm = normalizeTokenCli(u.code);
    if (codeNorm && (fullNorm === codeNorm || parts.includes(codeNorm))) return u;
  }
  for (const u of unitsList) {
    const cityNorm = normalizeTokenCli(u.city);
    const nameNorm = normalizeTokenCli(u.name);
    if ((cityNorm.length >= 4 && fullNorm.includes(cityNorm)) || (nameNorm.length >= 4 && fullNorm.includes(nameNorm))) {
      return u;
    }
  }
  return null;
}

function guessMime(fileName) {
  const ext = path.extname(fileName || '').toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function apiJson(endpointPath, method = 'GET', bodyObj = undefined, attempts = 4) {
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const headers = {
        'x-migration-agent-token': CONFIG.agentToken,
        'accept': 'application/json',
      };
      if (CONFIG.proxyCookie) {
        headers['cookie'] = CONFIG.proxyCookie;
      }
      if (bodyObj !== undefined) {
        headers['content-type'] = 'application/json';
      }
      const res = await fetch(\`\${CONFIG.serverUrl}\${endpointPath}\`, {
        method,
        headers,
        body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
        signal: AbortSignal.timeout(120000),
      });
      const finalUrl = String(res.url || '');
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      const text = await res.text();

      if (
        finalUrl.includes('__cookie_check') ||
        finalUrl.includes('accounts.google.com') ||
        (!ct.includes('application/json') && text.trim().startsWith('<'))
      ) {
        const err = new Error(
          \`[BLOQUEIO PROXY HTML] O endereço \${CONFIG.serverUrl} está protegido pelo proxy Google/AI Studio (ais-dev / ais-pre), que exige login interativo de navegador e devolveu HTML em vez de JSON. Solução recomendada: use o botão "Selecionar Pasta de Origem e Enviar" direto pelo navegador autenticado na tela Migração R2 (64 GB), ou aponte --server para uma URL pública publicada sem bloqueio Google.\`
        );
        err.noRetry = true;
        throw err;
      }

      if ([408, 425, 429, 500, 502, 503, 504].includes(res.status) && attempt < attempts - 1) {
        const retry = res.headers.get('retry-after');
        const seconds = Number(retry);
        const retryMs = retry ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry) - Date.now()) : 0;
        await new Promise((r) => setTimeout(r, Math.max(Math.min(retryMs || 0, 900000), 1000 * Math.pow(2, attempt))));
        continue;
      }

      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(\`Resposta inválida (não-JSON, HTTP \${res.status}) de \${endpointPath}: \${text.slice(0, 160)}\`);
      }
      if (!res.ok) {
        const error = new Error(\`HTTP \${res.status}: \${data?.error || 'Falha na API'}\`);
        error.noRetry = res.status >= 400 && res.status < 500 && ![408, 425, 429].includes(res.status);
        throw error;
      }
      return data;
    } catch (err) {
      if (err?.noRetry || attempt === attempts - 1) throw err;
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

async function withRetry(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const delayMs = 800 * Math.pow(2, i);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

async function walkDirectory(rootDir, unitsList = [], fallbackUnit = null) {
  const entries = [];
  const rootName = path.basename(rootDir);
  const rootMatchedUnit = fallbackUnit || matchUnitForFolder(rootName, unitsList) || (unitsList.length === 1 ? unitsList[0] : null);
  const topDirs = await fsp.readdir(rootDir, { withFileTypes: true });
  for (const topEntry of topDirs) {
    if (!topEntry.isDirectory()) continue;
    if (topEntry.name.startsWith('.')) continue;

    const childMatchedUnit = matchUnitForFolder(topEntry.name, unitsList);
    const useRootUnit = !childMatchedUnit && Boolean(rootMatchedUnit);
    const unitFolderName = childMatchedUnit ? topEntry.name : useRootUnit ? rootMatchedUnit.code : topEntry.name;
    const initialRelSegments = useRootUnit ? [topEntry.name] : [];
    const topFullPath = path.join(rootDir, topEntry.name);

    async function walkSub(currentDir, relSegments) {
      const children = await fsp.readdir(currentDir, { withFileTypes: true });
      for (const ch of children) {
        if (ch.name.startsWith('.') || ch.name === 'Thumbs.db' || ch.name === 'desktop.ini') continue;
        const full = path.join(currentDir, ch.name);
        if (ch.isDirectory()) {
          await walkSub(full, [...relSegments, ch.name]);
        } else if (ch.isFile()) {
          const st = await fsp.stat(full);
          entries.push({
            unitFolderName,
            pathSegmentsFromUnit: [...relSegments, ch.name],
            fileName: ch.name,
            fullPath: full,
            sizeBytes: st.size,
            mtimeMs: Math.trunc(st.mtimeMs),
          });
        }
      }
    }
    await walkSub(topFullPath, initialRelSegments);
  }
  return entries;
}

async function readSlice(filePath, start, length) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    return bytesRead === length ? buf : buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function uploadSinglePresigned(url, filePath, mimeType) {
  const buf = await fsp.readFile(filePath);
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': mimeType || 'application/octet-stream' },
    body: buf,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(\`R2 PutObject HTTP \${res.status}: \${txt.slice(0, 160)}\`);
  }
}

async function uploadMultipartPresigned(item) {
  const totalParts = Math.ceil(item.sizeBytes / CONFIG.partSizeBytes);
  const signedRes = await apiJson(\`/api/migration/batches/\${CONFIG.batchId}/multipart/sign-parts\`, 'POST', {
    itemId: item.itemId,
    objectKey: item.objectKey,
    uploadId: item.uploadId,
    partNumbers: Array.from({ length: totalParts }, (_, i) => i + 1),
  });
  const partUrls = signedRes.partUrls || {};
  const completedParts = [];
  for (let p = 1; p <= totalParts; p++) {
    const start = (p - 1) * CONFIG.partSizeBytes;
    const len = Math.min(CONFIG.partSizeBytes, item.sizeBytes - start);
    const chunk = await readSlice(item.fullPath, start, len);
    const etag = await withRetry(async () => {
      const res = await fetch(partUrls[String(p)], {
        method: 'PUT',
        body: chunk,
      });
      if (!res.ok) {
        throw new Error(\`R2 UploadPart #\${p} HTTP \${res.status}\`);
      }
      return res.headers.get('etag') || res.headers.get('ETag') || '';
    });
    completedParts.push({ partNumber: p, etag });
  }
  await apiJson(\`/api/migration/batches/\${CONFIG.batchId}/multipart/complete\`, 'POST', {
    itemId: item.itemId,
    objectKey: item.objectKey,
    uploadId: item.uploadId,
    parts: completedParts,
  });
}

async function uploadFallbackToServer(itemId, filePath, mimeType) {
  const buf = await fsp.readFile(filePath);
  const res = await fetch(\`\${CONFIG.serverUrl}/api/migration/batches/\${CONFIG.batchId}/upload-fallback/\${itemId}\`, {
    method: 'PUT',
    headers: {
      'x-migration-agent-token': CONFIG.agentToken,
      'content-type': mimeType || 'application/octet-stream',
    },
    body: buf,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(\`Fallback Upload HTTP \${res.status}: \${txt.slice(0, 160)}\`);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.dir) {
    console.error('Erro: informe o diretório raiz das unidades via --dir "C:\\\\Caminho\\\\Unidades"');
    process.exit(1);
  }
  const rootDir = path.resolve(args.dir);
  if (!fs.existsSync(rootDir)) {
    console.error(\`Erro: diretório não encontrado: \${rootDir}\`);
    process.exit(1);
  }

  console.log(\`[Conexão] Verificando autenticação e API em \${CONFIG.serverUrl}...\`);
  const handshake = await apiJson(\`/api/migration/batches/\${CONFIG.batchId}/agent-handshake\`, 'GET');
  console.log(\`[Conexão] OK! Lote \${handshake.batchCode} ativo | Modo Armazenamento: \${handshake.r2Configured ? 'Cloudflare R2' : 'Cofre Local Criptografado AES-256'}\`);
  if (args.dryRun) {
    console.log('[Aviso] Executando com --dry-run: os números são simulados apenas aqui no terminal e NÃO alteram o painel web.');
  }

  const checkpointPath = path.join(rootDir, \`.invicta-r2-checkpoint-\${CONFIG.batchCode}.json\`);
  let checkpoint = {};
  if (!args.forceRescan && fs.existsSync(checkpointPath)) {
    try {
      checkpoint = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
      console.log(\`[Checkpoint] Retomando sessão com \${Object.keys(checkpoint).length} arquivos já validados localmente.\`);
    } catch {
      checkpoint = {};
    }
  }

  const unitsList = Array.isArray(handshake.units) ? handshake.units : [];
  let explicitUnit = null;
  if (args.unit) {
    explicitUnit =
      unitsList.find((u) => String(u.id) === String(args.unit) || normalizeTokenCli(u.code) === normalizeTokenCli(args.unit)) ||
      matchUnitForFolder(args.unit, unitsList);
  } else if (Array.isArray(handshake.targetUnitIds) && handshake.targetUnitIds.length === 1) {
    explicitUnit = unitsList.find((u) => Number(u.id) === Number(handshake.targetUnitIds[0])) || null;
  }

  console.log(\`[Scan] Mapeando subpastas e conteúdos em: \${rootDir}\`);
  const allFiles = await walkDirectory(rootDir, unitsList, explicitUnit);
  console.log(\`[Scan] \${allFiles.length} arquivos em subpastas detectados. Analisando alterações contra checkpoint...\`);

  const filesToProcess = allFiles.filter((f) => {
    const cp = checkpoint[f.fullPath];
    return !cp || cp.sizeBytes !== f.sizeBytes || cp.mtimeMs !== f.mtimeMs;
  });
  console.log(\`[Delta] \${filesToProcess.length} arquivos novos/modificados para processar com o servidor.\`);

  const stats = { created: 0, updatedContent: 0, updatedPath: 0, deduplicated: 0, unmatched: 0, blocked: 0, failed: 0 };

  for (let offset = 0; offset < filesToProcess.length; offset += CONFIG.manifestChunkSize) {
    const slice = filesToProcess.slice(offset, offset + CONFIG.manifestChunkSize);
    try {
      const manifest = [];
      for (const f of slice) {
        const sha256Hash = await computeFileSha256(f.fullPath);
        manifest.push({
          unitFolderName: f.unitFolderName,
          pathSegmentsFromUnit: f.pathSegmentsFromUnit,
          fileName: f.fileName,
          legacySourcePath: f.fullPath,
          mimeType: guessMime(f.fileName),
          sizeBytes: f.sizeBytes,
          mtimeMs: f.mtimeMs,
          sha256Hash,
        });
      }

      const diffRes = await apiJson(\`/api/migration/batches/\${CONFIG.batchId}/manifest-diff\`, 'POST', {
        sourceRootPath: rootDir,
        dryRun: args.dryRun,
        fallbackUnitId: explicitUnit?.id || matchUnitForFolder(path.basename(rootDir), unitsList)?.id,
        files: manifest,
      });
      if (!Array.isArray(diffRes?.decisions)) {
        throw new Error('Resposta inesperada de /manifest-diff: lista de decisões ausente.');
      }

      const uploadQueue = [];
      for (const d of diffRes.decisions) {
        const sourceFile = manifest.find((m) => m.legacySourcePath === d.legacySourcePath);
        if (d.action === 'unchanged') {
          stats.deduplicated++;
          if (sourceFile) checkpoint[sourceFile.legacySourcePath] = { sizeBytes: sourceFile.sizeBytes, mtimeMs: sourceFile.mtimeMs, sha256Hash: sourceFile.sha256Hash };
        } else if (d.action === 'update_path') {
          stats.updatedPath++;
          if (sourceFile) checkpoint[sourceFile.legacySourcePath] = { sizeBytes: sourceFile.sizeBytes, mtimeMs: sourceFile.mtimeMs, sha256Hash: sourceFile.sha256Hash };
        } else if (d.action === 'blocked_ext') {
          stats.blocked++;
        } else if (d.action === 'unmatched_unit' || d.action === 'unmatched_contract') {
          stats.unmatched++;
        } else if (d.action === 'create' || d.action === 'update_content') {
          if (args.dryRun) {
            if (d.action === 'update_content') stats.updatedContent++;
            else stats.created++;
          } else if (d.deduplicatedInstant) {
            if (d.action === 'update_content') stats.updatedContent++;
            else stats.created++;
            if (sourceFile) checkpoint[sourceFile.legacySourcePath] = { sizeBytes: sourceFile.sizeBytes, mtimeMs: sourceFile.mtimeMs, sha256Hash: sourceFile.sha256Hash };
          } else if (sourceFile) {
            uploadQueue.push({ ...d, fullPath: sourceFile.legacySourcePath, mimeType: sourceFile.mimeType, sizeBytes: sourceFile.sizeBytes, mtimeMs: sourceFile.mtimeMs, sha256Hash: sourceFile.sha256Hash });
          }
        }
      }

      if (!args.dryRun && uploadQueue.length > 0) {
        const committedItems = [];
        let cursor = 0;
        const workers = Array.from({ length: Math.min(args.concurrency, uploadQueue.length) }, async () => {
          while (cursor < uploadQueue.length) {
            const item = uploadQueue[cursor++];
            try {
              if (item.uploadMode === 'r2_multipart') {
                await uploadMultipartPresigned(item);
                committedItems.push({ itemId: item.itemId, storageUri: item.storageUri, success: true });
              } else if (item.uploadMode === 'r2_presigned' && item.presignedPutUrl) {
                await withRetry(() => uploadSinglePresigned(item.presignedPutUrl, item.fullPath, item.mimeType));
                committedItems.push({ itemId: item.itemId, storageUri: item.storageUri, success: true });
              } else {
                await withRetry(() => uploadFallbackToServer(item.itemId, item.fullPath, item.mimeType));
              }
              if (item.action === 'update_content') stats.updatedContent++;
              else stats.created++;
              checkpoint[item.fullPath] = { sizeBytes: item.sizeBytes, mtimeMs: item.mtimeMs, sha256Hash: item.sha256Hash };
            } catch (err) {
              stats.failed++;
              committedItems.push({ itemId: item.itemId, success: false, errorMessage: err instanceof Error ? err.message : String(err) });
            }
          }
        });
        await Promise.all(workers);

        const needCommit = committedItems.filter((c) => c.storageUri || !c.success);
        if (needCommit.length > 0) {
          await apiJson(\`/api/migration/batches/\${CONFIG.batchId}/commit-items\`, 'POST', { items: needCommit });
        }
      }

      if (!args.dryRun) {
        fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint));
      }
    } catch (chunkErr) {
      if (chunkErr?.noRetry) throw chunkErr;
      stats.failed += slice.length;
      console.error(\`[Aviso Lote \${offset}] Falha no bloco após retentativas (continuando próximos blocos): \${chunkErr?.message || chunkErr}\`);
    }
    const processed = Math.min(offset + slice.length, filesToProcess.length);
    const prefix = args.dryRun ? '[Simulação --dry-run]' : '[Progresso]';
    console.log(\`\${prefix} \${processed}/\${filesToProcess.length} | Novos: \${stats.created} · Atualizados: \${stats.updatedContent} · Pastas movidas: \${stats.updatedPath} · Deduplicados: \${stats.deduplicated} · Pend. vínculo: \${stats.unmatched} · Bloq: \${stats.blocked} · Falhas: \${stats.failed}\`);
  }

  if (!args.dryRun) {
    await apiJson(\`/api/migration/batches/\${CONFIG.batchId}/finalize\`, 'POST', {});
  }
  console.log('[Concluído] Sincronização finalizada com sucesso.');
}

${readFileSync(new URL('./r2AgentRuntime.mjs', import.meta.url), 'utf8')}

runResumableR2Agent({ args: parseArgs(process.argv), config: CONFIG, apiJson, matchUnit: matchUnitForFolder, guessMime }).catch((err) => {
  console.error('[Erro Fatal]', err?.message || err);
  process.exit(1);
});
`;
}

export function buildWindowsBatchLauncher(params: {
  scriptFileName: string;
  batchCode: string;
  defaultRootDir?: string;
}): string {
  const cleanDefaultDir = String(params.defaultRootDir || '')
    .trim()
    .replace(/[\\/]+$/, '');
  return `@echo off
chcp 65001 >nul
setlocal
echo ============================================================================
 echo   Invicta / FinancePro - Agente de Migracao 70GB -> Cloudflare R2
echo   Lote: ${params.batchCode}
echo ============================================================================
${
  cleanDefaultDir
    ? `set "ROOT_DIR=${cleanDefaultDir}"
echo Pasta padrao configurada: %ROOT_DIR%
set /p CUSTOM_DIR="Pressione ENTER para usar esta pasta ou digite outro caminho raiz: "
if not "%CUSTOM_DIR%"=="" set "ROOT_DIR=%CUSTOM_DIR%"`
    : `set /p ROOT_DIR="Informe o caminho completo da pasta-mae das Unidades (ex: W:\\Invicta4\\Convertidos\\Invicta0910260919): "`
}
set "ROOT_DIR=%ROOT_DIR:"=%"
if "%ROOT_DIR%"=="" (
  echo Caminho nao informado.
  pause
  exit /b 1
)
if "%ROOT_DIR:~-1%"=="\\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
node "%~dp0${params.scriptFileName}" --dir "%ROOT_DIR%" --concurrency 2
echo.
if errorlevel 1 (
  echo [ATENCAO] O envio via terminal foi interrompido. Se exibiu "[BLOQUEIO PROXY HTML]",
  echo utilize o botao "Selecionar Pasta de Origem e Enviar" diretamente no navegador autenticado.
) else (
  echo Processo finalizado! Confira o progresso e os Codigos Integrativos no Painel Web.
)
pause
`;
}
