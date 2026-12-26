# Boundary Ecosystem CLI Makefile
# Shortcuts for the TypeScript CLI (cwd-centric / Phase 1 layout)

BOUNDARY ?= npx tsx src/index.ts
ENV ?=
PROVIDER ?=

.PHONY: help install build deploy destroy projects status validate preflight config

help:
	@echo "Boundary CLI - Available Commands:"
	@echo ""
	@echo "Setup:"
	@echo "  make install          npm install"
	@echo "  make build            compile dist/ + package assets"
	@echo ""
	@echo "Workspace (run from an infra project, or set WORKSPACE=):"
	@echo "  make projects"
	@echo "  make status"
	@echo "  make deploy ENV=dev PROVIDER=hetzner"
	@echo "  make destroy ENV=dev PROVIDER=hetzner"
	@echo "  make validate PROVIDER=hetzner"
	@echo "  make preflight ENV=dev PROVIDER=hetzner"
	@echo ""
	@echo "Optional: WORKSPACE=/path/to/project  (sets --workspace-root)"
	@echo "Optional: EXTRA='--generate-only'     (appended to deploy/destroy)"

WS_FLAG = $(if $(WORKSPACE),--workspace-root $(WORKSPACE),)

install:
	npm install

build:
	npm run build

projects:
	$(BOUNDARY) $(WS_FLAG) projects

status:
	$(BOUNDARY) $(WS_FLAG) status $(if $(ENV),--environment $(ENV),) $(if $(PROVIDER),--provider $(PROVIDER),)

deploy:
	@if [ -z "$(ENV)" ]; then echo "Error: ENV is required. Usage: make deploy ENV=dev PROVIDER=hetzner"; exit 1; fi
	$(BOUNDARY) $(WS_FLAG) deploy $(ENV) $(PROVIDER) $(EXTRA)

destroy:
	@if [ -z "$(ENV)" ]; then echo "Error: ENV is required. Usage: make destroy ENV=dev PROVIDER=hetzner"; exit 1; fi
	$(BOUNDARY) $(WS_FLAG) destroy $(ENV) $(PROVIDER) $(EXTRA)

validate:
	@if [ -z "$(PROVIDER)" ]; then echo "Error: PROVIDER is required. Usage: make validate PROVIDER=hetzner"; exit 1; fi
	$(BOUNDARY) $(WS_FLAG) validate --provider $(PROVIDER) $(if $(ENV),--environment $(ENV),)

preflight:
	@if [ -z "$(ENV)" ] || [ -z "$(PROVIDER)" ]; then \
		echo "Error: ENV and PROVIDER required. Usage: make preflight ENV=dev PROVIDER=hetzner"; \
		exit 1; \
	fi
	$(BOUNDARY) $(WS_FLAG) preflight $(ENV) $(PROVIDER)

config:
	$(BOUNDARY) $(WS_FLAG) config $(EXTRA)
