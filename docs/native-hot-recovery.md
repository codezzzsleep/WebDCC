# Retained hot output after loss of observation

When a WebDCC executor is gone, REST session details and WebSocket snapshots
can now display its last retained open items. Recovery uses the accepted mapped
envelopes in database ID order and the version 1 projection assignments recorded
by `NativeProjectionContexts`. Anonymous native turns retain their actual public
turn ID; session scoped items retain `null`. The original native bodies, mapped
data, owner, generation, Host, actor, parent and request identities remain intact.

Recovered items carry a separate `observation.state: lost` with their source
identities and envelope origins. A native command whose last reported status was
`running` keeps that data. The UI displays retained output and an observation loss
label without running animations, completion claims or interactive actions. No
Adapter is started, no command is resent, and no semantic terminal event, input
receipt or owner state is written by the recovery reader. A browser reconnect to
an existing runtime continues to receive its ordinary live snapshot. A different
live executor is not labeled lost by a second manager.

This increment covers current lost-owner root items: assistant text, reasoning,
commands, tool calls, file reads/changes, turn diffs and plans. Start replaces data;
delta appends the original text/output; update retains the complete mapped data.
Cancel, item completion and original turn termination close items. Persisted
semantic terminal events also suppress stale hot output. Late starts whose actual
assignment was already closed or ended do not reopen it. Recovery does not infer
native process termination from the loss of a Web connection.

Reads run in one SQLite read transaction. Missing or corrupt context, unsupported
schema, sensitive or missing body, unsupported hot kind and unverifiable prefix
produce explicit `recovery.coverage: partial`. To avoid reviving an item whose
later cancellation might be missing, a partial read returns no recovered items.
Each reader selects its relevant mapping channels before applying its 5,000-row
limit. Hot and completed snapshots also select the requested owner and generation.
Transport polling and previous owners therefore cannot consume the snapshot
budget. The 2 MiB bound on relevant mapped bodies/output still applies. Any
unread suffix that could close an item is reported as a limit. At most 50
issues are returned, with an omitted issue count. This is bounded current-owner
recovery, not complete historical turn, interaction or child-native reconstruction.
Those remaining contracts are tracked in #47.

A transient start, delta or update can be skipped when its verified assignment
points to a public turn with a recorded end. A native input echo must match the
request ID, admitted input and published user text. An asynchronous question
requires a resolved or cancelled interaction with the same reply identity.
Neither check generates a receipt. For an older inventory, a published turn end
requires matching assignment and payload digests, envelope ID, turn and status.
Literal Markdown asterisks are recoverable when capture confirms that no content
was masked. Missing evidence still leaves the affected output unverified.

The timeline combines partial hot, completed and terminal checks into one
expandable notice. Each check retains its reason and, when available, a link to
the specific native envelope in this session. The native view keeps its normal
redaction policy.

New live deltas and updates do not append to a recovered browser prefix. A fresh
start replaces it, or an authoritative snapshot replaces the entire hot map.
Optional metadata keeps existing Agent fields and legacy snapshots compatible.
The semantic event replay cursor is unchanged and does not advance to native
envelope IDs. Conversation reset removes previous recovery metadata.

Verification distinguishes controlled `fake-1.0.0` mappings, actual SQLite/Node
SIGKILL and actual Chromium/HTTP/WebSocket recovery from official Agent and live
Provider acceptance. The latter and deployment are handled independently. No
official prompt, tool, permission or Agent behavior was changed.
