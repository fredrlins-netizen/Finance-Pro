import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  MessageSquare,
  QrCode,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { apiFetch, formatBRL } from '../../lib/api.ts';
import { SantanderPixBatchItem } from '../../types.ts';
import { formatDueDateLocalBR } from './CollectionCoordinatorModalViews.tsx';
import { parseCurrencyInputToCents } from './CollectionOperationalModals.tsx';

export interface PixWhatsappShareModalProps {
  batch: SantanderPixBatchItem | null;
  clientName: string;
  onClose: () => void;
  onInsertToWhatsappDraft: (messageText: string) => void;
  onSendWhatsappNow?: (messageText: string) => Promise<void>;
  onBatchSettled?: (msg: string) => Promise<void> | void;
  onRequiresManualAllocation: (batch: SantanderPixBatchItem) => void;
}

export const PixWhatsappShareModal: React.FC<PixWhatsappShareModalProps> = ({
  batch,
  clientName,
  onClose,
  onInsertToWhatsappDraft,
  onSendWhatsappNow,
  onBatchSettled,
  onRequiresManualAllocation,
}) => {
  const [copiedField, setCopiedField] = useState<'code' | 'key' | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [infoMsg, setInfoMsg] = useState('');
  const [homologPaidInput, setHomologPaidInput] = useState('');

  useEffect(() => {
    if (!batch) {
      setErrorMsg('');
      setInfoMsg('');
      setHomologPaidInput('');
      return;
    }
    setErrorMsg('');
    setInfoMsg('');
    setHomologPaidInput((batch.expectedTotalCents / 100).toFixed(2));
  }, [batch?.id]);

  const titlesList = batch ? batch.titles || batch.titleSnapshotsJson || [] : [];

  const whatsappReadyText = useMemo(() => {
    if (!batch) return '';
    const docsText = titlesList
      .map((t) => `${t.documentNumber} (${formatBRL(t.expectedCents)})`)
      .join(', ');
    return [
      `Olá ${clientName}, segue a chave/código PIX para pagamento ${
        titlesList.length > 1 ? `dos títulos (${docsText})` : `do título ${docsText}`
      }:`,
      `Valor Total: ${formatBRL(batch.expectedTotalCents)}`,
      ``,
      `PIX Copia e Cola:`,
      batch.pixCopiaECola,
    ].join('\n');
  }, [batch, clientName, titlesList]);

  if (!batch) return null;

  const isHomologation = batch.executionMode !== 'live_mtls';

  const handleCopy = async (text: string, field: 'code' | 'key') => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setErrorMsg('Não foi possível copiar automaticamente.');
    }
  };

  const handleInsertDraft = () => {
    onInsertToWhatsappDraft(whatsappReadyText);
    onClose();
  };

  const handleSendNow = async () => {
    if (!onSendWhatsappNow) {
      handleInsertDraft();
      return;
    }
    setBusyAction('send_wa');
    setErrorMsg('');
    try {
      await onSendWhatsappNow(whatsappReadyText);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao enviar código PIX no WhatsApp.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyFallback = async (simulateHomologationPaid: boolean) => {
    setBusyAction(simulateHomologationPaid ? 'homolog' : 'fallback');
    setErrorMsg('');
    setInfoMsg('');
    try {
      const simulatedPaidCents = simulateHomologationPaid
        ? parseCurrencyInputToCents(homologPaidInput)
        : undefined;
      if (simulateHomologationPaid && (!simulatedPaidCents || simulatedPaidCents <= 0)) {
        setErrorMsg('Informe um valor recebido válido maior que R$ 0,00.');
        setBusyAction(null);
        return;
      }

      const res = await apiFetch<{
        settled?: boolean;
        alreadySettled?: boolean;
        requiresManualAllocation?: boolean;
        batch: SantanderPixBatchItem;
        client?: { fullName?: string };
        titles?: Array<{
          id: number;
          documentNumber?: string;
          titleCode?: string;
          description?: string;
          dueDate?: string;
          currentBalanceCents?: number;
          amountCents?: number;
          status?: string;
        }>;
        expectedTotalCents?: number;
        paidCents?: number;
      }>(`/api/santander/pix-batches/${batch.id}/verify-fallback`, {
        method: 'POST',
        body: JSON.stringify({
          simulateHomologationPaid,
          ...(simulateHomologationPaid ? { simulatedPaidCents } : {}),
        }),
      });

      if (res.requiresManualAllocation) {
        const enrichedBatch: SantanderPixBatchItem = {
          ...res.batch,
          clientName: res.client?.fullName || clientName,
          titles: (res.batch.titleSnapshotsJson || []).map((s) => {
            const live = res.titles?.find((t) => t.id === s.titleId);
            return {
              ...s,
              liveOpenBalanceCents: live
                ? (live.currentBalanceCents ?? 0) > 0
                  ? live.currentBalanceCents
                  : live.amountCents
                : s.expectedCents,
              status: live?.status,
            };
          }),
        };
        onClose();
        onRequiresManualAllocation(enrichedBatch);
        return;
      }

      if (res.settled || res.alreadySettled) {
        const msg = `PIX ${batch.txid} confirmado e títulos baixados com comprovante no Bucket da Invicta.`;
        await onBatchSettled?.(msg);
        onClose();
        return;
      }

      setInfoMsg('Consulta Fallback executada: PIX ainda aguardando pagamento no Santander.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao verificar recebimento PIX.');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 dark:bg-slate-950/80"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[92vh] flex flex-col rounded-xl border border-slate-200 bg-white shadow-2xl overflow-hidden dark:border-slate-700 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-200 bg-emerald-50/70 flex items-center justify-between gap-3 dark:border-slate-700 dark:bg-emerald-950/30">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-emerald-600 text-white shrink-0">
              <QrCode className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display text-sm sm:text-base font-bold text-slate-900 truncate dark:text-slate-100">
                PIX Gerado para WhatsApp · {clientName}
              </h3>
              <p className="text-[11px] font-mono text-slate-600 tabular-nums truncate dark:text-slate-300">
                {titlesList.length} título(s) selecionado(s) · Total {formatBRL(batch.expectedTotalCents)} · TXID{' '}
                {batch.txid}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-white/80 dark:hover:text-slate-200 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 flex-1 overflow-y-auto space-y-4 text-xs">
          {errorMsg && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-800/70 dark:bg-red-950/50 dark:text-red-300">
              {errorMsg}
            </div>
          )}
          {infoMsg && (
            <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 dark:border-blue-800/70 dark:bg-blue-950/50 dark:text-blue-300">
              {infoMsg}
            </div>
          )}

          {/* Títulos inclusos no PIX */}
          <div className="rounded-lg border border-slate-200 overflow-hidden dark:border-slate-700">
            <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between font-semibold text-slate-700 dark:bg-slate-800/70 dark:border-slate-700 dark:text-slate-200">
              <span>Títulos Vinculados a este PIX ({titlesList.length})</span>
              <span className="font-mono tabular-nums text-emerald-700 dark:text-emerald-300">
                Somatório: {formatBRL(batch.expectedTotalCents)}
              </span>
            </div>
            <div className="divide-y divide-slate-100 max-h-36 overflow-y-auto dark:divide-slate-800">
              {titlesList.map((t) => (
                <div
                  key={t.titleId}
                  className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums"
                >
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {t.documentNumber} · Venc. {formatDueDateLocalBR(t.dueDate)}
                  </span>
                  <span className="font-bold text-slate-800 dark:text-slate-200">
                    {formatBRL(t.expectedCents)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* QR Code + PIX Copia e Cola */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-start">
            {batch.qrCodeDataUrl && (
              <div className="sm:col-span-4 flex flex-col items-center justify-center rounded-lg border border-slate-200 bg-white p-3">
                <img
                  src={batch.qrCodeDataUrl}
                  alt="QR Code PIX"
                  className="w-36 h-36 object-contain"
                />
                <span className="mt-1.5 font-mono text-[10px] text-slate-500 text-center break-all">
                  {batch.txid}
                </span>
              </div>
            )}

            <div className={`${batch.qrCodeDataUrl ? 'sm:col-span-8' : 'sm:col-span-12'} space-y-3`}>
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 space-y-1 dark:border-slate-700 dark:bg-slate-800/60">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    Chave PIX Recebedora ({batch.chargeType?.toUpperCase() || 'COBV'})
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy(batch.pixKey, 'key')}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline dark:text-emerald-300"
                  >
                    {copiedField === 'key' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    {copiedField === 'key' ? 'Copiada' : 'Copiar Chave'}
                  </button>
                </div>
                <div className="font-mono text-[11px] font-bold text-slate-900 break-all dark:text-slate-100">
                  {batch.pixKey || 'Chave Santander'}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    Número / Código PIX Copia e Cola (EMV)
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy(batch.pixCopiaECola, 'code')}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline dark:text-emerald-300"
                  >
                    {copiedField === 'code' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    {copiedField === 'code' ? 'Copiado' : 'Copiar PIX'}
                  </button>
                </div>
                <textarea
                  readOnly
                  rows={4}
                  value={batch.pixCopiaECola}
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] break-all select-all text-slate-900 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div className="flex items-center gap-2 text-[11px] text-emerald-800 dark:text-emerald-300">
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Webhook e Fallback automático ativos · Se o valor pago for menor que{' '}
                  <strong className="font-mono">{formatBRL(batch.expectedTotalCents)}</strong>, o sistema abrirá
                  a associação manual.
                </span>
              </div>
            </div>
          </div>

          {/* Ações diretas WhatsApp */}
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3 flex flex-wrap items-center justify-between gap-2 dark:border-emerald-800/70 dark:bg-emerald-950/30">
            <div className="text-[11px] text-emerald-950 dark:text-emerald-200">
              <strong>Pronto para envio:</strong> adicione este código PIX à caixa de mensagem WhatsApp da Ficha de
              Cobrança ou envie agora.
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleInsertDraft}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-50 dark:border-emerald-500 dark:bg-slate-900 dark:text-emerald-300 dark:hover:bg-slate-800"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                Adicionar à Conversa WhatsApp
              </button>
              {onSendWhatsappNow && (
                <button
                  type="button"
                  disabled={busyAction === 'send_wa'}
                  onClick={() => void handleSendNow()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  {busyAction === 'send_wa' ? 'Enviando...' : 'Enviar Agora no WhatsApp'}
                </button>
              )}
            </div>
          </div>

          {/* Conferência / Fallback / Homologação */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 space-y-2 dark:border-slate-700 dark:bg-slate-800/50">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-700 dark:text-slate-200">
                Conferência de Pagamento PIX (Webhook / Fallback)
              </span>
              <button
                type="button"
                disabled={Boolean(busyAction)}
                onClick={() => void handleVerifyFallback(false)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`w-3 h-3 ${busyAction === 'fallback' ? 'animate-spin' : ''}`} />
                Consultar Fallback Santander
              </button>
            </div>

            {isHomologation && (
              <div className="pt-2 border-t border-slate-200 flex flex-wrap items-end justify-between gap-2 dark:border-slate-700">
                <div className="flex items-center gap-2">
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                      Valor Recebido no PIX (R$) · Homologação
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      value={homologPaidInput}
                      onChange={(e) => setHomologPaidInput(e.target.value)}
                      className="w-36 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-mono tabular-nums dark:border-slate-600 dark:bg-slate-950 dark:text-slate-100"
                    />
                  </div>
                  <span className="text-[10px] text-slate-500 max-w-[220px] dark:text-slate-400">
                    Para testar ou registrar pagamento a menor, informe um valor inferior a{' '}
                    {formatBRL(batch.expectedTotalCents)}.
                  </span>
                </div>
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => void handleVerifyFallback(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-emerald-700 dark:hover:bg-emerald-600"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {busyAction === 'homolog' ? 'Processando...' : 'Confirmar Pagamento PIX'}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-end dark:border-slate-700 dark:bg-slate-800/60">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
};

export interface ManualPixAllocationModalProps {
  batch: SantanderPixBatchItem | null;
  onClose: () => void;
  onAllocated: (toastMsg: string) => Promise<void> | void;
}

export const ManualPixAllocationModal: React.FC<ManualPixAllocationModalProps> = ({
  batch,
  onClose,
  onAllocated,
}) => {
  const [allocInputs, setAllocInputs] = useState<Record<number, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const batchTitles = useMemo(() => {
    if (!batch) return [];
    const list = batch.titles && batch.titles.length > 0 ? batch.titles : batch.titleSnapshotsJson || [];
    return [...list].sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')));
  }, [batch]);

  useEffect(() => {
    if (!batch) {
      setAllocInputs({});
      setErrorMsg('');
      return;
    }
    const init: Record<number, string> = {};
    for (const t of batchTitles) {
      init[t.titleId] = '0.00';
    }
    setAllocInputs(init);
    setErrorMsg('');
  }, [batch?.id]);

  if (!batch) return null;

  const expectedTotalCents = batch.expectedTotalCents || batchTitles.reduce((acc, t) => acc + (t.expectedCents || 0), 0);
  const paidCents = batch.paidCents || 0;
  const shortfallCents = Math.max(0, expectedTotalCents - paidCents);

  const allocatedByTitle = batchTitles.map((t) => ({
    ...t,
    allocatedCents: parseCurrencyInputToCents(allocInputs[t.titleId] || '0'),
  }));
  const totalAllocatedCents = allocatedByTitle.reduce((acc, t) => acc + t.allocatedCents, 0);
  const remainingToAllocateCents = paidCents - totalAllocatedCents;
  const isBalanced = remainingToAllocateCents === 0 && paidCents > 0;

  const handleDistributeOldestFirst = () => {
    let rem = paidCents;
    const next: Record<number, string> = {};
    for (const t of batchTitles) {
      const cap = t.liveOpenBalanceCents ?? t.expectedCents ?? 0;
      const take = Math.max(0, Math.min(rem, cap));
      next[t.titleId] = (take / 100).toFixed(2);
      rem -= take;
    }
    if (rem > 0 && batchTitles.length > 0) {
      const firstId = batchTitles[0].titleId;
      const prev = parseCurrencyInputToCents(next[firstId] || '0');
      next[firstId] = ((prev + rem) / 100).toFixed(2);
    }
    setAllocInputs(next);
    setErrorMsg('');
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isBalanced) {
      setErrorMsg(
        `A soma dos valores associados (${formatBRL(totalAllocatedCents)}) precisa ser exatamente igual ao PIX recebido (${formatBRL(paidCents)}).`
      );
      return;
    }
    setSubmitting(true);
    setErrorMsg('');
    try {
      await apiFetch(`/api/santander/pix-batches/${batch.id}/allocate-manual`, {
        method: 'POST',
        body: JSON.stringify({
          allocations: allocatedByTitle.map((t) => ({
            titleId: t.titleId,
            amountCents: t.allocatedCents,
          })),
        }),
      });
      await onAllocated(
        `Associação manual do PIX (${formatBRL(paidCents)}) aplicada com sucesso! Comprovante anexado e registrado pela Ivi.`
      );
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao confirmar associação manual do PIX.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[65] flex items-center justify-center bg-slate-900/65 backdrop-blur-xs p-4 dark:bg-slate-950/85"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[92vh] flex flex-col rounded-xl border border-amber-300 bg-white shadow-2xl overflow-hidden dark:border-amber-700 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-amber-200 bg-amber-50/90 flex items-start justify-between gap-3 dark:border-amber-800/70 dark:bg-amber-950/50">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-amber-600 text-white shrink-0 mt-0.5">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display text-sm sm:text-base font-bold text-amber-950 dark:text-amber-100">
                Associação Manual de Pagamento PIX Recebido a Menor
              </h3>
              <p className="text-xs text-amber-900 mt-0.5 dark:text-amber-200">
                Cliente: <strong>{batch.clientName || `Cliente #${batch.clientId}`}</strong> · TXID{' '}
                <span className="font-mono">{batch.txid}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-amber-800 hover:bg-amber-100 dark:text-amber-200 dark:hover:bg-amber-900/60"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleConfirm} className="flex-1 flex flex-col min-h-0">
          <div className="p-5 flex-1 overflow-y-auto space-y-4 text-xs">
            {/* Resumo comparativo */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 font-mono tabular-nums">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800/70">
                <div className="text-[10px] font-sans uppercase text-slate-500 dark:text-slate-400">
                  Soma dos Títulos
                </div>
                <div className="text-sm font-bold text-slate-900 mt-0.5 dark:text-slate-100">
                  {formatBRL(expectedTotalCents)}
                </div>
              </div>
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 dark:border-emerald-800/70 dark:bg-emerald-950/40">
                <div className="text-[10px] font-sans uppercase text-emerald-700 dark:text-emerald-300">
                  Valor PIX Recebido
                </div>
                <div className="text-sm font-bold text-emerald-800 mt-0.5 dark:text-emerald-200">
                  {formatBRL(paidCents)}
                </div>
              </div>
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 dark:border-red-800/70 dark:bg-red-950/40">
                <div className="text-[10px] font-sans uppercase text-red-700 dark:text-red-300">
                  Diferença a Menor
                </div>
                <div className="text-sm font-bold text-red-700 mt-0.5 dark:text-red-300">
                  {formatBRL(shortfallCents)}
                </div>
              </div>
            </div>

            {errorMsg && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-800/70 dark:bg-red-950/50 dark:text-red-300">
                {errorMsg}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-700 dark:text-slate-200">
                Informe quanto do valor recebido ({formatBRL(paidCents)}) deve ser abatido em cada título:
              </span>
              <button
                type="button"
                onClick={handleDistributeOldestFirst}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                <Sparkles className="w-3 h-3 text-amber-600" />
                Sugerir por Venc. Mais Antigo
              </button>
            </div>

            <div className="rounded-lg border border-slate-200 divide-y divide-slate-200 overflow-hidden dark:border-slate-700 dark:divide-slate-700">
              {allocatedByTitle.map((t) => {
                const openCap = t.liveOpenBalanceCents ?? t.expectedCents ?? 0;
                const afterAlloc = Math.max(0, openCap - t.allocatedCents);
                return (
                  <div
                    key={t.titleId}
                    className="p-3 bg-white flex flex-wrap items-center justify-between gap-3 dark:bg-slate-900"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-mono font-bold text-slate-900 dark:text-slate-100">
                        {t.documentNumber}
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 tabular-nums dark:text-slate-400">
                        Venc. {formatDueDateLocalBR(t.dueDate)} · Saldo atual: {formatBRL(openCap)} · Restará:{' '}
                        <strong className={afterAlloc === 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}>
                          {formatBRL(afterAlloc)}
                        </strong>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          const maxTake = Math.min(
                            openCap,
                            t.allocatedCents + Math.max(0, remainingToAllocateCents)
                          );
                          setAllocInputs((prev) => ({
                            ...prev,
                            [t.titleId]: (maxTake / 100).toFixed(2),
                          }));
                        }}
                        className="rounded border border-slate-200 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        Preencher
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setAllocInputs((prev) => ({
                            ...prev,
                            [t.titleId]: '0.00',
                          }))
                        }
                        className="rounded border border-slate-200 px-2 py-1 text-[10px] font-semibold text-slate-500 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
                      >
                        Zerar
                      </button>
                      <div className="flex items-center gap-1">
                        <span className="font-mono text-[11px] text-slate-500">R$</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={allocInputs[t.titleId] ?? '0.00'}
                          onChange={(e) =>
                            setAllocInputs((prev) => ({ ...prev, [t.titleId]: e.target.value }))
                          }
                          className="w-28 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs font-bold text-right tabular-nums text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-600 dark:bg-slate-950 dark:text-slate-100"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3 dark:border-slate-700 dark:bg-slate-800/70">
            <div className="font-mono text-xs tabular-nums space-x-3">
              <span className="text-slate-600 dark:text-slate-300">
                Associado: <strong className="text-slate-900 dark:text-slate-100">{formatBRL(totalAllocatedCents)}</strong>
              </span>
              <span
                className={
                  isBalanced
                    ? 'font-bold text-emerald-700 dark:text-emerald-300'
                    : 'font-bold text-amber-700 dark:text-amber-300'
                }
              >
                {remainingToAllocateCents === 0
                  ? 'Fechamento exato (R$ 0,00 restante)'
                  : remainingToAllocateCents > 0
                  ? `Falta associar: ${formatBRL(remainingToAllocateCents)}`
                  : `Excedente: ${formatBRL(Math.abs(remainingToAllocateCents))}`}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={submitting || !isBalanced}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-45"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {submitting ? 'Baixando títulos...' : 'Confirmar Associação & Baixar'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
