# Documentação Técnica e Operacional Completa
## Administração Financeira → Contas a Receber e Contas a Pagar

**Sistema:** FinancePro Assessoria  
**Escopos Cobertos:**
- `Administração Financeira → Contas a Receber` (`finance`, `finance_operacao`, `finance_receber`)
- `Administração Financeira → Contas a Pagar` (`finance_pagar`)

> Este documento descreve integralmente a arquitetura, interface de usuário, regras de negócio, fluxos operacionais, integrações bancárias (Santander Boleto v2 / PIX v2), mensageria WhatsApp (GoTalk / UaZapi), notificações Ivi IA, eventos WebSocket, endpoints REST e modelo relacional de dados das rotinas de **Contas a Receber** e **Contas a Pagar**.

---

## Sumário

1. [Visão Geral, Acesso, Permissões e Arquitetura Unificada](#1-visão-geral-acesso-permissões-e-arquitetura-unificada)
2. [Comparativo Estrutural: Contas a Receber vs. Contas a Pagar](#2-comparativo-estrutural-contas-a-receber-vs-contas-a-pagar)
3. [Tela Principal de Gestão de Títulos (`FinancialTitlesManager`)](#3-tela-principal-de-gestão-de-títulos-financialtitlesmanager)
4. [Cadastro e Edição Completa do Título (`FinancialTitleFormView`)](#4-cadastro-e-edição-completa-do-título-financialtitleformview)
5. [Sub-rotinas Operacionais e Regras Transacionais (`FinancialTitlesModals`)](#5-sub-rotinas-operacionais-e-regras-transacionais-financialtitlesmodals)
6. [Rotinas Exclusivas de Contas a Receber (Santander, WhatsApp, Régua Ivi e Auditoria)](#6-rotinas-exclusivas-de-contas-a-receber-santander-whatsapp-régua-ivi-e-auditoria)
7. [Rotinas e Particularidades de Contas a Pagar](#7-rotinas-e-particularidades-de-contas-a-pagar)
8. [Diagramas de Ciclo de Vida e Fluxo Contábil-Bancário](#8-diagramas-de-ciclo-de-vida-e-fluxo-contábil-bancário)
9. [Catálogo Completo de Endpoints REST e Eventos WebSocket](#9-catálogo-completo-de-endpoints-rest-e-eventos-websocket)
10. [Modelo de Dados (Tabelas, Colunas, Índices e JSONB)](#10-modelo-de-dados-tabelas-colunas-índices-e-jsonb)

---

## 1. Visão Geral, Acesso, Permissões e Arquitetura Unificada

### 1.1 Navegação e Pontos de Entrada (`src/App.tsx` e `FinanceModule.tsx`)

No menu lateral em **Receita → Administração Financeira**, os submenus relevantes operam da seguinte forma:

| Item de Menu (`ModuleId`) | Rótulo na Interface | Componente Renderizado | Escopo (`scope`) |
|---|---|---|---|
| `finance_receber` (e legados `finance`, `finance_operacao`) | **Contas a Receber** | `FinanceModule` → `FinancialTitlesManager` | `'RECEBER'` |
| `finance_pagar` | **Contas a Pagar** | `FinanceModule` → `FinancialTitlesManager` | `'PAGAR'` |
| `finance_regua` | **Régua de Cobrança (Ivi)** | `FinanceModule` → `ReguaCobrancaIviView` | `'RECEBER'` (estágios `-15d`, `-5d`, `+7d` e Varredura 07h) |

> **Observação de Integração:** A barra lateral exibe um badge numérico (`financePendingCount + financeUnread`) e indicador pulsante em **Contas a Receber** sempre que há pendências financeiras ou notificações não lidas do setor `financeiro`.

### 1.2 Controle de Acesso (RBAC e Isolamento Multiunidade)

- **Autenticação & Módulos (`server.ts` / `financialRoutes.ts` / `santanderRoutes.ts`)**:
  - Todas as rotas `/api/financial-titles*` exigem autenticação (`requireAuth`) e verificação de módulo `requireAnyModule('finance', 'collection', 'audit')` (`requireFinColl`).
  - As rotas `/api/finance*` exigem `requireAuth` e `requireModule('finance')`.
  - As rotas `/api/santander/*` exigem `requireAuth` e `requireAnyModule('finance', 'collection', 'audit')`, com exceção dos webhooks externos (`/api/santander/webhooks/boleto` e `/api/santander/webhooks/pix`), que possuem tratamento público/segredo configurável (`webhookSecret`).
  - **Restrições por Perfil nas Rotas Santander**: Operações sensíveis de configuração bancária e carteira Santander (`/bank-accounts/:id/santander-config`, `/test-connection`, `/workspaces`, `/accounts`, `/settlements/*`, `/emit-reissue`) exigem `requireModule('finance')` (ou `requireAnyModule('finance', 'collection')` conforme a rota).
- **Isolamento por Unidade (`unitId`)**:
  - Todo título pertence a uma unidade (`financial_titles.unit_id`).
  - O backend valida `getAllowedUnitIds(req)` e `isUnitPermitted(req, targetUnitId)` em todas as leituras, criações, edições, baixas, estornos, cancelamentos, exclusões e integrações Santander.
  - Em operações em lote (`settle-batch`, `batch-cancel`, `cancel-settlements`, `link-deductions`, `group-invoice`), se qualquer título selecionado pertencer a uma unidade não autorizada ao usuário logado, a requisição é abortada com HTTP `403`.

### 1.3 Bootstrap Inicial de Dados (`FinanceModule.tsx`)

Ao abrir qualquer visão do módulo financeiro (e automaticamente a cada `wsTick` de WebSocket), `FinanceModule` executa em paralelo (`Promise.all`):
1. `GET /api/finance` → `titles`, `clients`, `admissions`, `settings`
2. `GET /api/finance/suppliers` → `suppliers` (registros da tabela `clients` com `natureza = 'F'`)
3. `GET /api/finance/document-types` → `documentTypes`
4. `GET /api/finance/bearers` → `bearers`
5. `GET /api/finance/chart-of-accounts` → `chartOfAccounts`
6. `GET /api/finance/bank-accounts` → `bankAccountsList`
7. `GET /api/finance/bank-movements` → `bankMovementsList`
8. `GET /api/cadastros/bootstrap` → `departments`, `collaborators`
9. `GET /api/cadastros/banks` → `registeredBanks`

Além disso, `FinancialTitlesManager` mantém seu próprio estado sincronizado via `GET /api/financial-titles?scope=RECEBER|PAGAR`, combinando clientes e fornecedores em `mergedPeople` (preservando `natureza: 'F'` para fornecedores).

---

## 2. Comparativo Estrutural: Contas a Receber vs. Contas a Pagar

Embora ambos compartilhem o motor unificado (`FinancialTitlesManager` + `financial_titles`), regras específicas diferenciam receitas e despesas:

| Dimensão | Contas a Receber (`scope = 'RECEBER'`) | Contas a Pagar (`scope = 'PAGAR'`) |
|---|---|---|
| **Prefixo de Código Interno** | `REC-<ID>` / `TIT-...` / `FAT-...` | `PAG-<ID>` / `FAT-...` |
| **Cadastro de Pessoa (Parceiro)** | Todos os clientes/parceiros (`clients`) | Prioriza Fornecedores (`natureza = 'F'`) ordenados no topo do seletor |
| **Situação de Cobrança (`collectionStatus`)** | `EM_DIA`, `COBRAR`, `NAO_COBRAR` | Forçado internamente como `'EM_DIA'` (sem régua de cobrança) |
| **4º Card de KPI** | **Prazo Médio Recebimento** (média em dias entre `issueDate`/`dueDate` e `paidAt` nos últimos 90 dias) | **Vencimentos Próx. 7 Dias** (valor total em R$ a pagar de hoje até `+7d`) |
| **Natureza do Movimento Bancário na Baixa** | `movementType = 'CREDITO'`, `origin = 'BAIXA_RECEBER'` | `movementType = 'DEBITO'`, `origin = 'BAIXA_PAGAR'` |
| **Efeito no Saldo da Conta Corrente** | **Soma** (`current_balance_cents + amount`) | **Subtrai** (`current_balance_cents - amount`) |
| **Setor Notificado via Ivi ao Criar Título** | `'cobranca'` (se `collectionStatus === 'COBRAR'`) ou `'financeiro'` | `'financeiro'` |
| **Integração Santander Boleto v2 / PIX v2** | Habilitada (Botões individuais `Boleto/PIX`, lote `Emitir / Reemitir Boleto`, `Baixa via API Bancária`, emissão automática na recorrência) | **Bloqueada/Oculta** (API retorna HTTP `400` se tentar emitir boleto/PIX para `PAGAR`) |
| **Banner Régua de Cobrança (Ivi)** | Exibido no topo com acesso direto a `finance_regua` | Não exibido |
| **Vinculação com Admissão / Auditoria** | Exibe banner de origem automática, protocolo da admissão e modal `AdmissionViewerModal` | Lançamento manual, recorrente ou faturado |
| **Tipos de Plano de Contas no Formulário** | Filtra contas `receita` ou `ambos` (fallback para todas se vazio) | Filtra contas `despesa` ou `ambos` (fallback para todas se vazio) |

---

## 3. Tela Principal de Gestão de Títulos (`FinancialTitlesManager`)

O componente `FinancialTitlesManager.tsx` (1.897 linhas) implementa o painel operacional completo para ambos os escopos.

### 3.1 Cabeçalho de Ações e Sub-botões

No topo da tela são exibidos:
- **Título e Subtítulo**: *"Contas a Receber"* (ou *"Contas a Pagar"*) + contagem total filtrada.
- **Botões Principais**:
  - `Novo Título` (`+`) → abre `FinancialTitleFormView` em modo de criação.
  - `Lançamento Recorrente` → abre `RecurringInstallmentsModal` para geração de 1 a 120 parcelas mensais.
  - *(Apenas `RECEBER`)* `Emitir / Reemitir Boleto` → abre `EmitReissueBoletoModal` para os títulos marcados (`selectedIds`).
  - *(Apenas `RECEBER`)* `Baixa via API Bancária` → abre `ApiBankSettlementModal` (conciliação ativa via Santander Boleto v2 / PIX v2).
  - *(Apenas `RECEBER`)* Banner superior informativo com atalho para **Régua de Cobrança (Ivi)** (`onOpenRegua`).

### 3.2 Faixa de KPIs (4 Cards Superiores)

Calculados em tempo real sobre os títulos da unidade/escopo atual (ignorando cancelados/agrupados onde aplicável):
1. **Recebidos / Pagos (Mês Atual ou Total Filtrado)**: Quantidade e valor total (`R$`) de títulos quitados (`PAGO`).
2. **Em Aberto (A Vencer)**: Quantidade e saldo aberto com `dueDate >= hoje`.
3. **Vencidos (Em Atraso)**: Quantidade e saldo devedor com `dueDate < hoje` em aberto/parcial.
4. **Dinâmico por Escopo**:
   - `RECEBER`: **Prazo Médio Recebimento** (média em dias entre emissão/vencimento e data de pagamento efetivo).
   - `PAGAR`: **Vencimentos Próx. 7 Dias** (soma do saldo aberto com vencimento entre hoje e `hoje + 7 dias`).

### 3.3 Régua Visual de Faixas de Atraso (5 Cards Clicáveis)

Logo abaixo dos KPIs há 5 cards interativos que contabilizam títulos vencidos por faixa de atraso e funcionam como **filtros de clique único** (clicar novamente remove o filtro):
- `1 a 5 dias`
- `6 a 30 dias`
- `31 a 60 dias`
- `61 a 90 dias`
- `Acima de 90 dias`

### 3.4 Abas Rápidas, Busca, Filtros Avançados e Colunas Opcionais

- **Abas Rápidas**:
  - `Em Aberto` (`open` — padrão)
  - `Vencidos` (`overdue`)
  - `Parciais` (`partial`)
  - `Liquidados` (`settled`)
  - `Todos` (`all`)
- **Barra de Busca**: Debounce de `300ms` pesquisando simultaneamente em:
  - Nº do Documento (`documentNumber`) / Código interno (`titleCode`)
  - Nome ou CPF/CNPJ do Cliente/Fornecedor
  - Histórico / Descrição (`description`)
- **Filtros Avançados (`CollapsibleFilterBar`)**:
  - `Status Exato` (`ABERTO`, `PARCIAL`, `PAGO`, `CANCELADO`, `AGRUPADO`, `FATURA_GERADA`, `ADIANTAMENTO`, `DEVOLUCAO`, `DEVOLUCAO_VINCULADA`)
  - `Cliente / Fornecedor` (`personFilterId`)
  - `Tipo de Documento` (`docTypeFilterId`)
  - `Vencimento De / Até` (`dueFrom` / `dueTo`)
  - `Baixa / Liquidação De / Até` (`settledFrom` / `settledTo`)
  - Botão `Limpar Filtros`
- **Seletor de Colunas Visíveis**:
  - `Emissão` (`showIssueCol` — oculta por padrão)
  - `Tipo Doc.` (`showDocTypeCol`)
  - `Histórico` (`showHistoryCol`)

### 3.5 Grade de Títulos, Ordenação, Paginação e Totalizador

- **Colunas da Grade**:
  1. Checkbox de seleção em lote
  2. `Documento / Parcela` (`documentNumber`, `titleCode`, `installmentNumber/totalInstallments`, badges `PROTESTO`, `PROVISÃO`, `FATURA`, `ADIANTAMENTO`, `DEVOLUÇÃO`, `SANTANDER BOLETO`, `PIX ATIVO`)
  3. `Cliente` ou `Fornecedor` (nome + CPF/CNPJ + badge se cadastro `suspenso`/`cancelado`)
  4. `Emissão` *(opcional)*
  5. `Vencimento` (com contagem de dias em atraso em vermelho ou *"Vence hoje"* em âmbar)
  6. `Tipo Doc.` *(opcional)*
  7. `Histórico` *(opcional)*
  8. `Valor Original` (`amountCents`)
  9. `Saldo Aberto` (`currentBalanceCents`)
  10. `Status` (badge colorida semântica)
  11. `Ações` (menu contextual / ícones rápidos por linha)
- **Ordenação Clicável**: Suporta ordenação ascendente/descendente por `documentNumber`, `clientName`, `dueDate`, `issueDate`, `balance`, `amount` e `status`.
- **Paginação**: `50` registros por página com navegação Anterior / Próxima e exibição do intervalo atual.
- **Rodapé Totalizador Expansível**: Soma `Valor Original`, `Juros/Multa`, `Descontos`, `Valor Pago/Recebido` e `Saldo Devedor` tanto da página exibida quanto de todo o conjunto filtrado.

### 3.6 Ações por Linha e Barra de Ações em Lote

#### Ações Individuais na Linha
- **Editar / Abrir Ficha**: Abre `FinancialTitleFormView`.
- *(Apenas `RECEBER`)* **Boleto / PIX Santander**: Abre `SantanderPaymentModal` para o título.
- **Dar Baixa**: Abre `SettlementModal` pré-selecionando apenas aquele título.
- **Liberar Protesto / Provisão**: Exibido quando `isProtested = true` ou `isProvision = true` (abre `ReleaseProtestProvisionModal`).
- **Ver Parcelas Filhas**: Exibido se o título for pai de uma recorrência (`ViewChildrenModal`).
- **Rastrear Fatura / Títulos Agrupados**: Exibido se `titleType === 'FATURA'` ou `status === 'AGRUPADO'` (`InvoiceTraceModal`).
- **Estornar Baixa(s)**: Exibido quando há baixas vinculadas (`CancelSettlementModal`).
- **Reabrir Título**: Disponível para títulos `CANCELADO` (`PATCH /api/financial-titles/:id/reopen`).
- **Auditoria do Título**: Abre `TitleAuditModal` com todo histórico cumulativo de eventos.
- **Excluir Definitivamente**: Exibido apenas quando `status === 'CANCELADO'`, sem baixas e sem parcelas filhas (`DeleteTitleConfirmModal`).

#### Barra Flutuante de Ações em Lote (quando `selectedIds.length > 0`)
1. **Baixar Selecionados** → Abre `SettlementModal` (exige que todos os títulos marcados sejam do **mesmo cliente/fornecedor**, não estejam cancelados/agrupados/pagos e não possuam trava de protesto/provisão).
2. **Faturar / Agrupar** → Abre `GroupInvoiceModal` (exige `>= 2` títulos elegíveis da **mesma pessoa**).
3. **Compensar Adiantamento / Devolução** → Abre `DeductionModal` (exige saldo aberto + existência de créditos de adiantamento/devolução disponíveis para a mesma pessoa).
4. **Cancelar Selecionados** → Abre `CancelTitlesModal` com consulta prévia de impacto (`/cancel-impact`).
5. **Estornar Baixas** → Abre `CancelSettlementModal` para os títulos marcados com baixa.
6. *(Apenas `RECEBER`)* **Emitir / Reemitir Boleto** → Abre `EmitReissueBoletoModal`.

---

## 4. Cadastro e Edição Completa do Título (`FinancialTitleFormView`)

O formulário (`FinancialTitleFormView.tsx`, 1.076 linhas) funciona em tela dedicada (substituindo a grade temporariamente) e suporta atalho de teclado **`Ctrl + Enter`** para salvar.

### 4.1 Banners de Contexto e Proteções
- **Pessoa Bloqueada (`suspenso` ou `cancelado`)**: Exibe banner vermelho de alerta e **impede criação, edição ou baixa** enquanto o cadastro permanecer bloqueado. É possível clicar no botão inline de edição de parceiro (`EditPartnerModal`) para regularizar os dados cadastrais sem sair do formulário.
- **Origem Automática (Auditoria / Admissão)**: Quando `admissionId` está preenchido, exibe card informativo da origem (*Auditoria & Boletos*), nº de protocolo/contrato e botão **Visualizar Ficha / Admissão** (`AdmissionViewerModal`).
- **Origem Faturamento**: Quando `titleType === 'FATURA'` ou `status === 'AGRUPADO'`, exibe card de rastreio com os títulos originais ou fatura destino.

### 4.2 Estrutura das 3 Abas do Formulário

#### Aba 1: `Dados do Título`
- **Tipo do Lançamento (`titleType`)**:
  - `PADRAO` (Título Normal)
  - `ADIANTAMENTO` (Adiantamento a Cliente/Fornecedor)
  - `DEVOLUCAO` (Devolução / Nota de Crédito)
  - *(Somente leitura)* `FATURA` (gerado exclusivamente via rotina de agrupamento)
- **Cliente / Fornecedor (`clientId`)**: Select pesquisável com opção de editar parceiro inline (`EditPartnerModal`).
- **Nº Documento (`documentNumber`)** & **Código Interno (`titleCode`)** *(gerado automaticamente caso omitido)*.
- **Parcela (`installmentNumber`)** / **Total de Parcelas (`totalInstallments`)**.
- **Data de Emissão (`issueDate`)**, **Vencimento (`dueDate`)** e **Previsão de Recebimento/Pagamento (`forecastDate`)**.
- **Valor Original (`amountCents`)**, **Juros (`interestCents`)**, **Multa (`fineCents`)**, **Desconto (`discountCents`)** e **Saldo Devedor Atual (`currentBalanceCents`)** *(calculado automaticamente no backend na criação ou ajustado conforme baixas)*.
- **Histórico / Descrição (`description`)**.
- **Travas Exclusivas para `PADRAO`** (mutuamente exclusivas via UI):
  - `Título Protestado (isProtested)`: bloqueia baixa até liberação formal.
  - `Provisionado / Previsão (isProvision)`: bloqueia baixa até confirmação/liberação.
- *(Apenas `RECEBER` na edição)* Botão de acesso direto ao **Boleto / PIX Santander** (`SantanderPaymentModal`).

#### Aba 2: `Classificação e Origem`
- **Unidade / Filial (`unitId`)**: Restrita às unidades permitidas ao operador.
- **Situação de Cobrança (`collectionStatus`)** *(apenas `RECEBER`)*: `EM_DIA`, `COBRAR`, `NAO_COBRAR`.
- **Tipo de Documento (`documentTypeId`)**: Vinculado ao cadastro auxiliar `document_types`.
- **Portador / Cobrador (`bearerId`)**: Vinculado ao cadastro auxiliar `bearers`.
- **Plano de Contas (`chartAccountId`)**: Filtrado por natureza (`receita`/`ambos` para `RECEBER`; `despesa`/`ambos` para `PAGAR`).
- **Departamento / Centro de Custo (`departmentId`)**.
- **Conta Corrente Preferencial (`bankAccountId`)**.
- **Responsável / Operador (`collectorId`)**: Colaborador atribuído.
- **Campos Legados/Integrados**: `originModule`, `originReference`, `boletoProvider`, `ourNumber`, `barcode`, `digitableLine`.

#### Aba 3: `Baixas do Título`
Disponível na edição de títulos existentes:
- Exibe tabela completa de registros em `title_settlements` vinculados ao título:
  - Data da Baixa, Origem (`BAIXA MANUAL`, `BAIXA EM LOTE`, `BAIXA API SANTANDER`, `PIX AUTOMATICO SANTANDER`, `COMPENSACAO_ADIANTAMENTO`, etc.), Forma de Pagamento, Principal, Juros, Multa, Desconto, Total Liquidado, Operador e Nº do Movimento Bancário.
  - **Link Direto para Movimento Bancário**: Clicar no ID do movimento dispara `onNavigate('finance_movimento', { focusMovementId })`, levando o usuário diretamente à linha conciliada em **Movimento**.
- Se o título possuir comprovante anexado no Bucket da Invicta (`receiptDocId`), exibe link de download (`/api/documents/:id/download`).
- Se houver `releaseLogJson`, exibe o histórico cronológico de liberações de protesto/provisão.

---

## 5. Sub-rotinas Operacionais e Regras Transacionais (`FinancialTitlesModals`)

Todas as sub-rotinas críticas descritas abaixo vivem em `FinancialTitlesModals.tsx` (2.465 linhas) e executam transações atômicas (`db.transaction`) em `financialRoutes.ts` (2.427 linhas).

### 5.1 Baixa Total e Baixa Parcial em Lote (`SettlementModal` → `POST /api/financial-titles/settle-batch`)

#### Regras de Elegibilidade (Validadas no Frontend e Backend)
1. Ao menos 1 título deve ser enviado.
2. Todos os títulos do lote devem pertencer à **mesma pessoa** (`clientId` único).
3. Todos devem estar em unidades permitidas ao usuário.
4. O cadastro da pessoa não pode estar `suspenso` nem `cancelado`.
5. Nenhum título pode estar `CANCELADO`, `AGRUPADO`, `FATURA_GERADA` ou já totalmente `PAGO` (`currentBalanceCents <= 0`).
6. Títulos marcados com `isProtested = true` ou `isProvision = true` são **bloqueados** — exigem liberação prévia antes da baixa.

#### Mecânica de Cálculo e Rateio Proporcional
- O operador informa:
  - **Conta Corrente Bancária (`bankAccountId`)** *(obrigatória)*
  - **Data da Baixa (`settlementDate`)**
  - **Forma de Pagamento (`paymentMethod`)**: Ex.: `PIX`, `Boleto`, `Transferência Bancária`, `Dinheiro`, `Cartão`, `Cheque`, `Débito Automático`
  - **Valor Principal a Baixar (`principalCents`)**, **Juros (`interestCents`)**, **Multa (`fineCents`)**, **Desconto (`discountCents`)** e **Histórico (`history`)**
- O modal pré-preenche com o somatório dos saldos abertos, permitindo **baixa parcial** (informando valor principal inferior ao saldo total) ou **baixa total com acréscimos/descontos**.
- **Algoritmo de Rateio no Backend (`settle-batch`)**:
  - Os títulos são ordenados por `dueDate` (mais antigos primeiro).
  - **Principal**: Distribuído sequencialmente (FIFO por vencimento) ou até o limite do saldo de cada título (`remainingPrincipal`), permitindo quitar os primeiros integralmente e deixar o último como `PARCIAL` caso o valor seja menor que o total do lote.
  - **Juros, Multa e Desconto**: Rateados proporcionalmente ao principal baixado em cada título, com ajuste de arredondamento de centavos atribuído ao último título para garantir soma exata (`sum == totalInformed`).
  - **Total Efetivo Movimentado no Banco**:
    $$\text{Total Líquido} = \text{Principal} + \text{Juros} + \text{Multa} - \text{Desconto}$$

#### Efeitos Atômicos no Banco de Dados
Dentro de uma única transação:
1. Cria **1 único registro** em `bank_movements`:
   - `RECEBER` → `movementType = 'CREDITO'`, `origin = 'BAIXA_RECEBER'`
   - `PAGAR` → `movementType = 'DEBITO'`, `origin = 'BAIXA_PAGAR'`
   - `status = 'CONCILIADO'`, `reconciled = true`, `reconciliationDate = settlementDate`, `compensationDate = settlementDate`.
2. Atualiza `bank_accounts.current_balance_cents` (`+` para `RECEBER`, `-` para `PAGAR`).
3. Para cada título atingido, insere 1 linha em `title_settlements` compartilhando o mesmo `batchUuid` e `movementId`.
4. Atualiza `financial_titles`:
   - Novo `currentBalanceCents = max(0, saldoAnterior - principalBaixado - descontoAplicado)`
   - Se `novoSaldo === 0` → `status = 'pago'` e grava `paidAt = settlementDate`
   - Se `novoSaldo > 0` → `status = 'PARCIAL'` e `paidAt = null`
5. Para `RECEBER` quitado (`novoSaldo === 0`), atualiza `collection_cases.status = 'pago'` se existir caso de cobrança vinculado.
6. Grava `audit_logs` (`SETTLE_TITLES_BATCH` e `CREATE_BANK_MOVEMENT`).
7. Dispara broadcast WebSocket `collection:payment` (pontuando o operador no ranking de cobrança, se aplicável) e `finance_updated`.

---

### 5.2 Estorno / Cancelamento de Baixas (`CancelSettlementModal` → `POST /api/financial-titles/cancel-settlements`)

- Lista as baixas (`title_settlements`) dos títulos selecionados.
- **Aviso de Lote Compartilhado**: Se uma baixa pertence a um `batchUuid` que liquidou múltiplos títulos em um único movimento bancário, a rotina cancela todas as baixas daquele lote ou recalcula exatamente o movimento bancário vinculado:
  1. Remove os registros selecionados de `title_settlements`.
  2. Para cada título afetado, recalcula o saldo devedor somando as baixas remanescentes (`principal + discount`) e restaura o `status`:
     - Se saldo restante == `0` → mantém `pago`
     - Se `0 < saldo restante < valorOriginal` → `PARCIAL` (`paidAt = null`)
     - Se saldo restante >= `valorOriginal` → `ABERTO` (`paidAt = null`)
  3. Para o `bank_movements` associado (`movementId`):
     - Se nenhuma outra baixa ainda referencia aquele `movementId` → **exclui** o movimento bancário e reverte integralmente seu valor no `bank_accounts.current_balance_cents`.
     - Se ainda restam baixas no mesmo movimento → **reduz** `bank_movements.amountCents` e reverte a diferença no saldo da conta.
  4. Grava `audit_logs` (`CANCEL_SETTLEMENT`).

---

### 5.3 Compensação de Adiantamentos e Devoluções (`DeductionModal` → `POST /api/financial-titles/link-deductions`)

Permite abater o saldo aberto de títulos `PADRAO` utilizando créditos previamente lançados para a **mesma pessoa** nos tipos `ADIANTAMENTO` ou `DEVOLUCAO`:
- **Lado Esquerdo**: Títulos destino (`PADRAO`, abertos/parciais).
- **Lado Direito**: Títulos origem de crédito (`ADIANTAMENTO` ou `DEVOLUCAO`, com `currentBalanceCents > 0` e não cancelados).
- **Regras da Transação**:
  - Deduz até o menor valor entre o saldo devedor do título destino e o saldo disponível do adiantamento/devolução.
  - Insere baixa em `title_settlements` com `origin = 'COMPENSACAO_ADIANTAMENTO'` ou `'COMPENSACAO_DEVOLUCAO'` (sem movimentar saldo bancário novo, pois o dinheiro já entrou/saiu na emissão do adiantamento).
  - Atualiza o saldo do título destino (`PARCIAL` ou `pago`) e reduz o saldo disponível do crédito; quando o crédito zera, seu status passa para `pago` (ou `DEVOLUCAO_VINCULADA`).
  - Grava `audit_logs` (`LINK_DEDUCTIONS`).

---

### 5.4 Liberação de Protesto e Provisão (`ReleaseProtestProvisionModal` → `POST /api/financial-titles/:id/release`)

- Títulos `PADRAO` com `isProtested = true` ou `isProvision = true` não podem ser baixados até passarem por esta rotina.
- O usuário informa um **motivo obrigatório** (`reason`) e escolhe liberar Protesto, Provisão ou ambos.
- No backend:
  - Desmarca `isProtested = false` e/ou `isProvision = false`.
  - Acrescenta um objeto estruturado ao array JSONB `releaseLogJson`:
    `{ action, reason, userId, userName, releasedAt }`.
  - Grava `audit_logs` (`RELEASE_PROTEST_PROVISION`).

---

### 5.5 Lançamento Recorrente Mensal (`RecurringInstallmentsModal`)

Fluxo em duas etapas para criação de séries de títulos mensais (1 a 120 parcelas):

1. **Pré-visualização (`POST /api/financial-titles/recurrence-preview`)**:
   - Recebe `clientId`, `documentNumberBase`, `firstDueDate`, `installmentsCount` (`1..120`), `amountCents`, `scope`, etc.
   - Gera a matriz de parcelas incrementando 1 mês por parcela (preservando o dia ou ajustando para o último dia do mês quando aplicável, ex.: 31 → 28/29/30) e verifica no banco se o nº de documento (`DOC-1/N`, `DOC-2/N`, ...) já existe para o cliente.
   - Marca parcelas já existentes como **"Será ignorada (já cadastrada)"** para garantir idempotência.

2. **Confirmação e Criação (`POST /api/financial-titles/create-installments`)**:
   - O usuário pode ajustar datas individuais na prévia, escolher a **Conta Corrente** e **(apenas `RECEBER`)** marcar:
     - `Emitir Boletos Santander automaticamente` (`autoEmitSantanderBoleto`)
     - `Incluir QR Code PIX (Boleto Híbrido SX)` (`includePixQr`)
   - No backend:
     - Insere todas as parcelas não duplicadas como `PADRAO`, `ABERTO`, vinculando opcionalmente a um título pai (`parentTitleId`), e notifica o setor correspondente via Ivi.
     - Se `scope === 'RECEBER'` e `autoEmitSantanderBoleto === true`, dispara `emitSantanderBoletoForTitle` sequencialmente para cada parcela criada e retorna o relatório individual de sucesso/erro de emissão bancária.

---

### 5.6 Faturamento / Agrupamento de Títulos (`GroupInvoiceModal` → `POST /api/financial-titles/group-invoice`)

Rotina para consolidar múltiplos títulos em aberto de um mesmo parceiro em novas parcelas de Fatura (`FAT-`):
1. **Pré-requisitos**:
   - Mínimo de **2 títulos selecionados** da **mesma pessoa** e unidade permitida.
   - Nenhum pode estar `PAGO`, `CANCELADO`, `AGRUPADO` ou já ser `FATURA`.
   - Cadastro da pessoa não pode estar `suspenso`/`cancelado`.
2. **Parâmetros de Geração**:
   - `installmentsCount`: `1` a `60` parcelas de fatura.
   - `intervalDays`: `7` a `90` dias entre parcelas (padrão `30`).
   - `firstDueDate`: Data do 1º vencimento da fatura.
   - `chartAccountId`, `documentTypeId`, `bearerId`, `bankAccountId`, `description`.
3. **Efeitos na Transação**:
   - Cria de `1` a `60` novos títulos com `titleType = 'FATURA'`, `origin = 'FATURAMENTO'`, prefixo `FAT-`, distribuindo o somatório dos saldos agrupados (diferença de centavos somada à última parcela).
   - Atualiza todos os títulos originais selecionados para `status = 'AGRUPADO'`, `currentBalanceCents = 0`, `groupedIntoInvoiceId = <ID da 1ª fatura>`.
   - Registra nos títulos originais uma entrada informativa de rastreio em `title_settlements` com `origin = 'FATURA GERADA'` e `amountCents = 0`.
   - **Rastreio (`InvoiceTraceModal`)**: Permite visualizar de qualquer lado (fatura ou título agrupado) a árvore completa de origem e destino.
   - **Rollback Automático no Cancelamento**: Ao cancelar uma fatura (`PATCH /api/financial-titles/:id/cancel`), o sistema cancela todas as parcelas irmãs daquele faturamento (desde que nenhuma tenha baixa ativa) e **restaura automaticamente os títulos originais agrupados** de `AGRUPADO` de volta para `ABERTO` / `VENCIDO` com seus saldos originais intactos!

---

### 5.7 Cancelamento em Lote, Análise de Impacto, Reabertura e Exclusão Definitiva

1. **Análise de Impacto (`POST /api/financial-titles/cancel-impact`)**:
   - Antes de cancelar, o modal consulta o backend para identificar:
     - Títulos que possuem baixas ativas (exigem estorno prévio — não podem ser cancelados diretamente).
     - Títulos do tipo `FATURA` (alerta que o cancelamento reverterá o faturamento e reabrirá os títulos originais `AGRUPADO`).
     - Títulos pais com parcelas filhas vinculadas.
2. **Cancelamento Individual ou em Lote (`PATCH /api/financial-titles/:id/cancel` e `POST /api/financial-titles/batch-cancel`)**:
   - Exige motivo do cancelamento (`cancellationReason`), grava `cancelledAt`, `cancelledBy` e define `status = 'CANCELADO'`.
   - Bloqueado se houver baixas (`title_settlements` com `amountCents > 0`).
3. **Reabertura (`PATCH /api/financial-titles/:id/reopen`)**:
   - Disponível exclusivamente para títulos `CANCELADO`; restaura `status` (`ABERTO` ou `PARCIAL` conforme saldo), limpa flags de cancelamento e registra em `audit_logs`.
4. **Exclusão Física Definitiva (`DELETE /api/financial-titles/:id`)**:
   - Permitida **apenas** quando:
     - `status === 'CANCELADO'`
     - `0` baixas em `title_settlements`
     - `0` títulos filhos ou faturas dependentes
   - Exige confirmação explícita no `DeleteTitleConfirmModal`.

---

### 5.8 Auditoria Acumulativa (`TitleAuditModal` e `MovementAuditModal`)

- **Auditoria do Título (`TitleAuditModal`)**:
  - Consulta `GET /api/audit-logs?entityType=financial_title&entityId=:id` (ou `CONTAS_RECEBER`/`CONTAS_PAGAR`), com paginação de `20` itens por página.
  - Exibe linha do tempo cumulativa: criação, edições campo a campo (`from → to`), liberações de protesto/provisão, emissões Santander, baixas, estornos, cancelamentos e reaberturas.
- **Auditoria do Movimento Bancário (`MovementAuditModal`)**:
  - Consulta `GET /api/cadastros/audit/bank_movement/:id?limit=2000`.

---

## 6. Rotinas Exclusivas de Contas a Receber (Santander, WhatsApp, Régua Ivi e Auditoria)

Esta seção detalha as integrações exclusivas do escopo `RECEBER`.

### 6.1 Emissão Individual de Boleto v2 e PIX v2 (`SantanderPaymentModal`)

Acessível pelo botão **Boleto/PIX** em cada título `RECEBER`:
- **Carregamento (`GET /api/santander/titles/:titleId/payment-data`)**:
  - Retorna conta Santander selecionável, modo de execução (`live_mtls` ou `homologation_offline`), ambiente (`sandbox` ou `production`), código de barras, linha digitável FEBRABAN, Nosso Número, TXID PIX, Payload EMV Copia e Cola, QR Code em DataURL (Base64 PNG), status remoto do boleto/PIX, logs de emissão (`santander_emission_logs`) e histórico de recebimento/comprovante PDF (`receiptDocId`).
- **Ações Disponíveis no Modal**:
  1. **Emitir / Reemitir Boleto Santander (`POST /api/santander/titles/:titleId/emit-boleto`)**:
     - Opção **Boleto Híbrido SX (com QR Code PIX)**: quando marcada, registra o boleto na API `/collection_bill_management/v2/workspaces/:workspaceId/bank_slips` já embutindo chave PIX/TXID.
     - Se já existir boleto emitido, executa tentativa de baixa do anterior e gera novo `ourNumber` / `nsuCode`.
     - Permite **Baixar PDF do Boleto** localmente via `downloadSantanderBoletoPdf` (`src/lib/santanderBoletoPdf.ts`).
  2. **Gerar PIX QR Code Direto (`POST /api/santander/titles/:titleId/emit-pix`)**:
     - Permite escolher tipo de cobrança `cob` (imediata, com expiração em segundos) ou `cobv` (com vencimento e `validadeAposVencimento`).
     - Cria cobrança via `PUT /api/v2/cob/:txid` ou `/api/v2/cobv/:txid` (ou gera payload EMV local em `homologation_offline`).
     - Ativa automaticamente `ensureSantanderPixWebhook` e inicia monitoramento por fallback.
  3. **Sincronizar Webhook PIX (`POST /api/santander/titles/:titleId/activate-pix-webhook`)**:
     - Registra `PUT /api/v2/webhook/:pixKey` no Santander apontando para `https://<APP_URL>/api/santander/webhooks/pix` e garante o poller de fallback ativo.
  4. **Verificar Pagamento PIX / Fallback (`POST /api/santander/titles/:titleId/pix-verify-fallback`)**:
     - Consulta ativa à API PIX `/api/v2/cob|cobv/:txid` (em `live_mtls`) ou simulação controlada (`simulateHomologationPaid: true` em `homologation_offline`).
  5. **Consultar Status na API (`POST /api/santander/titles/:titleId/consult`)**:
     - Atualiza `santanderStatus` e `pixStatus` diretamente do Santander.
  6. **Enviar Instruções PATCH de Boleto (`POST /api/santander/titles/:titleId/instruction`)**:
     - Operações suportadas: `ALTERAR_VENCIMENTO` (atualiza `dueDate` no banco e no ERP), `ALTERAR_VALOR`, `BAIXAR`, `PROTESTAR`, `SUSTAR_PROTESTO`.
  7. **Baixar Comprovante Oficial PIX (`GET /api/documents/:receiptDocId/download`)**:
     - PDF A4 gerado automaticamente pelo backend (`buildPixReceiptPdfBuffer`) contendo dados do título, pagador, beneficiário, TXID e EndToEndId BACEN, armazenado no Bucket da Invicta (`bucketdainvicta/U<unitId>/C<clientId>/COMPROVANTES`).

### 6.2 Automação Pós-Identificação de Pagamento PIX (`settleSantanderPixPayment`)

Sempre que um PIX vinculado a um título é confirmado — seja via **Webhook (`POST /api/santander/webhooks/pix`)**, via **Poller Automático de Fallback** (roda a cada `45s` após inicialização do servidor) ou via **Verificação Manual Fallback**:
1. Liquida o título atomicamente (`status = 'PAGO'`, `currentBalanceCents = 0`, `pixStatus = 'CONCLUIDA'`, `paidAt`).
2. Cria `bank_movements` (`CREDITO` / `CONCILIADO` / `BAIXA_RECEBER`) e credita `bank_accounts.current_balance_cents`.
3. Cria `title_settlements` com `origin = 'PIX AUTOMATICO SANTANDER'` contendo `[PIX-TXID:...]` e `[E2E:...]`.
4. Atualiza `collection_cases.status = 'pago'` (se existente).
5. Gera o **Comprovante PDF oficial** (`Comprovante_PIX_<doc>_<data>.pdf`) no Bucket da Invicta e vincula em `financial_titles.receipt_doc_id`.
6. Aciona **Ivi IA** (`registerIviPixReceiptInClientConversation`), que registra de forma idempotente (`ivi-pix-receipt-<titleId>-<txid>`) na conversa WhatsApp do cliente (e no `aiTranscript` do lead correspondente, se houver) a confirmação do recebimento com anexo do PDF.
7. Persiste registro em `collection_pix_notifications` e transmite o evento WebSocket `collection:pix_received` para exibir banner em tempo real ao grupo de Cobrança Operacional.

> **Nota sobre PIX Agrupado em Lote (`santander_pix_batches`)**: Quando um PIX é gerado para múltiplos títulos simultaneamente (utilizado na Ficha de Cobrança via `POST /api/santander/pix-batches/emit`), se o valor pago for `>=` ao somatório dos títulos, todos são baixados automaticamente; se o valor pago for **menor**, o lote entra em status `AWAITING_ALLOCATION` e dispara `collection:pix_allocation_required` para rateio manual posterior (`POST /api/santander/pix-batches/:batchId/allocate-manual`).

### 6.3 Envio de Boleto e PIX por WhatsApp (`SendBoletoWhatsappModal`)

Integrado ao `SantanderPaymentModal` e ao `EmitReissueBoletoModal`:
- Permite escolher o canal de disparo:
  - **GoTalk** (seletor de canal configurado)
  - **UaZapi** (seletor de instância conectada)
- Normaliza o telefone automaticamente para o formato `+55<DDD><NÚMERO>` sem máscara (`toPlus55UnmaskedPhone`).
- Monta mensagem pré-formatada editável contendo cliente, nº do documento, vencimento, valor, linha digitável e código PIX Copia e Cola.
- Opcionalmente anexa o **PDF do Boleto Santander** gerado em memória via `buildSantanderBoletoPdfFile`.
- Cria ou reutiliza thread em `POST /api/whatsapp/threads`, envia o texto e faz upload/envio do arquivo via `/api/whatsapp/threads/:id/send-file`.

### 6.4 Emissão/Reemissão em Lote e Baixa em Lote via API Bancária (`SantanderReceivablesActionsModals`)

1. **`EmitReissueBoletoModal` (`POST /api/santander/titles/emit-reissue`)**:
   - Opera sobre os títulos selecionados na grade de Contas a Receber.
   - Permite escolher a conta Santander, manter vencimentos originais ou definir uma **nova data de vencimento única**, e ativar Boleto Híbrido SX (com PIX).
   - Retorna tabela de resultados por título com botões rápidos para **Visualizar PDF** ou **Enviar via GoTalk / UaZapi**.
2. **`ApiBankSettlementModal` (`GET /api/santander/settlements/open-preview` e `POST /api/santander/settlements/sync-open`)**:
   - Pré-visualiza todos os títulos em aberto elegíveis (filtráveis por período de vencimento e conta Santander).
   - Em modo `homologation_offline`, permite marcar títulos para simular retorno liquidado; em `live_mtls`, consulta cada boleto/PIX diretamente na API do Santander.
   - Exibe **3 cards clicáveis de resumo pós-execução**:
     - `Baixados via API` (liquidações efetivadas e conciliadas no movimento bancário)
     - `Vencidos (Não Pagos)` (títulos vencidos sem liquidação bancária)
     - `Deveriam Ter Sido Pagos (Até Hoje)` (vencidos + vencimentos de hoje aguardando pagamento)

### 6.5 Integração com Auditoria (2 Iniciais), Varredura 07h e Régua de Cobrança Ivi (`finance_regua`)

- **Entrada Automática da Auditoria**: Quando um dossiê é aprovado na etapa de Auditoria, os 2 boletos iniciais (`isInitialFee = true`) são criados em Contas a Receber com `admissionId`.
- **Varredura Ivi 07:00h (`POST /api/finance/ivi-07h-scan`)**:
  - Identifica contratos (`admissions`) onde os **2 títulos iniciais estão `pago`** e as parcelas restantes (`installmentsCount > 2`) ainda não foram geradas.
  - Envia notificação setorial para `'financeiro'` e lista os dossiês para aprovação da **Folha de Rosto** (`POST /api/finance/generate-remaining/:admissionId`), que cria da parcela `3` até `N`, marca `coverSheetApproved = true` e notifica o setor `'cobranca'`.
- **Régua de Cobrança Ivi (`ReguaCobrancaIviView.tsx`)**:
  - Acessível pelo banner em Contas a Receber ou diretamente no menu lateral (`finance_regua`).
  - Agrupa títulos em aberto/vencidos em 3 lotes seguros (sem disparo automático sem revisão):
    - `-15d`: Lembrete preventivo (> 5 dias à frente)
    - `-5d`: Aviso de vencimento (`0` a `5` dias)
    - `+7d`: Cobrança em atraso (títulos já vencidos)
  - Carrega candidatos via `GET /api/finance/regua/batches`, permite edição individual de texto, personalização opcional com IA Ivi e confirmação via `POST /api/finance/regua/confirm-batch` (registrando cada etapa em `financial_titles.regua_stage_sent` para evitar duplicidade).

---

## 7. Rotinas e Particularidades de Contas a Pagar

Ao acessar **Administração Financeira → Contas a Pagar** (`activeModule === 'finance_pagar'` → `<FinancialTitlesManager scope="PAGAR" />`):
1. **Seleção de Fornecedores**:
   - Combina clientes e fornecedores (`clients` + `/api/finance/suppliers` onde `natureza = 'F'`), posicionando fornecedores cadastrados no topo do dropdown de pessoa.
   - Permite edição cadastral inline via `EditPartnerModal` (`PUT /api/clients/:id`).
2. **Classificação Contábil de Despesas**:
   - No formulário (`FinancialTitleFormView`), o seletor de **Plano de Contas** prioriza automaticamente contas com `accountType === 'despesa'` ou `'ambos'`.
   - Utiliza os cadastros auxiliares de **Tipos de Documento**, **Portadores**, **Departamentos** e **Contas Correntes**.
3. **KPI de Curto Prazo (Fluxo de Caixa de Saída)**:
   - O 4º card do topo exibe **Vencimentos Próx. 7 Dias** (soma de todos os saldos de despesas com vencimento entre hoje e os próximos 7 dias).
4. **Baixa de Despesas e Movimento Bancário**:
   - Suporta baixa individual, baixa em lote, baixa parcial com juros/multa/desconto, compensação de adiantamentos a fornecedores (`ADIANTAMENTO` / `DEVOLUCAO`), faturamento/agrupamento (`FAT-`), lançamentos recorrentes mensais (1 a 120 parcelas — ex.: aluguel, folha, energia, contratos mensais), protesto/provisão e estorno completo.
   - Cada baixa gera movimento em `bank_movements` com `movementType = 'DEBITO'`, `origin = 'BAIXA_PAGAR'`, `titleSource = 'PAGAR'` e **debita** o `current_balance_cents` da conta corrente selecionada.
5. **Isolamento de Recursos de Recebíveis**:
   - Todos os botões, modais, banners e endpoints do Santander Boleto/PIX, Régua Ivi e Folha de Rosto permanecem ocultos/bloqueados para `PAGAR`.

---

## 8. Diagramas de Ciclo de Vida e Fluxo Contábil-Bancário

### 8.1 Máquina de Estados do Título Financeiro

```
                     +-------------------+
  Criação / Recorr.  |      ABERTO       | <---- Reabertura (PATCH /reopen)
 ------------------> |  (saldo = valor)  | -------------------------------+
                     +---------+---------+                                |
                               |                                          |
        +----------------------+----------------------+                   |
        | Baixa Parcial        | Baixa Total / PIX    | Agrupamento       | Cancelamento
        |                      | / Compensação        | (>= 2 títulos)    | (sem baixas)
        v                      v                      v                   v
+---------------+      +---------------+      +---------------+   +---------------+
|    PARCIAL    | ---> |  pago / PAGO  |      |   AGRUPADO    |   |   CANCELADO   |
| (0 < saldo)   |      |  (saldo = 0)  |      |  (saldo = 0)  |   |               |
+-------+-------+      +-------+-------+      +-------+-------+   +-------+-------+
        |                      |                      |                   |
        +----------+-----------+                      | Cancelamento      | Exclusão Física
                   | Estorno de Baixa                 | da Fatura         | (0 baixas,
                   | (cancel-settlements)             | (rollback)        |  0 filhos)
                   v                                  v                   v
         Recalcula Saldo & Status            Restaura p/ ABERTO      [Removido DB]
         (ABERTO / PARCIAL) + Reverte
         Movimento & Saldo Bancário
```

### 8.2 Fluxo Contábil-Bancário da Baixa (Manual, Lote ou API Santander)

```
 [Títulos Elegíveis (mesma pessoa, sem trava de Protesto/Provisão)]
                                |
                                v
               [Transação Atômica (db.transaction)]
                 |-- 1. Calcula rateio (Principal FIFO, Juros/Multa/Desc. proporcional)
                 |-- 2. Insere 1 movimento em `bank_movements`:
                 |       - RECEBER -> CREDITO / BAIXA_RECEBER / CONCILIADO
                 |       - PAGAR   -> DEBITO  / BAIXA_PAGAR   / CONCILIADO
                 |-- 3. Atualiza `bank_accounts.current_balance_cents` (+/- líquido)
                 |-- 4. Insere N registros em `title_settlements` (mesmo batchUuid & movementId)
                 |-- 5. Atualiza `financial_titles.current_balance_cents`, `status` e `paidAt`
                 |-- 6. Grava `audit_logs` (e atualiza `collection_cases` se RECEBER quitado)
                 v
 [Pós-Transação (PIX Santander / Automação)]
   |-- Gera PDF Comprovante no Bucket (`document_objects`) -> vincula `receipt_doc_id`
   |-- Ivi IA registra recebimento na thread WhatsApp do cliente
   |-- Insere `collection_pix_notifications`
   `-- Broadcast WebSocket: `finance_updated`, `collection:payment`, `collection:pix_received`
```

---

## 9. Catálogo Completo de Endpoints REST e Eventos WebSocket

### 9.1 Rotas Principais de Títulos (`src/routes/financialRoutes.ts`)

| Método & Rota | Middleware | Função Principal |
|---|---|---|
| `GET /api/financial-titles` | `requireAuth`, `requireFinColl` | Lista títulos filtrados por `scope`, `unitId`, `status`, `clientId`, busca e datas (respeitando unidades permitidas) |
| `GET /api/financial-titles/:id` | `requireAuth`, `requireFinColl` | Retorna título completo, suas baixas (`title_settlements`), pessoa, admissão e rastreabilidade de fatura |
| `POST /api/financial-titles` | `requireAuth`, `requireFinColl` | Cria título único (`PADRAO`, `ADIANTAMENTO`, `DEVOLUCAO`), bloqueando pessoas `suspenso`/`cancelado` e notificando setor |
| `PUT /api/financial-titles/:id` | `requireAuth`, `requireFinColl` | Edita dados do título, registra diff campo a campo em `audit_logs` e valida bloqueio cadastral |
| `POST /api/financial-titles/settle-batch` | `requireAuth`, `requireFinColl` | Executa baixa total/parcial em lote com rateio, cria `bank_movements`, atualiza saldo bancário e emite `collection:payment` |
| `POST /api/financial-titles/cancel-settlements` | `requireAuth`, `requireFinColl` | Estorna baixas selecionadas, recalcula saldo/status do título e exclui ou ajusta `bank_movements` + saldo bancário |
| `POST /api/financial-titles/link-deductions` | `requireAuth`, `requireFinColl` | Compensa títulos abertos usando créditos de `ADIANTAMENTO` ou `DEVOLUCAO` da mesma pessoa |
| `POST /api/financial-titles/:id/release` | `requireAuth`, `requireFinColl` | Libera flag de `isProtested` e/ou `isProvision` com motivo obrigatório gravado em `releaseLogJson` |
| `POST /api/financial-titles/cancel-impact` | `requireAuth`, `requireFinColl` | Analisa impacto prévio ao cancelamento (baixas ativas, faturas agrupadas, filhos) |
| `POST /api/financial-titles/batch-cancel` | `requireAuth`, `requireFinColl` | Cancela lote de títulos sem baixas com motivo registrado |
| `PATCH /api/financial-titles/:id/cancel` | `requireAuth`, `requireFinColl` | Cancela título individual (e realiza rollback automático se for `FATURA`) |
| `PATCH /api/financial-titles/:id/reopen` | `requireAuth`, `requireFinColl` | Reabre título previamente `CANCELADO` |
| `DELETE /api/financial-titles/:id` | `requireAuth`, `requireFinColl` | Exclusão física definitiva (somente se `CANCELADO`, 0 baixas e 0 filhos) |
| `POST /api/financial-titles/recurrence-preview` | `requireAuth`, `requireFinColl` | Simula calendário mensal de 1 a 120 parcelas detectando documentos já existentes |
| `POST /api/financial-titles/create-installments` | `requireAuth`, `requireFinColl` | Cria parcelas mensais em lote e, em `RECEBER`, emite Boletos/PIX Santander se solicitado |
| `GET /api/financial-titles/:id/children` | `requireAuth`, `requireFinColl` | Lista parcelas filhas de um título pai ou séries da mesma recorrência |
| `POST /api/financial-titles/group-invoice` | `requireAuth`, `requireFinColl` | Agrupa `>= 2` títulos da mesma pessoa em `1..60` parcelas de `FATURA` (`FAT-`) |
| `GET /api/admissions/:id` | `requireAuth`, `requireFinColl` | Dados completos da admissão/ficha vinculada para o `AdmissionViewerModal` |
| `PUT /api/clients/:id` | `requireAuth`, `requireFinColl` | Atualização inline do cadastro do cliente/fornecedor via `EditPartnerModal` |
| `GET /api/audit-logs` & `GET /api/audit-logs/all` | `requireAuth`, `requireFinColl` | Consulta paginada ao histórico cumulativo de auditoria |
| `GET /api/finance/regua/batches` | `requireAuth`, `requireFinColl` | Carrega candidatos agrupados por estágio `-15d`, `-5d`, `+7d` da Régua Ivi |
| `POST /api/finance/regua/confirm-batch` | `requireAuth`, `requireFinColl` | Dispara mensagens confirmadas pela Ivi IA e grava estágio enviado em `reguaStageSent` |

### 9.2 Rotas Financeiras Complementares (`server.ts`)

| Método & Rota | Middleware | Função Principal |
|---|---|---|
| `GET /api/finance` | `requireAuth`, `requireModule('finance')` | Bootstrap financeiro consolidado (`titles`, `categories`, `clients`, `admissions`, `settings`) |
| `POST /api/finance/ivi-07h-scan` | `requireAuth`, `requireModule('finance')` | Varre admissões com 2 iniciais pagas prontas para geração da Folha de Rosto |
| `POST /api/finance/generate-remaining/:admissionId` | `requireAuth`, `requireModule('finance')` | Gera parcelas `3..N` após aprovação da Folha de Rosto e notifica Cobrança |
| `POST /api/finance/run-regua` | `requireAuth`, `requireModule('finance')` | Execução individual de rascunho de régua pela Ivi |
| `POST /api/finance/batch-settle` | `requireAuth`, `requireModule('finance')` | Baixa simples idempotente legada em lote (`FINANCE_BATCH_SETTLE`) |
| `GET /api/finance/suppliers`, `document-types`, `bearers`, `chart-of-accounts`, `bank-accounts`, `bank-movements` | `requireAuth`, `requireModule('finance')` | CRUD completo dos cadastros auxiliares e movimentação bancária |

### 9.3 Rotas de Integração Santander (`src/routes/santanderRoutes.ts`)

| Método & Rota | Middleware | Função Principal |
|---|---|---|
| `GET/PUT /api/santander/bank-accounts/:id/santander-config` | `requireAuth`, `requireModule('finance')` | Lê/salva credenciais mTLS, `clientId/Secret` criptografados, convênio, `workspaceId` e chave PIX |
| `POST /api/santander/bank-accounts/:id/test-connection` | `requireAuth`, `requireModule('finance')` | Valida OAuth mTLS e conectividade com endpoints Boleto v2 e PIX v2 |
| `POST /api/santander/bank-accounts/:id/workspaces` | `requireAuth`, `requireModule('finance')` | Cria ou sincroniza Workspace Santander para emissão de boletos |
| `GET /api/santander/accounts` | `requireAuth`, `requireFinColl` | Lista contas correntes Santander ativas na unidade |
| `GET /api/santander/titles/:titleId/payment-data` | `requireAuth`, `requireFinColl` | Retorna linha digitável, barcode, PIX Copia e Cola, QR Code Base64, logs e comprovante |
| `POST /api/santander/titles/:titleId/emit-boleto` | `requireAuth`, `requireFinColl` | Emite/reemite Boleto v2 (opcionalmente Boleto Híbrido SX com PIX) |
| `POST /api/santander/titles/:titleId/emit-pix` | `requireAuth`, `requireFinColl` | Emite cobrança PIX `cob`/`cobv` e ativa webhook + fallback |
| `POST /api/santander/titles/:titleId/activate-pix-webhook` | `requireAuth`, `requireFinColl` | Sincroniza Webhook PIX junto ao Santander e ativa fallback |
| `POST /api/santander/titles/:titleId/pix-verify-fallback` | `requireAuth`, `requireFinColl` | Verifica liquidação PIX via consulta ativa (ou homologação) e aciona baixa + PDF + Ivi + banner |
| `POST /api/santander/pix/poll-pending` | `requireAuth`, `requireFinColl` | Executa varredura imediata em todos os títulos/lotes PIX pendentes |
| `POST /api/santander/titles/:titleId/consult` | `requireAuth`, `requireFinColl` | Consulta situação atual do boleto e/ou PIX no Santander |
| `POST /api/santander/titles/:titleId/instruction` | `requireAuth`, `requireFinColl` | Envia instrução PATCH (`ALTERAR_VENCIMENTO`, `ALTERAR_VALOR`, `BAIXAR`, `PROTESTAR`, `SUSTAR_PROTESTO`) |
| `POST /api/santander/titles/emit-reissue` | `requireAuth`, `requireAnyModule('finance', 'collection')` | Emite/reemite boletos em lote para lista de `titleIds` |
| `GET /api/santander/settlements/open-preview` | `requireAuth`, `requireAnyModule('finance', 'collection')` | Pré-visualiza títulos em aberto elegíveis para baixa via API bancária |
| `POST /api/santander/settlements/sync-open` | `requireAuth`, `requireAnyModule('finance', 'collection')` | Executa conciliação ativa via API Santander e liquida os títulos pagos |
| `POST /api/santander/webhooks/boleto` & `/webhooks/pix` | Público / Segredo (`x-webhook-secret` opcional) | Recebe notificações push de liquidação de boletos e recebimentos PIX (individuais e em lote) |

### 9.4 Eventos WebSocket Emitidos em Tempo Real

- `finance_updated`: `{ entity: 'financial_title', id?, scope?, unitId }` — força recarregamento nas telas abertas.
- `collection:payment`: `{ operator, points }` — pontua operador no Ranking ao liquidar recebíveis.
- `collection:pix_received`: `{ notificationId, titleId, titleNumber, clientId, clientName, amountCents, txid, endToEndId, receiptDocId, receiptFileName, source, unitId, targetGroup: 'collection_operational' }` — exibe banner em tempo real para o grupo de Cobrança Operacional.
- `collection:pix_allocation_required`: `{ batchId, txid, clientId, clientName, unitId, expectedTotalCents, paidCents, shortfallCents, titleIds }` — aciona modal de rateio manual quando um PIX em lote é pago a menor.

---

## 10. Modelo de Dados (Tabelas, Colunas, Índices e JSONB)

Definido em `src/db/schema.ts` (PostgreSQL + Drizzle ORM):

### 10.1 Tabela Principal: `financial_titles`
- **Identificação e Escopo**: `id`, `title_code` (`unique`), `scope` (`'RECEBER' | 'PAGAR'`), `title_type` (`'PADRAO' | 'ADIANTAMENTO' | 'DEVOLUCAO' | 'FATURA'`), `unit_id`, `client_id`, `admission_id`, `category_id`.
- **Documento e Parcelamento**: `document_number`, `installment_number`, `total_installments`, `is_initial_fee`, `cover_sheet_approved`, `parent_title_id`, `grouped_into_invoice_id`.
- **Valores (em centavos inteiros) e Datas**: `amount_cents`, `original_value_cents`, `interest_cents`, `fine_cents`, `discount_cents`, `current_balance_cents`, `issue_date`, `due_date`, `forecast_date`, `paid_at`.
- **Status, Cobrança e Travas**: `status` (`ABERTO`, `PARCIAL`, `pago`/`PAGO`, `CANCELADO`, `AGRUPADO`, `FATURA_GERADA`, `DEVOLUCAO_VINCULADA`), `collection_status` (`EM_DIA`, `COBRAR`, `NAO_COBRAR`), `is_protested`, `is_provision`, `release_log_json` *(JSONB array de liberações)*, `cancellation_reason`, `cancelled_at`, `cancelled_by`.
- **Classificação Auxiliar**: `document_type_id`, `bearer_id`, `chart_account_id`, `department_id`, `bank_account_id`, `collector_id`, `description`, `origin_module`, `origin_reference`, `regua_stage_sent` *(JSONB string[])*.
- **Integração Bancária Santander & Bucket**: `boleto_provider`, `our_number`, `barcode`, `digitable_line`, `santander_nsu_code`, `santander_nsu_date`, `santander_workspace_id`, `santander_bank_slip_id`, `santander_status`, `pix_txid`, `pix_charge_type`, `pix_key`, `pix_copia_e_cola`, `pix_location`, `pix_status`, `pix_expires_at`, `santander_raw_json` *(JSONB)*, `receipt_doc_id` *(FK → `document_objects.id`)*.

### 10.2 Tabela de Baixas e Compensações: `title_settlements`
- `id`, `title_id` *(FK cascade → `financial_titles.id`)*, `settlement_date`.
- `principal_cents`, `interest_cents`, `fine_cents`, `discount_cents`, `amount_cents`.
- `origin` (`BAIXA MANUAL`, `BAIXA EM LOTE`, `BAIXA API SANTANDER`, `PIX AUTOMATICO SANTANDER`, `COMPENSACAO_ADIANTAMENTO`, `COMPENSACAO_DEVOLUCAO`, `FATURA GERADA`), `payment_method`, `history`.
- `bank_account_id` *(FK set null)*, `movement_id` *(FK set null → `bank_movements.id`)*, `batch_uuid`, `created_by_name`, `created_at`.

### 10.3 Movimento e Conta Corrente: `bank_movements` e `bank_accounts`
- **`bank_accounts`**: `id`, `unit_id`, `bank_id`, `bank_code`, `bank_name`, `agency`, `agency_digit`, `account_number`, `account_digit`, `account_type`, `beneficiary_document`, `beneficiary_name`, `initial_balance_cents`, `current_balance_cents`, `api_provider` (`'none' | 'santander'`), `api_integration_enabled`, `is_default_boleto_account`, `is_default_pix_account`, `active`.
- **`bank_movements`**: `id`, `bank_account_id` *(cascade)*, `movement_type` (`'CREDITO' | 'DEBITO'`), `amount_cents`, `description`, `document_number`, `movement_date`, `category_id`, `category_name`, `origin` (`'BAIXA_RECEBER' | 'BAIXA_PAGAR' | 'MANUAL' | 'OFX' | ...`), `status` (`'PENDENTE' | 'CONCILIADO'`), `reconciled`, `reconciliation_date`, `compensation_date`, `title_id`, `title_source` (`'RECEBER' | 'PAGAR'`), `unit_id`.

### 10.4 Tabelas Auxiliares, Logs Santander, PIX e Auditoria
- **`document_types`**: `id`, `description`, `category` (`receber`, `pagar`, `ambos`), `is_fiscal`, `requires_number`, `active`.
- **`bearers`**: `id`, `code`, `name`, `bearer_type` (`banco`, `carteira`, `advocacia`, etc.), `active`.
- **`chart_of_accounts`**: `id`, `code`, `name`, `account_type` (`receita`, `despesa`, `ambos`), `parent_id`, `is_analytic`, `active`.
- **`bank_account_api_configs`**: Credenciais criptografadas Santander (`clientId`, `clientSecretEncrypted`, `pfxBase64Encrypted`, `pfxPasswordEncrypted`, `certPemEncrypted`, `keyPemEncrypted`), `environment`, `execution_mode`, `covenant_code`, `workspace_id`, `pix_key`, `pix_key_type`, `pix_webhook_url`, `boleto_enabled`, `pix_enabled`, `hybrid_boleto_pix_enabled`.
- **`santander_emission_logs`**: Telemetria completa de chamadas à API Santander (`api_scope`, `operation`, `endpoint`, `http_status`, `ok`, `external_ref`, `request_summary_json`, `response_summary_json`, `error_message`, `created_by_name`).
- **`santander_pix_batches`**: Cobranças PIX agrupadas (`txid`, `title_ids_json`, `title_snapshots_json`, `expected_total_cents`, `paid_cents`, `status`: `ATIVA` | `AWAITING_ALLOCATION` | `CONCLUIDA`, `allocations_json`, `receipt_doc_id`).
- **`collection_pix_notifications`**: Índice único `(title_id, txid)` para entrega persistente de banners ao grupo de Cobrança Operacional (`dismissed_by_user_ids` JSONB).
- **`audit_logs`**: Trilha imutável (`user_id`, `user_name`, `action`, `entity_type`, `entity_id`, `details` JSONB com `changes[]`, `unit_id`, `created_at`).
