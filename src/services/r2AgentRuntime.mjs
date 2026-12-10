import * as agentFs from 'node:fs';
import * as agentFsp from 'node:fs/promises';
import * as agentPath from 'node:path';
import * as agentCrypto from 'node:crypto';

const AGENT_PART_SIZE = 8 * 1024 * 1024;

export async function* walkR2Files(directory, relative = []) {
  // opendir avoids retaining an entire directory tree in memory. Symlinks are not followed.
  const dir = await agentFsp.opendir(directory);
  for await (const entry of dir) {
    if (entry.name.startsWith('.') || /^(thumbs\.db|desktop\.ini)$/i.test(entry.name)) continue;
    const fullPath = agentPath.join(directory, entry.name);
    const segments = [...relative, entry.name];
    if (entry.isDirectory()) yield* walkR2Files(fullPath, segments);
    else if (entry.isFile()) {
      const stat = await agentFsp.stat(fullPath);
      yield { fullPath, segments, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
    }
  }
}

export async function hashR2File(filePath) {
  const hash = agentCrypto.createHash('sha256');
  for await (const bytes of agentFs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) hash.update(bytes);
  return hash.digest('hex');
}

export async function saveR2Checkpoint(filePath, state) {
  await agentFsp.mkdir(agentPath.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.tmp`;
  const handle = await agentFsp.open(temp, 'w', 0o600);
  try { await handle.writeFile(JSON.stringify(state)); await handle.sync(); }
  finally { await handle.close(); }
  await agentFsp.rename(temp, filePath);
}

export async function readR2Checkpoint(filePath) {
  try { return JSON.parse(await agentFsp.readFile(filePath, 'utf8')); }
  catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

export function checkpointMatches(cp, file, serverUrl, batchId) {
  return cp && cp.serverUrl === serverUrl && cp.batchId === batchId &&
    cp.sizeBytes === file.sizeBytes && cp.mtimeMs === file.mtimeMs && cp.fullPath === file.fullPath;
}

export async function r2RequestWithRetry(fn, { attempts = 6, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let n = 0; n < attempts; n++) {
    try {
      const response = await fn();
      if (response.ok) return response;
      const retryable = [408, 425, 429, 500, 502, 503, 504].includes(response.status);
      const retry = response.headers.get('retry-after');
      await response.body?.cancel();
      if (!retryable || n === attempts - 1) {
        const error = new Error(`Upload HTTP ${response.status}`);
        error.noRetry = true;
        throw error;
      }
      const seconds = Number(retry);
      const retryMs = retry ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry) - Date.now()) : 0;
      await sleep(Math.max(Math.min(retryMs || 0, 900_000), Math.min(30_000, 1000 * 2 ** n)));
    } catch (err) {
      if (err.noRetry || n === attempts - 1) throw err;
      await sleep(Math.min(30_000, 1000 * 2 ** n));
    }
  }
}

// The server lists remote ETags/sizes on restart; checkpoints contain no credentials or signed URLs.
export async function transferR2File({ file, checkpoint, checkpointPath, api, fetcher = fetch }) {
  const session = await api(`/items/${checkpoint.itemId}/upload-session`, 'POST', { uploadId: checkpoint.uploadId });
  checkpoint.uploadId = session.uploadId;
  checkpoint.storageUri = session.storageUri;
  checkpoint.objectKey = session.objectKey;
  await saveR2Checkpoint(checkpointPath, checkpoint);
  if (!session.complete) {
    const total = Math.max(1, Math.ceil(file.sizeBytes / AGENT_PART_SIZE));
    if (!total || total > 10_000) throw new Error('Arquivo acima do limite multipart.');
    const remote = new Map((session.parts || []).map((p) => [p.partNumber, p]));
    const completed = [];
    const handle = await agentFsp.open(file.fullPath, 'r');
    try {
      for (let partNumber = 1; partNumber <= total; partNumber++) {
        const start = (partNumber - 1) * AGENT_PART_SIZE;
        const length = Math.min(AGENT_PART_SIZE, file.sizeBytes - start);
        const previous = remote.get(partNumber);
        if (previous && previous.size === length && previous.etag) {
          completed.push({ partNumber, etag: previous.etag });
          continue;
        }
        const bytes = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await handle.read(bytes, offset, length - offset, start + offset);
          if (!bytesRead) throw new Error('Arquivo truncado durante o envio.');
          offset += bytesRead;
        }
        let etag = '';
        // Each retry gets a fresh URL, including retries after expired signatures.
        for (let attempt = 0; attempt < 3; attempt++) {
          const { partUrls } = await api('/multipart/sign-parts', 'POST', {
            itemId: checkpoint.itemId, objectKey: session.objectKey, uploadId: session.uploadId,
            partNumbers: [partNumber],
          });
          try {
            const response = await r2RequestWithRetry(() => fetcher(partUrls[String(partNumber)], {
              method: 'PUT', body: bytes, signal: AbortSignal.timeout(300_000),
            }));
            etag = response.headers.get('etag') || '';
            await response.body?.cancel();
            if (!etag) throw new Error('R2 não retornou ETag da parte.');
            break;
          } catch (err) { if (attempt === 2) throw err; }
        }
        completed.push({ partNumber, etag });
        checkpoint.lastPart = partNumber;
        await saveR2Checkpoint(checkpointPath, checkpoint);
      }
    } finally { await handle.close(); }
    const stat = await agentFsp.stat(file.fullPath);
    if (stat.size !== file.sizeBytes || stat.mtimeMs !== file.mtimeMs) throw new Error('Arquivo alterado durante o envio; execute novamente.');
    await api('/multipart/complete', 'POST', {
      itemId: checkpoint.itemId, objectKey: session.objectKey, uploadId: session.uploadId, parts: completed,
    });
  }
  // Never persist "done" before the server confirms the database commit.
  const commit = await api('/commit-items', 'POST', {
    items: [{ itemId: checkpoint.itemId, storageUri: session.storageUri, success: true }],
  });
  if (commit.committed !== 1) throw new Error('Servidor não confirmou o registro do arquivo.');
  checkpoint.done = true;
  await saveR2Checkpoint(checkpointPath, checkpoint);
}

export async function runResumableR2Agent({ args, config, apiJson, matchUnit, guessMime }) {
  if (!args.dir) throw new Error('Informe --dir com a pasta de origem.');
  const root = agentPath.resolve(args.dir);
  const api = (suffix, method, body) => apiJson(`/api/migration/batches/${config.batchId}${suffix}`, method, body);
  const handshake = await api('/agent-handshake');
  if (!handshake.r2Configured && !args.dryRun) throw new Error('Configure R2 antes da transferência de grande volume. Nenhum arquivo foi apagado.');
  const units = handshake.units || [];
  const fallback = args.unit
    ? units.find((u) => String(u.id) === String(args.unit)) || matchUnit(args.unit, units)
    : units.find((u) => handshake.targetUnitIds?.length === 1 && u.id === handshake.targetUnitIds[0]) || matchUnit(agentPath.basename(root), units) || (units.length === 1 ? units[0] : null);
  if (args.unit && !fallback) throw new Error('Unidade informada não encontrada.');
  const stateDir = agentPath.join(root, `.invicta-r2-state-${config.batchCode}`);
  // Prevent concurrent agents from overwriting the same checkpoints.
  await agentFsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = agentPath.join(stateDir, 'agent.lock');
  let lock;
  try { lock = await agentFsp.open(lockPath, 'wx', 0o600); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const old = await readR2Checkpoint(lockPath);
    if (!old?.pid) throw new Error(`Lock inválido. Confira se outro agente está ativo antes de remover ${lockPath}`);
    let live = true;
    try { process.kill(old.pid, 0); } catch (e) { if (e.code === 'ESRCH') live = false; }
    if (live) throw new Error('Outro agente deste lote já está ativo.');
    await agentFsp.unlink(lockPath);
    lock = await agentFsp.open(lockPath, 'wx', 0o600);
  }
  await lock.writeFile(JSON.stringify({ pid: process.pid }));
  let processed = 0, skipped = 0, failed = 0, pending = 0;
  console.log('[Início] Leitura gradual; dois uploads simultâneos por padrão. Fechar o navegador não interrompe o agente.');
  try {
    let group = [];
    const processGroup = async (files) => {
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(args.concurrency, files.length) }, async () => {
        while (cursor < files.length) {
          const file = files[cursor++];
          const checkpointPath = agentPath.join(stateDir, `${agentCrypto.createHash('sha256').update(file.fullPath).digest('hex')}.json`);
          try {
            let cp = args.forceRescan ? null : await readR2Checkpoint(checkpointPath);
            if (!checkpointMatches(cp, file, config.serverUrl, config.batchId)) cp = null;
            if (cp?.done) { skipped++; continue; }
            if (!cp?.itemId) {
              const sha256Hash = await hashR2File(file.fullPath);
              const child = file.segments.length > 1 ? matchUnit(file.segments[0], units) : null;
              const unit = child || fallback;
              const result = await api('/manifest-diff', 'POST', {
                sourceRootPath: root, dryRun: args.dryRun, resumable: true, fallbackUnitId: fallback?.id,
                files: [{
                  unitFolderName: unit?.code || file.segments[0],
                  pathSegmentsFromUnit: child ? file.segments.slice(1) : file.segments,
                  fileName: agentPath.basename(file.fullPath), legacySourcePath: file.fullPath,
                  mimeType: guessMime(file.fullPath), sizeBytes: file.sizeBytes, sha256Hash,
                }],
              });
              const d = result.decisions?.[0];
              if (!d) throw new Error('Manifesto sem decisão.');
              if (args.dryRun) { if (/unmatched|blocked/.test(d.action)) pending++; processed++; continue; }
              cp = { serverUrl: config.serverUrl, batchId: config.batchId, ...file, sha256Hash, itemId: d.itemId };
              if (d.action === 'unchanged' || d.action === 'update_path' || d.deduplicatedInstant) {
                cp.done = true;
                await saveR2Checkpoint(checkpointPath, cp);
                skipped++; continue;
              }
              if (!['create', 'update_content'].includes(d.action)) { pending++; continue; }
              if (!cp.itemId) throw new Error('Servidor não informou o item de envio.');
              await saveR2Checkpoint(checkpointPath, cp);
            }
            await transferR2File({ file, checkpoint: cp, checkpointPath, api });
            processed++;
          } catch (err) {
            failed++;
            // Do not log URLs, headers, file contents or tokens.
            console.error(`[Pendente] ${agentPath.basename(file.fullPath)}: ${err.message}`);
            if (err.noRetry && /401|403/.test(err.message)) throw err;
          }
        }
      }));
      console.log(`[Progresso] Enviados/simulados: ${processed}; já confirmados: ${skipped}; pendências: ${pending}; falhas: ${failed}`);
    };
    for await (const file of walkR2Files(root)) {
      group.push(file);
      if (group.length >= 25) { await processGroup(group); group = []; }
    }
    if (group.length) await processGroup(group);
    if (failed || pending) {
      console.error('[Pendente] Execute o mesmo agente novamente para retomar. Os originais foram preservados.');
      process.exitCode = 2;
      return;
    }
    if (!args.dryRun) {
      const result = await api('/finalize', 'POST', {});
      if (result.batch?.status !== 'concluido') { process.exitCode = 2; console.error('[Pendente] Confira os itens pendentes no painel.'); return; }
    }
    console.log(args.dryRun ? '[Simulação] Análise concluída; nenhum upload realizado.' : '[Concluído] Arquivos confirmados pelo servidor. Originais preservados.');
  } finally {
    await lock.close();
    await agentFsp.unlink(lockPath);
  }
}
