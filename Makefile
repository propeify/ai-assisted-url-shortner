# =============================================================================
# ai-assisted-url-shortener — task runner
# =============================================================================
#
# The Makefile is the single documented entry point for every developer and CI
# operation. Rationale: README instructions rot silently, while a Make target
# that breaks is caught the moment someone runs it. CI invokes the SAME targets
# a developer runs locally, so "works on my machine" and "works in CI" cannot
# drift apart.
#
# Compatibility: written for GNU Make 3.81, which is what macOS ships at
# /usr/bin/make. That rules out .ONESHELL and .RECIPEPREFIX (3.82+), so recipe
# lines use hard tabs and each line runs in its own shell.
#
# Targets grow per build phase. Only targets whose underlying files exist are
# declared — a Makefile advertising commands that fail is worse than a short one.
# =============================================================================

SHELL := /bin/bash
.DEFAULT_GOAL := help

# --- Docker CLI discovery ----------------------------------------------------
# Docker Desktop on macOS does not always symlink its CLI onto PATH, and a
# stale /usr/local/bin/docker symlink left behind by an upgrade can point at a
# binary that exists but cannot execute (macOS SIGKILLs it on a codesign
# failure). Presence on disk is therefore not evidence the CLI works.
#
# Each candidate is probed by actually RUNNING it; the first one that produces
# a version string wins. Detection that trusts `command -v` alone reports a
# healthy toolchain and then fails confusingly at `compose up`.
DOCKER := $(shell for c in \
		"$$(command -v docker 2>/dev/null)" \
		/Applications/Docker.app/Contents/Resources/bin/docker; do \
		if [ -n "$$c" ] && [ -x "$$c" ] && \
		   ( "$$c" --version >/dev/null 2>&1 ) 2>/dev/null; then \
			echo "$$c"; break; \
		fi; \
	done 2>/dev/null)
COMPOSE := $(DOCKER) compose

PROJECT := ai-assisted-url-shortener

