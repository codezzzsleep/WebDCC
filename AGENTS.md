# WebDCC project memory

Use the local Project Memory skill at `/root/.codex/skills/project-memory/SKILL.md`.
The authoritative private project memory is `/root/.claude/projects/-root-WebDCC/private-memory/MEMORY.md`.
Read both before starting or resuming sustained WebDCC work, especially after context compression.
Memory is evidence-guided: re-check processes, Git, services, APIs, and artifacts before acting.
Only the agent executing an explicitly authorized memory-maintenance task writes the authoritative MEMORY.md.
Do not write credentials, tokens, cookies, or complete environment files into this repository or its memory.

The referenced private project-memory file is absent in the current workspace. Do not infer its contents or search another machine for a substitute. For the user-authorized vNext implementation, use [the product decision register](docs/product/DECISIONS.md), its dated [source and deployment baseline](docs/product/CURRENT-BASELINE.json), the current WD task contract, and the sole active coordination ledger on `coord/vnext`. The ledger is required before making task-scoped edits and GitHub labels alone do not grant a claim.

## Three-Agent deployment acceptance

The user requires Codex, Claude Code and DSH verification on the actual deployment platform, preserving official native behavior and redacted real trajectories for economical replay. Read `docs/real-trajectory-acceptance.md` before deployment or native acceptance work. Necessary live calls are authorized when in the user's task scope; persist request/job identity before submission and never blindly retry uncertain paid work. Distinguish live model, captured-real replay and controlled-model evidence. Keep failed and untriggered acceptance separate from source implementation and deployment; one successful Agent or source test suite is not full acceptance.
