import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, Clock, Copy, Loader2, Play, RefreshCw, ShieldAlert, ShieldCheck, Square } from 'lucide-react';
import { apiFetch } from '../../../lib/api.ts';

type SourceKey =
  | 'document_objects'
  | 'communication_archives'
  | 'company_legal_process_attachments'
  | 'whatsapp_messages'
  | 'whatsapp_call_logs'
  | 'backup_executions'
  | 'coordinator_task_attachments';

interface ReportRow {
  unitId: number | null;
  unitCode: string | null;
  source: SourceKey;
  scheme: 'r2-s3' | 'bucket';
  documents: number;
  bytes: number;
}

interface Report {
  generatedAt: string;
  rows: ReportRow[];
  totals: Record<'r2-s3' | 'bucket', { documents: number; bytes: number }>;
  bySource: Record<SourceKey, { label: string; documents: number; bytes: number }>;
  migrationItemsWithLegacyUri: number;
}

interface JobState {
  running: boolean;
  status: 'idle' | 'running' | 'stopped' | 'finished' | 'error';
  stopRequested: boolean;
  waitingResume: boolean;
  resumeCount: number;
  lastResumedAt: string | null;
  heartbeatAt: string | null;
  lastProgressAt: string | null;
  lastCronCallAt?: string | null;
  lastCronResumed?: boolean | null;
  startedAt: string | null;
  finishedAt: string | null;
  startedBy: string | null;
  unitId: number | null;
  total: number;
  processed: number;
  migrated: number;
  failed: number;
  oldObjectsDeleted: number;
  oldObjectsKept: number;
  bytes: number;
  recentErrors: Array<{ documentId: number; source?: SourceKey; error: string; at: string }>;
  lastError: string | null;
  cronTriggerConfigured?: boolean;
}

