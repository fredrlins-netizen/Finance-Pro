import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bot,
  Calculator,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Clock,
  Download,
  Eye,
  FileAudio,
  FileText,
  FolderOpen,
  History,
  MessageSquare,
  Paperclip,
  Phone,
  QrCode,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import {
  apiFetch,
  downloadAuthenticatedUri,
  formatBRL,
  formatDateBR,
  formatDateTimeBR,
  getActiveUnitHeader,
  getAuthToken,
  parseJsonResponse,
  toPlus55UnmaskedPhone,
} from '../../lib/api.ts';
import { useTheme } from '../../lib/theme.tsx';
import {
  Admission,
  Client,
  CollaboratorItem,
  CollectionCancelRequestInfo,
  CollectionCase,
  CollectionDebtSnapshot,
  CollectionNote,
  CollectionNoteAttachment,
  DocumentObject,
  FinancialTitle,
  GotalkChannelPublic,
  GotalkHsmTemplate,
  IviWhatsappSummaryPayload,
  SantanderPixBatchItem,
  WhatsappCallLogItem,
  WhatsappMessage,
  WhatsappThread,
} from '../../types.ts';
import {
  AuthenticatedBucketViewer,
  computeAgingDays,
  EditTitleModal,
  formatDueDateLocalBR,
  toIsoDateInput,
  translateCollectionSituation,
  translateTitleStatus,
  UazapiCallPanel,
} from './CollectionCoordinatorModalViews.tsx';
import {
  CancelRequestSubmodal,
  computeTitleFinancialBreakdown,
  formatChannelLabel,
  formatNegotiationStatusLabel,
  parseCurrencyInputToCents,
} from './CollectionOperationalModals.tsx';
import { PixWhatsappShareModal } from './CollectionPixModals.tsx';

export interface CollectionDossierFichaModalProps {
  open: boolean;
  title: FinancialTitle | null;
  client: Client | undefined;
  allClientTitles: FinancialTitle[];
  admissions: Admission[];
  collaborators: CollaboratorItem[];
  documents: DocumentObject[];
  notes: CollectionNote[];
  cases: CollectionCase[];
  settledByTitleMap: Map<number, number>;
  whatsappThreads: WhatsappThread[];
  whatsappMessages: WhatsappMessage[];
  gotalkChannels: GotalkChannelPublic[];
  gotalkHsmTemplates: GotalkHsmTemplate[];
  defaultCollaboratorId?: number | null;
  canVerFicha?: boolean;
  generatingPixTitleId?: number | null;
  onSelectTitle: (title: FinancialTitle) => void;
  onOpenTitle?: (title: FinancialTitle) => void;
  onOpenAdmission: (admission: Admission) => void;
  onOpenPaymentModal?: (title: FinancialTitle) => void;
  onGeneratePix?: (title: FinancialTitle) => Promise<void> | void;
  onOpenHistory?: (title: FinancialTitle) => void;
  onOpenFullClientModal?: (
    clientId: number,
    tab: 'dados' | 'whatsapp' | 'atendimentos',
    focusBucket?: boolean
  ) => void;
  onRequiresManualAllocation?: (batch: SantanderPixBatchItem) => void;
  onClose: () => void;
  onSaved: (toastMessage?: string) => Promise<void>;
}

