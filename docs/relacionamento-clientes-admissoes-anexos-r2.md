# Árvore de relacionamento: Clientes, Admissões e anexos R2

Este documento descreve o modelo estrutural do FinancePro. É um mapa do relacionamento no banco e no armazenamento, não uma exportação de nomes ou documentos de clientes.

## Diagrama relacional

```mermaid
erDiagram
    CLIENTS ||--o{ ADMISSIONS : "client_id"
    CLIENTS o|--o{ ADMISSIONS : "asset_owner_id (responsável pelo bem)"
    CLIENTS o|--o{ DOCUMENT_OBJECTS : "client_id"
    ADMISSIONS o|--o{ DOCUMENT_OBJECTS : "admission_id"
    UNITS ||--o{ CLIENTS : "unit_id"
    UNITS ||--o{ ADMISSIONS : "unit_id"
    UNITS ||--o{ DOCUMENT_OBJECTS : "unit_id"
    DOCUMENT_OBJECTS }o--|| R2_OBJECT : "storage_uri"

    CLIENTS {
        int id PK
        string full_name
        string cpf_cnpj
        int unit_id FK
    }
    ADMISSIONS {
        int id PK
        string protocol_code
        int client_id FK
        int asset_owner_id FK "opcional"
        int unit_id FK
    }
    DOCUMENT_OBJECTS {
        int id PK
        int client_id FK "opcional"
        int admission_id FK "opcional"
        int unit_id FK
        string scope
        string folder_path
        string relative_subpath
        string file_name
        string doc_category
        string storage_uri
        string sha256_hash
    }
    R2_OBJECT {
        string storage_uri PK
        binary file_content
    }
```

## Árvore de navegação

```text
Unidade
└── Cliente (clients.id)
    ├── Anexos gerais do cliente
    │   └── document_objects.client_id = clients.id
    │       ├── arquivo (file_name)
    │       ├── categoria (doc_category)
    │       └── objeto físico (storage_uri → Cloudflare R2)
    └── Admissões (admissions.client_id = clients.id)
        └── Admissão (admissions.id / protocol_code)
            └── Anexos da admissão
                └── document_objects.admission_id = admissions.id
                    ├── cliente relacionado (client_id)
                    ├── arquivo e categoria
                    └── objeto físico (storage_uri → Cloudflare R2)
```

Uma admissão também pode apontar para outro cliente como titular/responsável pelo bem por meio de `admissions.asset_owner_id`. Esse vínculo é distinto do cliente principal em `admissions.client_id`.

## Como o sistema vincula os registros

- **Cliente → admissões:** `admissions.client_id` referencia `clients.id`. Um cliente pode ter várias admissões; cada admissão tem um cliente principal.
- **Admissão → anexos:** `document_objects.admission_id` referencia `admissions.id`. A ligação do anexo à admissão é feita pelo identificador, não apenas pelo nome da pasta.
- **Cliente → anexos gerais:** `document_objects.client_id` referencia `clients.id`. Anexos que não pertencem a uma admissão específica podem ficar associados diretamente ao cliente.
- **Admissão e cliente no anexo:** um anexo de admissão pode guardar ambos os IDs, permitindo navegar diretamente pelo cliente ou pela admissão.
- **Pasta lógica:** `folder_path` e `relative_subpath` preservam a organização de negócio, por exemplo `bucketdainvicta/U{unidade}/C{cliente}/ADM-{admissão}/{subpastas}`.
- **Arquivo físico:** `storage_uri` identifica o objeto no armazenamento. No modo R2 aparece como `r2://...` ou `r2-s3://...`; o objeto é privado e não deve ser acessado construindo uma URL pública a partir do caminho.
- **Integridade e duplicidade:** `sha256_hash` identifica o conteúdo e é usado para conferência/deduplicação. O nome do arquivo e o caminho lógico são metadados do vínculo.
- **Arquivos de unidade:** quando `scope = 'unit'`, o documento pode não ter cliente nem admissão. Ele pertence à pasta da unidade e não deve aparecer como anexo de um cliente.

## Campos que formam a árvore

| Registro | Chaves úteis | Papel |
|---|---|---|
| Cliente | `clients.id`, `full_name`, `unit_id` | Nó da pessoa/empresa atendida |
| Admissão | `admissions.id`, `protocol_code`, `client_id`, `asset_owner_id` | Caso/contrato vinculado ao cliente |
| Anexo | `document_objects.id`, `client_id`, `admission_id`, `scope` | Relação do arquivo com cliente, admissão ou unidade |
| Objeto R2 | `document_objects.storage_uri` | Localização do conteúdo binário privado |

## Observação de segurança

O banco guarda os metadados e os vínculos; o conteúdo do arquivo fica no armazenamento. O bucket R2 é privado: a aplicação deve validar autenticação e permissão antes de entregar o arquivo. Este mapa não inclui chaves, URLs assinadas, nomes, CPF/CNPJ nem conteúdo de anexos.
