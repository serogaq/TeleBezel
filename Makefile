SHELL := /bin/bash
.DEFAULT_GOAL := help
include toolchain.env
COMPOSER_VERSION := $(shell python3 .github/scripts/current_dependencies.py composer-version)

PHP_BIN ?= $(shell if [ -x /opt/homebrew/opt/php/bin/php ]; then echo /opt/homebrew/opt/php/bin/php; else command -v php; fi)
COMPOSER_BIN ?= $(shell command -v composer)
NODE_BIN ?= $(shell if command -v mise >/dev/null 2>&1 && mise where node@$(NODE_VERSION) >/dev/null 2>&1; then printf '%s/bin' "$$(mise where node@$(NODE_VERSION))"; elif [ -x /opt/homebrew/opt/node@24/bin/node ]; then echo /opt/homebrew/opt/node@24/bin; else dirname "$$(command -v node)"; fi)
CMAKE_BIN ?= $(shell if command -v uvx >/dev/null 2>&1; then echo 'uvx --from cmake==$(CMAKE_VERSION) cmake'; else echo cmake; fi)
CLANG_FORMAT_BIN ?= $(shell if command -v uvx >/dev/null 2>&1; then echo 'uvx --from clang-format==$(CLANG_FORMAT_VERSION) clang-format'; else echo clang-format; fi)
PEBBLE ?= pebble
PLATFORM ?= emery
SCREENS ?= all
CLAY_PORT ?= 8733
PBW ?= app/build/app.pbw
IP ?=
QEMU_FLAGS ?=
LOG_FLAGS ?=
GHCR_OWNER ?= serogaq
SERVICE ?=
GO_BIN ?= $(shell if command -v mise >/dev/null 2>&1 && mise where go@$(GO_VERSION) >/dev/null 2>&1; then printf '%s/bin/go' "$$(mise where go@$(GO_VERSION))"; else command -v go; fi)
MEDIA_SAMPLES ?=
MEDIA_DOCKER ?= 0
TDLIB_BUILD_DIR ?= backend-tdlib/build
TDLIB_CMAKE_ARGS ?=
CMAKE_GENERATOR_ARGS ?= $(if $(wildcard $(TDLIB_BUILD_DIR)/CMakeCache.txt),,-G Ninja)

.PHONY: help toolchain-check app-build app-size app-check app-qemu app-emulator-check app-screens open-clay app-install api-check functional-test media-check media-samples tdlib-check tdlib-analysis tdlib-sanitizers tdlib-linux-check workflow-audit compose-config compose-build compose-up compose-down compose-ps compose-logs secrets-init secrets-provision preflight bootstrap-code db-migrate api-client-issue integration-test offline-restart-test image-smoke check clean
help:
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "%-22s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

toolchain-check: ## Verify the locally selected toolchain
	@python3 .github/scripts/check_toolchain_drift.py
	@$(PHP_BIN) -r 'exit(PHP_VERSION === "$(PHP_VERSION)" ? 0 : 1);'
	@$(PHP_BIN) $(COMPOSER_BIN) --version | grep -E '^Composer version $(COMPOSER_VERSION)( |$$)'
	@PATH="$(NODE_BIN):$$PATH" node -e 'if (process.versions.node !== "$(NODE_VERSION)") process.exit(1)'
	@PATH="$(NODE_BIN):$$PATH" npm --version | grep -Fx '$(NPM_VERSION)'
	@pebble --version | grep -F '$(PEBBLE_TOOL_VERSION)'
	@pebble sdk list | grep -F '$(PEBBLE_SDK_VERSION) (active)'
	@$(CMAKE_BIN) --version | head -1 | grep -F '$(CMAKE_VERSION)'
	@$(CLANG_FORMAT_BIN) --version | grep -F '$(CLANG_FORMAT_VERSION)'

app-build: ## Build and validate app/build/app.pbw
	cd app && PATH="$(NODE_BIN):$$PATH" npm ci
	cd app && PATH="$(NODE_BIN):$$PATH" pebble build
	python3 .github/scripts/validate_pbw.py app/build/app.pbw

app-size: app-build ## Show the static footprint against the stage budget and the largest functions
	python3 tests/emulator/size_report.py "$(PEBBLE_SDK_VERSION)" 20

app-check: app-build ## Build, lint, and test the Pebble app
	cd app && PATH="$(NODE_BIN):$$PATH" npm test

app-qemu: ## Run the PBW in QEMU against the mock API until closed or Ctrl+C; BACKEND=docker [TOKEN=tb_...] uses the Docker backend; LANG_PACK=ru installs Cyrillic fonts
	@command -v "$(PEBBLE)" >/dev/null 2>&1 || { echo 'Pebble CLI is required' >&2; exit 1; }
	@PATH="$(NODE_BIN):$$PATH" PEBBLE_SDK_VERSION="$(PEBBLE_SDK_VERSION)" PBW="$(abspath $(PBW))" QEMU_FLAGS="$(QEMU_FLAGS)" bash tests/emulator/qemu.sh "$(PLATFORM)"

