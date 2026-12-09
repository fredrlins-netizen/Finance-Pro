import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileAudio,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneCall,
  PhoneOff,
  RefreshCw,
  Sparkles,
  Upload,
  Video,
  Volume2,
} from 'lucide-react';
import { apiFetch, fetchAuthenticatedBlob, formatDateTimeBR, toPlus55UnmaskedPhone } from '../lib/api.ts';
import type { Client, UazapiInstanceOption, WhatsappCallLogItem } from '../types.ts';

function formatCallDurationClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mm = String(Math.floor(safe / 60)).padStart(2, '0');
  const ss = String(safe % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

const CallRecordingAudioPlayer: React.FC<{ sha256: string; fileName?: string }> = ({
  sha256,
  fileName,
}) => {
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [url]);

  const handleLoad = async () => {
    if (url || loading) return;
    setLoading(true);
    setErr('');
    try {
      const { blob } = await fetchAuthenticatedBlob(`/api/bucket/objects/${sha256}?preview=1`);
      setUrl(URL.createObjectURL(blob));
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Erro ao carregar áudio.');
    } finally {
      setLoading(false);
    }
  };

  if (url) {
    return <audio controls autoPlay className="w-full h-8 mt-1.5" src={url} />;
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => void handleLoad()}
        disabled={loading}
        className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline dark:text-emerald-300"
      >
        <Volume2 className="w-3.5 h-3.5" />
        {loading ? 'Carregando áudio...' : `Ouvir gravação${fileName ? ` (${fileName})` : ''}`}
      </button>
      {err && <span className="text-[10px] text-rose-600 dark:text-rose-400">{err}</span>}
    </div>
  );
};

export interface WhatsappVoiceCallIviBarThreadLike {
  id?: number | null;
  clientId?: number | null;
  contactName?: string | null;
  contactPhone?: string | null;
  uazapiInstanceId?: string | null;
}

export interface WhatsappVoiceCallIviBarProps {
  clientId?: number | null;
  client?: Client | null;
  thread?: WhatsappVoiceCallIviBarThreadLike | null;
  phone?: string;
  contactName?: string;
  compact?: boolean;
  allowVideo?: boolean;
  onCallCompleted?: () => Promise<void> | void;
}

