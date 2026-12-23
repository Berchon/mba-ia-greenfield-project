---
kind: task
name: task-phase-03-hardening
sources_mtime:
  docs/decisions/technical-decisions-phase-03-hardening.md: "2026-12-23T16:39:15-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-18T01:53:58-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-22T02:01:34-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-16T20:07:37-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-16T20:07:37-03:00"
  docs/phases/phase-03-videos/context.md: "2026-12-22T02:01:34-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-16T20:07:36-03:00"
---

# task-phase-03-hardening — Context

## Scope

Operational hardening, infrastructure resilience, background reconciliation, full-pipeline E2E isolation, and real 10 GiB non-blocking upload proof decisions for StreamTube Phase 03 (Video Upload and Processing).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-hardening/TD-01 | ad-hoc | Backend | Video Worker Fresh-Clone Bootstrap & Container Healthcheck… | decided | A | — |
| phase-03-hardening/TD-02 | ad-hoc | Cross-layer | Unified Host & Container Presigned URL Reachability… | decided | A | — |
| phase-03-hardening/TD-03 | ad-hoc | Backend | Background Video Reconciliation Scheduling & Execution Host… | decided | A | `@nestjs/bullmq`, `bullmq` |
| phase-03-hardening/TD-04 | ad-hoc | Backend | Reconciliation Concurrency, Thresholds & Stuck-PROCESSING… | decided | A | `typeorm`, `bullmq` |
| phase-03-hardening/TD-05 | ad-hoc | Backend | Full-Pipeline Video E2E Orchestration & BullMQ Isolation… | decided | A | — |
| phase-03-hardening/TD-06 | ad-hoc | Repo-wide | Real 10 GiB Non-Blocking Upload Proof Methodology | decided | A | — |

_Source files:_

- phase-03-hardening — `docs/decisions/technical-decisions-phase-03-hardening.md` (scope_type: ad-hoc, related_phases: [3])

## Decisions Detail

### phase-03-hardening/TD-01

**Recommendation:** Solves fresh-clone exit `127` and pre-migration startup cleanly without breaking the existing bind-mounted `npm install` DX, preserves `init: true` and `stop_grace_period: 35s` signal forwarding, and verifies real worker readiness without adding an HTTP listener.
**Libraries:** —

### phase-03-hardening/TD-02

**Recommendation:** Unifies host browser, host CLI script, and in-container test reachability under a single SigV4-valid endpoint with zero extra containers and native `ETag` CORS exposure aligned with MinIO's actual S3 compatibility surface.
**Libraries:** —

### phase-03-hardening/TD-03

**Recommendation:** Leverages the existing BullMQ + Redis + standalone `video-worker` architecture with zero new dependencies, native cross-replica schedule deduplication, clean `BULLMQ_PREFIX` test isolation, and zero impact on `nestjs-api`.
**Libraries:** `@nestjs/bullmq`, `bullmq`

### phase-03-hardening/TD-04

**Recommendation:** Guarantees crash-safe single-runner mutual exclusion without TTL split-brain or idle-in-transaction anti-patterns, stays race-safe against live API traffic, and cleanly heals both 24h abandoned `DRAFT` records and dual-write stuck `PROCESSING` rows.
**Libraries:** `typeorm`, `bullmq`

### phase-03-hardening/TD-05

**Recommendation:** Delivers deterministic, isolated, zero-mock end-to-end verification of the entire video pipeline inside `npm run test:e2e`, complementing the live cross-container manual flow scripts.
**Libraries:** —

### phase-03-hardening/TD-06

**Recommendation:** Empirically proves every Phase 03 10 GiB non-blocking requirement end-to-end against real Compose services in minutes without wasting 10 GiB of host disk or CPU encoding time.
**Libraries:** —

## Inherited Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Provides official NestJS 11 integration (`@nestjs/bullmq` v12.x), built-in job retry/backoff/`UnrecoverableError` semantics tailored to FFmpeg video processing, and a lightweight dedicated Redis container in `compose.yaml` matching `software-arch.mermaid` without RabbitMQ's operational weight.
**Libraries:** `@nestjs/bullmq`, `bullmq`

### phase-03-videos/TD-02

**Recommendation:** Guarantees full S3 API portability across MinIO (pinned release image in Compose) and production S3/R2, integrates cleanly with Phase 01's `registerAs()` config pattern, and cleanly handles internal-vs-public SigV4 endpoint signing in Docker without third-party NestJS wrapper risk.
**Libraries:** `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`

### phase-03-videos/TD-03

