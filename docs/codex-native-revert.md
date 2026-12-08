# Codex conversation revert

The native control **回退原生对话历史** selects an actual native turn from the
latest directory and explicitly confirms removal of that turn and every later
turn from Codex conversation history. It invokes `thread/revert`; it does not
rewrite a prompt, start a fresh thread or revert local files, shell effects or
external operations.

The operation requires an idle native thread, no active goal, no Web queue,
preparation, approvals or unfinished child tasks, and known Web/native turn
mapping. The adapter reads complete native history before dispatch and after the
response, then checks that the result is exactly the selected prefix. It currently
uses the existing bounded recovery reader (at most 500 complete native turns).
Incomplete, looping or larger histories are refused before mutation.

A single SQLite publication transaction archives the previous raw history rows,
reimports the retained prefix, records which Web turns the native suffix removed,
updates the history projection/feed and completes the durable action receipt.
The original public events and input/command identities remain available. Archived
raw rows retain their original bytes under the replacement command ID; Codex's
index-based history sequence can then be reused without replacing old evidence.
The timeline provides a separate historical view of removed Web turns. Earlier
turns from another native identity are not excluded just because they are absent
from the current thread.

The DB schema is version 18. Older binaries refuse that database rather than
ignoring the new history projection and allowing input against old context.
Before-dispatch rejections settle as failed. Once a bound native result or local
publication is uncertain, new input and history-dependent mutations stay blocked;
restarting does not repeat the revert. A crashed, provably unbound dispatch may
be rejected as not submitted. Automatic recovery of a bound uncertain revert is
not implemented in this change and requires explicit authoritative reconciliation.

These are source implementation rules. No tests, builds or native execution were
performed for this PR; the assigned verifier must validate the real native prefix,
source archive, feed/cache behavior, failure recovery and database upgrade before
acceptance. Claude rewind and DSH fork/compact behavior remain separate controls.