export const CollectionDossierFichaModal: React.FC<CollectionDossierFichaModalProps> = ({
  open,
  title,
  client,
  allClientTitles,
  admissions,
  collaborators,
  documents,
  notes,
  cases,
  settledByTitleMap,
  whatsappThreads,
  whatsappMessages,
  gotalkChannels,
  gotalkHsmTemplates,
  defaultCollaboratorId = null,
  canVerFicha = true,
  generatingPixTitleId = null,
  onSelectTitle,
  onOpenTitle,
  onOpenAdmission,
  onOpenHistory,
  onOpenFullClientModal,
  onRequiresManualAllocation,
  onClose,
  onSaved,
}) => {
  const { sidebarCollapsed } = useTheme();

  // Simulação & Negociação (Container Central)
  const [simExpanded, setSimExpanded] = useState(false);
  const [simInterestInput, setSimInterestInput] = useState('0.00');
  const [simFineInput, setSimFineInput] = useState('0.00');
  const [simDiscountInput, setSimDiscountInput] = useState('0.00');
  const [simDueDate, setSimDueDate] = useState('');
  const [applyingTitle, setApplyingTitle] = useState(false);

  // Registrar Contato (Container Central)
  const [channel, setChannel] = useState('WHATSAPP');
  const [negotiationStatus, setNegotiationStatus] = useState('AGUARDANDO_CONTATO');
  const [prevNegotiationStatus, setPrevNegotiationStatus] = useState('AGUARDANDO_CONTATO');
  const [otherStatusDetail, setOtherStatusDetail] = useState('');
  const [nextContactDate, setNextContactDate] = useState('');
  const [noteText, setNoteText] = useState('');
  const [cancelRequestInfo, setCancelRequestInfo] = useState<CollectionCancelRequestInfo | null>(null);
  const [cancelSubmodalOpen, setCancelSubmodalOpen] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<CollectionNoteAttachment[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [savingNote, setSavingNote] = useState(false);

  // WhatsApp aberto no Container Central + seleção de thread no Container 01.d
  const [selectedThreadId, setSelectedThreadId] = useState<number | null>(null);
  const [waProvider, setWaProvider] = useState<'gotalk' | 'uazapi'>('uazapi');
  const [waMessageText, setWaMessageText] = useState('');
  const [selectedHsmId, setSelectedHsmId] = useState('');
  const [sendingWa, setSendingWa] = useState(false);

  // Feedbacks & Submodais internos
  const [modalError, setModalError] = useState('');
  const [modalFeedback, setModalFeedback] = useState('');
  const [previewDoc, setPreviewDoc] = useState<DocumentObject | null>(null);
  const [fallbackEditingTitle, setFallbackEditingTitle] = useState<FinancialTitle | null>(null);

  // Resumo Ivi IA + Ligações/Transcrições (Container 01.c)
  const [iviSummaryCache, setIviSummaryCache] = useState<Record<string, IviWhatsappSummaryPayload>>({});
  const [iviLoading, setIviLoading] = useState(false);
  const [iviError, setIviError] = useState('');
  const [clientCalls, setClientCalls] = useState<WhatsappCallLogItem[]>([]);
  const [callsLoading, setCallsLoading] = useState(false);

  // Seleção múltipla de títulos para PIX agrupado (sem abrir Boleto)
  const [selectedPixTitleIds, setSelectedPixTitleIds] = useState<number[]>([]);
  const [generatingBatchPix, setGeneratingBatchPix] = useState(false);
  const [activePixBatchModal, setActivePixBatchModal] = useState<SantanderPixBatchItem | null>(null);

  useEffect(() => {
    if (!open || !title) return;
    setSimInterestInput((Number(title.interestCents || 0) / 100).toFixed(2));
    setSimFineInput((Number(title.fineCents || 0) / 100).toFixed(2));
    setSimDiscountInput((Number(title.discountCents || 0) / 100).toFixed(2));
    setSimDueDate(toIsoDateInput(title.dueDate));
    setModalError('');
    setModalFeedback('');
  }, [open, title?.id]);

  useEffect(() => {
    if (!open || !client) return;
    setChannel('WHATSAPP');
    setNegotiationStatus('AGUARDANDO_CONTATO');
    setPrevNegotiationStatus('AGUARDANDO_CONTATO');
    setOtherStatusDetail('');
    setNextContactDate('');
    setNoteText('');
    setCancelRequestInfo(null);
    setCancelSubmodalOpen(false);
    setPendingAttachments([]);
    setSelectedThreadId(null);
    setWaMessageText('');
    setSelectedHsmId('');
    setPreviewDoc(null);
    setFallbackEditingTitle(null);
    setActivePixBatchModal(null);
    setIviError('');
    if (title) {
      const st = String(title.status || '').trim().toUpperCase();
      const closed = ['PAGO', 'CANCELADO', 'AGRUPADO', 'FATURA_GERADA'].includes(st);
      setSelectedPixTitleIds(closed ? [] : [title.id]);
    } else {
      setSelectedPixTitleIds([]);
    }
  }, [open, client?.id]);

  const clientAdmissions = useMemo(() => {
    if (!client) return [];
    return admissions
      .filter((a) => a.clientId === client.id)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }, [admissions, client]);

  const isTitleSelectableForPix = (t: FinancialTitle) => {
    const s = String(t.status || '').trim().toUpperCase();
    if (['PAGO', 'CANCELADO', 'AGRUPADO', 'FATURA_GERADA'].includes(s)) return false;
    const b = computeTitleFinancialBreakdown(t, settledByTitleMap);
    return b.balanceCents > 0;
  };

  const { overdueClientTitles, otherClientTitles } = useMemo(() => {
    const overdue: FinancialTitle[] = [];
    const others: FinancialTitle[] = [];
    const sorted = [...allClientTitles].sort((a, b) =>
      String(a.dueDate || '').localeCompare(String(b.dueDate || ''))
    );
    for (const t of sorted) {
      const s = String(t.status || '').trim().toUpperCase();
      const closed = ['PAGO', 'CANCELADO', 'AGRUPADO', 'FATURA_GERADA'].includes(s);
      const days = closed ? 0 : computeAgingDays(t.dueDate);
      if (!closed && days > 0) {
        overdue.push(t);
      } else {
        others.push(t);
      }
    }
    others.sort((a, b) => {
      const aClosed = ['PAGO', 'CANCELADO', 'AGRUPADO', 'FATURA_GERADA'].includes(
        String(a.status || '').toUpperCase()
      )
        ? 1
        : 0;
      const bClosed = ['PAGO', 'CANCELADO', 'AGRUPADO', 'FATURA_GERADA'].includes(
        String(b.status || '').toUpperCase()
      )
        ? 1
        : 0;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
    });
    return { overdueClientTitles: overdue, otherClientTitles: others };
  }, [allClientTitles]);

  // Limpa IDs que foram quitados após atualização
  useEffect(() => {
    const openSet = new Set(allClientTitles.filter(isTitleSelectableForPix).map((t) => t.id));
    setSelectedPixTitleIds((prev) => prev.filter((id) => openSet.has(id)));
  }, [allClientTitles]);

  const clientThreads = useMemo(() => {
    if (!client) return [];
    const digits = (client.whatsapp || client.phone || '').replace(/\D/g, '').slice(-8);
    return whatsappThreads
      .filter(
        (th) =>
          th.clientId === client.id ||
          (digits.length >= 8 && th.contactPhone.replace(/\D/g, '').endsWith(digits))
      )
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }, [whatsappThreads, client]);

  const activeThread = useMemo(() => {
    if (clientThreads.length === 0) return null;
    if (selectedThreadId) {
      const found = clientThreads.find((t) => t.id === selectedThreadId);
      if (found) return found;
    }
    return clientThreads[0];
  }, [clientThreads, selectedThreadId]);

  useEffect(() => {
    if (activeThread) {
      setWaProvider(activeThread.provider === 'gotalk' ? 'gotalk' : 'uazapi');
    } else {
      setWaProvider(gotalkChannels.some((c) => c.isActive) ? 'gotalk' : 'uazapi');
    }
  }, [activeThread?.id, gotalkChannels]);

  // Conversas do WhatsApp ordenadas DECRESCENTEMENTE (mais recentes primeiro — 01.d)
  const descendingThreadMessages = useMemo(() => {
    const clientThreadIds = new Set(clientThreads.map((t) => t.id));
    const list = activeThread
      ? whatsappMessages.filter((m) => m.threadId === activeThread.id)
      : whatsappMessages.filter((m) => clientThreadIds.has(m.threadId));
    return [...list].sort((a, b) => {
      const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return b.id - a.id;
    });
  }, [activeThread, clientThreads, whatsappMessages]);

  // Todas as mensagens do cliente ordenadas decrescentemente para transcrições de áudio (01.c)
  const audioTranscriptMessages = useMemo(() => {
    const clientThreadIds = new Set(clientThreads.map((t) => t.id));
    return whatsappMessages
      .filter((m) => clientThreadIds.has(m.threadId) && Boolean(m.iviAudioTranscript?.trim()))
      .sort((a, b) => {
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (Number.isFinite(diff) && diff !== 0) return diff;
        return b.id - a.id;
      });
  }, [clientThreads, whatsappMessages]);

  // Notas / último atendimento do cliente (01.c)
  const clientNotesDesc = useMemo(() => {
    if (!client) return [];
    return notes
      .filter((n) => n.clientId === client.id || (title && n.titleId === title.id))
      .sort((a, b) => {
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (Number.isFinite(diff) && diff !== 0) return diff;
        return b.id - a.id;
      });
  }, [notes, client, title]);

  const lastAttendanceNote = useMemo(() => {
    if (title) {
      const forTitle = clientNotesDesc.find((n) => n.titleId === title.id);
      if (forTitle) return forTitle;
    }
    return clientNotesDesc[0] || null;
  }, [clientNotesDesc, title]);

  const activeCase = useMemo(() => {
    if (!client || !title) return null;
    return (
      cases.find((c) => c.titleId === title.id) ||
      cases.find((c) => c.clientId === client.id && (c.conversationSummary || c.audioTranscript)) ||
      null
    );
  }, [cases, client, title]);

  // Carregar chamadas UaZapi e transcrições de áudio do cliente
  const fetchClientCalls = useCallback(async () => {
    if (!open || !client) return;
    setCallsLoading(true);
    try {
      const qs = new URLSearchParams();
      qs.set('clientId', String(client.id));
      const phone = toPlus55UnmaskedPhone(client.whatsapp || client.phone);
      if (phone) qs.set('phone', phone);
      if (activeThread?.id) qs.set('threadId', String(activeThread.id));
      const res = await apiFetch<{ calls?: WhatsappCallLogItem[] }>(
        `/api/whatsapp/uazapi/calls?${qs.toString()}`,
        { passive: true }
      );
      setClientCalls(res.calls || []);
    } catch {
      setClientCalls([]);
    } finally {
      setCallsLoading(false);
    }
  }, [open, client, activeThread?.id]);

  useEffect(() => {
    void fetchClientCalls();
  }, [fetchClientCalls]);

  const summaryKey = client ? `${client.id}-${activeThread?.id || 0}` : '';
  const currentIviSummary = summaryKey ? iviSummaryCache[summaryKey] : undefined;

  const fetchIviWhatsappSummary = useCallback(
    async (force = false) => {
      if (!client) return;
      const key = `${client.id}-${activeThread?.id || 0}`;
      if (!force && iviSummaryCache[key]) return;
      setIviLoading(true);
      setIviError('');
      try {
        const res = await apiFetch<IviWhatsappSummaryPayload>(
          '/api/collection/coordinator/whatsapp-summary',
          {
            method: 'POST',
            body: JSON.stringify({
              clientId: client.id,
              threadId: activeThread?.id,
            }),
          }
        );
        setIviSummaryCache((prev) => ({ ...prev, [key]: res }));
      } catch (err) {
        setIviError(err instanceof Error ? err.message : 'Erro ao consultar resumo da Ivi.');
      } finally {
        setIviLoading(false);
      }
    },
    [client, activeThread?.id, iviSummaryCache]
  );

  useEffect(() => {
    if (open && client && !currentIviSummary && !iviLoading) {
      void fetchIviWhatsappSummary(false);
    }
  }, [open, client, currentIviSummary, iviLoading, fetchIviWhatsappSummary]);

  const currentBreakdown = useMemo(() => {
    if (!title) {
      return {
        originalCents: 0,
        interestCents: 0,
        fineCents: 0,
        discountCents: 0,
        updatedCents: 0,
        receivedCents: 0,
        balanceCents: 0,
      };
    }
    return computeTitleFinancialBreakdown(title, settledByTitleMap);
  }, [title, settledByTitleMap]);

  const simulated = useMemo(() => {
    const interestCents = parseCurrencyInputToCents(simInterestInput);
    const fineCents = parseCurrencyInputToCents(simFineInput);
    const discountCents = parseCurrencyInputToCents(simDiscountInput);
    const updatedCents = Math.max(
      0,
      currentBreakdown.originalCents + interestCents + fineCents - discountCents
    );
    const balanceCents = Math.max(0, updatedCents - currentBreakdown.receivedCents);
    return { interestCents, fineCents, discountCents, updatedCents, balanceCents };
  }, [simInterestInput, simFineInput, simDiscountInput, currentBreakdown]);

  if (!open || !title || !client) return null;

  const threadMap = new Map(clientThreads.map((th) => [th.id, th]));
  const normStatus = String(title.status || 'ABERTO').trim().toUpperCase();
  const isFinalTitle = ['PAGO', 'CANCELADO', 'AGRUPADO', 'FATURA_GERADA'].includes(normStatus);
  const isBlockedClient = client.status === 'suspenso' || client.status === 'cancelado';
  const clientOpenTotalCents = allClientTitles
    .filter((t) => {
      const s = String(t.status || '').toUpperCase();
      return s !== 'PAGO' && s !== 'CANCELADO' && s !== 'AGRUPADO' && s !== 'FATURA_GERADA';
    })
    .reduce((acc, t) => acc + computeTitleFinancialBreakdown(t, settledByTitleMap).balanceCents, 0);

  const clientPhonePlus55 = toPlus55UnmaskedPhone(client.whatsapp || client.phone);
  const assignedCollab = title.assignedCollaboratorId
    ? collaborators.find((c) => c.id === title.assignedCollaboratorId)
    : undefined;

  const handleOpenTitleDetail = (t: FinancialTitle) => {
    if (onOpenTitle) {
      onOpenTitle(t);
    } else {
      setFallbackEditingTitle(t);
    }
  };

  const handleStatusSelect = (nextVal: string) => {
    if (nextVal === 'SOLICITA_CANCELAMENTO') {
      setPrevNegotiationStatus(negotiationStatus);
      setNegotiationStatus(nextVal);
      setCancelSubmodalOpen(true);
    } else {
      setNegotiationStatus(nextVal);
      setCancelRequestInfo(null);
    }
  };

  const handleApplySimulationToTitle = async () => {
    if (isFinalTitle || isBlockedClient) return;
    if (!simDueDate) {
      setModalError('Informe uma data de vencimento válida.');
      return;
    }
    setApplyingTitle(true);
    setModalError('');
    setModalFeedback('');
    try {
      await apiFetch(`/api/financial-titles/${title.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          titleScope: 'RECEBER',
          documentNumber: (title.documentNumber || title.titleCode || `TIT-${title.id}`).trim(),
          description: (
            title.description ||
            title.documentNumber ||
            title.titleCode ||
            `Título #${title.id}`
          ).trim(),
          dueDate: simDueDate,
          interestCents: simulated.interestCents,
          fineCents: simulated.fineCents,
          discountCents: simulated.discountCents,
          amountCents: simulated.updatedCents,
        }),
      });
      const msg = `Simulação aplicada ao título ${title.documentNumber || title.titleCode}: novo saldo ${formatBRL(
        simulated.balanceCents
      )}.`;
      setModalFeedback(msg);
      await onSaved(msg);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Erro ao aplicar simulação ao título.');
    } finally {
      setApplyingTitle(false);
    }
  };

  const handleUploadNoteAttachment = async (file: File) => {
    setUploadingAttachment(true);
    setModalError('');
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('clientId', String(client.id));
      if (title.admissionId) formData.append('admissionId', String(title.admissionId));
      formData.append('docCategory', 'comprovante');
      const token = getAuthToken();
      const resp = await fetch('/api/documents/upload', {
        method: 'POST',
        headers: {
          'x-unit-id': String(getActiveUnitHeader()),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: formData,
      });
      const json = await parseJsonResponse<{ document?: DocumentObject; error?: string }>(
        resp,
        'Falha ao enviar anexo ao Bucket da Invicta.'
      );
      if (!json.document) throw new Error(json.error || 'Falha ao enviar anexo.');
      const doc = json.document;
      setPendingAttachments((prev) => [
        ...prev,
        {
          id: `doc-${doc.id}`,
          name: doc.fileName,
          mimeType: doc.mimeType,
          sizeBytes: doc.sizeBytes,
          documentId: doc.id,
          storageUri: doc.storageUri || `/api/documents/${doc.id}/download`,
        },
      ]);
      await onSaved(`Anexo "${doc.fileName}" armazenado no Bucket da Invicta.`);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Erro ao anexar arquivo.');
    } finally {
      setUploadingAttachment(false);
    }
  };

  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteText.trim()) {
      setModalError('A descrição da nota/tratativa é obrigatória.');
      return;
    }
    if (negotiationStatus === 'OUTROS' && !otherStatusDetail.trim()) {
      setModalError('Especifique o detalhe do status "Outros".');
      return;
    }
    if (negotiationStatus === 'SOLICITA_CANCELAMENTO' && !cancelRequestInfo) {
      setCancelSubmodalOpen(true);
      return;
    }

    setSavingNote(true);
    setModalError('');
    setModalFeedback('');
    try {
      const debtSnapshot: CollectionDebtSnapshot = {
        originalCents: currentBreakdown.originalCents,
        interestCents: simulated.interestCents,
        fineCents: simulated.fineCents,
        discountCents: simulated.discountCents,
        balanceCents: simulated.balanceCents,
      };
      const effectiveCollabId = title.assignedCollaboratorId || defaultCollaboratorId || null;
      const res = await apiFetch<{
        note: CollectionNote;
        appointmentCreated?: boolean;
        appointmentError?: string | null;
        notificationsSentCount?: number;
      }>('/api/collection-notes', {
        method: 'POST',
        body: JSON.stringify({
          titleId: title.id,
          clientId: client.id,
          collaboratorId: effectiveCollabId,
          channel,
          negotiationStatus,
          otherStatusDetail: negotiationStatus === 'OUTROS' ? otherStatusDetail.trim() : '',
          nextContactDate:
            negotiationStatus === 'SOLICITA_CANCELAMENTO' ? '' : nextContactDate.trim(),
          note: noteText.trim(),
          debtSnapshotJson: debtSnapshot,
          attachmentsJson: pendingAttachments,
          cancelRequest:
            negotiationStatus === 'SOLICITA_CANCELAMENTO' ? cancelRequestInfo : null,
        }),
      });

      let feedbackMsg = 'Atendimento registrado com sucesso.';
      if (negotiationStatus === 'SOLICITA_CANCELAMENTO') {
        feedbackMsg = `Solicitação de cancelamento enviada à Coordenação (${
          res.notificationsSentCount || 1
        } notificação(ões)).`;
      } else if (nextContactDate && res.appointmentCreated) {
        feedbackMsg = `Atendimento salvo e retorno agendado para ${formatDueDateLocalBR(nextContactDate)}.`;
      }

      setNoteText('');
      setOtherStatusDetail('');
      setNextContactDate('');
      setPendingAttachments([]);
      if (negotiationStatus === 'SOLICITA_CANCELAMENTO') {
        setNegotiationStatus('AGUARDANDO_CONTATO');
        setCancelRequestInfo(null);
      }
      setModalFeedback(feedbackMsg);
      await onSaved(feedbackMsg);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Erro ao registrar atendimento.');
    } finally {
      setSavingNote(false);
    }
  };

  const ensureClientThread = async (preferredProvider?: 'uazapi' | 'gotalk'): Promise<WhatsappThread> => {
    const targetProvider = preferredProvider || waProvider;
    if (activeThread && activeThread.provider === targetProvider) {
      return activeThread;
    }
    const existingProviderThread = clientThreads.find((t) => t.provider === targetProvider);
    if (existingProviderThread) {
      setSelectedThreadId(existingProviderThread.id);
      return existingProviderThread;
    }
    const phone = clientPhonePlus55 || client.whatsapp || client.phone;
    if (!phone || phone.replace(/\D/g, '').length < 8) {
      throw new Error('Cliente sem telefone/WhatsApp válido cadastrado para iniciar conversa.');
    }
    const createdRes = await apiFetch<{ thread: WhatsappThread }>('/api/whatsapp/threads', {
      method: 'POST',
      body: JSON.stringify({
        clientId: client.id,
        contactName: client.fullName,
        contactPhone: phone,
        provider: targetProvider,
        unitId: title.unitId || client.unitId,
      }),
    });
    setSelectedThreadId(createdRes.thread.id);
    return createdRes.thread;
  };

  const handleSendWhatsappDirect = async (overrideMessage?: string) => {
    const textToSend = (overrideMessage !== undefined ? overrideMessage : waMessageText).trim();
    if (!textToSend) return;
    setSendingWa(true);
    setModalError('');
    setModalFeedback('');
    try {
      const targetThread = await ensureClientThread();
      await apiFetch(`/api/whatsapp/threads/${targetThread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          body: textToSend,
          contentType: 'text',
          direction: 'outbound',
        }),
      });
      if (overrideMessage === undefined) {
        setWaMessageText('');
      }
      setModalFeedback('Mensagem WhatsApp enviada e registrada na conversa.');
      await onSaved();
      void fetchIviWhatsappSummary(true);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Erro ao enviar mensagem WhatsApp.';
      setModalError(errMsg);
      throw err;
    } finally {
      setSendingWa(false);
    }
  };

  const togglePixTitleSelection = (titleId: number) => {
    setSelectedPixTitleIds((prev) =>
      prev.includes(titleId) ? prev.filter((id) => id !== titleId) : [...prev, titleId]
    );
  };

  const selectedPixTotalCents = allClientTitles
    .filter((t) => selectedPixTitleIds.includes(t.id) && isTitleSelectableForPix(t))
    .reduce((acc, t) => acc + computeTitleFinancialBreakdown(t, settledByTitleMap).balanceCents, 0);

  const handleEmitBatchPix = async (customIds?: number[]) => {
    const ids =
      customIds && customIds.length > 0
        ? customIds
        : selectedPixTitleIds.length > 0
        ? selectedPixTitleIds
        : !isFinalTitle
        ? [title.id]
        : [];
    if (ids.length === 0) {
      setModalError('Selecione ao menos 1 título em aberto para gerar o PIX.');
      return;
    }
    setGeneratingBatchPix(true);
    setModalError('');
    setModalFeedback('');
    try {
      const res = await apiFetch<SantanderPixBatchItem>('/api/santander/pix-batches/emit', {
        method: 'POST',
        body: JSON.stringify({
          titleIds: ids,
          chargeType: 'cobv',
        }),
      });
      setActivePixBatchModal(res);
      setModalFeedback(
        `PIX gerado para ${ids.length} título(s) · Total ${formatBRL(res.expectedTotalCents)} · Pronto para adicionar ao WhatsApp.`
      );
      await onSaved();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Erro ao gerar cobrança PIX.');
    } finally {
      setGeneratingBatchPix(false);
    }
  };

  const handleSendHsmDirect = async () => {
    if (!selectedHsmId) return;
    setSendingWa(true);
    setModalError('');
    setModalFeedback('');
    try {
      const targetThread = await ensureClientThread('gotalk');
      await apiFetch(`/api/whatsapp/threads/${targetThread.id}/send-hsm`, {
        method: 'POST',
        body: JSON.stringify({
          templateId: Number(selectedHsmId),
          channelDbId: gotalkChannels.find((c) => c.isActive)?.id,
          variables: { '1': client.fullName || '' },
        }),
      });
      setSelectedHsmId('');
      setModalFeedback('Template HSM enviado via WhatsApp.');
      await onSaved();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Erro ao disparar HSM.');
    } finally {
      setSendingWa(false);
    }
  };

  const callsWithTranscriptOrSummary = clientCalls.filter(
    (c) => Boolean(c.audioTranscript?.trim()) || Boolean(c.callSummary?.trim())
  );

  return (
    <div
      className={`fixed top-14 bottom-0 right-0 left-0 ${
        sidebarCollapsed ? 'lg:left-14' : 'lg:left-64'
      } z-[45] flex bg-slate-900/45 p-2 sm:p-3 dark:bg-slate-950/75 transition-all`}
      onClick={onClose}
    >
      <div
        className="w-full h-full rounded-xl border border-slate-200 bg-white shadow-2xl overflow-hidden flex flex-col dark:border-slate-700 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        {/* TOP HEADER DA FICHA DE COBRANÇA */}
        <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/90 flex flex-wrap items-center justify-between gap-2 shrink-0 dark:border-slate-700 dark:bg-slate-800/80">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-sm sm:text-base font-bold text-slate-900 truncate dark:text-slate-100">
                Ficha de Cobrança · {client.fullName}
              </h2>
              <span className="font-mono text-xs font-semibold text-slate-600 tabular-nums dark:text-slate-300">
                · Doc {title.documentNumber || title.titleCode}
              </span>
              <span className="font-mono text-xs font-bold text-red-700 tabular-nums dark:text-red-300">
                · Saldo {formatBRL(currentBreakdown.balanceCents)}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-mono text-slate-500 tabular-nums dark:text-slate-400">
              <span>CPF/CNPJ {client.cpfCnpj || '—'}</span>
              <span>·</span>
              <span>Venc. {formatDueDateLocalBR(title.dueDate)}</span>
              <span>·</span>
              <span>{translateTitleStatus(title.status)}</span>
              <span>·</span>
              <span>{translateCollectionSituation(title.collectionStatus)}</span>
              {assignedCollab && (
                <>
                  <span>·</span>
                  <span>Resp: {assignedCollab.name}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {(!isFinalTitle || selectedPixTitleIds.length > 0) && (
              <button
                type="button"
                disabled={generatingBatchPix || generatingPixTitleId === title.id}
                onClick={() => void handleEmitBatchPix()}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-800/70 dark:bg-emerald-950/60 dark:text-emerald-300 dark:hover:bg-emerald-900/60"
              >
                <QrCode className="w-3.5 h-3.5" />
                {generatingBatchPix
                  ? 'Gerando PIX...'
                  : selectedPixTitleIds.length > 1
                  ? `Gerar PIX (${selectedPixTitleIds.length})`
                  : 'Gerar PIX'}
              </button>
            )}
            {onOpenHistory && (
              <button
                type="button"
                onClick={() => onOpenHistory(title)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <History className="w-3.5 h-3.5" />
                Auditoria
              </button>
            )}
            {onOpenFullClientModal && (
              <button
                type="button"
                onClick={() => onOpenFullClientModal(client.id, 'dados', true)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <FolderOpen className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                Dados & Bucket
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <X className="w-3.5 h-3.5" />
              Fechar
            </button>
          </div>
        </div>

        {(modalError || modalFeedback) && (
          <div className="px-4 pt-2 shrink-0">
            {modalError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-800 dark:border-red-800/70 dark:bg-red-950/50 dark:text-red-300">
                {modalError}
              </div>
            )}
            {modalFeedback && !modalError && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-900 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-300">
                {modalFeedback}
              </div>
            )}
          </div>
        )}

        {/* CORPO DIVIDIDO EM 4 CONTAINERS (01.a | 01.b | 01.c | 01.d) */}
        <div className="flex-1 min-h-0 p-3 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[1.05fr_1.45fr_1.05fr_1.2fr] gap-3 overflow-y-auto xl:overflow-hidden">
          {/* ================================================================= */}
          {/* 01.a CONTAINER ESQUERDO: Dados do Cliente + Contratos + Títulos   */}
          {/* ================================================================= */}
          <section className="rounded-xl border border-slate-200 bg-slate-50/40 flex flex-col min-h-[420px] xl:min-h-0 overflow-hidden dark:border-slate-700 dark:bg-slate-800/40">
            <div className="px-3.5 py-2.5 border-b border-slate-200 bg-white flex items-center justify-between shrink-0 dark:border-slate-700 dark:bg-slate-900">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-slate-100">
                <User className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
                Cliente, Contratos & Títulos
              </div>
              <span className="font-mono text-[11px] font-bold text-red-700 tabular-nums dark:text-red-300">
                Carteira: {formatBRL(clientOpenTotalCents)}
              </span>
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-3.5 text-xs">
              {isBlockedClient && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-[11px] text-red-900 dark:border-red-800/70 dark:bg-red-950/60 dark:text-red-300">
                  <div className="font-bold flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                    Cadastro {client.status.toUpperCase()}
                  </div>
                  {(client.suspensionReason || client.cancelledReason) && (
                    <p className="mt-1">{client.suspensionReason || client.cancelledReason}</p>
                  )}
                </div>
              )}

              {/* Dados Cadastrais */}
              <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-2 dark:border-slate-700 dark:bg-slate-900">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">Nome / Razão Social</div>
                  <div className="font-semibold text-slate-900 dark:text-slate-100">{client.fullName}</div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">CPF / CNPJ</div>
                    <div className="font-mono text-[11px] text-slate-800 dark:text-slate-200">
                      {client.cpfCnpj || '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">WhatsApp / Tel.</div>
                    <div className="font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                      {clientPhonePlus55 || client.whatsapp || client.phone || '—'}
                    </div>
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">E-mail</div>
                  <div className="text-[11px] text-slate-700 break-all dark:text-slate-200">
                    {client.email || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">Localização</div>
                  <div className="text-[11px] text-slate-700 dark:text-slate-200">
                    {[client.address, client.city, client.state].filter(Boolean).join(' · ') || '—'}
                  </div>
                </div>
              </div>

              {/* Ação de Geração PIX Multi-Títulos */}
              {selectedPixTitleIds.length > 0 && (
                <div className="rounded-lg border border-emerald-300 bg-emerald-50/90 p-2.5 space-y-2 dark:border-emerald-800/80 dark:bg-emerald-950/40">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold text-emerald-950 dark:text-emerald-200">
                      {selectedPixTitleIds.length} título(s) marcado(s) p/ PIX
                    </span>
                    <span className="font-mono font-bold text-emerald-800 tabular-nums dark:text-emerald-300">
                      {formatBRL(selectedPixTotalCents)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={generatingBatchPix}
                      onClick={() => void handleEmitBatchPix()}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <QrCode className="w-3.5 h-3.5" />
                      {generatingBatchPix
                        ? 'Gerando PIX...'
                        : `Gerar PIX (${selectedPixTitleIds.length}) p/ WhatsApp`}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedPixTitleIds([])}
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      Limpar
                    </button>
                  </div>
                </div>
              )}

              {/* 01: PRIMEIRO TÍTULOS VENCIDOS, DEPOIS DEMAIS TÍTULOS */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display text-[11px] font-bold uppercase tracking-wider text-red-700 dark:text-red-300">
                    Títulos Vencidos ({overdueClientTitles.length})
                  </span>
                  {overdueClientTitles.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedPixTitleIds(
                          overdueClientTitles.filter(isTitleSelectableForPix).map((t) => t.id)
                        )
                      }
                      className="text-[10px] font-semibold text-emerald-700 hover:underline dark:text-emerald-300"
                    >
                      Marcar vencidos p/ PIX
                    </button>
                  )}
                </div>

                {overdueClientTitles.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-200 bg-white p-2.5 text-center text-[11px] text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
                    Nenhum título vencido para este cliente.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {overdueClientTitles.map((item) => {
                      const isActive = item.id === title.id;
                      const b = computeTitleFinancialBreakdown(item, settledByTitleMap);
                      const days = computeAgingDays(item.dueDate);
                      const selectable = isTitleSelectableForPix(item);
                      const checked = selectedPixTitleIds.includes(item.id);
                      return (
                        <div
                          key={item.id}
                          onClick={() => onSelectTitle(item)}
                          onDoubleClick={() => handleOpenTitleDetail(item)}
                          title="Clique para focar · Marque para gerar PIX agrupado · Duplo clique para abrir o título"
                          className={`rounded-lg border p-2.5 cursor-pointer transition-colors ${
                            isActive
                              ? 'border-red-500 bg-red-50/60 dark:border-red-500 dark:bg-red-950/30'
                              : checked
                              ? 'border-emerald-400 bg-emerald-50/40 dark:border-emerald-700 dark:bg-emerald-950/20'
                              : 'border-red-200 bg-white hover:border-red-300 dark:border-red-900/60 dark:bg-slate-900 dark:hover:border-red-700'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              {selectable && (
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={() => togglePixTitleSelection(item.id)}
                                  aria-label={`Selecionar título ${item.documentNumber || item.titleCode} para PIX`}
                                  className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer shrink-0"
                                />
                              )}
                              <span className="font-mono font-bold text-[11px] text-slate-900 truncate dark:text-slate-100">
                                {item.documentNumber || item.titleCode}
                                {item.totalInstallments > 1
                                  ? ` (${item.installmentNumber}/${item.totalInstallments})`
                                  : ''}
                              </span>
                            </div>
                            <span className="font-mono font-bold text-[11px] tabular-nums shrink-0 text-red-600 dark:text-red-400">
                              {formatBRL(b.balanceCents)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-[10px] font-mono text-slate-500 dark:text-slate-400">
                            <span>
                              Venc. {formatDueDateLocalBR(item.dueDate)} ·{' '}
                              <strong className="text-red-600 dark:text-red-400">{days}d atraso</strong>
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenTitleDetail(item);
                              }}
                              className="inline-flex items-center gap-0.5 font-sans font-semibold text-blue-700 hover:underline dark:text-blue-300"
                            >
                              <FileText className="w-2.5 h-2.5" />
                              Abrir
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {otherClientTitles.length > 0 && (
                  <div className="pt-1 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-display text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                        Demais Títulos ({otherClientTitles.length})
                      </span>
                      <span className="text-[10px] text-slate-400">2 cliques abre o título</span>
                    </div>
                    <div className="space-y-1.5">
                      {otherClientTitles.map((item) => {
                        const isActive = item.id === title.id;
                        const itemSt = String(item.status || 'ABERTO').toUpperCase();
                        const b = computeTitleFinancialBreakdown(item, settledByTitleMap);
                        const selectable = isTitleSelectableForPix(item);
                        const checked = selectedPixTitleIds.includes(item.id);
                        return (
                          <div
                            key={item.id}
                            onClick={() => onSelectTitle(item)}
                            onDoubleClick={() => handleOpenTitleDetail(item)}
                            title="Clique para focar · Marque para gerar PIX agrupado · Duplo clique para abrir o título"
                            className={`rounded-lg border p-2.5 cursor-pointer transition-colors ${
                              isActive
                                ? 'border-slate-900 bg-slate-900/5 dark:border-emerald-500 dark:bg-emerald-950/30'
                                : checked
                                ? 'border-emerald-400 bg-emerald-50/40 dark:border-emerald-700 dark:bg-emerald-950/20'
                                : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-slate-600'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                {selectable && (
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={() => togglePixTitleSelection(item.id)}
                                    aria-label={`Selecionar título ${item.documentNumber || item.titleCode} para PIX`}
                                    className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer shrink-0"
                                  />
                                )}
                                <span className="font-mono font-bold text-[11px] text-slate-900 truncate dark:text-slate-100">
                                  {item.documentNumber || item.titleCode}
                                  {item.totalInstallments > 1
                                    ? ` (${item.installmentNumber}/${item.totalInstallments})`
                                    : ''}
                                </span>
                              </div>
                              <span
                                className={`font-mono font-bold text-[11px] tabular-nums shrink-0 ${
                                  itemSt === 'PAGO'
                                    ? 'text-emerald-700 dark:text-emerald-300'
                                    : 'text-slate-900 dark:text-slate-100'
                                }`}
                              >
                                {formatBRL(b.balanceCents)}
                              </span>
                            </div>
                            <div className="mt-1 flex items-center justify-between gap-2 text-[10px] font-mono text-slate-500 dark:text-slate-400">
                              <span>
                                Venc. {formatDueDateLocalBR(item.dueDate)} · {translateTitleStatus(item.status)}
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenTitleDetail(item);
                                }}
                                className="inline-flex items-center gap-0.5 font-sans font-semibold text-blue-700 hover:underline dark:text-blue-300"
                              >
                                <FileText className="w-2.5 h-2.5" />
                                Abrir
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* DEPOIS: Admissões / Contratos (Duplo clique abre Ficha) */}
              <div className="space-y-1.5 pt-1 border-t border-slate-200 dark:border-slate-700">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                    Admissões / Contratos ({clientAdmissions.length})
                  </span>
                  <span className="text-[10px] text-slate-400">Duplo clique p/ abrir</span>
                </div>
                {clientAdmissions.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-200 bg-white p-2.5 text-center text-[11px] text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
                    Nenhum contrato vinculado.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {clientAdmissions.map((adm) => (
                      <div
                        key={adm.id}
                        onDoubleClick={() => {
                          if (!canVerFicha) {
                            setModalError('Sem permissão para visualizar a Ficha de Admissão.');
                            return;
                          }
                          onOpenAdmission(adm);
                        }}
                        title="Duplo clique para abrir este contrato"
                        className="rounded-lg border border-slate-200 bg-white p-2.5 cursor-pointer hover:border-slate-400 transition-colors dark:border-slate-700 dark:bg-slate-900 dark:hover:border-slate-500"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-bold text-[11px] text-slate-900 dark:text-slate-100">
                            {adm.contractNumber || adm.protocolCode}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (!canVerFicha) {
                                setModalError('Sem permissão para visualizar a Ficha de Admissão.');
                                return;
                              }
                              onOpenAdmission(adm);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            <Eye className="w-3 h-3" />
                            Abrir
                          </button>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center justify-between gap-1 text-[10px] text-slate-500 font-mono tabular-nums dark:text-slate-400">
                          <span>{adm.status}</span>
                          <span>
                            {adm.debtPaidInstallments ?? 0}/{adm.debtTotalInstallments ?? 0} parc ·{' '}
                            {formatBRL(adm.serviceFeeCents || adm.debtAmountCents)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* ================================================================= */}
          {/* 01.b CONTAINER CENTRAL: Atendimento + Voz (sem vídeo) + WhatsApp   */}
          {/* ================================================================= */}
          <section className="rounded-xl border border-slate-200 bg-white flex flex-col min-h-[460px] xl:min-h-0 overflow-hidden dark:border-slate-700 dark:bg-slate-900">
            <div className="px-3.5 py-2.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2 shrink-0 dark:border-slate-700 dark:bg-slate-800/60">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-slate-100">
                <Phone className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                Detalhamento do Atendimento
              </div>
              <button
                type="button"
                onClick={() => setSimExpanded((p) => !p)}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Calculator className="w-3 h-3" />
                Simulação
                {simExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-3.5 space-y-3.5 text-xs">
              {/* Simulação & Negociação (colapsável para manter foco no atendimento) */}
              {simExpanded && (
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5 dark:border-slate-700 dark:bg-slate-800/60">
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                    <span className="text-slate-500 dark:text-slate-400">
                      Orig: <strong className="text-slate-900 dark:text-slate-100">{formatBRL(currentBreakdown.originalCents)}</strong>
                    </span>
                    <span className="text-slate-500 dark:text-slate-400">
                      Saldo: <strong className="text-red-600 dark:text-red-400">{formatBRL(simulated.balanceCents)}</strong>
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                        Juros (R$)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={simInterestInput}
                        onChange={(e) => setSimInterestInput(e.target.value)}
                        disabled={isFinalTitle || isBlockedClient}
                        className="w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs font-mono tabular-nums dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                        Multa (R$)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={simFineInput}
                        onChange={(e) => setSimFineInput(e.target.value)}
                        disabled={isFinalTitle || isBlockedClient}
                        className="w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs font-mono tabular-nums dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                        Desconto (R$)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={simDiscountInput}
                        onChange={(e) => setSimDiscountInput(e.target.value)}
                        disabled={isFinalTitle || isBlockedClient}
                        className="w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs font-mono tabular-nums dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                        Novo Vencimento
                      </label>
                      <input
                        type="date"
                        value={simDueDate}
                        onChange={(e) => setSimDueDate(e.target.value)}
                        disabled={isFinalTitle || isBlockedClient}
                        className="w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs font-mono tabular-nums dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={applyingTitle || isFinalTitle || isBlockedClient}
                    onClick={() => void handleApplySimulationToTitle()}
                    className="w-full rounded-lg border border-slate-900 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-900 hover:bg-slate-900 hover:text-white disabled:opacity-40 dark:border-emerald-500 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-emerald-600"
                  >
                    {applyingTitle ? 'Aplicando...' : 'Aplicar Simulação ao Título'}
                  </button>
                </div>
              )}

              {/* Contato por WhatsApp ABERTO diretamente no Container Central */}
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3 space-y-2.5 dark:border-emerald-800/70 dark:bg-emerald-950/30">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-emerald-900 dark:text-emerald-300">
                    <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                    Contato WhatsApp · Aberto
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300">
                      {clientPhonePlus55 || 'Sem telefone'}
                    </span>
                    <select
                      value={waProvider}
                      onChange={(e) => {
                        const nextProv = e.target.value === 'gotalk' ? 'gotalk' : 'uazapi';
                        setWaProvider(nextProv);
                        const match = clientThreads.find((t) => t.provider === nextProv);
                        if (match) setSelectedThreadId(match.id);
                      }}
                      title="Selecionar canal isolado (UaZapi ou GoTalk)"
                      className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-mono dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    >
                      <option value="uazapi">UaZapi</option>
                      <option value="gotalk">GoTalk</option>
                    </select>
                  </div>
                </div>

                <div className="flex items-start gap-1.5">
                  <textarea
                    rows={waMessageText.includes('\n') ? 4 : 2}
                    value={waMessageText}
                    onChange={(e) => setWaMessageText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && waMessageText.trim() && !sendingWa) {
                        e.preventDefault();
                        void handleSendWhatsappDirect();
                      }
                    }}
                    placeholder="Escreva uma mensagem WhatsApp ou gere o PIX para inserir o código aqui..."
                    className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                  <button
                    type="button"
                    disabled={sendingWa || !waMessageText.trim()}
                    onClick={() => void handleSendWhatsappDirect()}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-45 shrink-0"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Enviar
                  </button>
                </div>

                {gotalkHsmTemplates.length > 0 && waProvider === 'gotalk' && (
                  <div className="flex items-center gap-1.5">
                    <select
                      value={selectedHsmId}
                      onChange={(e) => setSelectedHsmId(e.target.value)}
                      className="flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    >
                      <option value="">Template HSM (GoTalk Oficial)...</option>
                      {gotalkHsmTemplates.map((t) => (
                        <option key={t.id} value={String(t.id)}>
                          {t.templateName}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={sendingWa || !selectedHsmId}
                      onClick={() => void handleSendHsmDirect()}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
                    >
                      Disparar HSM
                    </button>
                  </div>
                )}
              </div>

              {/* Ligação de Voz UaZapi (SEM opção de Vídeo) */}
              <UazapiCallPanel
                client={client}
                thread={activeThread}
                allowVideo={false}
                onCallLogged={async () => {
                  await fetchClientCalls();
                  await onSaved();
                }}
              />

              {/* Formulário Registrar Contato */}
              <form onSubmit={handleSaveContact} className="space-y-2.5 pt-1 border-t border-slate-100 dark:border-slate-800">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">Registrar Contato</span>
                  <span className="text-[10px] text-slate-400">Grava snapshot da dívida</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                      Canal *
                    </label>
                    <select
                      value={channel}
                      onChange={(e) => setChannel(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    >
                      <option value="WHATSAPP">WhatsApp</option>
                      <option value="TELEFONE">Telefone</option>
                      <option value="EMAIL">E-mail</option>
                      <option value="PRESENCIAL">Presencial</option>
                      <option value="OUTROS">Outros</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                      Status da Negociação *
                    </label>
                    <select
                      value={negotiationStatus}
                      onChange={(e) => handleStatusSelect(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    >
                      <option value="AGUARDANDO_CONTATO">Aguardando Contato</option>
                      <option value="ENCAMINHOU_BOLETO">Encaminhou Boleto</option>
                      <option value="RECUSA_DIVIDA">Recusa Dívida</option>
                      <option value="FECHADA">Negociação Fechada</option>
                      <option value="OUTROS">Outros</option>
                      <option value="SOLICITA_CANCELAMENTO">Solicita Cancelamento</option>
                    </select>
                  </div>
                </div>

                {negotiationStatus === 'OUTROS' && (
                  <input
                    type="text"
                    required
                    value={otherStatusDetail}
                    onChange={(e) => setOtherStatusDetail(e.target.value)}
                    placeholder="Especifique o status..."
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                )}

                {negotiationStatus === 'SOLICITA_CANCELAMENTO' && cancelRequestInfo && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-2 text-[11px] flex items-center justify-between gap-2 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-300">
                    <span className="truncate">
                      Cancelamento: {cancelRequestInfo.admissionContract || 'Contrato'} (
                      {formatDueDateLocalBR(cancelRequestInfo.requestDate)})
                    </span>
                    <button
                      type="button"
                      onClick={() => setCancelSubmodalOpen(true)}
                      className="font-semibold underline shrink-0"
                    >
                      Alterar
                    </button>
                  </div>
                )}

                {negotiationStatus !== 'SOLICITA_CANCELAMENTO' && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-0.5 dark:text-slate-300">
                      Próximo Contato (Agenda)
                    </label>
                    <input
                      type="date"
                      value={nextContactDate}
                      onChange={(e) => setNextContactDate(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                  </div>
                )}

                <div>
                  <div className="flex items-center justify-between mb-0.5">
                    <label className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      Nota / Tratativa Realizada *
                    </label>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const clip = await navigator.clipboard.readText();
                          if (clip) setNoteText((p) => (p ? `${p}\n${clip}` : clip));
                        } catch {
                          // clipboard blocked
                        }
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
                    >
                      <ClipboardPaste className="w-3 h-3" />
                      Colar
                    </button>
                  </div>
                  <textarea
                    rows={3}
                    required
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                    placeholder="Descreva os termos acordados, objeções, previsão de pagamento..."
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      Anexos (Bucket da Invicta)
                    </span>
                    <label className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 hover:text-slate-900 cursor-pointer dark:text-slate-200 dark:hover:text-white">
                      <Paperclip className="w-3 h-3" />
                      {uploadingAttachment ? 'Enviando...' : 'Anexar arquivo'}
                      <input
                        type="file"
                        className="hidden"
                        disabled={uploadingAttachment}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void handleUploadNoteAttachment(f);
                          e.currentTarget.value = '';
                        }}
                      />
                    </label>
                  </div>
                  {pendingAttachments.length > 0 && (
                    <div className="space-y-1">
                      {pendingAttachments.map((att) => (
                        <div
                          key={att.id}
                          className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-800/70"
                        >
                          <span className="truncate">{att.name}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setPendingAttachments((p) => p.filter((x) => x.id !== att.id))
                            }
                            className="text-slate-400 hover:text-red-600"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={savingNote || uploadingAttachment || !noteText.trim()}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-45 dark:bg-emerald-600 dark:hover:bg-emerald-500"
                >
                  <Send className="w-3.5 h-3.5" />
                  {savingNote ? 'Salvando...' : 'Salvar Atendimento & Integrações'}
                </button>
              </form>
            </div>
          </section>

          {/* ================================================================= */}
          {/* 01.c CONTAINER À DIREITA DO CENTRAL: Último Atendimento + Ivi/Sing */}
          {/* ================================================================= */}
          <section className="rounded-xl border border-slate-200 bg-slate-50/40 flex flex-col min-h-[420px] xl:min-h-0 overflow-hidden dark:border-slate-700 dark:bg-slate-800/40">
            <div className="px-3.5 py-2.5 border-b border-slate-200 bg-white flex items-center justify-between gap-2 shrink-0 dark:border-slate-700 dark:bg-slate-900">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-slate-100">
                <Bot className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                Resumos & Transcrições
              </div>
              <button
                type="button"
                disabled={iviLoading || callsLoading}
                onClick={() => {
                  void fetchIviWhatsappSummary(true);
                  void fetchClientCalls();
                }}
                title="Atualizar resumos e transcrições"
                className="p-1 rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`w-3 h-3 ${iviLoading || callsLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
              {/* Bloco 1: Resumo das conversas do último atendimento */}
              <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-1.5 dark:border-slate-700 dark:bg-slate-900">
                <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1.5 dark:border-slate-800">
                  <span className="font-display text-[11px] font-bold uppercase tracking-wider text-slate-600 flex items-center gap-1 dark:text-slate-300">
                    <Clock className="w-3 h-3" />
                    Último Atendimento
                  </span>
                  {lastAttendanceNote && (
                    <span className="font-mono text-[10px] text-slate-400">
                      {formatDateTimeBR(lastAttendanceNote.createdAt)}
                    </span>
                  )}
                </div>

                {lastAttendanceNote ? (
                  <div className="space-y-1">
                    <div className="text-[11px] text-slate-600 dark:text-slate-300">
                      <strong className="text-slate-900 dark:text-slate-100">
                        {lastAttendanceNote.collaboratorName || 'Operador'}
                      </strong>{' '}
                      · {formatChannelLabel(lastAttendanceNote.channel)} ·{' '}
                      <span className="font-medium">
                        {formatNegotiationStatusLabel(
                          lastAttendanceNote.negotiationStatus,
                          lastAttendanceNote.otherStatusDetail
                        )}
                      </span>
                    </div>
                    <p className="text-slate-800 whitespace-pre-wrap leading-relaxed dark:text-slate-100">
                      {lastAttendanceNote.note}
                    </p>
                    {lastAttendanceNote.nextContactDate && (
                      <div className="text-[10px] font-mono text-amber-700 dark:text-amber-300">
                        Próx. contato: {formatDueDateLocalBR(lastAttendanceNote.nextContactDate)}
                      </div>
                    )}
                  </div>
                ) : activeCase?.conversationSummary ? (
                  <p className="text-slate-700 whitespace-pre-wrap leading-relaxed dark:text-slate-200">
                    {activeCase.conversationSummary}
                  </p>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    Nenhum atendimento anterior registrado para este título/cliente.
                  </p>
                )}

                {activeCase?.conversationSummary && lastAttendanceNote && (
                  <div className="mt-1.5 pt-1.5 border-t border-slate-100 text-[11px] text-slate-600 dark:border-slate-800 dark:text-slate-300">
                    <strong className="text-slate-800 dark:text-slate-100">Síntese do Caso:</strong>{' '}
                    {activeCase.conversationSummary}
                  </div>
                )}
              </div>

              {/* Bloco 2: Resumo Ivi IA das conversas no WhatsApp */}
              <div className="rounded-lg border border-blue-200 bg-white p-3 space-y-2 dark:border-blue-800/70 dark:bg-slate-900">
                <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1.5 dark:border-slate-800">
                  <span className="font-display text-[11px] font-bold uppercase tracking-wider text-blue-700 flex items-center gap-1 dark:text-blue-300">
                    <Sparkles className="w-3 h-3" />
                    Resumo Ivi · WhatsApp
                  </span>
                  {currentIviSummary && (
                    <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {currentIviSummary.sentiment}
                    </span>
                  )}
                </div>

                {iviLoading && !currentIviSummary ? (
                  <div className="py-3 text-[11px] text-slate-500 dark:text-slate-400">
                    Ivi analisando conversas e áudios do WhatsApp...
                  </div>
                ) : iviError ? (
                  <div className="rounded border border-red-200 bg-red-50 p-2 text-[11px] text-red-800 dark:border-red-800/70 dark:bg-red-950/50 dark:text-red-300">
                    {iviError}
                  </div>
                ) : currentIviSummary ? (
                  <div className="space-y-2 text-[11px]">
                    <p className="text-slate-800 leading-relaxed dark:text-slate-100">
                      {currentIviSummary.summary}
                    </p>
                    {currentIviSummary.commitments.length > 0 && (
                      <div>
                        <div className="font-bold text-slate-700 dark:text-slate-200">
                          Compromissos / Sinais:
                        </div>
                        <ul className="list-disc pl-4 space-y-0.5 text-slate-600 dark:text-slate-300">
                          {currentIviSummary.commitments.map((c, idx) => (
                            <li key={idx}>{c}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <div className="rounded border border-blue-100 bg-blue-50/70 p-2 text-blue-950 dark:border-blue-800/70 dark:bg-blue-950/50 dark:text-blue-300">
                      <span className="block text-[10px] font-bold uppercase">Próxima Ação Sugerida</span>
                      {currentIviSummary.recommendedNextStep}
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-400">
                    Clique em atualizar para gerar o resumo do WhatsApp.
                  </div>
                )}
              </div>

              {/* Bloco 3: Transcrições de Áudio no WhatsApp & Ligações */}
              <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-2 dark:border-slate-700 dark:bg-slate-900">
                <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1.5 dark:border-slate-800">
                  <span className="font-display text-[11px] font-bold uppercase tracking-wider text-slate-600 flex items-center gap-1 dark:text-slate-300">
                    <FileAudio className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                    Transcrições de Áudio (
                    {audioTranscriptMessages.length +
                      callsWithTranscriptOrSummary.length +
                      (activeCase?.audioTranscript ? 1 : 0)}
                    )
                  </span>
                </div>

                {audioTranscriptMessages.length === 0 &&
                callsWithTranscriptOrSummary.length === 0 &&
                !activeCase?.audioTranscript ? (
                  <p className="text-[11px] text-slate-400">
                    Nenhuma transcrição de áudio registrada no WhatsApp ou ligações até o momento.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {callsWithTranscriptOrSummary.map((c) => (
                      <div
                        key={`call-${c.id}`}
                        className="rounded border border-slate-200 bg-slate-50/70 p-2 space-y-1 text-[11px] dark:border-slate-700 dark:bg-slate-800/60"
                      >
                        <div className="flex items-center justify-between font-mono text-[10px] text-slate-500 dark:text-slate-400">
                          <span>Ligação UaZapi · {c.initiatedByName || 'Operador'}</span>
                          <span>{formatDateTimeBR(c.createdAt)}</span>
                        </div>
                        {c.callSummary && (
                          <div className="text-slate-800 dark:text-slate-100">
                            <strong>Resumo:</strong> {c.callSummary}
                          </div>
                        )}
                        {c.audioTranscript && (
                          <div className="text-slate-600 whitespace-pre-wrap dark:text-slate-300">
                            <strong>Transcrição:</strong> {c.audioTranscript}
                          </div>
                        )}
                      </div>
                    ))}

                    {audioTranscriptMessages.map((m) => (
                      <div
                        key={`aud-${m.id}`}
                        className="rounded border border-blue-100 bg-blue-50/50 p-2 space-y-1 text-[11px] dark:border-blue-800/60 dark:bg-blue-950/35"
                      >
                        <div className="flex items-center justify-between font-mono text-[10px] text-blue-700 dark:text-blue-300">
                          <span>
                            Áudio WhatsApp ·{' '}
                            {m.senderName || m.operatorName || (m.direction === 'outbound' ? 'Operador' : 'Cliente')}
                          </span>
                          <span>{formatDateTimeBR(m.createdAt)}</span>
                        </div>
                        <p className="text-slate-800 whitespace-pre-wrap dark:text-slate-100">
                          {m.iviAudioTranscript}
                        </p>
                      </div>
                    ))}

                    {activeCase?.audioTranscript && (
                      <div className="rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-200">
                        <strong className="block text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">
                          Transcrição Registrada no Caso
                        </strong>
                        {activeCase.audioTranscript}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* ================================================================= */}
          {/* 01.d CONTAINER DIREITO: Conversas WhatsApp (Ordem Decrescente)    */}
          {/* ================================================================= */}
          <section className="rounded-xl border border-slate-200 bg-slate-50/40 flex flex-col min-h-[420px] xl:min-h-0 overflow-hidden dark:border-slate-700 dark:bg-slate-800/40">
            <div className="px-3.5 py-2.5 border-b border-slate-200 bg-white space-y-1.5 shrink-0 dark:border-slate-700 dark:bg-slate-900">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-slate-100">
                  <MessageSquare className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  Conversas WhatsApp ({descendingThreadMessages.length})
                </div>
                <span className="font-mono text-[10px] text-slate-400">Mais recentes primeiro</span>
              </div>

              {clientThreads.length > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <select
                    value={activeThread ? String(activeThread.id) : ''}
                    onChange={(e) => setSelectedThreadId(Number(e.target.value))}
                    className="w-full rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-mono text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  >
                    {clientThreads.map((th) => (
                      <option key={th.id} value={String(th.id)}>
                        {th.provider.toUpperCase()} · {th.operatorName || 'Sem op.'} ·{' '}
                        {toPlus55UnmaskedPhone(th.contactPhone) || th.contactPhone}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => void onSaved()}
                    title="Recarregar mensagens"
                    className="p-1 rounded border border-slate-200 text-slate-600 hover:bg-slate-100 shrink-0 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <RefreshCw className="w-3 h-3" />
                  </button>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-2 text-xs">
              {descendingThreadMessages.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 bg-white p-6 text-center text-[11px] text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
                  Nenhuma conversa WhatsApp registrada para este cliente ainda. Use o painel central para enviar a primeira mensagem.
                </div>
              ) : (
                descendingThreadMessages.map((m) => {
                  const isOutbound = m.direction === 'outbound';
                  const thObj = threadMap.get(m.threadId);
                  return (
                    <div
                      key={m.id}
                      className={`rounded-lg border p-2.5 space-y-1 ${
                        isOutbound
                          ? 'border-emerald-200 bg-emerald-50/70 dark:border-emerald-800/70 dark:bg-emerald-950/35'
                          : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-slate-500 dark:text-slate-400">
                        <span className="font-semibold truncate text-slate-700 dark:text-slate-200">
                          {isOutbound ? '↗ ' : '↙ '}
                          {m.senderName || m.operatorName || (isOutbound ? 'Operador' : client.fullName)}
                          {thObj ? ` · ${thObj.provider.toUpperCase()}` : ''}
                        </span>
                        <span className="shrink-0 tabular-nums">{formatDateTimeBR(m.createdAt)}</span>
                      </div>

                      {m.operatorName && m.operatorName !== m.senderName && (
                        <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                          Operador: {m.operatorName}
                        </div>
                      )}

                      {m.body && (
                        <p className="text-slate-900 whitespace-pre-wrap leading-relaxed dark:text-slate-100">
                          {m.body}
                        </p>
                      )}

                      {m.iviAudioTranscript && (
                        <div className="rounded border border-blue-200 bg-blue-50/80 px-2 py-1 text-[11px] text-blue-950 dark:border-blue-800/70 dark:bg-blue-950/50 dark:text-blue-300">
                          <strong>Transcrição Áudio:</strong> {m.iviAudioTranscript}
                        </div>
                      )}

                      {(m.attachmentName || m.mediaStorageUri) && (
                        <div className="flex items-center justify-between gap-2 pt-1 text-[10px] font-mono text-slate-600 dark:text-slate-300">
                          <span className="truncate">Anexo: {m.attachmentName || 'Mídia'}</span>
                          {(m.mediaStorageUri || m.attachmentUrl) && (
                            <button
                              type="button"
                              onClick={() => {
                                const uri = m.mediaStorageUri || m.attachmentUrl || '';
                                if (uri.startsWith('/api/')) {
                                  void downloadAuthenticatedUri(uri, m.attachmentName || `anexo_${m.id}`);
                                }
                              }}
                              className="inline-flex items-center gap-1 text-blue-700 font-semibold hover:underline shrink-0 dark:text-blue-300"
                            >
                              <Download className="w-3 h-3" />
                              Baixar
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>

        {/* Submodais empilhados acima (z-50 / z-[70]) */}
        <CancelRequestSubmodal
          open={cancelSubmodalOpen}
          client={client}
          admissions={admissions}
          initialValue={cancelRequestInfo}
          defaultContract={title.documentNumber || title.titleCode}
          onConfirm={(info) => {
            setCancelRequestInfo(info);
            setNegotiationStatus('SOLICITA_CANCELAMENTO');
            setCancelSubmodalOpen(false);
          }}
          onCancel={() => {
            setCancelSubmodalOpen(false);
            if (!cancelRequestInfo) {
              setNegotiationStatus(prevNegotiationStatus || 'AGUARDANDO_CONTATO');
            }
          }}
        />

        {previewDoc && (
          <AuthenticatedBucketViewer doc={previewDoc} onClose={() => setPreviewDoc(null)} />
        )}

        {!onOpenTitle && fallbackEditingTitle && (
          <EditTitleModal
            title={fallbackEditingTitle}
            client={client}
            collaborators={collaborators}
            documents={documents}
            onClose={() => setFallbackEditingTitle(null)}
            onSaved={async () => {
              setFallbackEditingTitle(null);
              await onSaved('Título atualizado com sucesso.');
            }}
          />
        )}

        <PixWhatsappShareModal
          batch={activePixBatchModal}
          clientName={client.fullName}
          onClose={() => setActivePixBatchModal(null)}
          onInsertToWhatsappDraft={(msgText) => {
            setWaMessageText((prev) => (prev.trim() ? `${prev.trim()}\n\n${msgText}` : msgText));
            setModalFeedback('Código PIX adicionado ao campo de WhatsApp! Clique em "Enviar" no painel central.');
          }}
          onSendWhatsappNow={async (msgText) => {
            await handleSendWhatsappDirect(msgText);
          }}
          onBatchSettled={async (msg) => {
            await onSaved(msg);
            setModalFeedback(msg);
            void fetchIviWhatsappSummary(true);
          }}
          onRequiresManualAllocation={(pendingBatch) => {
            onRequiresManualAllocation?.(pendingBatch);
          }}
        />
      </div>
    </div>
  );
};