app-emulator-check: ## Build with TB_DIAG=1, walk the read, send, media and sync paths in QEMU against the mock API, save screenshots and check memory: PLATFORM=emery [LANG_PACK=ru|none|path]
	@command -v "$(PEBBLE)" >/dev/null 2>&1 || { echo 'Pebble CLI is required' >&2; exit 1; }
	cd app && PATH="$(NODE_BIN):$$PATH" TB_DIAG=1 pebble build
	TB_DIAG=1 python3 .github/scripts/validate_pbw.py app/build/app.pbw
	-"$(PEBBLE)" kill >/dev/null 2>&1
	PATH="$(NODE_BIN):$$PATH" PEBBLE_SDK_VERSION="$(PEBBLE_SDK_VERSION)" bash tests/emulator/read_path.sh "$(PLATFORM)"
	PATH="$(NODE_BIN):$$PATH" PEBBLE_SDK_VERSION="$(PEBBLE_SDK_VERSION)" bash tests/emulator/send_path.sh "$(PLATFORM)"
	PATH="$(NODE_BIN):$$PATH" PEBBLE_SDK_VERSION="$(PEBBLE_SDK_VERSION)" bash tests/emulator/media_path.sh "$(PLATFORM)"
	PATH="$(NODE_BIN):$$PATH" PEBBLE_SDK_VERSION="$(PEBBLE_SDK_VERSION)" bash tests/emulator/sync_path.sh "$(PLATFORM)"
	python3 tests/emulator/diag_summary.py "$(PLATFORM)" tests/emulator/diag-baseline.json app/build/emulator/$(PLATFORM)/diag-summary.json \
		app/build/emulator/$(PLATFORM)/diag.log app/build/emulator/$(PLATFORM)/diag-connecting.log app/build/emulator/$(PLATFORM)/send/diag.log \
		app/build/emulator/$(PLATFORM)/media/diag.log app/build/emulator/$(PLATFORM)/serial.log app/build/emulator/$(PLATFORM)/send/serial.log \
		app/build/emulator/$(PLATFORM)/media/serial.log app/build/emulator/$(PLATFORM)/sync/diag.log app/build/emulator/$(PLATFORM)/sync/serial.log
	@echo 'app/build/app.pbw is now a TB_DIAG build; run make app-build before installing on a watch'

app-screens: ## Screenshot cases in QEMU against the mock API and join them into one sheet per watch: PLATFORM="emery,gabbro" SCREENS="compose,reply" (see SCREENS=list) [LANG_PACK=ru|none|path]
	@command -v "$(PEBBLE)" >/dev/null 2>&1 || { echo 'Pebble CLI is required' >&2; exit 1; }
	@python=$$(head -1 "$$(command -v $(PEBBLE))" | sed 's/^#!//'); \
	if test "$(SCREENS)" = list; then "$$python" tests/emulator/screens.py --list; exit 0; fi; \
	(cd app && PATH="$(NODE_BIN):$$PATH" pebble build >/dev/null) && python3 .github/scripts/validate_pbw.py app/build/app.pbw && \
	PATH="$(NODE_BIN):$$PATH" "$$python" tests/emulator/screens.py --platform "$(PLATFORM)" --screens "$(SCREENS)" --sdk "$(PEBBLE_SDK_VERSION)"

open-clay: ## Open the Clay settings of the app running in the emulator (make app-qemu) in the browser; Ctrl+C closes them like the phone's back arrow: PLATFORM=emery [CLAY_PORT=8733]
	@command -v "$(PEBBLE)" >/dev/null 2>&1 || { echo 'Pebble CLI is required' >&2; exit 1; }
	@python=$$(head -1 "$$(command -v $(PEBBLE))" | sed 's/^#!//'); \
	exec "$$python" tests/emulator/clay.py --platform "$(PLATFORM)" --port "$(CLAY_PORT)"

app-install: ## Install an existing PBW on a watch: IP=phone-ip (or CloudPebble)
	@command -v "$(PEBBLE)" >/dev/null 2>&1 || { echo 'Pebble CLI is required' >&2; exit 1; }
	@test -f "$(PBW)" || { printf 'PBW not found: %s\nRun make app-build first or set PBW=/path/to/app.pbw\n' "$(PBW)" >&2; exit 1; }
	@if test -n "$(IP)"; then \
		"$(PEBBLE)" ping --phone "$(IP)" && \
		"$(PEBBLE)" install "$(PBW)" --phone "$(IP)" && \
		"$(PEBBLE)" logs --phone "$(IP)" $(LOG_FLAGS); \
	else \
		"$(PEBBLE)" login --status >/dev/null 2>&1 || { echo 'Log in with pebble login or set IP=phone-ip' >&2; exit 1; }; \
		"$(PEBBLE)" ping --cloudpebble && \
		"$(PEBBLE)" install "$(PBW)" --cloudpebble && \
		"$(PEBBLE)" logs --cloudpebble $(LOG_FLAGS); \
	fi