function formatBytes(n: number): string {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

function formatDateTimeWithRelative(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const formatted = date.toLocaleString('pt-BR');
  const diffMs = Math.max(0, Date.now() - date.getTime());
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return `${formatted} (agora há pouco)`;
  if (diffMin < 60) return `${formatted} (há ${diffMin} min)`;
  const diffHours = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (diffHours < 24) return `${formatted} (há ${diffHours}h${remMin ? ` ${remMin}min` : ''})`;
  const diffDays = Math.floor(diffHours / 24);
  return `${formatted} (há ${diffDays} dia${diffDays > 1 ? 's' : ''})`;
}

const SOURCE_LABEL: Record<SourceKey, string> = {
  document_objects: 'Documento',
  communication_archives: 'Arquivo de comunicação',
  company_legal_process_attachments: 'Anexo de processo',
  whatsapp_messages: 'Mídia do WhatsApp',
  whatsapp_call_logs: 'Gravação de chamada',
  backup_executions: 'Backup do banco',
  coordinator_task_attachments: 'Anexo de tarefa',
};

const SCHEME_LABEL: Record<ReportRow['scheme'], string> = {
  'r2-s3': 'R2 sem criptografia',
  bucket: 'Disco local do servidor',
};

/**
 * Relatório e reenvio criptografado dos arquivos antigos (r2-s3:// e bucket://): documentos e também
 * anexos de WhatsApp, gravações de chamadas, arquivos de comunicação e anexos de processos.
 * O objeto antigo do R2 só é apagado depois de conferir o SHA-256; arquivos locais nunca são apagados.
 */
export default function LegacyStorageReencryptPanel() {
  const [report, setReport] = useState<Report | null>(null);
  const [job, setJob] = useState<JobState | null>(null);
  const [unitId, setUnitId] = useState('all');
  const [includeLocal, setIncludeLocal] = useState(false);
  const [limit, setLimit] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [copiedCronCmd, setCopiedCronCmd] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [r, j] = await Promise.all([
        apiFetch<Report>('/api/migration/legacy-storage/report'),
        apiFetch<JobState>('/api/migration/legacy-storage/reencrypt'),
      ]);
      setReport(r);
      setJob(j);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar relatório.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!job?.running) return;
    const timer = window.setInterval(async () => {
      try {
        const j = await apiFetch<JobState>('/api/migration/legacy-storage/reencrypt', { passive: true });
        setJob(j);
        if (!j.running) void refresh();
      } catch {
        /* tenta de novo no próximo ciclo */
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [job?.running, refresh]);

  const start = async () => {
    if (starting) return;
    setError('');
    setStarting(true);
    try {
      const j = await apiFetch<JobState>('/api/migration/legacy-storage/reencrypt', {
        method: 'POST',
        body: JSON.stringify({
          unitId: unitId === 'all' ? null : Number(unitId),
          schemes: includeLocal ? ['r2-s3', 'bucket'] : ['r2-s3'],
          limit: limit.trim() ? Number(limit) : null,
        }),
      });
      setJob(j);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao iniciar o reenvio.');
    } finally {
      setStarting(false);
    }
  };

  const stop = async () => {
    try {
      const r = await apiFetch<{ state: JobState }>('/api/migration/legacy-storage/reencrypt/stop', { method: 'POST' });
      setJob(r.state);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao interromper.');
    }
  };

  const resumeNow = async () => {
    if (resuming) return;
    setError('');
    setResuming(true);
    try {
      const r = await apiFetch<{ resumed: boolean; state: JobState }>('/api/migration/legacy-storage/reencrypt/resume', {
        method: 'POST',
      });
      setJob(r.state);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao retomar o reenvio.');
    } finally {
      setResuming(false);
    }
  };

  const unitIds = Array.from(
    new Set((report?.rows || []).map((r) => r.unitId).filter((id): id is number => id != null))
  );
  const pending = (report?.totals['r2-s3'].documents || 0) + (report?.totals.bucket.documents || 0);
  const pct = job && job.total ? Math.min(100, Math.round((job.processed / job.total) * 100)) : 0;
  const cronEndpointPath = '/api/migration/legacy-storage/reencrypt/cron';
  const cronEndpointUrl =
    typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}${cronEndpointPath}`
      : cronEndpointPath;
  const cronCurlCommand = `curl -fsS -X POST "${cronEndpointUrl}" -H "Authorization: Bearer $R2_REENCRYPT_CRON_SECRET"`;

  const copyCronCommand = async () => {
    try {
      await navigator.clipboard.writeText(cronCurlCommand);
      setCopiedCronCmd(true);
      window.setTimeout(() => setCopiedCronCmd(false), 2000);
    } catch {
      /* navegador bloqueou acesso à área de transferência */
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3 dark:border-slate-700 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
          {pending ? (
            <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400" />
          ) : (
            <ShieldCheck className="w-4 h-4 text-emerald-700 dark:text-emerald-300" />
          )}
          Documentos e anexos antigos sem criptografia por bloco
        </h3>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Atualizar relatório
        </button>
      </div>

      {report && report.rows.length === 0 && (
        <p className="text-[11px] text-emerald-700 dark:text-emerald-300">
          Todos os documentos e anexos já estão no formato criptografado por bloco.
        </p>
      )}

      {report && report.rows.length > 0 && (
        <table className="w-full text-[11px]">
          <thead>
            <tr className="text-left text-slate-500 dark:text-slate-400">
              <th className="py-1 font-semibold">Unidade</th>
              <th className="py-1 font-semibold">Tipo</th>
              <th className="py-1 font-semibold">Onde está</th>
              <th className="py-1 font-semibold text-right">Arquivos</th>
              <th className="py-1 font-semibold text-right">Tamanho</th>
            </tr>
          </thead>
          <tbody className="tabular-nums text-slate-800 dark:text-slate-200">
            {report.rows.map((r) => (
              <tr key={`${r.unitId}-${r.source}-${r.scheme}`} className="border-t border-slate-100 dark:border-slate-800">
                <td className="py-1">{r.unitId == null ? 'Sem unidade' : r.unitCode || `U${r.unitId}`}</td>
                <td className="py-1">{SOURCE_LABEL[r.source] || r.source}</td>
                <td className="py-1">{SCHEME_LABEL[r.scheme]}</td>
                <td className="py-1 text-right">{r.documents.toLocaleString('pt-BR')}</td>
                <td className="py-1 text-right">
                  {r.bytes || r.source === 'document_objects' ? formatBytes(r.bytes) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {job && (job.running || job.finishedAt) && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 space-y-1.5 dark:border-slate-700 dark:bg-slate-950/60">
          <div className="flex justify-between text-[11px] font-semibold text-slate-700 dark:text-slate-200">
            <span>
              {job.running
                ? job.stopRequested
                  ? 'Interrompendo…'
                  : job.waitingResume
                    ? 'Aguardando retomada automática…'
                    : 'Reenviando…'
                : job.status === 'stopped'
                  ? 'Última execução interrompida'
                  : job.status === 'error'
                    ? 'Última execução parou por erro'
                    : 'Última execução concluída'}
            </span>
            <span className="tabular-nums">
              {job.processed.toLocaleString('pt-BR')} / {job.total.toLocaleString('pt-BR')}
            </span>
          </div>
          <div className="h-1.5 rounded bg-slate-200 dark:bg-slate-800">
            <div
              className={`h-1.5 rounded ${job.running && job.waitingResume && !job.stopRequested ? 'bg-amber-500' : 'bg-emerald-600'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
            {job.migrated.toLocaleString('pt-BR')} criptografado(s) · {formatBytes(job.bytes)} ·{' '}
            {job.oldObjectsDeleted.toLocaleString('pt-BR')} objeto(s) antigo(s) apagado(s) ·{' '}
            {job.oldObjectsKept ? `${job.oldObjectsKept.toLocaleString('pt-BR')} mantido(s) · ` : ''}
            <span className={job.failed ? 'text-red-700 dark:text-red-300' : ''}>{job.failed} falha(s)</span>
          </div>
          {job.running && job.waitingResume && !job.stopRequested && (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900 space-y-1.5 dark:border-amber-700/70 dark:bg-amber-950/50 dark:text-amber-200">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Aguardando retomada — nenhuma instância processando agora
                </span>
                <button
                  type="button"
                  onClick={() => void resumeNow()}
                  disabled={resuming}
                  className="inline-flex items-center gap-1 rounded-md bg-amber-700 px-2.5 py-1 text-[10px] font-bold text-white hover:bg-amber-800 disabled:opacity-50"
                >
                  {resuming ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                  Retomar agora
                </button>
              </div>
              <p className="text-[10px] leading-relaxed">
                Em Autoscale, o servidor pode hibernar quando ninguém está usando o sistema e pausar o reenvio. O
                progresso está salvo no banco e retoma automaticamente em poucos segundos com qualquer acesso ao sistema,
                ou imediatamente clicando em &quot;Retomar agora&quot;.
              </p>
              {(job.lastProgressAt || job.heartbeatAt || job.startedAt) && (
                <p className="text-[10px] font-medium">
                  Último avanço:{' '}
                  {formatDateTimeWithRelative(job.lastProgressAt || job.heartbeatAt || job.startedAt)}
                </p>
              )}
            </div>
          )}
          {job.running && !job.waitingResume && !job.stopRequested && job.lastProgressAt && (
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              Último avanço: {formatDateTimeWithRelative(job.lastProgressAt)} · Manter esta tela aberta mantém o servidor
              ativo em Autoscale.
            </p>
          )}
          {job.resumeCount > 0 && (
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              Retomado automaticamente {job.resumeCount}× após reinício do servidor
              {job.lastResumedAt ? ` (último: ${new Date(job.lastResumedAt).toLocaleString('pt-BR')})` : ''}.
            </p>
          )}
          {job.lastError && job.recentErrors.length === 0 && (
            <p className="text-[10px] text-red-700 dark:text-red-300">Erro: {job.lastError}</p>
          )}
          {job.recentErrors.length > 0 && (
            <ul className="max-h-28 overflow-auto text-[10px] text-red-700 dark:text-red-300">
              {job.recentErrors.slice(0, 10).map((e) => (
                <li key={`${e.source || 'document_objects'}-${e.documentId}-${e.at}`}>
                  {SOURCE_LABEL[e.source || 'document_objects']} #{e.documentId}: {e.error}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {(pending > 0 || job?.running) && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-[11px] text-slate-600 dark:text-slate-300">
            Unidade
            <select
              value={unitId}
              onChange={(e) => setUnitId(e.target.value)}
              disabled={job?.running}
              className="rounded-lg border border-slate-200 px-2 py-1.5 text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              <option value="all">Todas</option>
              {unitIds.map((id) => (
                <option key={id} value={id}>
                  {report?.rows.find((r) => r.unitId === id)?.unitCode || `U${id}`}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-slate-600 dark:text-slate-300">
            Limite (opcional)
            <input
              type="number"
              min={1}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              disabled={job?.running}
              placeholder="Todos"
              className="w-28 rounded-lg border border-slate-200 px-2 py-1.5 text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </label>
          <label className="flex items-center gap-1.5 pb-1.5 text-[11px] text-slate-600 dark:text-slate-300">
            <input
              type="checkbox"
              checked={includeLocal}
              onChange={(e) => setIncludeLocal(e.target.checked)}
              disabled={job?.running}
            />
            Incluir arquivos do disco local
          </label>
          {job?.running ? (
            <button
              type="button"
              onClick={() => void stop()}
              disabled={job.stopRequested}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 bg-red-50 px-3 py-1.5 text-[11px] font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 dark:border-red-800/70 dark:bg-red-950/50 dark:text-red-300"
            >
              <Square className="w-3.5 h-3.5" />
              Interromper
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void start()}
              disabled={starting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              {loading || starting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
              Reenviar com criptografia
            </button>
          )}
        </div>
      )}

      <details className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-300">
        <summary className="flex flex-wrap cursor-pointer list-none items-center justify-between gap-2 font-semibold text-slate-800 dark:text-slate-100">
          <span className="inline-flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
            Acionamento agendado (avançar sem ninguém logado)
          </span>
          <span className="inline-flex flex-wrap items-center gap-1.5">
            {job?.lastCronCallAt && (
              <span className="text-[10px] font-normal text-slate-600 dark:text-slate-300">
                Última chamada: {formatDateTimeWithRelative(job.lastCronCallAt)}
                {job.lastCronResumed === true ? ' (retomou)' : job.lastCronResumed === false ? ' (verificou)' : ''}
              </span>
            )}
            {job?.cronTriggerConfigured !== undefined && (
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                  job.cronTriggerConfigured
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                }`}
              >
                {job.cronTriggerConfigured ? 'Segredo configurado' : 'Segredo pendente'}
              </span>
            )}
          </span>
        </summary>
        <div className="mt-2 space-y-2 text-[10px] leading-relaxed text-slate-600 dark:text-slate-300">
          {job?.lastCronCallAt ? (
            <p className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-[10px] text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
              <span className="font-semibold">Última chamada agendada:</span>{' '}
              {formatDateTimeWithRelative(job.lastCronCallAt)} ·{' '}
              {job.lastCronResumed
                ? 'retomou o reenvio pausado'
                : 'verificou o status (nenhuma retomada necessária)'}
              .
            </p>
          ) : job?.cronTriggerConfigured ? (
            <p className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-[10px] text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
              Nenhuma chamada agendada recebida até o momento.
            </p>
          ) : null}
          <p>
            Para concluir grandes volumes em Autoscale sem depender de alguém manter o painel aberto, configure um
            agendamento recorrente (ex.: Replit Scheduled Deployment ou cron HTTP a cada 2 a 5 minutos):
          </p>
          <ol className="list-decimal pl-4 space-y-1">
            <li>
              Defina o segredo <code className="font-mono font-semibold text-slate-800 dark:text-slate-100">R2_REENCRYPT_CRON_SECRET</code> nos Secrets do servidor com um token aleatório longo.
            </li>
            <li>
              Agende uma requisição <code className="font-mono font-semibold">POST {cronEndpointPath}</code> enviando o cabeçalho{' '}
              <code className="font-mono">Authorization: Bearer &lt;segredo&gt;</code> (ou{' '}
              <code className="font-mono">x-cron-secret: &lt;segredo&gt;</code>). Chamadas sem o segredo válido recebem HTTP 401/403.
            </li>
            <li>
              Cada chamada aciona a retomada imediata se o reenvio estiver pausado e retorna um resumo JSON com{' '}
              <code className="font-mono">running</code>, <code className="font-mono">waitingResume</code>,{' '}
              <code className="font-mono">processed</code>, <code className="font-mono">total</code> e{' '}
              <code className="font-mono">done</code>. Quando <code className="font-mono">done</code> for{' '}
              <code className="font-mono">true</code>, o agendamento já pode ser desativado.
            </li>
          </ol>
          <div className="flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-900">
            <code className="flex-1 overflow-x-auto whitespace-nowrap font-mono text-[10px] text-slate-800 dark:text-slate-200">
              {cronCurlCommand}
            </code>
            <button
              type="button"
              onClick={() => void copyCronCommand()}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {copiedCronCmd ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
              {copiedCronCmd ? 'Copiado' : 'Copiar'}
            </button>
          </div>
        </div>
      </details>

      <p className="text-[10px] text-slate-500 dark:text-slate-400">
        O objeto antigo no R2 só é apagado depois que o arquivo criptografado é relido e o SHA-256 confere. Arquivos do
        disco local nunca são apagados. O progresso fica salvo no banco: ao desligar por inatividade em Autoscale, a
        concessão é liberada na hora para retomada imediata no próximo acesso ou pelo acionamento agendado em{' '}
        {cronEndpointPath}. Pode ser interrompido e iniciado de novo: só os arquivos ainda pendentes são processados.
        Anexos de WhatsApp, gravações de chamadas, arquivos de comunicação, anexos de processos e backups do banco entram
        no mesmo reenvio.
      </p>

      {error && (
        <div className="rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700 dark:border-red-800/70 dark:bg-red-950/50 dark:text-red-300">
          {error}
        </div>
      )}
    </div>
  );
}