# Colours are suppressed when stdout is not a TTY, keeping CI logs clean.
ifeq ($(shell test -t 1 && echo tty),tty)
	C_BOLD := \033[1m
	C_DIM  := \033[2m
	C_GRN  := \033[32m
	C_YEL  := \033[33m
	C_RED  := \033[31m
	C_OFF  := \033[0m
else
	C_BOLD :=
	C_DIM  :=
	C_GRN  :=
	C_YEL  :=
	C_RED  :=
	C_OFF  :=
endif

.PHONY: help doctor env up up-full down restart ps logs logs-db logs-redis \
        psql redis-cli wait-healthy clean nuke structure install build \
        dev dev-web migrate seed test test-unit test-integration lint \
        typecheck format verify loadtest

# -----------------------------------------------------------------------------
help: ## Show available targets
	@printf "$(C_BOLD)$(PROJECT)$(C_OFF)\n\n"
	@printf "$(C_DIM)Usage: make <target>$(C_OFF)\n\n"
	@grep -hE '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| sort \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  $(C_GRN)%-16s$(C_OFF) %s\n", $$1, $$2}'
	@printf "\n"

# -----------------------------------------------------------------------------
doctor: ## Verify the local toolchain can build and run this project
	@printf "$(C_BOLD)Toolchain check$(C_OFF)\n\n"
	@printf "  %-14s" "make"; make --version | head -1 | awk '{print $$1" "$$2" "$$3}'
	@printf "  %-14s" "node"; \
		if command -v node >/dev/null 2>&1; then node --version; \
		else printf "$(C_RED)MISSING$(C_OFF) - install Node 22 (see .nvmrc)\n"; fi
	@printf "  %-14s" "npm"; \
		if command -v npm >/dev/null 2>&1; then npm --version; \
		else printf "$(C_RED)MISSING$(C_OFF)\n"; fi
	@printf "  %-14s" "git"; git --version | awk '{print $$3}'
	@printf "  %-14s" "docker"; \
		if [ -n "$(DOCKER)" ]; then \
			v=$$($(DOCKER) --version 2>/dev/null | awk '{print $$3}' | tr -d ','); \
			printf "%s\n" "$${v:-unknown}"; \
		elif command -v docker >/dev/null 2>&1; then \
			printf "$(C_RED)BROKEN$(C_OFF) - on PATH but will not execute\n"; \
		else \
			printf "$(C_RED)MISSING$(C_OFF) - install Docker Desktop\n"; \
		fi
	@printf "  %-14s" "daemon"; \
		if [ -z "$(DOCKER)" ]; then \
			printf "$(C_DIM)skipped (no usable CLI)$(C_OFF)\n"; \
		elif $(DOCKER) info >/dev/null 2>&1; then \
			printf "$(C_GRN)running$(C_OFF)\n"; \
		else \
			printf "$(C_YEL)not running$(C_OFF) - start Docker Desktop\n"; \
		fi
	@printf "  %-14s" ".env"; \
		if [ -f .env ]; then printf "$(C_GRN)present$(C_OFF)\n"; \
		else printf "$(C_YEL)absent$(C_OFF) - run 'make env'\n"; fi
	@printf "\n"

# -----------------------------------------------------------------------------
env: ## Create .env from .env.example (never overwrites an existing .env)
	@if [ -f .env ]; then \
		printf "$(C_YEL).env already exists - leaving it untouched$(C_OFF)\n"; \
	else \
		cp .env.example .env; \
		printf "$(C_GRN)Created .env$(C_OFF)\n"; \
		printf "$(C_YEL)Set POSTGRES_PASSWORD, API_KEY_HASH_PEPPER and VISITOR_HASH_SECRET before starting.$(C_OFF)\n"; \
		printf "$(C_DIM)Generate secrets with: openssl rand -hex 32$(C_OFF)\n"; \
	fi

# -----------------------------------------------------------------------------
# Guard target: every Docker-dependent recipe depends on this, so a missing
# daemon produces one actionable message instead of a wall of connection errors.
require-docker:
	@if [ -z "$(DOCKER)" ]; then \
		printf "$(C_RED)Docker CLI not found.$(C_OFF)\n"; \
		printf "Install Docker Desktop, or add its CLI to PATH:\n"; \
		printf "  export PATH=\"/Applications/Docker.app/Contents/Resources/bin:\$$PATH\"\n"; \
		exit 1; \
	fi
	@if ! $(DOCKER) info >/dev/null 2>&1; then \
		printf "$(C_RED)Docker daemon is not running.$(C_OFF)\n"; \
		printf "Start Docker Desktop, then re-run this command.\n"; \
		exit 1; \
	fi
.PHONY: require-docker

# -----------------------------------------------------------------------------
up: require-docker env ## Start PostgreSQL and Redis, wait until healthy
	@$(COMPOSE) up -d
	@$(MAKE) --no-print-directory wait-healthy
	@printf "$(C_GRN)Datastores ready.$(C_OFF)\n"

wait-healthy: ## Block until every container reports healthy
	@printf "Waiting for containers to report healthy"
	@for i in $$(seq 1 60); do \
		unhealthy=$$($(COMPOSE) ps --format '{{.Health}}' 2>/dev/null | grep -cv '^healthy$$' || true); \
		if [ "$$unhealthy" = "0" ]; then printf " $(C_GRN)ok$(C_OFF)\n"; exit 0; fi; \
		printf "."; sleep 2; \
	done; \
	printf " $(C_RED)timeout$(C_OFF)\n"; \
	$(COMPOSE) ps; \
	exit 1

down: require-docker ## Stop containers, preserving data volumes
	@$(COMPOSE) down
	@printf "$(C_GRN)Stopped. Data volumes preserved.$(C_OFF)\n"

restart: down up ## Restart the stack

ps: require-docker ## Show container status
	@$(COMPOSE) ps

logs: require-docker ## Tail logs from all containers
	@$(COMPOSE) logs -f --tail=100

logs-db: require-docker ## Tail PostgreSQL logs
	@$(COMPOSE) logs -f --tail=100 postgres

logs-redis: require-docker ## Tail Redis logs
	@$(COMPOSE) logs -f --tail=100 redis

# -----------------------------------------------------------------------------
psql: require-docker ## Open a psql shell against the dev database
	@$(COMPOSE) exec postgres psql \
		-U "$${POSTGRES_USER:-urlshortener}" \
		-d "$${POSTGRES_DB:-urlshortener}"

redis-cli: require-docker ## Open a redis-cli shell
	@$(COMPOSE) exec redis redis-cli

# -----------------------------------------------------------------------------
clean: require-docker ## Stop containers AND destroy data volumes (irreversible)
	@printf "$(C_YEL)This destroys the local database volume. Data cannot be recovered.$(C_OFF)\n"
	@printf "Type 'yes' to continue: "; read ans; \
		if [ "$$ans" = "yes" ]; then \
			$(COMPOSE) down -v; \
			printf "$(C_GRN)Volumes removed.$(C_OFF)\n"; \
		else \
			printf "Aborted.\n"; \
		fi

nuke: clean ## Alias for clean, plus local build artifacts
	@rm -rf node_modules backend/node_modules frontend/node_modules
	@rm -rf backend/dist frontend/dist coverage
	@printf "$(C_GRN)Build artifacts removed.$(C_OFF)\n"

# -----------------------------------------------------------------------------
# Application
# -----------------------------------------------------------------------------
install: ## Install all workspace dependencies
	@npm ci

build: ## Build backend and frontend
	@npm run build

dev: ## Run the API in watch mode (needs datastores up)
	@npm run dev --workspace=backend

dev-web: ## Run the admin console in watch mode
	@npm run dev --workspace=frontend

migrate: ## Apply pending database migrations
	@npm run migrate --workspace=backend

seed: ## Create a dev owner and print a one-time API key
	@npm run seed --workspace=backend

up-full: require-docker env ## Start the entire stack including api, worker and web
	@$(COMPOSE) up -d --build
	@$(MAKE) --no-print-directory wait-healthy
	@printf "$(C_GRN)Stack ready.$(C_OFF)  API http://localhost:$${HTTP_PORT:-3000}  Console http://localhost:$${WEB_PORT:-8080}\n"

# -----------------------------------------------------------------------------
# Quality gates -- CI runs these same targets
# -----------------------------------------------------------------------------
lint: ## Lint every workspace
	@npm run lint

typecheck: ## Typecheck every workspace
	@npm run typecheck

format: ## Apply formatting
	@npm run format

test: ## Run unit tests
	@npm run test

test-unit: ## Backend unit tests only
	@npm run test:unit --workspace=backend

test-integration: ## Integration tests (requires PostgreSQL)
	@npm run test:integration --workspace=backend

verify: ## Every gate, in the order CI runs them
	@npm run verify

loadtest: ## Measure redirect latency (needs the API running and seeded codes)
	@printf "$(C_DIM)Usage: make loadtest CODES=abc1234,xyz9876 [URL=http://localhost:3000]$(C_OFF)\n"
	@node scripts/measure-redirect-latency.mjs \
		--url $${URL:-http://localhost:3000} \
		--codes "$(CODES)" \
		--concurrency $${CONCURRENCY:-50} \
		--duration $${DURATION:-10}

# -----------------------------------------------------------------------------
structure: ## Print the repository layout
	@find . -type d \
		-not -path './.git*' \
		-not -path './node_modules*' \
		-not -path '*/node_modules*' \
		| sort | sed 's|[^/]*/|  |g'