api-check: ## Validate, format-check, analyze, and test backend-api
	PHP_BIN="$(PHP_BIN)" COMPOSER_BIN="$(COMPOSER_BIN)" bash tests/api/check.sh

functional-test: ## Test Laravel/PostgreSQL against the C++ HTTP runtime with fake Telegram replies
	$(CMAKE_BIN) -S backend-tdlib -B $(TDLIB_BUILD_DIR) $(CMAKE_GENERATOR_ARGS) -DTELEBEZEL_BUILD_TESTS=ON -DTELEBEZEL_SANITIZER=none $(TDLIB_CMAKE_ARGS)
	$(CMAKE_BIN) --build $(TDLIB_BUILD_DIR) --target telebezel-tdlib-fixture --parallel 2
	TDLIB_FIXTURE_BIN="$(abspath $(TDLIB_BUILD_DIR))/telebezel-tdlib-fixture" $(MAKE) api-check

media-check: ## Vet, lint, scan and test backend-media, including a short fuzz run; MEDIA_DOCKER=1 runs it in the pinned Go image
	GO_BIN="$(GO_BIN)" MEDIA_DOCKER="$(MEDIA_DOCKER)" bash tests/media/check.sh

media-samples: ## Render JPEG files as emery and gabbro would show them: MEDIA_SAMPLES="a.jpg b.jpg" (writes app/build/media-samples.png)
	@test -n "$(MEDIA_SAMPLES)" || { echo 'Set MEDIA_SAMPLES to one or more JPEG files' >&2; exit 1; }
	mkdir -p app/build
	cd backend-media && $(GO_BIN) run ./cmd/media-samples -sheet $(abspath app/build/media-samples.png) $(abspath $(MEDIA_SAMPLES))

tdlib-check: ## Configure, build, and test backend-tdlib
	$(CLANG_FORMAT_BIN) --dry-run --Werror $$(find backend-tdlib/include backend-tdlib/src backend-tdlib/tests -type f \( -name '*.cpp' -o -name '*.hpp' \) -print)
	$(CMAKE_BIN) -S backend-tdlib -B $(TDLIB_BUILD_DIR) $(CMAKE_GENERATOR_ARGS) -DCMAKE_BUILD_TYPE=RelWithDebInfo -DTELEBEZEL_BUILD_TESTS=ON -DTELEBEZEL_SANITIZER=none $(TDLIB_CMAKE_ARGS)
	$(CMAKE_BIN) --build $(TDLIB_BUILD_DIR) --target telebezel-tdlib telebezel-tdlib-tests telebezel-tdlib-runtime-tests telebezel-tdlib-failure-tests --parallel 2
	$(CMAKE_BIN) --build $(TDLIB_BUILD_DIR) --target test

tdlib-analysis: ## Run clang-tidy and cppcheck on every production C++ source
	$(CMAKE_BIN) -S backend-tdlib -B $(TDLIB_BUILD_DIR) $(CMAKE_GENERATOR_ARGS) -DTELEBEZEL_BUILD_TESTS=ON -DTELEBEZEL_SANITIZER=none $(TDLIB_CMAKE_ARGS)
	$(CMAKE_BIN) --build $(TDLIB_BUILD_DIR) --target tdapi --parallel 2
	python3 backend-tdlib/tests/analyse.py $(TDLIB_BUILD_DIR)

tdlib-sanitizers: ## Run separate ASan/UBSan, TSan and LSan builds (Linux)
	bash backend-tdlib/tests/sanitizers.sh $(abspath $(TDLIB_BUILD_DIR)) $(CMAKE_BIN)

tdlib-linux-check: ## Run C++ tests, analysis and all sanitizers in an isolated Linux build
	$(CLANG_FORMAT_BIN) --dry-run --Werror $$(find backend-tdlib/include backend-tdlib/src backend-tdlib/tests -type f \( -name '*.cpp' -o -name '*.hpp' \) -print)
	docker build --target quality --progress plain -t telebezel-tdlib-quality:local backend-tdlib

