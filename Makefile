.DEFAULT_GOAL := help

BACKEND_COMPOSE  := docker compose -f nestjs-project/compose.yaml
FRONTEND_COMPOSE := docker compose -f next-frontend/compose.yaml

API_URL      := http://localhost:3000
FRONTEND_URL := http://localhost:3001
MAILPIT_URL  := http://localhost:8025
MINIO_UI_URL := http://localhost:9001

.PHONY: help env install infra up up-backend up-frontend down restart status \
	migrate seed logs-api logs-worker logs-web test test-backend test-frontend \
	flows flow-auth flow-reset flow-video-happy flow-video-errors flow-video-large

help: ## Show available targets
	@echo "StreamTube — Development Commands"
	@echo ""
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

env: ## Ensure local env files exist (non-destructive)
	@if [ ! -f nestjs-project/.env ]; then \
		cp nestjs-project/.env.example nestjs-project/.env; \
		echo "Created nestjs-project/.env from .env.example"; \
	fi
	@if [ ! -f next-frontend/.env.local ]; then \
		SESSION_SECRET=$$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"); \
		printf 'API_URL=http://host.docker.internal:3000\nSESSION_PASSWORD=%s\n' "$$SESSION_SECRET" > next-frontend/.env.local; \
		echo "Created next-frontend/.env.local with local dev defaults"; \
	fi

install: ## Install npm dependencies inside backend and frontend containers
	@$(BACKEND_COMPOSE) up -d nestjs-api
	@$(FRONTEND_COMPOSE) up -d next-frontend
	@$(BACKEND_COMPOSE) exec nestjs-api npm install
	@$(FRONTEND_COMPOSE) exec next-frontend npm install

infra: env ## Start all containers (infra + worker + idle app shells) and run migrations
	@echo "Starting backend infrastructure and worker..."
	@$(BACKEND_COMPOSE) up -d
	@echo "Starting frontend container..."
	@$(FRONTEND_COMPOSE) up -d
	@if [ ! -d nestjs-project/node_modules ]; then \
		echo "Installing backend dependencies..."; \
		$(BACKEND_COMPOSE) exec nestjs-api npm install; \
	fi
	@if [ ! -d next-frontend/node_modules ]; then \
		echo "Installing frontend dependencies..."; \
		$(FRONTEND_COMPOSE) exec next-frontend npm install; \
	fi
	@echo "Verifying infrastructure readiness..."
	@$(BACKEND_COMPOSE) exec -T db pg_isready -U streamtube
	@$(BACKEND_COMPOSE) exec -T redis redis-cli ping
	@$(BACKEND_COMPOSE) exec -T minio mc ready local
	@echo "Running pending database migrations..."
	@$(BACKEND_COMPOSE) exec -T nestjs-api npm run migration:run

up-backend: env ## Start backend infra, worker, migrations, and NestJS dev server
	@$(BACKEND_COMPOSE) up -d
	@if [ ! -d nestjs-project/node_modules ]; then \
		$(BACKEND_COMPOSE) exec nestjs-api npm install; \
	fi
	@$(BACKEND_COMPOSE) exec -T db pg_isready -U streamtube >/dev/null
	@$(BACKEND_COMPOSE) exec -T redis redis-cli ping >/dev/null
	@$(BACKEND_COMPOSE) exec -T minio mc ready local >/dev/null
	@$(BACKEND_COMPOSE) exec -T nestjs-api npm run migration:run
	@if curl -sf $(API_URL) >/dev/null 2>&1; then \
		echo "NestJS API is already responding at $(API_URL)"; \
	else \
		echo "Starting NestJS dev server (logs: make logs-api)..."; \
		$(BACKEND_COMPOSE) exec -d nestjs-api sh -c 'npm run start:dev > /tmp/nestjs-api-dev.log 2>&1'; \
		printf "Waiting for NestJS API at $(API_URL)"; \
		i=0; \
		until curl -sf $(API_URL) >/dev/null 2>&1; do \
			i=$$((i + 1)); \
			if [ $$i -ge 60 ]; then \
				echo ""; \
				echo "Timed out waiting for NestJS API. Recent logs:"; \
				$(BACKEND_COMPOSE) exec -T nestjs-api tail -n 40 /tmp/nestjs-api-dev.log || true; \
				exit 1; \
			fi; \
			printf "."; \
			sleep 1; \
		done; \
		echo " ready!"; \
	fi

up-frontend: env ## Start frontend container and Next.js dev server
	@$(FRONTEND_COMPOSE) up -d
	@if [ ! -d next-frontend/node_modules ]; then \
		$(FRONTEND_COMPOSE) exec next-frontend npm install; \
	fi
	@if curl -sf -o /dev/null $(FRONTEND_URL) 2>&1; then \
		echo "Next.js frontend is already responding at $(FRONTEND_URL)"; \
	else \
		echo "Starting Next.js dev server (logs: make logs-web)..."; \
		$(FRONTEND_COMPOSE) exec -d next-frontend sh -c 'npm run dev > /tmp/next-frontend-dev.log 2>&1'; \
		printf "Waiting for Next.js frontend at $(FRONTEND_URL)"; \
		i=0; \
		until curl -sf -o /dev/null $(FRONTEND_URL) 2>&1; do \
			i=$$((i + 1)); \
			if [ $$i -ge 60 ]; then \
				echo ""; \
				echo "Timed out waiting for Next.js frontend. Recent logs:"; \
				$(FRONTEND_COMPOSE) exec -T next-frontend tail -n 40 /tmp/next-frontend-dev.log || true; \
				exit 1; \
			fi; \
			printf "."; \
			sleep 1; \
		done; \
		echo " ready!"; \
	fi

