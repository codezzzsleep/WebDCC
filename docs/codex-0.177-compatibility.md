# Codex 0.177.0 compatibility

WebDCC previously rejected official Codex 0.177.0 before creating or resuming a session. This update admits that exact release, retaining the frozen 0.167.0 outgoing baseline and rejection of unreviewed releases.

The incoming contract is the unmodified stable JSON Schema exported by `codex-cli 0.177.0` using `codex app-server generate-json-schema --out <directory>`. Response and reverse-request validators use a separate 0.177.0 contract and cache key. The versioned model context catalog is derived from the official `rust-v0.177.0` models.json; its source and SHA-256 are recorded in context-models.json and the protocol fingerprint is in native-inventory.json.

History pagination now uses the official ThreadTurnsListTurn definition, which retains the fields consumed by the existing history renderer; no history conversion is necessary. A regression test checks clientTurnId typing and independence from the 0.173 validator. Existing text/contentItems dynamic-tool responses remain valid, so no tool-output rewrite is needed for existing functions. Newly introduced optional experimental APIs are not claimed as implemented.

## Verification scope

- Codex adapter suite: 37 files, 283 tests passed (controlled fixtures, not live-model acceptance).
- Actual official 0.177.0 in an isolated home: initialize, model/list, thread/start, permissionProfile/list, skills/extraRoots/set, skills/list; no turn/start and zero model requests.
- Typecheck, lint, native inventory and production build are checked before deployment.
- Live-model text, tool execution, approvals, persisted history and restart/reconnect recovery still need separate acceptance. The no-model probes do not establish these outcomes or Claude/DSH compatibility.
