# Documentação Técnica Completa — Integração UaZapi GO V2 (Conexão, Persistência, Webhook, Fallback e Estabilidade de Sessão)

> **Escopo:** Mapeamento integral e fiel ao código-fonte de todas as opções de conexão, provisionamento, persistência em banco/storage, webhook, estratégias de fallback e comportamento de manutenção de sessão ("conexão parada") da API **UaZapiGO V2** no **FinancePro Assessoria**.  
> **Arquivos principais auditados:** `src/services/uazapi.ts`, `src/services/messagingConfigPersistence.ts`, `src/db/schema.ts`, `src/routes/configRoutes.ts`, `src/routes/appointmentsRoutes.ts`, `src/routes/negotiationsRoutes.ts`, `server.ts`, `src/components/modules/config/ConfigUnitsAndUazapiView.tsx`, `src/components/modules/WhatsappMessagingModule.tsx`, `src/components/FixedWhatsAppDock.tsx`, `src/components/WhatsappVoiceCallIviBar.tsx` e `src/components/modules/finance/SendBoletoWhatsappModal.tsx`.

---

## Sumário

1. [Visão Geral da Arquitetura e Módulos Integrados](#1-visão-geral-da-arquitetura-e-módulos-integrados)
2. [Todas as Opções de Conexão e Provisionamento](#2-todas-as-opções-de-conexão-e-provisionamento)
3. [Hierarquia de Resolução Dinâmica de Instâncias (`resolveUazapiCredentials`)](#3-hierarquia-de-resolução-dinâmica-de-instâncias-resolveuazapicredentials)
4. [Persistência Completa (Credenciais, Conversas, Mensagens, Ligações e Mídias)](#4-persistência-completa-credenciais-conversas-mensagens-ligações-e-mídias)
5. [Arquitetura de Webhook (Registro, Segurança, Eventos e Autoteste)](#5-arquitetura-de-webhook-registro-segurança-eventos-e-autoteste)
6. [Estratégias de Fallback e Resiliência Operacional](#6-estratégias-de-fallback-e-resiliência-operacional)
7. [Diagnóstico Técnico: Conexão Parada e Prevenção de Desconexão (Keep-Alive)](#7-diagnóstico-técnico-conexão-parada-e-prevenção-de-desconexão-keep-alive)
8. [Catálogo Consolidado de Endpoints, Parâmetros e Eventos](#8-catálogo-consolidado-de-endpoints-parâmetros-e-eventos)

---

## 1. Visão Geral da Arquitetura e Módulos Integrados

O sistema opera uma arquitetura **híbrida multi-provedor** de WhatsApp (`uazapi` e `gotalk`), com governança em **3 camadas** para a UaZapiGO V2:

1. **Camada Global / Secrets:** URL padrão do servidor (`https://centralhub.uazapi.com`), `adminToken` e `webhookSecret` persistidos no PostgreSQL (`system_settings`) ou via variáveis de ambiente.
2. **Camada Multi-Instância (`unit_whatsapp_credentials`):** Múltiplas linhas/números vinculadas simultaneamente a **Unidade**, **Grupos de Usuários (`allowedGroupIds`)**, **Módulos (`allowedModules`)** e **Colaborador Titular (`assignedCollaboratorId`)**, com token cifrado em **AES-256-GCM**.
3. **Camada Operacional & Auditoria:** Conversas (`whatsapp_threads`), mensagens (`whatsapp_messages`), ligações (`whatsapp_call_logs`), espelhamento comercial (`prospection_leads.aiTranscript`) e cofre binário (`bucketdainvicta` / `communication_archives`).

### Diagrama de Fluxo Ponta a Ponta

```
┌────────────────────────────────────────────────────────────────────────────┐
│                   CAMADA DE CONFIGURAÇÃO & PROVISIONAMENTO                 │
│  .env (UAZAPI_*) ──► system_settings ('uazapi_global_config', AES-256-GCM) │
│  Config > WhatsApp UaZapi ──► unit_whatsapp_credentials (Multi-Instância)  │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    │ Boot: hydrateMessagingConfigsFromDb()
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│            CLIENT HTTP UAZAPI V2 (src/services/uazapi.ts)                  │
│  Headers: token: <INSTANCE_TOKEN> | admintoken: <ADMIN_TOKEN>              │
│  Timeout HTTP padrão: AbortSignal.timeout(20000) (20 segundos)             │
└───────┬──────────────────────────┬───────────────────────────┬─────────────┘
        │ Disparo (Outbound)       │ Push (Inbound/ACK/Call)   │ Pull / Sync
        ▼                          ▼                           ▼
  /send/text                POST /api/.../webhook       /instance/status
  /send/media               (4 rotas compatíveis)       /chat/find
  /calls/offer                     │                    /message/find
  /calls/terminate                 ▼                    /instance/all
        │             Deduplicação + Bucket + Ivi IA           │
        └──────────────────────────┴───────────────────────────┘
                                   │
                                   ▼
   PostgreSQL (whatsapp_threads, whatsapp_messages, whatsapp_call_logs,
               communication_archives, prospection_leads) + WebSocket (/ws)
```

### Módulos que Consomem a Integração UaZapi

| Módulo / Tela | Como utiliza a UaZapi | Componente / Rota |
| :--- | :--- | :--- |
| **Configurações & Governança → WhatsApp UaZapi & Grupos** | Cadastro/edição/exclusão de instâncias, config global, auto-descoberta (`admintoken`), QR Code / Pair Code, registro/autoteste de webhook, histórico global paginado e importação integral. | `ConfigUnitsAndUazapiView.tsx`, `src/routes/configRoutes.ts`, `server.ts` |
| **Mensageria WhatsApp (Tela Cheia)** | Chat unificado `UaZapi` + `GoTalk`, troca dinâmica de provedor/instância por thread, envio de texto/mídia, transcrição de áudio, resumo pela Ivi e botão de sincronização. | `WhatsappMessagingModule.tsx`, `server.ts` |
| **Dock Lateral Global (`FixedWhatsAppDock`)** | Atendimento rápido em qualquer módulo, troca de canal/instância na conversa ativa, envio de texto/anexo e ligações UaZapi + Ivi. | `FixedWhatsAppDock.tsx` |
| **Prospecção & Agenda** | Espelhamento automático de mensagens (`mirrorCommunicationToProspection`), ligações de voz/vídeo UaZapi com gravação, resumo Ivi e abertura de thread por lead. | `server.ts` (`/api/prospection/leads/:id/call*`) |
| **Agendamentos** | Disparo automático de confirmação de agendamento via UaZapi (`moduleId: 'appointments'`) com fallback automático para GoTalk e gravação em thread. | `src/routes/appointmentsRoutes.ts` |
| **Negociações Bancárias** | Envio de mensagens e propostas para **Cliente** ou **Contato do Banco** via UaZapi (`moduleId: 'negotiations'`), seletor de instância e espelhamento em Prospecção. | `src/routes/negotiationsRoutes.ts`, `NegotiationWhatsappContainer.tsx` |
| **Cobrança & Ranking (Coordenação / Operacional)** | Ficha de Cobrança / Dossiê com disparo WhatsApp, geração e envio de PIX/Boleto, histórico unificado UaZapi + GoTalk e barra de ligação UaZapi + Ivi. | `CollectionDossierFichaModal.tsx`, `CollectionOperationalModals.tsx`, `CollectionCoordinatorModalViews.tsx` |
| **Administração Financeira (Boletos / PIX)** | Modal de envio de boleto/linha digitável/PIX Copia e Cola e PDF anexado escolhendo canal `GoTalk` ou `UaZapi` (instância específica). | `SendBoletoWhatsappModal.tsx` |
| **Admissão & Dossiê / Cadastro de Clientes** | Abertura/sincronização de conversas WhatsApp por cliente (`POST /api/clients/:id/start-whatsapp`, `sync`) e acesso à barra de ligação UaZapi. | `AdmissionVaultModule.tsx`, `CadastrosClientsView.tsx`, `server.ts` |

---

## 2. Todas as Opções de Conexão e Provisionamento

### 2.1. Variáveis de Ambiente (`.env` / Secrets)

Definidas em `.env.example` e lidas como base ou fallback:

| Variável | Finalidade | Padrão / Observação |
| :--- | :--- | :--- |
| `UAZAPI_SERVER_URL` | URL base do servidor UaZapiGO V2 | Padrão: `https://centralhub.uazapi.com` (sem `/` final) |
| `UAZAPI_TOKEN` | Token de instância única (fallback de ambiente) | Usado por `getEnvUazapiCredentials()` se não houver linha no banco |
| `UAZAPI_INSTANCE_ID` | ID lógico da instância de ambiente | Padrão: `'default-env'` |
| `UAZAPI_ADMIN_TOKEN` | Token administrativo global para listar instâncias (`/instance/all`) | Usado quando não há `adminToken` salvo no banco |
| `UAZAPI_WEBHOOK_SECRET` | Segredo compartilhado para autenticar webhooks recebidos | Opcional; quando ausente, aceita o próprio token da instância |
| `ENCRYPTION_KEY` | Chave dedicada para derivação AES-256-GCM dos tokens no PostgreSQL | Ordem de derivação: `ENCRYPTION_KEY` → `SQL_PASSWORD` → `'financepro-uazapi-local-key'` |
| `APP_PUBLIC_URL` / `APP_URL` | URL pública usada ao registrar o webhook na UaZapi | Se ausente ou `MY_APP_URL`, usa `x-forwarded-proto` + `x-forwarded-host` |

### 2.2. Configuração Global Persistida no PostgreSQL

Gerenciada via tela **Configurações → WhatsApp UaZapi & Grupos → Configuração Global UaZapi** (restrita a `admin`):

- **Endpoints:**
  - `GET /api/config/uazapi/global-config`
  - `PUT /api/config/uazapi/global-config`
- **Persistência:** Chave `'uazapi_global_config'` na tabela `system_settings`.
- **Campos gravados:**
  - `defaultServerUrl`: URL base do servidor UaZapi;
  - `adminTokenEncrypted`: `UAZAPI_ADMIN_TOKEN` cifrado com `encryptUazapiToken()`;
  - `webhookSecretEncrypted`: `UAZAPI_WEBHOOK_SECRET` cifrado com `encryptUazapiToken()`;
  - `updatedAt`: timestamp ISO da última gravação.
- **Precedência de leitura em runtime (`src/services/uazapi.ts`):**
  - `_uazapiGlobalOverride` (carregado do banco no boot e atualizado ao salvar) **tem prioridade sobre** `process.env.UAZAPI_*` e sobre o valor default.

### 2.3. Cadastro e Edição Multi-Instância (Unidade, Grupos, Módulos e Titular)

Existem **dois caminhos** de cadastro de instâncias no backend:

#### A) Via Painel de Governança (`POST /api/config/uazapi/instances/save`)
Permite controle completo de governança ao criar ou editar uma instância em `unit_whatsapp_credentials`:
- **Campos obrigatórios na criação:** `label` (rótulo identificador), `uazapiInstanceId`, `token` (obrigatório na criação; opcional na edição para preservar o token cifrado existente).
- **Escopo e Governança:**
  - `unitId`: Unidade base proprietária da linha;
  - `allowedGroupIds`: Array JSONB de IDs de grupos de usuários (`user_groups`). **Vazio (`[]`) significa liberado para todos os grupos da unidade**;
  - `allowedModules`: Array JSONB de módulos habilitados (padrão: `['prospection', 'admission', 'collection']`; UI também suporta `'legal'`);
  - `assignedCollaboratorId`: Colaborador titular opcional (determina atribuição automática de operador nas conversas);
  - `isDefaultForUnit`: Se `true`, desmarca outras instâncias da mesma unidade como padrão (`isDefaultForUnit = false`);
  - `active`: Habilita/desabilita a linha para envios e recebimentos.
- **Efeitos automáticos ao salvar (`POST /api/config/uazapi/instances/save`):**
  1. Se informado um `token` novo (ou em criação), sonda imediatamente `GET /instance/status` para atualizar `isConnected`, `connectedPhone` e `profileName` (caso falhe, salva localmente e devolve `warning`).
  2. Se a instância responder e houver um token válido, **registra automaticamente o Webhook** na UaZapi (`POST /webhook`) apontando para `${baseUrl}/api/integrations/uazapi/webhook?token=...` e grava `webhookUrl`, `webhookRegisteredAt` e `webhookLastError`.
  3. Registra auditoria (`UAZAPI_INSTANCE_CREATED` ou `UAZAPI_INSTANCE_UPDATED`).

#### B) Via Integração Rápida com Detecção Automática (`POST /api/integrations/uazapi/instances`)
Recebe `{ unitId, label, serverUrl, token, instanceId }` e aplica **detecção inteligente de tipo de token**:
1. Primeiro testa `token` como **token de instância única** via `GET /instance/status`.
2. **Fallback automático para `admintoken`:** se `GET /instance/status` falhar, envia o mesmo token no header `admintoken` para `GET /instance/all`. Se retornar instâncias, executa `upsertDiscoveredUazapiInstances()`, vinculando cada instância descoberta à unidade cuja cidade ou nome apareça no nome da instância (ou à unidade padrão).

### 2.4. Auto-Descoberta via `AdminToken` (`POST /api/integrations/uazapi/discover`)

- Consulta `GET {serverUrl}/instance/all` com header `admintoken: <UAZAPI_ADMIN_TOKEN>`.
- Normaliza acentos (`normalizeStrMatch`) e tenta casar o nome da instância remota com `units.city`, `units.name` ou prefixo `'central'` → primeira unidade.
- Faz upsert em `unit_whatsapp_credentials` atualizando `uazapiTokenEncrypted`, `connectedPhone`, `profileName` e `isConnected`.

### 2.5. Pareamento de Sessão WhatsApp (QR Code e Código Numérico)

Gerenciado pelo modal `UazapiQrModal` (`ConfigUnitsAndUazapiView.tsx`) + `POST /api/integrations/uazapi/connect`:

1. **Modo QR Code (automático ao abrir o modal ou clicar "Gerar Novo QR Code"):**
   - Chama `POST /api/integrations/uazapi/connect` com `{ instanceId }` (sem `phone`).
   - Backend chama `POST /instance/connect` na UaZapi com `{}`.
   - Renderiza QR Code a partir de `qrcode` / `qrBase64` / `code` (aceita tanto `data:image/...` quanto string base64 pura prefixando `data:image/png;base64,`).
2. **Modo Código de Pareamento Numérico (`pairCode`):**
   - Usuário informa o telefone com DDD e clica em **"Código Numérico"**.
   - Backend envia `{ number / phone: toGotalkPhone(phone) }` para `POST /instance/connect`.
   - Exibe o código alfanumérico (`pairCode` / `pairingCode`) para digitação em *WhatsApp → Aparelhos Conectados → Conectar com número de telefone*.
3. **Verificação contínua durante o modal aberto:**
   - Enquanto `!status.connected && (qrCode || pairCode)`, o frontend executa polling a cada **5.000 ms** (`window.setInterval(..., 5000)`) chamando `POST /api/integrations/uazapi/test` com `{ passive: true }` (`x-fp-passive: 1`).
   - Assim que `liveStatus.connected === true`, atualiza `isConnected = true`, `connectedPhone` e `profileName` no PostgreSQL e fecha/notifica o usuário.

### 2.6. Desconexão e Remoção de Instância

- **Desconectar sessão mantendo cadastro (`POST /api/integrations/uazapi/disconnect`):** chama `POST /instance/disconnect` na UaZapi e define `isConnected = false` em `unit_whatsapp_credentials`.
- **Excluir instância (`DELETE /api/config/uazapi/instances/:id`):**
  - Tenta desconectar remotamente (`disconnectUazapiInstance`) se o token ainda for válido.
  - Se a UaZapi retornar erro de rede/HTTP e `?force=true` não for informado, retorna HTTP `502` com `canForceLocal: true`.
  - A UI exibe o botão **"Forçar Remoção Local"**, que reenvia `DELETE ...?force=true` removendo apenas o registro em `unit_whatsapp_credentials` (preservando todo o histórico de `whatsapp_threads` e `whatsapp_messages`).

---

## 3. Hierarquia de Resolução Dinâmica de Instâncias (`resolveUazapiCredentials`)

Sempre que o sistema precisa enviar uma mensagem, mídia, ligação ou testar/sincronizar sem especificar um `instanceId` fixo, `server.ts` executa `resolveUazapiCredentials({ instanceId, unitId, groupId, moduleId })` seguindo **exatamente esta ordem de prioridade**:

| Prioridade | Regra de Seleção em `unit_whatsapp_credentials` |
| :---: | :--- |
| **1** | Match exato por `uazapiInstanceId === opts.instanceId` (mesmo que inativa, quando explicitamente solicitada). |
| **2** | Instância ativa (`active !== false`), `isConnected === true`, da mesma `unitId`, cujo `allowedGroupIds` contenha `opts.groupId`, e compatível com `opts.moduleId` (`allowedModules` vazio ou inclui o módulo). |
| **3** | Instância ativa, `isConnected === true`, cujo `allowedGroupIds` contenha `opts.groupId` e compatível com `opts.moduleId` (fallback cross-unit para o mesmo grupo). |
| **4** | Instância ativa, `unitId === opts.unitId`, `isDefaultForUnit === true`, `isConnected === true` e compatível com `opts.groupId` (`allowedGroupIds` vazio ou inclui o grupo). |
| **5** | Instância ativa, `unitId === opts.unitId`, `isConnected === true` e compatível com `opts.groupId`. |
| **6** | Instância ativa da `unitId` com `isDefaultForUnit === true` (mesmo desconectada, ex: para gerar QR Code/testar). |
| **7** | Qualquer instância ativa da `unitId`. |
| **8** | Qualquer instância ativa `isConnected === true` compatível com `opts.groupId`. |
| **9** | Qualquer instância ativa `isConnected === true`, ou primeira instância do pool. |
| **10 (Fallback Final)** | Credenciais de ambiente via `getEnvUazapiCredentials()` (`UAZAPI_TOKEN` + `UAZAPI_INSTANCE_ID` + `getDefaultUazapiServerUrl()`). |

---

## 4. Persistência Completa (Credenciais, Conversas, Mensagens, Ligações e Mídias)

### 4.1. Criptografia e Inicialização no Boot

- **Algoritmo:** `aes-256-gcm` com IV aleatório de 12 bytes e Authentication Tag de 16 bytes, serializado como `ivHex:authTagHex:cipherHex`.
- **Chave:** `SHA-256(ENCRYPTION_KEY || SQL_PASSWORD || 'financepro-uazapi-local-key')`.
- **Hidratação no Startup (`server.ts` → `hydrateMessagingConfigsFromDb()`):**
  - Executada na inicialização do servidor antes de subir o Express/HTTP.
  - Carrega `uazapi_global_config` da tabela `system_settings`, descriptografa `adminTokenEncrypted` e `webhookSecretEncrypted` e injeta em memória via `setUazapiGlobalOverride()`.
  - Também executa `ensureWhatsappSchemaColumns()`, garantindo que `whatsapp_messages` possua as colunas `delivery_provider`, `delivery_status` e `delivery_detail` mesmo em bancos já existentes.

### 4.2. Tabelas PostgreSQL Envolvidas (`src/db/schema.ts`)

| Tabela | Papel na Persistência UaZapi | Campos Críticos |
| :--- | :--- | :--- |
| **`system_settings`** | Config global persistente | `key = 'uazapi_global_config'`, `value` (`defaultServerUrl`, `adminTokenEncrypted`, `webhookSecretEncrypted`) |
| **`unit_whatsapp_credentials`** | Credenciais e status de cada número/instância | `unit_id`, `uazapi_instance_id` (unique), `uazapi_server_url`, `uazapi_token_encrypted`, `connected_phone`, `profile_name`, `is_connected`, `allowed_group_ids`, `allowed_modules`, `assigned_collaborator_id`, `is_default_for_unit`, `active`, `webhook_url`, `webhook_registered_at`, `webhook_last_error` |
| **`whatsapp_threads`** | Conversas unificadas com clientes/bancos | `client_id`, `bank_id`, `bank_contact_id`, `unit_id`, `contact_name`, `contact_phone`, `provider = 'uazapi'`, `uazapi_instance_id`, `operator_name`, `assigned_operator_id`, `unread_count`, `last_message_preview`, `updated_at` |
| **`whatsapp_messages`** | Histórico imutável de mensagens | `thread_id`, `external_message_id`, `direction`, `content_type`, `body`, `attachment_url`, `attachment_name`, `attachment_mime_type`, `media_sha256`, `media_storage_uri`, `ivi_audio_transcript`, `ack_status`, `delivery_provider`, `delivery_status`, `delivery_detail`, `deleted_in_origin`, `operator_name`, `sender_name`, `created_at` |
| **`whatsapp_call_logs`** | Registro de chamadas de voz/vídeo | `unit_id`, `lead_id`, `thread_id`, `call_id`, `direction`, `from_number`, `to_number`, `call_type`, `status`, `duration_seconds`, `provider = 'uazapi'`, `error_detail`, `recording_sha256`, `recording_storage_uri`, `audio_transcript`, `call_summary`, `initiated_by_name`, `ended_at` |
| **`communication_archives`** | Índice de arquivos, áudios e snapshots no Bucket | `unit_id`, `lead_id`, `thread_id`, `call_log_id`, `provider = 'uazapi'`, `archive_type` (`conversation_snapshot`, `audio_message`, `call_recording`), `sha256_hash`, `storage_uri`, `transcript_text` |
| **`prospection_leads`** | Espelhamento comercial para funil e resumos Ivi | `primary_thread_id`, `channel = 'whatsapp_uazapi'`, `ai_transcript` (JSONB), `ai_summary`, `has_audio`, `has_phone_call` |

### 4.3. Normalização de Telefone, Vínculo de Cliente e Atribuição de Operador

1. **Padronização `+55` sem máscara (`toPlus55UnmaskedPhone` / `phonesMatchBR`):**
   - Telefones são normalizados para comparação flexível com/sem DDI `55` e 9º dígito (`phonesMatchBR`) e persistidos no padrão unmasked `+55...` (`normalizeAndLinkWhatsappThreads` executa limpeza automática ao listar threads).
2. **Associação automática a Clientes (`clients`):**
   - Webhook, `/api/whatsapp/sync`, `/sync-chats` e `POST /api/whatsapp/threads` buscam clientes na tabela `clients` comparando `clients.whatsapp` e `clients.phone` com `phonesMatchBR` (priorizando a mesma `unitId`). Quando um nome da thread ainda é apenas numérico, é substituído por `matchedClient.fullName`.
3. **Resolução anti-placeholder de Operador (`buildUazapiInstanceOperatorMap` + `pickUazapiOperatorName`):**
   - Nomes genéricos como `'Operador'`, `'Operador UaZapi'`, `'Consultor UaZapi'`, `'Sistema'`, `'WhatsApp'` ou strings numéricas são filtrados por `isGenericOperatorPlaceholder()`.
   - O operador real é resolvido na ordem:
     1. Operador explícito do payload da UaZapi (`operatorName`, `agentName`, `attendantName`, `userName`, `user.name`, `agent.name`);
     2. Colaborador titular vinculado à instância (`assignedCollaboratorId` → `collaborators.name`) ou `profileName` / `label` da instância;
     3. `operatorName` já salvo na thread;
     4. Usuário autenticado que disparou o envio ou sincronização.

### 4.4. Persistência Imutável e Arquivamento no Bucket da Invicta (`bucketdainvicta`)

- **Mensagens apagadas na origem (`deleted_in_origin`):** Quando a UaZapi envia evento de revogação/exclusão, o sistema **não apaga** o registro de `whatsapp_messages`; marca `deletedInOrigin = true` e exibe `[Apagada na origem]` / `Apagada na origem (preservada no CRM)` para fins de auditoria jurídica/financeira.
- **Download e arquivamento automático de mídias:**
  - Mídias recebidas via webhook (`downloadMediaToBucket`, timeout 15s, limite 25 MB) e gravações de ligações/arquivos enviados via `/send-file` são cifrados e gravados via `putBucketObject()` em `bucketdainvicta/U{unitId}/WHATSAPP/T{threadId}` ou `CALLS/L{leadId}` (Content-Addressable Storage por `sha256Hash`).
  - Se o conteúdo for áudio (`audio` / `ptt`) ou gravação de ligação, a **Ivi IA** gera transcrição (`iviTranscribeAudioNote`) e resumo automático (`iviSummarizeConversation` / `iviSummarizeCallTranscript`).

---

## 5. Arquitetura de Webhook (Registro, Segurança, Eventos e Autoteste)

### 5.1. Registro do Webhook na UaZapi

Acionado automaticamente ao salvar instância (`POST /api/config/uazapi/instances/save`) ou manualmente pelo botão **"Registrar Webhook"** (`POST /api/integrations/uazapi/register-webhook`):

- **Payload enviado para `POST {serverUrl}/webhook`:**
  ```json
  {
    "enabled": true,
    "url": "https://<APP_PUBLIC_URL>/api/integrations/uazapi/webhook?token=<SECRET_OU_TOKEN>",
    "events": ["messages", "messages_update", "connection", "call"],
    "excludeMessages": ["wasSentByApi"],
    "addUrlEvents": false,
    "addUrlTypesMessages": false
  }
  ```
- **Prevenção de eco (`excludeMessages: ['wasSentByApi']`):** Evita que mensagens já enviadas e persistidas pelo próprio FinancePro via `/send/text` ou `/send/media` retornem duplicadas pelo webhook (embora ainda exista deduplicação por `externalMessageId` no receptor).

### 5.2. Rotas Receptoras e Autenticação

O mesmo handler `handleUazapiWebhook` (`server.ts`) está montado em **4 rotas** para compatibilidade com diferentes configurações de URL na UaZapi:
- `POST /api/integrations/uazapi/webhook` (rota oficial exibida no painel)
- `POST /api/uazapi/webhook`
- `POST /api/uazapi/webhook/:p1` (ex.: `p1` usado como `EventType` caso `addUrlEvents` seja habilitado no servidor UaZapi)
- `POST /api/uazapi/webhook/:p1/:p2`

**Validação de Segurança (`timingSafeEqualStr`):**
- O sistema monta `expectedTokens = [getUazapiWebhookSecret(), creds?.token]` (ambos opcionais, mas verificados se ao menos um estiver configurado).
- Aceita o token do provedor em **qualquer** um destes locais:
  1. Query string `?token=...`
  2. Header `x-webhook-token`
  3. Header `x-uazapi-token`
  4. Header `token`
  5. Header `Authorization: Bearer ...`
- Se não corresponder em comparação timing-safe, responde **HTTP `401`** (`Token webhook UaZapi inválido.`).

### 5.3. Pipeline por Tipo de Evento Recebido

| `EventType` / `event` / `type` | Comportamento Executado no Backend |
| :--- | :--- |
| **`connection`** | Extrai `connected` (`status.connected`, `status.loggedIn` ou `state === 'open'`) e atualiza `unit_whatsapp_credentials.isConnected` + `updatedAt`. Retorna `200 { ok: true, event: 'connection', connected }`. |
| **`messages_update` / `status` / `message_status` / `messages.update`** | Busca mensagem por `externalMessageId`. Se status contiver `REVOKE`, `DELETE` ou `deleted === true`, marca `deletedInOrigin = true` e emite `whatsapp:revoked` no WS. Caso contrário, converte `ack`/`status` (`1` enviado ao servidor, `2` entregue, `3` lido), atualiza `ackStatus` e emite `whatsapp:ack` no WS. |
| **`call` / `calls` / `call.upsert`** | Normaliza telefone (`+55`), localiza thread `uazapi`, baixa eventual áudio de gravação (`recordingUrl` / `fileURL` / `audioUrl`) para o Bucket da Invicta, transcreve com Ivi se houver áudio, insere/atualiza `whatsapp_call_logs`, cria snapshot em `communication_archives`, espelha em `prospection_leads` e emite `whatsapp:call` no WS. |
| **`messages` (padrão)** | Ignora chats de grupo (`@g.us`, `isGroup`). Deduplica por `externalMessageId`. Faz match de cliente (`clients`), cria/atualiza `whatsapp_threads` (incrementando `unreadCount` se `inbound`), baixa mídia para `bucketdainvicta` se houver URL, transcreve áudios via Ivi, grava em `whatsapp_messages`, espelha em `prospection_leads` (disparando auto-resumo Ivi em inbound/áudio), grava em `communication_archives` e emite `whatsapp:message` via WebSocket `/ws`. |

### 5.4. Autoteste Automatizado de Webhook (`POST /api/integrations/uazapi/test-webhook`)

Disponível via botão **"Testar Webhook"** no painel administrativo:
1. Se houver `webhookSecret` ou token, faz uma requisição sem token para confirmar bloqueio `401`.
2. Dispara mensagem sintética autenticada e verifica inserção em `whatsapp_threads`/`whatsapp_messages`.
3. Dispara evento `messages_update` com `ack = 3` e valida `ackStatus === 3`.
4. Dispara evento `REVOKE` e valida `deletedInOrigin === true` (imutabilidade preservada).
5. Remove os registros sintéticos de teste e grava auditoria `UAZAPI_WEBHOOK_SELF_TEST`.

---

## 6. Estratégias de Fallback e Resiliência Operacional

O sistema implementa **cinco camadas distintas de fallback** para garantir continuidade operacional diante de falhas parciais da API UaZapi, rede ou ausência de recursos VoIP no provedor:

### 6.1. Fallback de Envio de Mensagens e Fila Local Resiliente
- **Credencial ausente (`!creds?.token`):** `sendUazapiText()` e `sendUazapiMedia()` **não descartam a mensagem**; retornam `{ dispatched: false, provider: 'uazapi_local_queue' }` e o backend persiste a mensagem em `whatsapp_messages` com `deliveryStatus = 'queued'` e `deliveryDetail` explicativo, exibindo banner de aviso ao operador na UI.
- **Erro HTTP ou falha de rede/timeout (20s):** retorna `provider: 'uazapi_api_error'` ou `'uazapi_network_error'`, grava `deliveryStatus = 'failed'` com `deliveryDetail`, mantendo registro auditável na conversa e no espelho comercial.
- **Fallback Cross-Provider em Agendamentos (`src/routes/appointmentsRoutes.ts`):** Ao confirmar um agendamento, tenta enviar primeiro pela instância **UaZapi** (`moduleId: 'appointments'`). Se não houver instância ou o disparo falhar (`!delivered`), **faz fallback automático para `sendGotalkMessage()`**. Se ambos falharem, grava na thread local como `queued`.
- **Troca manual instantânea por conversa:** Tanto na Mensageria completa quanto no `FixedWhatsAppDock`, o operador pode alternar o `provider` da conversa entre `UaZapi` e `GoTalk` (ou trocar de instância UaZapi via `PATCH /api/whatsapp/threads/:id`).

### 6.2. Fallback de Recepção / Sincronização (Push → Pull em 4 Níveis)
Se o **Webhook (Push)** falhar por oscilação de URL pública, firewall ou restart do servidor UaZapi, o sistema oferece **4 níveis de recuperação via Pull**:

1. **Sincronização Operacional Unificada (`POST /api/whatsapp/sync`):**
   - Acionada pelo botão **"Sincronizar"** no `FixedWhatsAppDock` ou no `WhatsappMessagingModule`.
   - Sonda `GET /instance/status` em cada instância ativa permitida ao usuário, **atualizando `isConnected`, `connectedPhone` e `profileName` no PostgreSQL**.
   - Para cada instância online, busca os **12 chats mais recentes** (`findUazapiChats(creds, 12, 0)`) e as **12 últimas mensagens** de cada chat (`findUazapiMessages(creds, chatId, 12)`), deduplicando por `externalMessageId`.
2. **Sincronização Administrativa por Instância (`POST /api/integrations/uazapi/sync-chats`):**
   - Sonda os **15 chats mais recentes** e **15 mensagens por chat** da instância selecionada e espelha em `prospection_leads`.
3. **Sincronização Contextual por Cliente/Admissão (`syncClientWhatsappConversations`):**
   - Varre instâncias ativas procurando histórico específico do telefone do cliente em `/chat/find` e `/message/find` ao abrir ou sincronizar a ficha de cliente/cobrança.
4. **Importação Integral em Lote (`POST /api/config/uazapi/import-history` + `GET /api/config/uazapi/import-status`):**
   - Disponível em **Configurações → WhatsApp UaZapi & Grupos → Histórico & Importação UaZapi**.
   - Varre **todas** as instâncias ativas, coleta até **35 chats por instância** e **25 mensagens por chat**, deduplica por `externalMessageId` e reporta progresso em tempo real (`uazapiImportState`) com polling na UI a cada 2 segundos.

### 6.3. Fallback de Conexão e Credenciais
- **Auto-detecção no cadastro (`POST /api/integrations/uazapi/instances`):** Se o token falhar em `/instance/status`, faz fallback para `/instance/all` com `admintoken`.
- **Erro 404/409 no `/instance/connect` (`connectUazapiInstance`):** Algumas versões da UaZapi retornam `404` ou `409` ao chamar `/instance/connect` quando a instância **já está conectada**. O cliente intercepta `404`/`409` e consulta `GET /instance/status`; se `connected === true`, retorna sucesso normalmente em vez de erro.
- **Remoção forçada local (`DELETE /api/config/uazapi/instances/:id?force=true`):** Se a API remota da UaZapi estiver fora do ar ou com token expirado ao tentar desconectar durante a exclusão, permite forçar a remoção local sem bloquear a limpeza administrativa.
- **Cadeia de 10 níveis em `resolveUazapiCredentials`:** Degrada de instância explícita → instância conectada do grupo/unidade/módulo → padrão da unidade → qualquer conectada → `UAZAPI_TOKEN` do `.env`.

### 6.4. Fallback de Ligações de Voz/Vídeo (`WhatsappVoiceCallIviBar.tsx` + `server.ts`)
Muitas instâncias UaZapi/WhatsApp Web não suportam sinalização VoIP programática (`POST /calls/offer` retorna `404`, `405`, `501` ou `"not supported"`):
1. `makeUazapiCall()` detecta `unsupportedByApi = true` ou falha de token.
2. `POST /api/whatsapp/uazapi/calls/start` **não aborta o atendimento**: registra o log em `whatsapp_call_logs`, cria o link direto `https://wa.me/{digits}` (`whatsappLink`) e retorna `{ assistedIviMode: true }`.
3. O componente `WhatsappVoiceCallIviBar.tsx` habilita automaticamente o **Modo Assistido Ivi**:
   - Exibe link direto para iniciar a ligação pelo WhatsApp Desktop/Web/Celular;
   - Oferece **gravação de áudio pelo microfone do navegador** via API `MediaRecorder` (`audio/webm` ou `audio/ogg`), com cronômetro ao vivo;
   - Oferece **upload de arquivo de áudio externo** (`.mp3`, `.ogg`, `.wav`, `.webm`) ou **notas manuais** se não houver microfone;
   - Ao encerrar, envia para `POST /api/whatsapp/uazapi/calls/:id/recording` (ou `/summarize`), que arquiva o áudio no Bucket da Invicta, transcreve com Gemini/Ivi, gera o resumo e publica na conversa do cliente.

### 6.5. Fallback de Criptografia e Schema DB
- **Chave AES-256-GCM (`deriveAesKey`):** `ENCRYPTION_KEY` → `SQL_PASSWORD` → `'financepro-uazapi-local-key'` (permite operação local imediata mesmo sem `ENCRYPTION_KEY` definida, embora `ENCRYPTION_KEY` dedicada seja recomendada em produção).
- **Auto-migração no Boot (`ensureWhatsappSchemaColumns`):** Garante colunas de delivery em `whatsapp_messages` via `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` no startup para evitar quebra em bancos legados.

---

## 7. Diagnóstico Técnico: Conexão Parada e Prevenção de Desconexão (Keep-Alive)

Esta seção responde diretamente à preocupação central de **"impedir que a conexão parada seja desconectada"**, diferenciando com rigor **o que já existe no código atual** do **que ainda não está automatizado em background**.

### 7.1. O Que Já Existe Hoje no Código

| Mecanismo Existente | Onde Está Implementado | Comportamento Real |
| :--- | :--- | :--- |
| **1. Keep-Alive TCP HTTP do servidor Node/Express** | `server.ts` (linhas 11722–11724) | `server.keepAliveTimeout = 65_000`, `server.headersTimeout = 66_000`, `server.requestTimeout = 300_000`. Mantém conexões HTTP de entrada (navegador/webhooks) vivas por 65s para evitar `502` em proxy reverso — **não envia tráfego para a UaZapi**. |
| **2. Timeout de saída para UaZapi** | `src/services/uazapi.ts` (linha 163) | Toda chamada `uazapiFetch` usa `AbortSignal.timeout(20000)` (20s), evitando que sockets travados em instância ociosa/presa bloqueiem o event loop do Node.js. |
| **3. Atualização passiva via Webhook `connection`** | `server.ts` (linhas 10080–10090) | Se a UaZapi emitir evento `connection` (queda ou reconexão), o backend atualiza imediatamente `unit_whatsapp_credentials.is_connected` no banco. |
| **4. Sondagem durante pareamento QR** | `ConfigUnitsAndUazapiView.tsx` (linhas 155–183) | `setInterval` de **5 segundos** chama `POST /api/integrations/uazapi/test`, executando `GET /instance/status` na UaZapi **apenas enquanto o modal de QR Code está aberto**. |
| **5. Sondagem sob demanda ("Sincronizar" / "Testar")** | `server.ts` (`/api/whatsapp/sync`, `/api/integrations/uazapi/test`) | Quando o operador ou administrador aciona manualmente, consulta `GET /instance/status` e atualiza `isConnected` no banco. |
| **6. Hidratação persistente no boot** | `server.ts` (linha 489) + `messagingConfigPersistence.ts` | Após restart do servidor, credenciais globais e tokens por instância sobrevivem no PostgreSQL (não se perdem em memória). |

### 7.2. O Que NÃO Existe Hoje (Lacuna Técnica Identificada na Auditoria)

A varredura completa por todos os temporizadores (`setInterval`) em `server.ts`, `src/services/` e `src/components/` confirmou que:

- **Não há nenhum worker/cron/heartbeat em background** no `server.ts` monitorando instâncias UaZapi ociosas (ao contrário de Santander PIX que possui `startSantanderPixFallbackPoller` a cada 45s e do Backup que possui `startBackupScheduler` a cada 25s).
- **O endpoint `POST /message/presence` consta apenas no comentário JSDoc de topo** de `src/services/uazapi.ts` (linha 16), **sem função implementada ou agendador chamando-o** atualmente.
- **Não há reconexão automática (`POST /instance/connect`) nem re-registro periódico de webhook (`POST /webhook`)** quando uma instância fica inativa por longos períodos sem mensagens ou sofre queda silenciosa no servidor UaZapi / WhatsApp Web (Baileys/WaSocket).
- **Consequência prática atual:** Se uma instância UaZapi ficar "parada" (sem tráfego de entrada/saída) e o servidor UaZapi ou o proxy/load balancer derrubar a sessão WebSocket interna ou perder o webhook, o FinancePro **só percebe a desconexão** quando:
  1. Um evento `connection` chegar via webhook (se o webhook ainda estiver ativo); **ou**
  2. Um usuário tentar enviar uma mensagem (recebendo erro na hora) ou clicar em **Sincronizar** / **Verificar Status Remoto**.

### 7.3. Recomendações de Arquitetura para Blindar Conexões Paradas (Roadmap de Evolução)

Para impedir que instâncias UaZapi ociosas desconectem silenciosamente ou fiquem com estado defasado, o padrão compatível com a arquitetura atual do projeto (`startSantanderPixFallbackPoller` / `startBackupScheduler`) é adicionar um **Watchdog & Keep-Alive UaZapi** em background no `server.ts` com 4 pilares:

1. **Heartbeat / Status Watchdog Periódico (ex.: a cada 3–5 minutos):**
   - Iterar sobre instâncias com `active = true` em `unit_whatsapp_credentials`.
   - Executar `GET /instance/status` (`getUazapiInstanceStatus`) para manter fluxo HTTP ativo, validar saúde da sessão na UaZapi e sincronizar `isConnected`, `connectedPhone` e `profileName` no PostgreSQL (emitindo evento WebSocket `uazapi:status` em caso de mudança).
2. **Keep-Alive de Presença Opcional (para instâncias ociosas há > X minutos):**
   - Implementar função `sendUazapiPresence(creds, number, 'available' | 'unavailable')` usando `POST /message/presence` (ou ping leve de status + `/chat/find` com `limit: 1`) em intervalos controlados (ex.: 15–30 min apenas quando não houve tráfego recente), evitando bloqueios/rate-limit no WhatsApp e mantendo o socket ativo no provedor.
3. **Auto-Reconexão Segura + Re-registro de Webhook:**
   - Caso `GET /instance/status` retorne `connected: false` com `loggedIn: true` (sessão pareada mas dormindo/desconectada temporariamente, sem logout definitivo do celular), disparar automaticamente `POST /instance/connect` (`connectUazapiInstance`) com backoff exponencial.
   - Se a instância estiver conectada mas `webhookRegisteredAt` for nulo ou antigo, ou o `GET /webhook` não retornar a URL esperada do FinancePro, re-registrar `POST /webhook` automaticamente.
4. **Pull de Segurança (Fallback do Webhook):**
   - Caso o tempo desde `_lastWebhookAt` ultrapasse um limiar (ex.: 5–10 minutos) com instâncias online, disparar um pull leve (`findUazapiChats(creds, 5, 0)`) para garantir que nenhuma mensagem recebida durante queda momentânea de webhook seja perdida.

*(Nota operacional imediata sem alterar código: manter pelo menos o `Config → WhatsApp UaZapi → Verificar Status` após reinicializações da instância remota, configurar `APP_PUBLIC_URL` fixa em produção, definir `ENCRYPTION_KEY` fixa nos Secrets e garantir que o celular pareado não entre em modo de suspensão profunda/economia agressiva de bateria caso use pareamento legado.)*

---

## 8. Catálogo Consolidado de Endpoints, Parâmetros e Eventos

### 8.1. Endpoints Internos do FinancePro (Backend → Frontend / Integrações)

| Método & Rota | Auth | Função |
| :--- | :--- | :--- |
| `GET /api/integrations/uazapi/status` | Auth | Lista instâncias sanitizadas (sem tokens) + estado global em runtime (`_lastWebhookAt`, `_lastCheckAt`, `_lastError`, `source`). |
| `POST /api/integrations/uazapi/instances` | Admin | Provisionamento rápido (detecta automaticamente token de instância vs `admintoken`). |
| `POST /api/integrations/uazapi/discover` | Admin | Auto-descoberta em lote usando `adminToken` global (`GET /instance/all`). |
| `POST /api/integrations/uazapi/test` | Admin | Testa `/instance/status` e `/webhook` de uma instância e atualiza status no banco. |
| `POST /api/integrations/uazapi/connect` | Admin | Inicia pareamento via QR Code ou `pairCode` (`{ instanceId, phone? }`). |
| `POST /api/integrations/uazapi/disconnect` | Admin | Desconecta a sessão remota (`POST /instance/disconnect`) e marca `isConnected = false`. |
| `POST /api/integrations/uazapi/register-webhook` | Admin | Registra URL de webhook na UaZapi e atualiza `webhookRegisteredAt` / `webhookLastError`. |
| `POST /api/integrations/uazapi/sync-chats` | Admin | Puxa 15 chats x 15 mensagens da instância e espelha em Prospecção. |
| `POST /api/integrations/uazapi/webhook` *(+ `/api/uazapi/webhook/:p1?/:p2?`)* | Token/Secret | Receptor oficial de eventos `connection`, `messages_update`, `call`, `messages`. |
| `POST /api/integrations/uazapi/test-webhook` | Admin | Autoteste E2E (valida 401, ingestão, ACK=3, revogação imutável e limpeza). |
| `GET /api/config/uazapi/global-config` | Admin | Lê resumo da config global (`defaultServerUrl`, flags booleanas e `source`). |
| `PUT /api/config/uazapi/global-config` | Admin | Salva config global criptografada AES-256-GCM em `system_settings`. |
| `POST /api/config/uazapi/instances/save` | Admin | Cria/edita instância com governança completa (grupos, módulos, titular, padrão da unidade) + auto-status + auto-webhook. |
| `DELETE /api/config/uazapi/instances/:id` | Admin | Desconecta remotamente e remove instância (`?force=true` força remoção local). |
| `GET /api/config/uazapi/history` | Auth | Histórico paginado (50/pág) de mensagens `uazapi` com filtros (`phone`, `direction`, `instanceId`, `from`, `to`). |
| `POST /api/config/uazapi/import-history` | Admin | Importação integral em lote (até 35 chats x 25 msgs por instância ativa). |
| `GET /api/config/uazapi/import-status` | Auth | Progresso em tempo real (`running`, `chatsProcessed`, `totalChats`, `messagesInserted`). |
| `GET /api/whatsapp/threads` | Auth | Lista threads, mensagens, instâncias autorizadas ao grupo/unidade e runtime UaZapi. |
| `POST /api/whatsapp/threads` | Auth | Cria/reabre thread escolhendo `provider: 'uazapi'` e `uazapiInstanceId`. |
| `PATCH /api/whatsapp/threads/:id` | Auth | Alterna dinamicamente `provider` (`uazapi` ↔ `gotalk`) e `uazapiInstanceId`. |
| `POST /api/whatsapp/sync` | Auth | Sincronização unificada (sonda status de todas as instâncias ativas da unidade + puxa 12x12 UaZapi + GoTalk). |
| `POST /api/whatsapp/threads/:id/messages` | Auth | Envia mensagem de texto (ou simula/grava áudio) com fallback em fila local. |
| `POST /api/whatsapp/threads/:id/send-file` | Auth | Envia mídia (`image`, `video`, `audio`, `document`) arquivando no Bucket da Invicta. |
| `GET /api/whatsapp/uazapi/calls` | Auth | Lista histórico de ligações (`whatsapp_call_logs`) filtrado por cliente/lead/thread. |
| `POST /api/whatsapp/uazapi/calls/start` | Auth | Tenta discagem via `/calls/offer` com fallback automático para `assistedIviMode` + `wa.me`. |
| `POST /api/whatsapp/uazapi/calls/:id/terminate` | Auth | Encerra ligação via `/calls/terminate` e atualiza duração/status. |
| `POST /api/whatsapp/uazapi/calls/:id/recording` | Auth | Recebe áudio gravado/anexado, salva no Bucket, transcreve e resume com a Ivi. |
| `POST /api/whatsapp/uazapi/calls/:id/summarize` | Auth | Registra resumo manual/notas da ligação quando não há áudio gravado. |

### 8.2. Endpoints Externos da API UaZapiGO V2 Consumidos (`src/services/uazapi.ts`)

| Método & Path UaZapi | Header de Autenticação | Uso no FinancePro |
| :--- | :--- | :--- |
| `GET /instance/status` | `token: <INSTANCE_TOKEN>` | Verifica `connected`, `loggedIn`, `profileName`, `jid/owner` e QR ativo. |
| `POST /instance/connect` | `token: <INSTANCE_TOKEN>` | Gera QR Code (`{}`) ou `pairCode` (`{ phone }`). Trata 404/409 via `/instance/status`. |
| `POST /instance/disconnect` | `token: <INSTANCE_TOKEN>` | Encerra sessão WhatsApp da instância. |
| `GET /instance/all` | `admintoken: <ADMIN_TOKEN>` | Auto-descoberta de todas as instâncias no servidor UaZapi. |
| `POST /send/text` | `token: <INSTANCE_TOKEN>` | Envio de mensagem de texto `{ number, text }`. |
| `POST /send/media` | `token: <INSTANCE_TOKEN>` | Envio de mídia `{ number, type, file, text?, docName?, mimetype? }`. |
| `POST /chat/find` | `token: <INSTANCE_TOKEN>` | Busca conversas individuais (ignora grupos `@g.us`), ordenado por `-wa_lastMsgTimestamp`. |
| `POST /message/find` | `token: <INSTANCE_TOKEN>` | Busca histórico de mensagens de um `chatid`, extraindo tipo, autor e `operatorName`. |
| `GET /webhook` | `token: <INSTANCE_TOKEN>` | Inspeciona configuração de webhook ativa na instância. |
| `POST /webhook` | `token: <INSTANCE_TOKEN>` | Registra/ativa webhook com eventos `messages`, `messages_update`, `connection`, `call`. |
| `POST /calls/offer` | `token: <INSTANCE_TOKEN>` | Tenta iniciar chamada VoIP/vídeo (`{ to: '<num>@s.whatsapp.net', number, isVideo }`). |
| `POST /calls/terminate` | `token: <INSTANCE_TOKEN>` | Encerra chamada VoIP em andamento (`{ callId }`). |

### 8.3. Eventos WebSocket Emitidos pelo FinancePro (`/ws`)

Todos os eventos são transmitidos apenas a conexões WebSocket autenticadas e filtradas por `allowedUnitIds`:

- `whatsapp:thread_created` — Nova conversa criada (UaZapi ou GoTalk).
- `whatsapp:thread_updated` — Troca de provedor/instância ou dados da thread.
- `whatsapp:message` — Nova mensagem recebida (webhook), enviada (API) ou resumo de ligação Ivi publicado.
- `whatsapp:ack` — Atualização de confirmação de entrega/leitura (`1`, `2`, `3`).
- `whatsapp:revoked` — Sinalização de mensagem apagada na origem (mantida imutável no banco).
- `whatsapp:read` — Zera `unreadCount` da thread.
- `whatsapp:synced` — Conclusão de sincronização em lote.
- `whatsapp:call` — Evento de chamada recebido via webhook ou encerrado/resumido com a Ivi.