workflow-audit: ## Run actionlint and zizmor through pinned tools
	@python3 .github/scripts/production_licenses.py --check
	@python3 -m unittest discover -s tests/workflows -p '*_test.py'
	@if command -v actionlint >/dev/null 2>&1; then actionlint; \
	elif command -v go >/dev/null 2>&1; then go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12; \
	elif command -v docker >/dev/null 2>&1; then docker run --rm -v "$(CURDIR):/repo:ro" -w /repo rhysd/actionlint@$(ACTIONLINT_IMAGE_DIGEST); \
	else echo 'actionlint, Go, or Docker is required' >&2; exit 1; fi
	uvx --from zizmor==$(ZIZMOR_VERSION) zizmor --strict-collection .github

compose-config: ## Validate the Compose model
	docker compose config --quiet

compose-build: ## Build the application images
	docker compose build backend-api backend-tdlib backend-media

compose-up: ## Start every service of the active Compose config (COMPOSE_FILE in .env) in order: dependencies, explicit migration, API and the rest, reconciliation
	@missing=$$(for name in postgres_password laravel_app_key tdlib_internal_token tdlib_database_master_key media_internal_token; do test -f secrets/$$name || printf ' %s' $$name; done); \
	if [ -n "$$missing" ]; then echo "Missing secrets:$$missing (run make secrets-init)" >&2; exit 1; fi
	docker compose up -d --wait --wait-timeout 120 postgres backend-tdlib backend-media
	$(MAKE) --no-print-directory db-migrate
	docker compose up -d --wait --wait-timeout 120
	docker compose run --rm backend-api php artisan telebezel:accounts-reconcile
	docker compose ps

compose-down: ## Stop and remove the containers, keeping volumes and secrets
	docker compose down --remove-orphans

compose-ps: ## Show the services of the active Compose config
	docker compose ps -a

compose-logs: ## Follow logs: make compose-logs [SERVICE=backend-media]
	docker compose logs -f --tail=200 $(SERVICE)

secrets-init: ## Create ignored local development secrets if absent
	@umask 077; test -f secrets/postgres_password || openssl rand -base64 32 > secrets/postgres_password
	@umask 077; test -f secrets/tdlib_internal_token || openssl rand -hex 32 > secrets/tdlib_internal_token
	@umask 077; test -f secrets/tdlib_database_master_key || openssl rand -hex 32 > secrets/tdlib_database_master_key
	@umask 077; test -f secrets/media_internal_token || openssl rand -hex 32 > secrets/media_internal_token
	@umask 077; test -f secrets/laravel_app_key || { printf 'base64:' > secrets/laravel_app_key; openssl rand -base64 32 | tr -d '\n' >> secrets/laravel_app_key; printf '\n' >> secrets/laravel_app_key; }
	@$(MAKE) --no-print-directory secrets-provision

preflight: ## Validate Docker, Compose, and existing key files without changing them
	sh deploy/preflight.sh
	docker compose run --rm backend-api php artisan telebezel:preflight-keys

bootstrap-code: ## Print a one-time owner bootstrap code
	docker compose run --rm backend-api php artisan telebezel:bootstrap-code

secrets-provision: ## Grant only required container UIDs access to secret files on native Linux
	bash tests/secrets/provision_file.sh secrets/postgres_password 999 10001
	bash tests/secrets/provision_file.sh secrets/laravel_app_key 10001
	bash tests/secrets/provision_file.sh secrets/tdlib_internal_token 10001 10002
	bash tests/secrets/provision_file.sh secrets/tdlib_database_master_key 10002
	bash tests/secrets/provision_file.sh secrets/media_internal_token 10001 10003

db-migrate: ## Apply production-safe migrations explicitly
	docker compose run --rm -e DB_STATEMENT_TIMEOUT=30000 -e DB_LOCK_TIMEOUT=5000 backend-api php artisan telebezel:migrate-locked

api-client-issue: ## Issue an API token: make api-client-issue NAME=my-watch [TYPE=device|maintenance]
	test -n "$(NAME)"
	docker compose run --rm backend-api php artisan telebezel:api-client-issue "$(NAME)" --type="$(or $(TYPE),maintenance)"

integration-test: ## Run the real Compose health path
	bash tests/integration/health_path.sh

offline-restart-test: ## Confirm offline history with a real authorized account (see docs/functional-testing.md)
	bash tests/integration/offline_restart.sh

image-smoke: ## Smoke an image: make image-smoke COMPONENT=backend-api
	test "$(COMPONENT)" = backend-api -o "$(COMPONENT)" = backend-tdlib -o "$(COMPONENT)" = backend-media
	bash .github/scripts/image_smoke_$(subst -,_,$(COMPONENT)).sh "ghcr.io/$(GHCR_OWNER)/telebezel-$(COMPONENT):local"

check: toolchain-check app-check functional-test media-check tdlib-check workflow-audit compose-config ## Run local checks including scripted API/TDLib integration

clean: ## Remove generated build output
	rm -rf app/build backend-tdlib/build
