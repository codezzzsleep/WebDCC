# Native mobile interaction model

The UI is driven by `AppState` in `MobileViewModel`. Screens do not construct requests or infer successful mutations from taps.

| State | User action | Result |
|---|---|---|
| Unbound | Paste a complete launch URL | Validate the entire token, exchange it for a host-only login cookie, verify the workspace API, save the encrypted cookie |
| New task | Submit text with project and configuration | Keep the draft through session creation; then create one durable outbox row and show the thread |
| Running | Submit follow-up text | Show a distinct pending / queued row and let the backend schedule it |
| Waiting | Approve or answer | Preserve the selection while the command is in flight; wait for the resolved event |
| Offline | Submit in an existing thread | Save to the local outbox; send after reconnect, with a stable command ID |
| Failed delivery | Retry | Reuse the command ID after uncertain delivery; use a new ID after an explicit rejection |
| Review | Tap a changed file / code line | Open native diff; stage a visible review comment in the composer |
| Navigate back | Close sheet / viewer / thread | Preserve per-thread scroll state and per-project / per-thread draft |

`Models.kt` ports the upstream reducer's authoritative answer rules. Persisted event seq and hot streaming item keys have separate responsibilities. A final event removes the hot item with the same key. Approval and question resolution use logical request IDs, not transient item keys.

`MobileApi` owns authenticated transport; `ConnectionVault` owns encrypted auth; `LocalStore` atomically persists per-server drafts, task summaries, a bounded history cache and outbox. UI requests are scoped to the active connection epoch so an old server response cannot populate a new server's screen.

`MainActivity` handles lifecycle and Android share intents. `Screens`, `Sheets`, `Viewer` and `RichText` are native Compose surfaces. There is no embedded browser.

## Appearance and reasoning settings

Appearance is an independent device preference. `ThemeMode.SYSTEM` is the default; Compose resolves the current Android night configuration at composition time. One palette drives native surfaces, Markdown, diffs and system bars.

Reasoning strength belongs to the selected Agent and model. The client reads declared model capabilities before using the upstream Codex / Claude fallback lists. DSH capabilities are read from its model configuration. New tasks pass `reasoningEffort`; existing tasks wait for `set-reasoning-effort` acknowledgement. Successful choices are remembered per Agent and server, while model changes normalize unsupported levels to a supported default.

## Mobile review and combined model selection (3.3)

The 3.3 UI is based on 3.1. `ModelChoice.kt` presents models and their current reasoning capabilities together. It calls the existing ViewModel model / effort commands and waits for the server's acknowledged state; the composer exposes a separate text permission button.

`Review.kt` parses unified diff coordinates, keeps added code that resembles file headers, splits very long display lines without splitting Unicode surrogate pairs, and serializes review notes. A review scope identifies both the session and the exact change set. `LocalStore` persists saved notes per server; switching files or restarting does not discard them.

`Viewer.kt` uses vertical reading with wrapping enabled by default. File selection, reading settings and collected notes use expanded native sheets. Source inspection retains the parent diff in `viewerTrail`; UI state keys include the server, session, review scope and path. Line-number taps edit notes, while code text remains selectable.

Transferring a batch preserves the existing draft and attachments, clears only the transferred notes, persists the result and uses the same draft synchronization as normal typing. It does not issue a send command.

## 3.4 背景任务提醒

后台监听与 Activity 的 WebSocket、视图模型分开。`TaskMonitorService` 通过当前加密登录凭证调用现有只读 feed / session events 接口，默认每 5 秒增量同步一次，并按 feedSeq 和 session seq 恢复。它不写 UI 缓存，不发送、批准或停止 Agent 命令。后台进程重启时使用独立 AtomicFile 恢复已处理的事件和待处理请求。

`AlertWatch` 汇总一个任务的事件，区分完成、失败、主动中断、待审批和待回答；历史补齐先合并请求的解决状态，再决定要提醒的当前状态。初始请求快照以服务端为准，避免 UI 旧缓存恢复已经解决的审批。终态和事件游标单独记录，防止重连重放产生重复提醒。

通知通过明确的 Activity PendingIntent 导航，包含服务器与任务 ID，没有 token 或 Cookie。Activity 校验当前服务器，打开目标任务，关闭旧面板并请求定位到最新内容。通知在锁屏上使用私密可见性和通用公开版本。任务通知和低优先级的后台监听通知使用不同渠道。

服务只在应用可见、通知权限可用且有运行 / 等待任务时启动。后台运行采用声明了相应权限的 dataSync 前台服务，空闲后停止；安卓 15 时长预算回调会停止服务并提醒用户，不自行绕过预算。停用通知会取消服务和已有任务提醒。
