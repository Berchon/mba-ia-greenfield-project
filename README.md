# StreamTube — Plataforma de Compartilhamento de Vídeos

Projeto da disciplina **Desenvolvimento de Aplicações de IA** do MBA de Engenharia de Software com IA da [Full Cycle](https://fullcycle.com.br).

Este é um projeto greenfield desenvolvido para demonstrar como construir uma aplicação do zero utilizando IA de forma adequada no processo de desenvolvimento.

## Professor

<a href="https://github.com/argentinaluiz">
    <img src="https://avatars.githubusercontent.com/u/4926329?v=4?s=100" width="100px;" alt=""/>
    <br />
    <sub>
        <b>Luiz Carlos</b>
    </sub>
</a>

---

## Quadro Branco

- [Quadro Branco](./whiteboard.svg)

---

## 🎨 Design System (Figma)

- [FC Tube.fig](./FC%20Tube.fig) — arquivo-fonte do **design system** do projeto no Figma.
- [FC Tube sem padrão.fig](./FC%20Tube%20sem%20padr%C3%A3o.fig) — arquivo-fonte puro, sem tokens, cores, tipografia e espaçamento.

Contém os fundamentos visuais do StreamTube — tokens (cores, tipografia, espaçamento, raios), componentes e as telas da plataforma. É a referência de design para a implementação do frontend: os componentes em `next-frontend/components/ui` (shadcn) e os tokens em `next-frontend/app/globals.css` derivam deste arquivo. Abra-o no Figma (`Arquivo → Importar`) para consultar especificações e estados visuais.

---

## 📋 Pré-requisitos

- Docker e Docker Compose
- Node.js v25+ (para rodar os testes E2E do Playwright no host)
- npm

## 🏗️ Arquitetura

O projeto é um monorepo baseado em containers Docker. Cada subprojeto sobe sua própria stack via `docker compose`.

- **Frontend** (Next.js 16, App Router + React Server Components) — interface da plataforma. Segue o **modelo BFF**: o navegador nunca chama a API NestJS diretamente; todo tráfego passa por Route Handlers same-origin em `app/api/**`, que fazem proxy server-side para a API.
- **API** (NestJS 11) — regras de negócio, autenticação (JWT + refresh token rotation), envio de e-mails, orquestração de upload multipart via URLs pré-assinadas, streaming Byte-Range/download/thumbnails e acesso ao banco.
- **Database** (PostgreSQL 17) — usuários, canais, tokens de autenticação e vídeos.
- **Email Service** (Mailpit) — captura os e-mails transacionais (confirmação de conta e recuperação de senha) em uma UI local.
- **Video Worker** (NestJS standalone + FFmpeg) — processamento assíncrono de vídeos e reconciliação periódica em background (`video-processing` e `video-maintenance`, com healthcheck de container).
- **Object Storage** (S3/MinIO) — buckets `videos` e `thumbnails`, URLs pré-assinadas unificadas via `http://minio.localhost:9000` e CORS configurado via `MINIO_API_CORS_ALLOW_ORIGIN`.
- **Message Queue** (Redis 7 + BullMQ) — filas `video-processing` e `video-maintenance` com `--appendonly yes --maxmemory-policy noeviction`.

O diagrama de arquitetura completo (C4) está em `docs/diagrams/software-arch.mermaid`.

## 🚀 Como rodar

Os dois subprojetos têm stacks Docker **separadas**. Suba primeiro o backend, rode as migrations e depois o frontend.

### 1. Backend (NestJS + Video Worker + PostgreSQL + Redis + MinIO + Mailpit)

```bash
cd nestjs-project

# Cria o .env local a partir do exemplo (obrigatório na primeira subida; ou rode `make env` na raiz)
cp .env.example .env

# Sobe API, video-worker, PostgreSQL, Redis, MinIO (e minio-init) e Mailpit
docker compose up -d

# Instala dependências (apenas na primeira vez)
docker compose exec nestjs-api npm install

# Cria o schema do banco (obrigatório — synchronize está desabilitado)
docker compose exec nestjs-api npm run migration:run

# Sobe o servidor de desenvolvimento em watch mode
docker compose exec -d nestjs-api npm run start:dev
```

Serviços disponíveis:

| Serviço | URL / Porta |
|---------|-------------|
| API NestJS | http://localhost:3000 |
| PostgreSQL | `localhost:5432` (db/user/senha: `streamtube`) |
| Redis | `localhost:6379` (AOF + `noeviction`) |
| MinIO (S3 API) | http://minio.localhost:9000 (alias de rede para host e containers) |
| MinIO (Console UI) | http://localhost:9001 |
| Mailpit (UI de e-mails) | http://localhost:8025 |
| Swagger (opcional) | http://localhost:3000/api/docs — habilite com `SWAGGER_ENABLED=true` |

> **Endpoint unificado do MinIO (`minio.localhost`):** o `nestjs-project/.env.example` define `STORAGE_PUBLIC_ENDPOINT=http://minio.localhost:9000`, e o `compose.yaml` expõe `minio.localhost` como alias de rede do serviço `minio`. Isso permite que URLs pré-assinadas geradas pela API sejam acessíveis tanto do host/navegador quanto de dentro dos containers com a mesma assinatura SigV4. Em distribuições Linux legadas cujo `/etc/hosts` ou resolver systemd-resolved não resolva `*.localhost` automaticamente para loopback, adicione `127.0.0.1 minio.localhost` ao `/etc/hosts`.

#### Verificação de saúde do `video-worker`

O serviço `video-worker` sobe automaticamente com `docker compose up -d` e expõe um healthcheck baseado em heartbeat (`/tmp/worker-health`, validando PID vivo e atualização recente):

```bash
cd nestjs-project
docker compose ps video-worker
docker compose exec video-worker cat /tmp/worker-health
```

### 2. Frontend (Next.js)

```bash
cd next-frontend

# Garanta que o .env.local existe (ou rode `make env` na raiz para gerá-lo automaticamente)
# API_URL aponta para o backend; SESSION_PASSWORD protege a sessão (iron-session)

docker compose up -d
docker compose exec next-frontend npm install        # apenas na primeira vez
docker compose exec -d next-frontend npm run dev
```

A aplicação ficará disponível em **http://localhost:3001**.

> As stacks são separadas, então o frontend acessa o backend via `host.docker.internal:3000` (configurado em `next-frontend/.env.local` e no `extra_hosts` do compose).

## 🧪 Testes

### Backend (Jest)

```bash
cd nestjs-project
docker compose exec nestjs-api npm test               # unitários + integração
docker compose exec nestjs-api npm run test:e2e       # end-to-end (HTTP via supertest)
docker compose exec nestjs-api npm run test:cov       # cobertura
```

Sufixos: `*.spec.ts` (unitário), `*.integration-spec.ts` (integração com banco real), `*.e2e-spec.ts` (end-to-end). Testes de integração/e2e rodam com `--runInBand`.

### Prova real de upload não-bloqueante de 10 GiB (Fase 03)

Na raiz do repositório, é possível executar a prova ponta a ponta de upload multipart direto ao MinIO (160 partes de 64 MiB por padrão) com sondagens HTTP concorrentes e processamento real pelo `video-worker`:

```bash
make flow-video-large                                # prova completa de 10 GiB
PROOF_SIZE_BYTES=12582912 make flow-video-large      # smoke test reduzido (12 MiB)
```

### Frontend (Vitest + Playwright)

```bash
cd next-frontend
docker compose exec next-frontend npm test            # unitários + integração (Vitest + MSW)
npx playwright test                                   # end-to-end (no host, com dev server em MSW_ENABLED=true)
```

Sufixos: `*.test.ts(x)` (unitário), `*.integration.test.ts(x)` (Route Handlers com MSW), `*.e2e-spec.ts` (Playwright). MSW intercepta as chamadas à API NestJS — os testes nunca batem no backend real.

## ✅ Funcionalidades implementadas

**Fase 01 — Configuração base**, **Fase 02 — Autenticação** (backend + frontend) e **Fase 03 — Upload e Processamento de Vídeos** (backend + hardening; UI fora de escopo) estão concluídas.

### Autenticação (Fase 02)

Fluxo completo de **cadastro → confirmação por e-mail → login → recuperação de senha**, com canal criado automaticamente para cada usuário (a partir do prefixo do e-mail).

Endpoints da API (`nestjs-project`):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /auth/register` | Cadastro de usuário (cria usuário + canal) |
| `GET /auth/confirm-email?token=` | Confirmação de conta via link do e-mail |
| `POST /auth/resend-confirmation` | Reenvio do e-mail de confirmação |
| `POST /auth/login` | Login (retorna access + refresh token) |
| `POST /auth/refresh` | Rotação de refresh token (com family + grace period) |
| `POST /auth/logout` | Revoga os refresh tokens da sessão |
| `POST /auth/forgot-password` | Solicita e-mail de recuperação de senha |
| `POST /auth/reset-password` | Redefine a senha via token |
| `GET /auth/me` | Dados do usuário autenticado (protegido por JWT) |

Telas e Route Handlers BFF (`next-frontend`):

- `/(auth)/signup`, `/(auth)/login`, `/(auth)/forgot-password` — formulários com React Hook Form + Zod e validação inline.
- `app/api/auth/{signup,login,logout,forgot-password}` — proxy same-origin para a API.

Segurança: senhas com **Argon2**, **JWT** com `JwtAuthGuard` global (opt-out via `@Public()`), **rotação de refresh token** com detecção de reuso, **rate limiting** (`ThrottlerGuard`) nos endpoints de auth, e sessão no navegador via **iron-session** (cookies HTTP-only).

### Upload e Processamento de Vídeos (Fase 03 — Backend)

Upload não-bloqueante de vídeos de até **10 GiB** direto para o Object Storage (S3 multipart com URLs pré-assinadas e retomada via listagem de partes), pré-cadastro automático em `DRAFT`, processamento assíncrono em fila (**BullMQ + Redis**) pelo container isolado `video-worker` (**FFmpeg/ffprobe** para duração, dimensões e thumbnail JPEG `<= 1280x720`), reconciliação periódica (`video-maintenance` com advisory lock no PostgreSQL), URL única de 11 caracteres (`short_code`), streaming HTTP Byte-Range (`206 Partial Content`) e download.

Endpoints de vídeo (`nestjs-project`):

| Método & Rota | Acesso | Descrição |
|---------------|--------|-----------|
| `POST /videos/uploads/init` | JWT | Pré-cadastra vídeo em `DRAFT` com `shortCode` único e inicia upload multipart no S3/MinIO |
| `POST /videos/:id/uploads/parts` | JWT (dono) | Gera URL pré-assinada `PUT` para envio direto de uma parte (`1..10000`) |
| `GET /videos/:id/uploads/parts` | JWT (dono) | Lista partes já enviadas no storage para retomada de upload |
| `POST /videos/:id/uploads/complete` | JWT (dono) | Finaliza multipart, transita para `PROCESSING` e enfileira `process-video` (idempotente) |
| `POST /videos/:id/uploads/abort` | JWT (dono) | Aborta upload multipart ativo e remove o registro `DRAFT` |
| `GET /videos/:id/status` | JWT (dono) | Consulta status do ciclo de vida, metadados, erro de processamento e URLs |
| `GET /videos/:shortCode` | Público | Metadados públicos e URLs de entrega (somente vídeos `READY`) |
| `GET /videos/:shortCode/stream` | Público | Streaming progressivo via HTTP Byte-Range (`206` / `200` / `416`) |
| `GET /videos/:shortCode/download` | Público | Download do arquivo completo (`Content-Disposition: attachment`) |
| `GET /videos/:shortCode/thumbnail` | Público | Entrega da thumbnail JPEG (`Cache-Control: public, max-age=86400`) |

## 🛠️ Estrutura do Projeto

```
mba-ia-greenfield-project/
├── docs/
│   ├── project-plan.md                  # Planejamento geral do projeto
│   ├── deployment-notes.md              # Notas operacionais e de produção
│   ├── decisions/                       # Decisões técnicas (fases e tasks)
│   ├── phases/                          # Planos e progresso por fase
│   │   ├── phase-01-configuracao-base/
│   │   ├── phase-02-auth/               # Auth (backend)
│   │   ├── phase-02-auth-frontend/      # Auth (frontend)
│   │   └── phase-03-videos/             # Upload e processamento de vídeos (backend)
│   ├── tasks/
│   │   └── task-phase-03-hardening/     # Endurecimento operacional e testes da Fase 03
│   └── diagrams/
│       └── software-arch.mermaid        # Diagrama de arquitetura (C4)
├── nestjs-project/                      # Backend API + Worker (NestJS 11)
│   ├── src/
│   │   ├── auth/                        # Cadastro, login, JWT, refresh, reset de senha
│   │   ├── users/                       # Entidade e serviço de usuários
│   │   ├── channels/                    # Canal 1:1 por usuário (nickname do e-mail)
│   │   ├── mail/                        # Envio de e-mails (templates Handlebars)
│   │   ├── storage/                     # Cliente S3/MinIO dual-endpoint (AWS SDK v3)
│   │   ├── queue/                       # Filas BullMQ (video-processing, video-maintenance)
│   │   ├── videos/                      # Upload multipart, short_code, streaming e download
│   │   ├── worker/                      # Processamento FFmpeg/ffprobe, heartbeat e reconciler
│   │   ├── worker.ts                    # Entrypoint standalone do video-worker
│   │   ├── swagger/                     # Configuração OpenAPI / Swagger
│   │   ├── common/                      # Filtros, pipes e exceptions de domínio
│   │   ├── config/                      # Configs namespaced (Joi)
│   │   └── database/                    # data-source, migrations e seeds
│   ├── scripts/
│   │   └── worker-entrypoint.sh         # Bootstrap resiliente do video-worker
│   ├── test/                            # Testes e2e (incl. pipeline completo e hardening)
│   ├── compose.yaml                     # Docker Compose (API, Worker, Postgres, Redis, MinIO, Mailpit)
│   └── Dockerfile.dev
├── next-frontend/                       # Frontend (Next.js 16, App Router)
│   ├── app/                             # Rotas, layouts, páginas e Route Handlers BFF
│   ├── components/                      # Componentes de auth, UI (shadcn) e ícones
│   ├── lib/                             # env, api (openapi-fetch), auth/session
│   ├── mocks/                           # MSW (handlers + server)
│   ├── tests/                           # E2E (Playwright)
│   ├── compose.yaml                     # Docker Compose (dev server)
│   └── Dockerfile.dev
├── scripts/
│   ├── manual-flows/                    # Fluxos manuais e prova de upload de 10 GiB
│   └── sync-openapi.sh                  # Sincronização de openapi.json
├── Makefile                             # Atalhos de infra, testes e fluxos manuais
├── CLAUDE.md                            # Instruções para IA (com symlinks AGENTS.md / GEMINI.md)
├── FC Tube.fig                          # Design system do projeto (Figma)
└── README.md
```

## 📚 Fases do Projeto

| Fase | Descrição | Status |
|------|-----------|--------|
| **01** | Configuração Base do Projeto | ✅ Concluída |
| **02** | Cadastro, Login e Gerenciamento de Conta | ✅ Concluída |
| **03** | Upload e Processamento de Vídeos | ✅ Concluída (backend + hardening; UI pendente) |
| **04** | Gerenciamento de Vídeos e Canal | ⏳ Planejada |
| **05** | Página de Visualização do Vídeo | ⏳ Planejada |
| **06** | Interações Sociais (Likes, Comentários, Inscrições) | ⏳ Planejada |
| **07** | Página Inicial, Busca e Finalização | ⏳ Planejada |

Detalhes completos em `docs/project-plan.md`.

## 📖 Stack Tecnológica

| Camada | Tecnologia |
|--------|------------|
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form + Zod, iron-session, openapi-fetch |
| Backend | NestJS 11, TypeScript, TypeORM, JWT, Argon2, Mailer (Handlebars), AWS SDK v3, BullMQ, FFmpeg/ffprobe |
| Banco de Dados | PostgreSQL 17 |
| Fila / Cache | Redis 7 (AOF + `noeviction`) |
| Object Storage | MinIO (S3-compatível em dev) |
| E-mail (dev) | Mailpit |
| Containerização | Docker, Docker Compose |
| Testes | Jest, Supertest (backend); Vitest, MSW, Playwright (frontend) |
| Qualidade | ESLint, Prettier |
</content>
