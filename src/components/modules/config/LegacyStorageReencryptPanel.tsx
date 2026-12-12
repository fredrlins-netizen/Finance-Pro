import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw, ShieldAlert, ShieldCheck, Square } from 'lucide-react';
import { apiFetch } from '../../../lib/api.ts';

type SourceKey =
  | 'document_objects'
  | 'communication_archives'
  | 'company_legal_process_attachments'
  | 'whatsapp_messages'
  | 'whatsapp_call_logs';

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
}

function formatBytes(n: number): string {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

const SOURCE_LABEL: Record<SourceKey, string> = {
  document_objects: 'Documento',
  communication_archives: 'Arquivo de comunicação',
  company_legal_process_attachments: 'Anexo de processo',
  whatsapp_messages: 'Mídia do WhatsApp',
  whatsapp_call_logs: 'Gravação de chamada',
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

  const unitIds = Array.from(
    new Set((report?.rows || []).map((r) => r.unitId).filter((id): id is number => id != null))
  );
  const pending = (report?.totals['r2-s3'].documents || 0) + (report?.totals.bucket.documents || 0);
  const pct = job && job.total ? Math.min(100, Math.round((job.processed / job.total) * 100)) : 0;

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
            <div className="h-1.5 rounded bg-emerald-600" style={{ width: `${pct}%` }} />
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
            {job.migrated.toLocaleString('pt-BR')} criptografado(s) · {formatBytes(job.bytes)} ·{' '}
            {job.oldObjectsDeleted.toLocaleString('pt-BR')} objeto(s) antigo(s) apagado(s) ·{' '}
            {job.oldObjectsKept ? `${job.oldObjectsKept.toLocaleString('pt-BR')} mantido(s) · ` : ''}
            <span className={job.failed ? 'text-red-700 dark:text-red-300' : ''}>{job.failed} falha(s)</span>
          </div>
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

      <p className="text-[10px] text-slate-500 dark:text-slate-400">
        O objeto antigo no R2 só é apagado depois que o arquivo criptografado é relido e o SHA-256 confere. Arquivos do
        disco local nunca são apagados. O progresso fica salvo no banco: se o servidor reiniciar, o reenvio continua
        sozinho de onde parou. Pode ser interrompido e iniciado de novo: só os arquivos ainda pendentes são processados.
        Anexos de WhatsApp, gravações de chamadas, arquivos de comunicação e anexos de processos entram no mesmo reenvio.
      </p>

      {error && (
        <div className="rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700 dark:border-red-800/70 dark:bg-red-950/50 dark:text-red-300">
          {error}
        </div>
      )}
    </div>
  );
}