**Recommendation:** Separates access/CORS/CDN boundaries cleanly between 10GB private videos and thumbnails while directly addressing `docs/project-plan.md`'s storage growth warning via automatic orphaned-part cleanup; provisioning two buckets in a Compose init service adds negligible overhead.
**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** Handles 10GB+ files with chunk-level resumability and parallel uploads directly against S3/MinIO, keeps 100% of upload bytes off the NestJS API, and integrates directly with `DRAFT` pre-registration and completion-triggered job enqueuing without adding an extra `tusd` container and webhook bridge.
**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Achieves full process and container isolation (satisfying `software-arch.mermaid` and `INSTRUCTIONS.md`) while keeping one single source of truth for entities, storage, and queue contracts inside `nestjs-project/`.
**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** Avoids 10GB ephemeral disk exhaustion and redundant full-file downloads via HTTP Range-seeking, prevents bind-mount binary mismatches, avoids shell injection, and safely parses structured `ffprobe` JSON with explicit process timeouts.
**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** Aligns 1:1 with `docs/project-plan.md` and `INSTRUCTIONS.md`, enforces idempotent completion transitions, avoids wasting worker CPU on corrupt files, and leaves Phase 04 publication visibility cleanly orthogonal.
**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** Delivers YouTube-style compact, non-enumerable URLs with 66 bits of entropy, DB-enforced conflict safety, and zero extra dependencies or ESM/CJS compatibility risk in NestJS 11 + Jest 30.
**Libraries:** —

### phase-03-videos/TD-09

**Recommendation:** Delivers reliable, memory-bounded `206 Partial Content` streaming and download with per-request readiness/authorization enforcement (no unrevocable read URLs), clean Phase 05 view-counting hooks, and direct single-origin `supertest` E2E testability; migrating to Option B (presigned storage/CDN redirect) later requires no URL contract change for clients. *(Trade-off note: Option B is an equally strong alternative if zero API media egress and literal `client → storage` streaming from `software-arch.mermaid` are prioritized over per-request API read gating.)*
**Libraries:** —

### phase-01-configuracao-base/TD-01

**Recommendation:** Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS. Building a custom module recreates solved functionality; third-party packages carry maintenance risk.
**Libraries:** —

### phase-01-configuracao-base/TD-02

**Recommendation:** First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively. Using a different tool for env validation vs. request validation is reasonable — env config is validated once at startup, DTOs are validated per-request. Zod is elegant but adds a third validation paradigm to the project.
**Libraries:** —

### phase-01-configuracao-base/TD-03

