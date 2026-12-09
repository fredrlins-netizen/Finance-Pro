# FinancePro no Replit

## Executar

O workflow principal inicia a aplicação com `PORT=5000 bun run dev`. O servidor Express atende a interface React/Vite e a API na mesma porta.

## Banco de dados

No Replit, a aplicação usa o PostgreSQL gerenciado pela plataforma por meio de `DATABASE_URL`. As variáveis `SQL_HOST`, `SQL_USER`, `SQL_PASSWORD` e `SQL_DB_NAME` continuam disponíveis como alternativa para instalações PostgreSQL externas.

Para sincronizar alterações futuras do schema com o banco de desenvolvimento, use `bunx drizzle-kit push --config=src/db/drizzle.config.ts`. A publicação do Replit gerencia a sincronização do schema de desenvolvimento para produção.

## Integrações opcionais

Recursos que dependem de provedores externos precisam das respectivas credenciais nos Secrets do Replit. Consulte `.env.example` para ver os nomes esperados; não adicione credenciais ao código ou a este arquivo.
