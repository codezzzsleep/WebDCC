# DSH retained terminal attachment

The structured control page can explicitly attach to an existing retained DSH terminal. Reading `terminal/list` never attaches. The connect button explains that native `terminal/attach` takes exclusive input control: an older view keeps output but becomes read-only. The first person-typed input into an Agent terminal permanently changes its control party to the user. The server does not start a replacement shell.

The implementation is limited to DSH **0.2.2-rc.5**. Its contract was read directly from the installed official packages at that version, without running the native program:

- `@deepseek-ai/dsh-api-terminal-controller/src/types.ts`: `TerminalInput`, `TerminalFrame`, environment limits and encoded input window.
- `src/terminal.ts`: attach replaces controller; per-attachment consecutive input, native acknowledgements/refusals, ordered output, snapshot recovery and detach semantics.
- `src/client/model.ts`: raw input and encoded frame budgets, native acknowledgement accounting and output sequence validation.
- `@deepseek-ai/dsh-api-gateway/src/stream-server.ts` and `src/client/stream-client.ts`: uplink `{type:'item', streamId, value}` and frame overhead.
- `@deepseek-ai/dsh-client-ui-sidebar-terminal/src/client/terminal.tsx`: person gesture window, IME/paste and excluding focus reports from typed input.

WebDCC binds the current platform writer, runtime, native Session, native Host fingerprint, mux generation and retained terminal identity. Attachment is an explicit durable command; replaying its receipt cannot acquire input control again. An explicit new attachment has its own physical invocation identity. No keyboard text, terminal screen or resize command enters this command journal.

The server sends one input command at a time and waits for its native acknowledgement. It checks raw UTF-8 input bytes, encoded command plus native framing overhead, terminal dimensions and native writable state. The browser queues input within both raw and encoded budgets, splits text on Unicode scalar boundaries and bounds xterm's pending render bytes. Native output sequence gaps end the attachment; text is never silently truncated into an apparently complete terminal screen.

The mux attachment is ephemeral: carrier close removes it before reconnecting the shared Host. Input is never resent, and the attachment does not reopen automatically. Closing the page, losing ownership, a native refusal, backpressure or disconnect clears pending input. An explicit new connection obtains a fresh bounded native screen snapshot. Disconnecting only cancels the attachment; the native terminal process remains alive. A provider acknowledgement means native acceptance, not that a shell command completed.

Creation, renaming, closing terminal processes, saving full output history, and other native runtime versions are outside this change. The separate WebDCC DSH native page proxy remains read-only. This source implementation does not establish deployed acceptance. Per the current work division, no tests, lint, typecheck, build or native/live verification were run.