**Recommendation:** The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`, and natural scalability. The `registerAs()` factory is dual-purpose: DI token inside NestJS and plain importable function for `data-source.ts`.
**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Natural outcome of choosing `@nestjs/config` with `registerAs`. The factory is already callable by design. `data-source.ts` imports it, calls `dotenv.config()`, then calls the factory. Zero duplication, minimal code, no extra abstraction.
**Libraries:** —

### phase-02-auth/TD-01

**Recommendation:** For a greenfield project in 2026, Argon2id is the OWASP-recommended choice. The native build dependency is a one-time Docker setup cost. The project has no legacy constraints favoring bcrypt. OWASP minimum: 19MiB memory, 2 iterations.
**Libraries:** —

### phase-02-auth/TD-02

**Recommendation:** The project plan includes only email/password auth for now, but the plugin architecture costs little and future phases may add social login. Aligns with official NestJS docs, making onboarding and maintenance easier. *(Decided: Option B — Custom guards with `@nestjs/jwt` only.)*
**Libraries:** —

### phase-02-auth/TD-03

**Recommendation:** Provides the strongest security model with automatic theft detection. The DB write overhead is acceptable for a video platform (auth refresh is infrequent vs. video operations). PostgreSQL is already in the stack, so no new infrastructure needed. Race conditions can be mitigated with a short grace period for the old token.
**Libraries:** —

### phase-02-auth/TD-04

**Recommendation:** Revocability is important: when a user requests a new password reset, previous tokens should be invalidated. The DB table is trivial to implement, and the tokens table can also serve future needs (e.g., API keys). Keeps email tokens decoupled from the JWT auth system.
**Libraries:** —

### phase-02-auth/TD-05

**Recommendation:** Best NestJS integration with minimal boilerplate. Supports SMTP (matching the architecture diagram), works with MailHog/Mailpit for local development without external dependencies, and scales to any SMTP provider in production. Template engine support (Handlebars) simplifies email formatting. No vendor lock-in.
**Libraries:** —

### phase-02-auth/TD-06

**Recommendation:** This is a backend-only project (no shared schemas with frontend), so Zod's single-source-of-truth advantage is less impactful. class-validator is the documented NestJS approach, and the project already uses decorators extensively (TypeORM entities, NestJS DI). Fewer integration surprises with NestJS 11.
**Libraries:** —

### phase-02-auth/TD-07

**Recommendation:** Provides machine-readable error codes that the Next.js frontend can switch on, without the overhead of RFC 9457's URI-based type system. The project is single-consumer (first-party frontend), so a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity. The custom filter cost is low — two small files.
**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Native NestJS integration is decisive: the guard system allows scoping rate limiting to `AuthModule` only via module-level `APP_GUARD`, with `@SkipThrottle()` for exemptions. The project is single-instance with no distributed requirements, so in-memory storage is sufficient. Using express-rate-limit would bypass NestJS's DI and guard lifecycle for no clear benefit.
**Libraries:** —

### phase-02-auth/TD-09

**Recommendation:** Since DB lookup is mandatory (TD-03), JWT signature adds no security value. Opaque tokens are shorter, leak no data, and are simpler to generate. *(Decided: Option A (JWT) — Consistency with the access token format is preferred. The team wants a single token infrastructure using `@nestjs/jwt` for both access and refresh tokens. Payload data (`userId`, `tokenFamily`) simplifies logging and debugging. Data leakage risk is acceptable given HTTPS enforcement.)*
**Libraries:** —

### phase-02-auth/TD-10

**Recommendation:** The platform is a video sharing service with URL-based channel handles. A strict `[a-z0-9_]` allowlist is the simplest and most portable choice: no extra dependencies, no edge cases around hyphen positioning, and the `user_<random>` fallback provides a valid handle even for extreme email prefixes. Hyphens can always be added in a future iteration if user feedback justifies it.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** é a única opção que preserva as decisões anteriores (`class-validator` em TD-06 de phase-02-auth) sem re-platform; o CLI plugin com `classValidatorShim: true` aproveita os decoradores `class-validator` existentes para inferir schemas, mantendo o boilerplate baixo. Nestia tem mérito técnico real mas o custo de migração do stack de validação inviabiliza-a sem uma decisão upstream de supersede de TD-06. Manual authoring é descartado.
**Libraries:** `@nestjs/swagger`
**Revisions:**
- 2026-05-12 — Esclarece que o CLI plugin (`classValidatorShim: true`) cobre apenas inferência de schemas de DTOs a partir de `class-validator`; documentação de operações, respostas tipadas por status code, contratos de erro (alinhados ao envelope de phase-02-auth/TD-07) e exemplos exigem decoradores explícitos (`@ApiOperation`, `@ApiResponse`, `@ApiBody`, `@ApiParam`, `@ApiQuery`, `@ApiExtraModels`). _Rationale:_ openapi.json gerado pelo bootstrap atual está genérico — sem detalhes de parâmetros, schemas de retorno por status, nem contratos de erro — porque a base instalada se apoiou só na introspecção automática. Esta revisão fixa que enriquecimento via decoradores explícitos faz parte da Option A escolhida, não é trabalho fora do escopo do TD.

### openapi-docs-nestjs/TD-02

**Recommendation:** o custo marginal sobre Option A é apenas um npm script (~15 linhas) e o benefício é uma fundação correta para futura integração FE (codegen offline) sem perder a UI interativa que dev/QA usam. Option B sozinho pune a experiência de desenvolvimento em dev/local; Option A sozinho compromete o pipeline de codegen futuro. Combinar é dominante.
**Libraries:** —

### openapi-docs-nestjs/TD-03

**Recommendation:** alinha com a postura defensiva já estabelecida em phase 02 e não compromete consumidores legítimos (o `openapi.json` commitado em TD-02 cumpre o papel de "spec consultável fora da UI"). Re-abrir como Option A ou C é trivial no futuro se um caso de uso de API pública aparecer.
**Libraries:** —

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`... _(from phase 03)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, ...` _(from phase 03)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a... _(from phase 03)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig` and calls it as a plain function... _(from phase 03)_
- Database connection parameters (host, port, etc.) are sourced from a single `databaseConfig` factory — never duplicated between `AppModule`... _(from phase 03)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory`... _(from phase 03)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities._

## UI Inventory

_No screen inventory — UI↔API sync deferred. Run /screen-inventory phase-03-hardening and then rerun /plan-context phase-03-hardening to activate UI checks._

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

### nestjs-project

| Artifact type | Required layers |
|---------------|-----------------|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract |
| Service with DB only (no branching) | Integration: DB contract |
| Service with configured lib (JWT, cache) | Unit: real lib with test config |
| Service with side-effect dep (email, storage) | Integration: real capture service (Mailpit) or local adapter |
| Module with configured imports | Unit: compilation test |
| Controller | E2E only — do NOT write unit tests |
| DTO | E2E: one validation wiring test per endpoint |
| Guard (delegates to service for business logic) | E2E + Unit if complex internal logic |
| Guard (simple, delegates to Passport) | E2E only |
| Strategy (Passport) | E2E via guard |
| Pipe (custom transformation/validation) | Unit |
| Interceptor (response transform, logging) | Unit and/or E2E |
| Exception Filter | Unit + E2E |
| Middleware | E2E |
