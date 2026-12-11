# Working on WebDCC

Read [the current product contract](docs/product/DECISIONS.md) before sustained work. Its numbered sections and task cross-index are the public entry for the WD task plan. [CURRENT-BASELINE.json](docs/product/CURRENT-BASELINE.json) records a dated source snapshot, supported versions, database schema and unverified deployment facts; recheck volatile facts before relying on them.

Follow the user's current decisions, this product contract and approved ADRs, the assigned task contract, the actual version's native protocol, implementation notes, then historical specifications. A product requirement cannot make an unsupported native operation possible: preserve the evidence and resolve the conflict explicitly. SPEC.md, M8/M9 and NP records retain historical evidence; their old scope and automatic-merge instructions do not grant new authority.

## Claim and isolate work

- Use the operator-provided coordination entry and task card. Only a persisted grant from the single current authority permits editing; a declaration, issue assignee, catalog status or separate branch does not. Check dependencies, allowed paths, exclusive resources, base and expiry first.
- Resume an existing attempt before requesting another. Use a stable session identity and request identity, one independent worktree/branch per attempt, and private attempt memory, evidence and operation ledger outside the repository. Never edit another worker's tree or overwrite the shared checkout.
- Check the grant before writes, scope changes, external actions and delivery; renew at the configured checkpoints. Obtain an updated scope before editing new paths. Shared parent/child paths, migrations, protocol exports, global CSS, lockfiles, CI and release wiring remain exclusive across worktrees.
- On expiry or unknown execution, reconcile the original writer, receipts and side effects. Expiry does not prove the writer stopped. Do not create another request or attempt to repeat uncertain work.
- If no task can be granted, independently review submitted work or perform a bounded read-only investigation. Preserve dependencies and current owners.

Local coordination and memory locations are supplied by the workspace operator. They are private execution records, not portable product APIs, public task state or material to commit. Only the designated memory maintainer updates shared memory.

Never commit credentials, tokens, cookies, signed URLs, complete environment files or unredacted trajectories. Keep only controlled credential references and redacted evidence.

## Preserve native behavior

Keep official system prompts, exact user input, native tools, permissions and execution loops. Managed skills and MCP use supported native extension mechanisms and explicit scope; they do not permit hidden prompt changes, overwriting external configuration or bypassing native approval. Reuse existing admission, journal, dispatcher and native owner protections. Query the original operation identity when acceptance or side effects are unknown; never automatically resend.

## Verify and hand off

Use Node 24+ and the pnpm version in packageManager. Run checks appropriate to the change, with isolated databases, browser profiles, ports and outputs. Keep source, browser, visual review, native-controlled, captured-real-replay, live-provider and deployment evidence separate. Preserve failures, untriggered scenarios and limitations; do not rewrite golden files merely to obtain a pass.

Before deployment or native acceptance, read [real trajectory acceptance](docs/real-trajectory-acceptance.md). The user requires Codex, Claude Code and DSH verification on the actual target platform, with official behavior and redacted real trajectories for economical replay. Use existing task authorization and budget for necessary live calls; persist the request identity before submission and reconcile unknown results before retrying. One Agent's success or source tests do not prove all three passed.

Deliver an immutable clean head, base, claim, changed paths, evidence, active operation identities, unknown results, rollback limits and next steps. Stop editing before submission. Submission, independent review, local integration, native acceptance and deployment are separate states; authors cannot approve their own submission. A claim does not add GitHub write, merge, deployment, external-message or paid-budget permissions.
