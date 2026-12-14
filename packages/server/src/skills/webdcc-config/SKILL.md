---
name: webdcc-config
description: Read and configure WebDCC unified Providers, Agent adaptations (Codex, Claude Code, Antigravity, DSH), and runtime configuration paths safely via WebDCC REST API.
---

# WebDCC Configuration & Unified Provider Skill

Use this skill whenever the user asks you to inspect, add, update, migrate, or troubleshoot WebDCC Providers, models, or Agent configurations.

## 1. Where WebDCC Loads & Stores Configuration

- **Runtime environment**: `/etc/webdcc.env` (production) or current process environment (`WDCC_DATA_DIR`, `WDCC_HOST`, `WDCC_PORT`, `WDCC_PASSWORD`).
- **Data directory (`$WDCC_DATA_DIR`, default `~/.webdcc` or `/var/lib/webdcc`)**:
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

## 3. Safe Self-Configuration Workflow (REST API)

Always mutate WebDCC configuration through the local HTTP API (default `http://127.0.0.1:${WDCC_PORT:-3000}`) so SQLite, `secrets.json`, and in-memory caches stay consistent.

If authentication is enabled (`WDCC_PASSWORD` in `/etc/webdcc.env`), pass HTTP Basic Auth (`-u ":<WDCC_PASSWORD>"`). **Never echo API keys or passwords back to the user.**

### Discover Live Paths & Endpoints
```bash
curl -sS http://127.0.0.1:${WDCC_PORT:-3000}/api/config/guide
```

### List Unified Providers
```bash
curl -sS http://127.0.0.1:${WDCC_PORT:-3000}/api/providers
```

### Create a Unified Provider (Multi-Agent)
```bash
curl -sS -X POST http://127.0.0.1:${WDCC_PORT:-3000}/api/providers \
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

### Update or Delete a Unified Provider
- `PATCH /api/providers/:id` — update `name`, `baseUrl`, `protocols`, `endpoints`, `endpoint: { protocol, url }`, `apiKey`, `models`, `modelDetails`, `codexCatalogPath`, `claudeSonnetModel`.
- `DELETE /api/providers/:id` — remove a Provider (fails if still referenced by existing sessions).
- `POST /api/providers/scan` — re-scan local Codex / Claude / Antigravity configs.

### Configure DSH Providers
- `GET /api/dsh/provider` — inspect current DSH Host provider & revision.
- `POST /api/dsh/provider/setup` — create a third-party DSH provider (`targetId`, `expectedRevision`, `requestId`, `name`, `baseURL`, `api`, `models`, `apiKey`).
- `POST /api/dsh/provider/preview` + `PATCH /api/dsh/provider` — preview and update DSH model capabilities (`reasoningEfforts`, `contextWindow`, `maxTokens`, `input`).