export const WhatsappVoiceCallIviBar: React.FC<WhatsappVoiceCallIviBarProps> = ({
  clientId,
  client,
  thread,
  phone,
  contactName,
  compact = false,
  allowVideo = false,
  onCallCompleted,
}) => {
  const effectiveClientId = clientId ?? client?.id ?? thread?.clientId ?? null;
  const effectiveContactName = useMemo(
    () => contactName || client?.fullName || thread?.contactName || '',
    [contactName, client?.fullName, thread?.contactName]
  );
  const defaultUnmaskedPhone = useMemo(() => {
    const raw = phone || client?.whatsapp || client?.phone || thread?.contactPhone || '';
    return toPlus55UnmaskedPhone(raw) || raw;
  }, [phone, client?.whatsapp, client?.phone, thread?.contactPhone]);

  const [phoneInput, setPhoneInput] = useState(defaultUnmaskedPhone);
  const [instances, setInstances] = useState<UazapiInstanceOption[]>([]);
  const [selectedInstanceId, setSelectedInstanceId] = useState('');
  const [envConfigured, setEnvConfigured] = useState(false);
  const [calls, setCalls] = useState<WhatsappCallLogItem[]>([]);
  const [loadingCalls, setLoadingCalls] = useState(false);

  const [dialing, setDialing] = useState(false);
  const [processingEnd, setProcessingEnd] = useState(false);
  const [activeCall, setActiveCall] = useState<WhatsappCallLogItem | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [manualNotes, setManualNotes] = useState('');
  const [micStatus, setMicStatus] = useState<'idle' | 'listening' | 'unavailable'>('idle');
  const [waDeepLink, setWaDeepLink] = useState<string | null>(null);

  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [lastSummary, setLastSummary] = useState<{
    callId: number;
    summary: string;
    transcript: string;
  } | null>(null);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [uploadTargetCallId, setUploadTargetCallId] = useState<number | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const stopMediaTracks = useCallback(() => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore track cleanup error
        }
      });
      mediaStreamRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      stopMediaTracks();
    };
  }, [stopMediaTracks]);

  useEffect(() => {
    setPhoneInput(defaultUnmaskedPhone);
    setFeedback(null);
    setWaDeepLink(null);
    setLastSummary(null);
  }, [effectiveClientId, thread?.id, defaultUnmaskedPhone]);

  const loadCallData = useCallback(async () => {
    if (!effectiveClientId && !thread?.id && !defaultUnmaskedPhone) return;
    setLoadingCalls(true);
    try {
      const qs = new URLSearchParams();
      if (effectiveClientId) qs.set('clientId', String(effectiveClientId));
      if (thread?.id) qs.set('threadId', String(thread.id));
      if (defaultUnmaskedPhone) qs.set('phone', defaultUnmaskedPhone);
      const res = await apiFetch<{
        calls: WhatsappCallLogItem[];
        instances: UazapiInstanceOption[];
        envConfigured?: boolean;
      }>(`/api/whatsapp/uazapi/calls?${qs.toString()}`, { passive: true });

      const loadedCalls = res.calls || [];
      setCalls(loadedCalls);
      setInstances(res.instances || []);
      setEnvConfigured(Boolean(res.envConfigured));

      const preferred =
        thread?.uazapiInstanceId ||
        (res.instances || []).find((i) => i.isConnected)?.uazapiInstanceId ||
        (res.instances || [])[0]?.uazapiInstanceId ||
        '';
      setSelectedInstanceId((prev) => prev || preferred);

      const ongoing = loadedCalls.find((c) => c.status === 'initiated');
      if (ongoing) {
        setActiveCall(ongoing);
        const diff = Math.max(
          0,
          Math.floor((Date.now() - new Date(ongoing.createdAt).getTime()) / 1000)
        );
        setElapsedSeconds(diff);
      }
    } catch {
      // non-fatal during initial passive load
    } finally {
      setLoadingCalls(false);
    }
  }, [effectiveClientId, thread?.id, thread?.uazapiInstanceId, defaultUnmaskedPhone]);

  useEffect(() => {
    void loadCallData();
  }, [loadCallData]);

  useEffect(() => {
    if (!activeCall || activeCall.status !== 'initiated') return;
    const timer = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeCall]);

  const startMicCapture = async (): Promise<boolean> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setMicStatus('unavailable');
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      chunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start(1000);
      setMicStatus('listening');
      return true;
    } catch {
      setMicStatus('unavailable');
      return false;
    }
  };

  const stopMicCaptureAndGetBlob = (): Promise<Blob | null> => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') {
      stopMediaTracks();
      setMicStatus('idle');
      if (chunksRef.current.length > 0) {
        const mime = recorder?.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: mime });
        chunksRef.current = [];
        return Promise.resolve(blob.size > 0 ? blob : null);
      }
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        const mime = recorder.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: mime });
        chunksRef.current = [];
        mediaRecorderRef.current = null;
        stopMediaTracks();
        setMicStatus('idle');
        resolve(blob.size > 0 ? blob : null);
      };
      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch {
        finish();
      }
      window.setTimeout(finish, 1200);
    });
  };

  const handleStartCall = async (isVideo: boolean) => {
    const normalized = toPlus55UnmaskedPhone(phoneInput) || phoneInput.trim();
    if (!normalized || normalized.replace(/\D/g, '').length < 8) {
      setFeedback({ kind: 'err', text: 'Informe um número válido com DDD (formato +55 sem máscara).' });
      return;
    }
    setPhoneInput(normalized);
    setDialing(true);
    setFeedback(null);
    setWaDeepLink(null);
    setLastSummary(null);
    setManualNotes('');

    try {
      const res = await apiFetch<{
        ok: boolean;
        apiDispatched?: boolean;
        assistedMode?: boolean;
        waDeepLink?: string | null;
        call?: WhatsappCallLogItem;
        result?: { detail?: string };
      }>('/api/whatsapp/uazapi/calls/start', {
        method: 'POST',
        body: JSON.stringify({
          clientId: effectiveClientId,
          threadId: thread?.id ?? null,
          phone: normalized,
          contactName: effectiveContactName || undefined,
          isVideo,
          instanceId: selectedInstanceId || null,
          assistedIviMode: true,
        }),
      });

      if (res.call) {
        setActiveCall(res.call);
        setElapsedSeconds(0);
      }
      if (res.waDeepLink) {
        setWaDeepLink(res.waDeepLink);
      }

      const micOk = await startMicCapture();
      const baseDetail =
        res.result?.detail ||
        `Sessão de ${isVideo ? 'vídeo' : 'voz'} iniciada para ${normalized}.`;
      setFeedback({
        kind: res.apiDispatched === false || !micOk ? 'warn' : 'ok',
        text: micOk
          ? `${baseDetail} Escuta da Ivi via microfone ativa.`
          : `${baseDetail} Microfone indisponível neste navegador — anote os pontos ou anexe um áudio ao finalizar para a Ivi resumir.`,
      });

      await loadCallData();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Falha ao iniciar ligação UaZapi.',
      });
      await loadCallData();
    } finally {
      setDialing(false);
    }
  };

  const uploadRecordingOrSummarize = async (
    callObj: WhatsappCallLogItem,
    audioBlob: Blob | null,
    fileName?: string,
    notesText?: string,
    durSeconds?: number
  ) => {
    setProcessingEnd(true);
    setFeedback(null);
    try {
      if (audioBlob && audioBlob.size > 0) {
        const form = new FormData();
        form.append('file', audioBlob, fileName || `ligacao-uazapi-${callObj.id}.webm`);
        form.append('durationSeconds', String(durSeconds ?? elapsedSeconds));
        if ((notesText ?? manualNotes).trim()) {
          form.append('manualNotes', (notesText ?? manualNotes).trim());
        }
        form.append('terminateCall', 'true');

        const res = await apiFetch<{
          ok: boolean;
          call?: WhatsappCallLogItem;
          transcript?: string;
          callSummary?: string;
        }>(`/api/whatsapp/uazapi/calls/${callObj.id}/recording`, {
          method: 'POST',
          body: form,
        });

        setLastSummary({
          callId: callObj.id,
          summary: res.callSummary || res.call?.callSummary || '',
          transcript: res.transcript || res.call?.audioTranscript || '',
        });
        setFeedback({
          kind: 'ok',
          text: 'Ligação encerrada, áudio arquivado no BucketDaInvicta, transcrito e resumido pela Ivi.',
        });
      } else {
        const res = await apiFetch<{
          ok: boolean;
          call?: WhatsappCallLogItem;
          callSummary?: string;
        }>(`/api/whatsapp/uazapi/calls/${callObj.id}/summarize`, {
          method: 'POST',
          body: JSON.stringify({
            durationSeconds: durSeconds ?? elapsedSeconds,
            manualNotes: (notesText ?? manualNotes).trim(),
          }),
        });

        setLastSummary({
          callId: callObj.id,
          summary: res.callSummary || res.call?.callSummary || '',
          transcript: res.call?.audioTranscript || '',
        });
        setFeedback({
          kind: 'ok',
          text: 'Ligação encerrada e resumida pela Ivi na linha do tempo.',
        });
      }

      if (activeCall?.id === callObj.id) {
        setActiveCall(null);
        setElapsedSeconds(0);
        setWaDeepLink(null);
        setManualNotes('');
      }
      await loadCallData();
      if (onCallCompleted) await onCallCompleted();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao processar resumo da ligação na Ivi.',
      });
    } finally {
      setProcessingEnd(false);
    }
  };

  const handleEndAndSummarize = async () => {
    if (!activeCall) return;
    const blob = await stopMicCaptureAndGetBlob();
    await uploadRecordingOrSummarize(
      activeCall,
      blob,
      `ligacao-uazapi-${activeCall.id}.webm`,
      manualNotes,
      elapsedSeconds
    );
  };

  const handleAttachAudioFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const targetId = uploadTargetCallId || activeCall?.id || null;
    setUploadTargetCallId(null);
    if (!file || !targetId) return;

    const targetCall =
      (activeCall && activeCall.id === targetId ? activeCall : calls.find((c) => c.id === targetId)) ||
      ({ id: targetId } as WhatsappCallLogItem);

    if (activeCall?.id === targetId) {
      await stopMicCaptureAndGetBlob();
    }
    await uploadRecordingOrSummarize(targetCall, file, file.name, manualNotes, elapsedSeconds);
  };

  return (
    <div
      className={`rounded-xl border border-slate-200 bg-slate-50/90 dark:border-slate-700 dark:bg-slate-800/60 ${
        compact ? 'p-2.5 space-y-2' : 'p-3 space-y-2.5'
      }`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.mp3,.ogg,.wav,.webm,.m4a"
        onChange={(e) => void handleAttachAudioFile(e)}
        className="hidden"
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <PhoneCall className="w-4 h-4 text-emerald-700 dark:text-emerald-300 shrink-0" />
          <span className="font-display text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
            Ligação Voz UaZapi · Escuta &amp; Resumo Ivi
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setHistoryExpanded((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
          >
            {historyExpanded ? (
              <>
                <ChevronUp className="w-3 h-3" /> Ocultar ({calls.length})
              </>
            ) : (
              <>
                <ChevronDown className="w-3 h-3" /> Histórico ({calls.length})
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => void loadCallData()}
            title="Atualizar histórico de chamadas UaZapi"
            className="p-1 rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`w-3 h-3 ${loadingCalls ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {activeCall && activeCall.status === 'initiated' ? (
        <div className="rounded-lg border border-emerald-300 bg-emerald-50/90 p-2.5 space-y-2 dark:border-emerald-800/70 dark:bg-emerald-950/50">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-emerald-600 animate-pulse shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-bold text-emerald-950 truncate dark:text-emerald-200">
                  {activeCall.callType === 'video' ? 'Vídeo' : 'Voz'} ativo ·{' '}
                  <span className="font-mono">{activeCall.toNumber}</span> ·{' '}
                  <span className="font-mono">{formatCallDurationClock(elapsedSeconds)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[10px] text-emerald-800 dark:text-emerald-300">
                  <span className="inline-flex items-center gap-1 font-semibold">
                    {micStatus === 'listening' ? (
                      <>
                        <Mic className="w-3 h-3 text-rose-600 dark:text-rose-400 animate-pulse" />
                        Ivi ouvindo chamada via microfone
                      </>
                    ) : (
                      <>
                        <MicOff className="w-3 h-3 text-amber-700 dark:text-amber-300" />
                        Microfone indisponível (use notas ou anexe áudio)
                      </>
                    )}
                  </span>
                  <span>· Op: {activeCall.initiatedByName || 'Operador'}</span>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {waDeepLink && (
                <a
                  href={waDeepLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-400 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:bg-slate-900 dark:text-emerald-300 dark:hover:bg-slate-800"
                >
                  <ExternalLink className="w-3 h-3" />
                  Abrir App WhatsApp
                </a>
              )}
              <button
                type="button"
                disabled={processingEnd}
                onClick={() => {
                  setUploadTargetCallId(activeCall.id);
                  fileInputRef.current?.click();
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-blue-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-blue-800 hover:bg-blue-50 disabled:opacity-50 dark:border-blue-800 dark:bg-slate-900 dark:text-blue-300 dark:hover:bg-slate-800"
              >
                <Upload className="w-3 h-3" />
                Anexar Áudio
              </button>
              <button
                type="button"
                disabled={processingEnd}
                onClick={() => void handleEndAndSummarize()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {processingEnd ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <PhoneOff className="w-3.5 h-3.5" />
                )}
                {processingEnd ? 'Ivi resumindo...' : 'Encerrar & Resumir com Ivi'}
              </button>
            </div>
          </div>

          <input
            type="text"
            value={manualNotes}
            onChange={(e) => setManualNotes(e.target.value)}
            placeholder="Notas opcionais da ligação para enriquecer o resumo final da Ivi..."
            className="w-full rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:border-emerald-600 dark:border-emerald-800 dark:bg-slate-900 dark:text-slate-100"
          />
        </div>
      ) : (
        <div className={`grid grid-cols-1 ${compact ? 'gap-1.5' : 'sm:grid-cols-12 gap-2 items-center'}`}>
          <div className={compact ? '' : 'sm:col-span-4'}>
            <input
              type="text"
              value={phoneInput}
              onChange={(e) => setPhoneInput(e.target.value)}
              onBlur={() => {
                const norm = toPlus55UnmaskedPhone(phoneInput);
                if (norm) setPhoneInput(norm);
              }}
              placeholder="+5581999990000"
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>
          <div className={compact ? '' : 'sm:col-span-4'}>
            <select
              value={selectedInstanceId}
              onChange={(e) => setSelectedInstanceId(e.target.value)}
              aria-label="Instância UaZapi para ligação"
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            >
              {instances.length === 0 ? (
                <option value="">
                  {envConfigured ? 'Instância UaZapi padrão (.env)' : 'Instância padrão UaZapi'}
                </option>
              ) : (
                instances.map((inst) => (
                  <option key={inst.uazapiInstanceId || inst.id} value={inst.uazapiInstanceId}>
                    {inst.label || inst.uazapiInstanceId} ({inst.isConnected ? 'Online' : 'Offline'})
                  </option>
                ))
              )}
            </select>
          </div>
          <div className={`flex items-center gap-1.5 ${compact ? '' : 'sm:col-span-4'}`}>
            <button
              type="button"
              disabled={dialing || !phoneInput.trim()}
              onClick={() => void handleStartCall(false)}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {dialing ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" /> : <Phone className="w-3.5 h-3.5 shrink-0" />}
              {dialing ? 'Discando...' : 'Ligar Voz (UaZapi + Ivi)'}
            </button>
            {allowVideo && (
              <button
                type="button"
                disabled={dialing || !phoneInput.trim()}
                onClick={() => void handleStartCall(true)}
                className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
                title="Iniciar chamada de vídeo via UaZapi"
              >
                <Video className="w-3.5 h-3.5 text-blue-700 dark:text-blue-300 shrink-0" />
                Vídeo
              </button>
            )}
          </div>
        </div>
      )}

      {feedback && (
        <div
          className={`rounded-lg px-2.5 py-1.5 text-[11px] font-medium border flex flex-wrap items-center justify-between gap-2 ${
            feedback.kind === 'err'
              ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200'
              : feedback.kind === 'warn'
              ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-200'
          }`}
        >
          <span className="flex items-start gap-1.5 min-w-0">
            {feedback.kind !== 'ok' && <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
            <span>{feedback.text}</span>
          </span>
          {waDeepLink && !activeCall && (
            <a
              href={waDeepLink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-semibold underline shrink-0"
            >
              <ExternalLink className="w-3 h-3" /> Abrir WhatsApp
            </a>
          )}
        </div>
      )}

      {lastSummary && (lastSummary.summary || lastSummary.transcript) && (
        <div className="rounded-lg border border-blue-200 bg-blue-50/90 p-2.5 text-xs space-y-1.5 dark:border-blue-800/70 dark:bg-blue-950/50">
          <div className="flex items-center gap-1.5 font-bold text-blue-900 dark:text-blue-200">
            <Sparkles className="w-3.5 h-3.5" />
            <span>Resumo da Ligação · Ivi IA</span>
          </div>
          {lastSummary.summary && (
            <div className="text-[11px] text-slate-800 whitespace-pre-wrap leading-relaxed dark:text-slate-100">
              {lastSummary.summary}
            </div>
          )}
          {lastSummary.transcript && (
            <div className="rounded border border-blue-200/80 bg-white/80 p-2 text-[11px] text-slate-700 dark:border-blue-800/60 dark:bg-slate-900/90 dark:text-slate-300">
              <strong className="text-blue-800 dark:text-blue-300">Transcrição captada:</strong> {lastSummary.transcript}
            </div>
          )}
        </div>
      )}

      {historyExpanded && (
        <div className="border-t border-slate-200 pt-2 space-y-1.5 dark:border-slate-700">
          {calls.length === 0 ? (
            <div className="text-[11px] text-slate-500 py-1 dark:text-slate-400">
              Nenhuma ligação UaZapi registrada para este contato ainda.
            </div>
          ) : (
            <div className="max-h-60 overflow-y-auto divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white dark:divide-slate-700 dark:border-slate-700 dark:bg-slate-900">
              {calls.map((c) => (
                <div key={c.id} className="p-2.5 space-y-1.5 text-[11px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                      {c.callType === 'video' ? (
                        <Video className="w-3 h-3 text-blue-700 dark:text-blue-300 shrink-0" />
                      ) : (
                        <Phone className="w-3 h-3 text-emerald-700 dark:text-emerald-300 shrink-0" />
                      )}
                      <span className="font-mono">{toPlus55UnmaskedPhone(c.toNumber) || c.toNumber}</span>
                      <span
                        className={`font-mono text-[10px] uppercase px-1.5 py-0.5 rounded ${
                          c.status === 'failed'
                            ? 'bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800/70'
                            : c.status === 'ended'
                            ? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                            : 'bg-emerald-50 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70'
                        }`}
                      >
                        {c.status === 'initiated'
                          ? 'Iniciada'
                          : c.status === 'ended'
                          ? 'Encerrada'
                          : c.status === 'failed'
                          ? 'Falha'
                          : c.status}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      <span>
                        {Number(c.durationSeconds || 0) > 0
                          ? formatCallDurationClock(Number(c.durationSeconds || 0))
                          : '—'}{' '}
                        · {c.initiatedByName || 'Operador'}
                      </span>
                      <span>{formatDateTimeBR(c.createdAt)}</span>
                      <button
                        type="button"
                        disabled={processingEnd}
                        onClick={() => {
                          setUploadTargetCallId(c.id);
                          fileInputRef.current?.click();
                        }}
                        title="Anexar gravação de áudio para transcrição e resumo da Ivi"
                        className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 font-sans font-semibold text-blue-800 hover:bg-blue-100 dark:border-blue-800/70 dark:bg-blue-950/50 dark:text-blue-300"
                      >
                        <FileAudio className="w-3 h-3" /> Áudio
                      </button>
                    </div>
                  </div>

                  {c.errorDetail && !c.callSummary && (
                    <div className="text-[10px] text-amber-700 dark:text-amber-300">{c.errorDetail}</div>
                  )}

                  {c.recordingSha256 && (
                    <CallRecordingAudioPlayer sha256={c.recordingSha256} fileName={c.recordingFileName} />
                  )}

                  {c.audioTranscript && (
                    <div className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200">
                      <span className="font-bold text-slate-800 dark:text-slate-100">Transcrição: </span>
                      {c.audioTranscript}
                    </div>
                  )}

                  {c.callSummary && (
                    <div className="rounded border border-blue-200 bg-blue-50/70 px-2 py-1.5 text-[11px] text-slate-800 whitespace-pre-wrap dark:border-blue-800/70 dark:bg-blue-950/40 dark:text-slate-100">
                      <div className="flex items-center gap-1 font-bold text-blue-800 dark:text-blue-300 mb-0.5">
                        <Bot className="w-3 h-3" />
                        <span>Resumo Ivi ao Final da Chamada</span>
                      </div>
                      {c.callSummary}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
