---
name: webdcc-config
description: Read, add, update, and troubleshoot WebDCC unified Providers, Agent adaptations (Codex, Claude Code, Antigravity, DSH), and runtime configuration paths via WebDCC local REST API. Use this skill whenever the user asks you to configure, add, modify, migrate, or inspect WebDCC Providers or models.
---

# WebDCC Configuration & Unified Provider Skill

You **can and should** directly inspect, add, update, or remove WebDCC Providers on behalf of the user via the local WebDCC REST API whenever the user asks. Do not tell the user to manually edit database/secrets files or click through the UI when you can perform the operation safely via API.

## 1. Where WebDCC Loads & Stores Configuration

- **Runtime environment**: `/etc/webdcc.env` (production) or current process environment (`WDCC_DATA_DIR`, `WDCC_HOST`, `WDCC_PORT`, `WDCC_TOKEN`, `WDCC_DSH_URL`).
- **Data directory (`$WDCC_DATA_DIR`, default `~/.webdcc` or `/var/lib/webdcc/data`)**:
  - `webdcc.db` — SQLite database storing unified `providers`, `workspaces`, `sessions`, and `settings`.
  - `secrets.json` — mode `0600` JSON map of Provider API keys (protected by `secrets.json.lock`; **never edit `secrets.json` directly while WebDCC is running**).
  - `provider-ignored.json` — local scan sources explicitly ignored by the user.
  - `dsh-connection.json` — saved DeepSeek Harness (DSH) Host connection URL/token.
- **Native Agent configs scanned by `POST /api/providers/scan`**:
  - **Codex**: `~/.codex/config.toml` (read via `codex app-server` `config/read`).
  - **Claude Code**: `~/.claude/settings.json` (`env.ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`).
  - **Antigravity**: `GOOGLE_GEMINI_BASE_URL` + `GEMINI_API_KEY` environment variables.
  - **DSH**: connected DSH Host RPC (`llm/listProviders`).

## 2. How Each Agent Adapts a Unified Provider

A single unified Provider in WebDCC can serve multiple Agents simultaneously via `protocols` and optional per-protocol `endpoints`:

| Agent | Protocol ID | Agent-Specific Adaptation Fields |
|---|---|---|
| **Codex** | `openai-responses` | `endpoints["openai-responses"]` (optional override), `codexCatalogPath` (optional local model catalog JSON path) |
| **Claude Code** | `anthropic-messages` | `endpoints["anthropic-messages"]` (optional override), `claudeSonnetModel` (optional Sonnet model ID mapping) |
| **Antigravity** | `gemini-api` | `endpoints["gemini-api"]` (optional override); **requires `apiKey`** (`GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL`) |
| **DeepSeek Harness (DSH)** | DSH Host native (`openai-completions`, `openai-responses`, `anthropic-messages`) | Managed via `/api/dsh/provider*` with per-model `input` (`["text"]` or `["text", "image"]`), `contextWindow`, `maxTokens`, `reasoningEfforts` |

## 3. Authentication & Safe Self-Configuration Workflow (REST API)

Always mutate WebDCC configuration through the local HTTP API so SQLite, `secrets.json`, and in-memory caches stay consistent.

WebDCC authenticates API requests via a signed session cookie issued by `GET /?token=<WDCC_TOKEN>` (using `WDCC_TOKEN` from `/etc/webdcc.env` or the process environment). **Never print `WDCC_TOKEN` or any Provider `apiKey` back to the user.**

### Step A: Establish an Authenticated Session Cookie
```bash
PORT=$(grep '^WDCC_PORT=' /etc/webdcc.env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
PORT=${PORT:-3000}
TOKEN=$(grep '^WDCC_TOKEN=' /etc/webdcc.env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
COOKIE_JAR=$(mktemp /tmp/wdcc-cookie.XXXXXX)
trap 'rm -f "$COOKIE_JAR"' EXIT
if [ -n "$TOKEN" ]; then
  curl -sS -c "$COOKIE_JAR" -o /dev/null "http://127.0.0.1:${PORT}/?token=${TOKEN}"
fi
```

### Step B: Discover Live Paths & Existing Providers
```bash
curl -sS -b "$COOKIE_JAR" "http://127.0.0.1:${PORT}/api/config/guide"
curl -sS -b "$COOKIE_JAR" "http://127.0.0.1:${PORT}/api/providers"
```

### Step C: Create a Unified Provider (Multi-Agent)
```bash
curl -sS -b "$COOKIE_JAR" -X POST "http://127.0.0.1:${PORT}/api/providers" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "My Unified Gateway",
    "baseUrl": "https://api.example.com/v1",
    "protocols": ["openai-responses", "anthropic-messages", "gemini-api"],
    "endpoints": {
      "openai-responses": "https://api.example.com/v1",
      "anthropic-messages": "https://api.example.com/anthropic",
      "gemini-api": "https://api.example.com/gemini"
    },
    "apiKey": "sk-...",
    "models": ["gpt-5.4", "claude-sonnet-4-6", "gemini-3-pro"],
    "modelDetails": [
      { "id": "gpt-5.4", "name": "GPT-5.4", "reasoningEfforts": ["low", "medium", "high"] }
    ],
    "claudeSonnetModel": "claude-sonnet-4-6"
  }'
```

### Other Unified Provider Operations
- `PATCH /api/providers/:id` — update `name`, `baseUrl`, `protocols`, `endpoints`, `endpoint: { protocol, url }`, `apiKey`, `models`, `modelDetails`, `codexCatalogPath`, `claudeSonnetModel`.
- `DELETE /api/providers/:id` — remove a Provider (fails if still referenced by existing sessions).
- `POST /api/providers/scan` — re-scan local Codex / Claude / Antigravity configs.

### Configure DSH Providers
- `GET /api/dsh/provider` — inspect current DSH Host provider & revision.
- `POST /api/dsh/provider/setup` — create a third-party DSH provider (`targetId`, `expectedRevision`, `requestId`, `name`, `baseURL`, `api`, `models`, `apiKey`).
- `POST /api/dsh/provider/preview` + `PATCH /api/dsh/provider` — preview and update DSH model capabilities (`reasoningEfforts`, `contextWindow`, `maxTokens`, `input`).

### Step D: Verify Without Leaking Secrets
After creating or updating a Provider, call `GET /api/providers` (or `GET /api/dsh/provider`) and confirm the Provider name, protocols, endpoints, models, and `hasKey: true` before reporting back to the user.