up: up-backend up-frontend ## Start full stack (infra + worker + API + frontend)
	@echo ""
	@echo "StreamTube stack is up:"
	@echo "  Frontend (Next.js):   $(FRONTEND_URL)"
	@echo "  Backend API (NestJS): $(API_URL)"
	@echo "  Swagger UI (if on):   $(API_URL)/api/docs"
	@echo "  Mailpit (Email UI):   $(MAILPIT_URL)"
	@echo "  MinIO Console:        $(MINIO_UI_URL)"
	@echo ""
	@echo "Logs: make logs-api | make logs-worker | make logs-web"

down: ## Stop and remove all backend and frontend containers
	@$(FRONTEND_COMPOSE) down
	@$(BACKEND_COMPOSE) down

restart: down up ## Restart full stack cleanly

status: ## Show container status and live endpoint health
	@echo "=== Backend Containers ==="
	@$(BACKEND_COMPOSE) ps
	@echo ""
	@echo "=== Frontend Containers ==="
	@$(FRONTEND_COMPOSE) ps
	@echo ""
	@echo "=== Service Health ==="
	@printf "PostgreSQL:  "; $(BACKEND_COMPOSE) exec -T db pg_isready -U streamtube 2>/dev/null || echo "down"
	@printf "Redis:       "; $(BACKEND_COMPOSE) exec -T redis redis-cli ping 2>/dev/null || echo "down"
	@printf "MinIO:       "; ($(BACKEND_COMPOSE) exec -T minio mc ready local >/dev/null 2>&1 && echo "ready") || echo "down"
	@printf "Mailpit:     "; (curl -sf -o /dev/null $(MAILPIT_URL)/api/v1/info && echo "ready ($(MAILPIT_URL))") || echo "down"
	@printf "NestJS API:  "; (curl -sf -o /dev/null $(API_URL) && echo "ready ($(API_URL))") || echo "stopped (run 'make up')"
	@printf "Next.js Web: "; (curl -sf -o /dev/null $(FRONTEND_URL) && echo "ready ($(FRONTEND_URL))") || echo "stopped (run 'make up')"

migrate: ## Run pending backend TypeORM migrations
	@$(BACKEND_COMPOSE) exec -T nestjs-api npm run migration:run

seed: ## Run backend database seeds
	@$(BACKEND_COMPOSE) exec -T nestjs-api npm run seed

logs-api: ## Tail NestJS dev server logs
	@$(BACKEND_COMPOSE) exec nestjs-api tail -n 100 -f /tmp/nestjs-api-dev.log

logs-worker: ## Tail video-worker container logs
	@$(BACKEND_COMPOSE) logs -f --tail=100 video-worker

logs-web: ## Tail Next.js dev server logs
	@$(FRONTEND_COMPOSE) exec next-frontend tail -n 100 -f /tmp/next-frontend-dev.log

test-backend: ## Run full backend test suite + type-check + lint
	@$(BACKEND_COMPOSE) exec -T nestjs-api npm test -- --runInBand
	@$(BACKEND_COMPOSE) exec -T nestjs-api npm run test:e2e
	@$(BACKEND_COMPOSE) exec -T nestjs-api npx tsc --noEmit
	@$(BACKEND_COMPOSE) exec -T nestjs-api npm run lint

test-frontend: ## Run frontend Vitest suite + type-check + lint
	@$(FRONTEND_COMPOSE) exec -T next-frontend npm test
	@$(FRONTEND_COMPOSE) exec -T next-frontend npx tsc --noEmit
	@$(FRONTEND_COMPOSE) exec -T next-frontend npm run lint

test: test-backend test-frontend ## Run backend and frontend verification suites

flow-auth: ## Run manual API flow 01 (auth lifecycle: happy + unhappy)
	@node scripts/manual-flows/01-auth-lifecycle.ts

flow-reset: ## Run manual API flow 02 (password reset: happy + unhappy)
	@node scripts/manual-flows/02-password-reset.ts

flow-video-happy: ## Run manual API flow 03 (video upload, worker & playback)
	@node scripts/manual-flows/03-video-upload-and-playback.ts

flow-video-errors: ## Run manual API flow 04 (video validation, abort & worker failure)
	@node scripts/manual-flows/04-video-failures-and-abort.ts

flow-video-large: ## Run manual API flow 05 (real 10 GiB non-blocking upload proof)
	@node scripts/manual-flows/05-video-large-upload-proof.ts

flows: ## Run all manual API flows sequentially with rate-limit cooldown
	@node scripts/manual-flows/run-all.ts
