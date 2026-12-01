# 全部图稿与源码覆盖

每行都有桌面和手机完整视口图。现有能力的画面也是布局提案；新增能力另外标记。长内容补图见“完整区域”。

本次修订补回服务器状态与顶部管理入口，并更新扩展选择示意。[原生扩展与文件调研](EXTENSIONS-RESEARCH.md)单独说明实施限制。

![成果界面概览](overview.png)

## 基础页面

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 01 新会话 | `/`<br>pages/NewSession.tsx | [桌面](screens/desktop/01-new.png) · [手机](screens/mobile/01-new.png) | 现有能力布局提案 |
| 51 访问受限 | `/?token=…`<br>server/src/app.ts:UNAUTHORIZED_HTML; server/src/auth.ts | [桌面](screens/desktop/51-login.png) · [手机](screens/mobile/51-login.png) | 现有能力布局提案 |
| 52 侧栏、搜索与主题 | `global drawer`<br>components/Sidebar.tsx; lib/theme.ts | [桌面](screens/desktop/52-mobile-nav.png) · [手机](screens/mobile/52-mobile-nav.png) | 现有能力布局提案 |
| 53 服务器状态与详情 | `global sidebar`<br>components/ServerMetricsBar.tsx; components/Sidebar.tsx | [桌面](screens/desktop/53-server-status.png) · [手机](screens/mobile/53-server-status.png) | 现有能力布局提案 |

## 对话与定位

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 02 会话 · 阅读 | `/s/$sid`<br>App.tsx; components/Timeline.tsx; components/Composer.tsx | [桌面](screens/desktop/02-chat.png) · [手机](screens/mobile/02-chat.png) | 现有能力布局提案 |
| 03 会话 · 执行中 | `/s/$sid`<br>components/Timeline.tsx; components/TaskPanel.tsx | [桌面](screens/desktop/03-running.png) · [手机](screens/mobile/03-running.png) | 现有能力布局提案 |
| 04 对话目录 | `/s/$sid`<br>App.tsx; components/Timeline.tsx | [桌面](screens/desktop/04-outline.png) · [手机](screens/mobile/04-outline.png) · [完整区域·桌面](screens/details/desktop/04-outline.png) | 新增能力，待确认 |
| 05 目录搜索与定位 | `/s/$sid`<br>components/Timeline.tsx | [桌面](screens/desktop/05-search.png) · [手机](screens/mobile/05-search.png) · [完整区域·桌面](screens/details/desktop/05-search.png) | 新增能力，待确认 |

## 成果与文件

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 06 Artifact · 成果目录 | `/s/$sid?dock=files`<br>components/Dock.tsx; components/SessionResources.tsx | [桌面](screens/desktop/06-artifacts.png) · [手机](screens/mobile/06-artifacts.png) | 新增能力，待确认 |
| 07 Artifact · HTML 页面 | `/s/$sid?dock=files&path=deliverables/result.html`<br>components/HtmlPreview.tsx; components/FileEditor.tsx | [桌面](screens/desktop/07-preview.png) · [手机](screens/mobile/07-preview.png) · [完整区域·桌面](screens/details/desktop/07-preview.png) · [完整区域·手机](screens/details/mobile/07-preview.png) | 现有能力布局提案 |
| 08 Artifact · 表单 | `/s/$sid?dock=artifact:seq:offset`<br>components/ArtifactFormPanel.tsx | [桌面](screens/desktop/08-form.png) · [手机](screens/mobile/08-form.png) | 现有能力布局提案 |
| 09 Artifact · 提交记录 | `/s/$sid?dock=artifact:seq:offset`<br>components/ArtifactFormPanel.tsx | [桌面](screens/desktop/09-records.png) · [手机](screens/mobile/09-records.png) | 现有能力布局提案 |
| 10 工作区文件 | `/s/$sid?dock=files`<br>components/Dock.tsx | [桌面](screens/desktop/10-files.png) · [手机](screens/mobile/10-files.png) | 现有能力布局提案 |
| 11 文件源码与编辑冲突 | `/s/$sid?dock=files&path=deliverables/result.html`<br>components/FileEditor.tsx | [桌面](screens/desktop/11-editor.png) · [手机](screens/mobile/11-editor.png) | 现有能力布局提案 |
| 12 SVG 与图片预览 | `/s/$sid?dock=files`<br>components/SvgDiagram.tsx; components/ImagePreview.tsx | [桌面](screens/desktop/12-svg.png) · [手机](screens/mobile/12-svg.png) | 现有能力布局提案 |
| 13 公式、Markdown 与 Mermaid | `/s/$sid`<br>components/Markdown.tsx; components/MermaidDiagram.tsx | [桌面](screens/desktop/13-markdown.png) · [手机](screens/mobile/13-markdown.png) | 现有能力布局提案 |
| 14 PDF 预览 | `/s/$sid?dock=files`<br>components/FileEditor.tsx | [桌面](screens/desktop/14-pdf.png) · [手机](screens/mobile/14-pdf.png) · [完整区域·手机](screens/details/mobile/14-pdf.png) | 现有能力布局提案 |
| 15 代码改动审阅 | `/s/$sid?dock=diff:fileId`<br>components/DiffPreview.tsx | [桌面](screens/desktop/15-diff.png) · [手机](screens/mobile/15-diff.png) | 现有能力布局提案 |
| 50 图片与音频附件 | `/s/$sid`<br>components/InputAttachments.tsx; components/ImagePreview.tsx | [桌面](screens/desktop/50-media.png) · [手机](screens/mobile/50-media.png) | 现有能力布局提案 |

## 会话信息

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 16 会话信息 · 文件来源 | `/s/$sid`<br>components/SessionResources.tsx; components/AgentSidePanel.tsx | [桌面](screens/desktop/16-resources.png) · [手机](screens/mobile/16-resources.png) · [完整区域·桌面](screens/details/desktop/16-resources.png) · [完整区域·手机](screens/details/mobile/16-resources.png) | 现有能力布局提案 |
| 17 Codex · 子 Agent | `/s/$sid`<br>components/CodexSubagentPanel.tsx; components/CodexChildCommand.tsx | [桌面](screens/desktop/17-codex.png) · [手机](screens/mobile/17-codex.png) | 现有能力布局提案 |
| 18 Claude Code · 后台任务 | `/s/$sid`<br>components/ClaudeTaskPanel.tsx; components/ClaudeTaskStop.tsx | [桌面](screens/desktop/18-claude.png) · [手机](screens/mobile/18-claude.png) | 现有能力布局提案 |
| 19 DSH · 子会话 | `/s/$sid`<br>components/DshSubagentPanel.tsx; components/DshChildComposer.tsx | [桌面](screens/desktop/19-dsh.png) · [手机](screens/mobile/19-dsh.png) | 现有能力布局提案 |
| 20 并排会话与交接 | `/s/$sid+$other`<br>components/Dock.tsx; components/HandoffDialog.tsx | [桌面](screens/desktop/20-compare.png) · [手机](screens/mobile/20-compare.png) | 现有能力布局提案 |

## 设置与诊断

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 21 Agent 与 Provider | `/settings/providers`<br>pages/Providers.tsx | [桌面](screens/desktop/21-providers.png) · [手机](screens/mobile/21-providers.png) | 现有能力布局提案 |
| 22 Watchdog 看门狗 | `/settings/watchdog`<br>pages/Watchdog.tsx | [桌面](screens/desktop/22-watchdog.png) · [手机](screens/mobile/22-watchdog.png) · [完整区域·手机](screens/details/mobile/22-watchdog.png) | 现有能力布局提案 |
| 23 诊断与排查 | `/settings/diagnostics`<br>pages/Diagnostics.tsx | [桌面](screens/desktop/23-diagnostics.png) · [手机](screens/mobile/23-diagnostics.png) | 现有能力布局提案 |
| 24 原生能力清单 | `/settings/capabilities`<br>pages/Capabilities.tsx | [桌面](screens/desktop/24-capabilities.png) · [手机](screens/mobile/24-capabilities.png) · [完整区域·手机](screens/details/mobile/24-capabilities.png) | 现有能力布局提案 |
| 25 原生记录 | `/settings/native-events`<br>pages/NativeEvents.tsx; components/NativeRecovery.tsx | [桌面](screens/desktop/25-native-events.png) · [手机](screens/mobile/25-native-events.png) · [完整区域·桌面](screens/details/desktop/25-native-events.png) · [完整区域·手机](screens/details/mobile/25-native-events.png) | 现有能力布局提案 |

## 菜单与弹层

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 26 添加工作区与目录选择 | `global overlay`<br>App.tsx:AddWorkspaceDialog | [桌面](screens/desktop/26-workspace.png) · [手机](screens/mobile/26-workspace.png) | 现有能力布局提案 |
| 27 工作区归档与恢复 | `sidebar overlay`<br>components/WorkspaceActions.tsx; components/Sidebar.tsx | [桌面](screens/desktop/27-archive.png) · [手机](screens/mobile/27-archive.png) | 现有能力布局提案 |
| 28 会话管理与导出 | `/s/$sid overlay`<br>components/SessionHeader.tsx; components/Sidebar.tsx | [桌面](screens/desktop/28-organize.png) · [手机](screens/mobile/28-organize.png) | 现有能力布局提案 |
| 29 模型与 Provider 选择 | `/s/$sid overlay`<br>components/ModelSettingsMenu.tsx | [桌面](screens/desktop/29-model.png) · [手机](screens/mobile/29-model.png) | 现有能力布局提案 |
| 30 思考强度 | `/s/$sid overlay`<br>components/ModelSettingsMenu.tsx | [桌面](screens/desktop/30-reasoning.png) · [手机](screens/mobile/30-reasoning.png) | 现有能力布局提案 |
| 31 权限模式 | `/s/$sid overlay`<br>components/Composer.tsx | [桌面](screens/desktop/31-permissions.png) · [手机](screens/mobile/31-permissions.png) | 现有能力布局提案 |
| 32 原生权限请求 | `/s/$sid`<br>components/TaskPanel.tsx | [桌面](screens/desktop/32-approval.png) · [手机](screens/mobile/32-approval.png) | 现有能力布局提案 |
| 33 原生提问与分组回答 | `/s/$sid`<br>components/TaskPanel.tsx; components/ElicitationForm.tsx | [桌面](screens/desktop/33-question.png) · [手机](screens/mobile/33-question.png) | 现有能力布局提案 |
| 34 带到其他会话或 Agent | `/s/$sid overlay`<br>components/HandoffDialog.tsx | [桌面](screens/desktop/34-handoff.png) · [手机](screens/mobile/34-handoff.png) | 现有能力布局提案 |
| 35 附件与上传恢复 | `/new; /s/$sid`<br>components/Composer.tsx; components/InputAttachments.tsx | [桌面](screens/desktop/35-upload.png) · [手机](screens/mobile/35-upload.png) | 现有能力布局提案 |
| 36 指令、文件与 Skill 选择 | `/s/$sid overlay`<br>components/SlashControl.tsx; components/Composer.tsx | [桌面](screens/desktop/36-references.png) · [手机](screens/mobile/36-references.png) | 现有能力布局提案 |
| 37 原生控制台 | `/s/$sid overlay`<br>components/NativeControls.tsx | [桌面](screens/desktop/37-native-control.png) · [手机](screens/mobile/37-native-control.png) | 现有能力布局提案 |
| 38 原生 CLI 与终端 | `/s/$sid overlay`<br>components/NativeSurface.tsx; components/NativeTerminal.tsx | [桌面](screens/desktop/38-terminal.png) · [手机](screens/mobile/38-terminal.png) | 现有能力布局提案 |
| 39 DSH Host 与凭据 | `/settings/providers`<br>pages/Providers.tsx; components/DshCredentials.tsx | [桌面](screens/desktop/39-dsh-host.png) · [手机](screens/mobile/39-dsh-host.png) | 现有能力布局提案 |
| 40 新增或编辑 Provider | `/settings/providers`<br>pages/Providers.tsx | [桌面](screens/desktop/40-provider-create.png) · [手机](screens/mobile/40-provider-create.png) | 现有能力布局提案 |
| 41 模型能力编辑 | `/settings/providers`<br>pages/Providers.tsx | [桌面](screens/desktop/41-model-edit.png) · [手机](screens/mobile/41-model-edit.png) | 现有能力布局提案 |
| 44 Codex 子模型偏好 | `/s/$sid`<br>components/SubagentModelSettings.tsx | [桌面](screens/desktop/44-subagent-model.png) · [手机](screens/mobile/44-subagent-model.png) | 现有能力布局提案 |
| 45 跨 Provider 接续确认 | `/s/$sid overlay`<br>components/Composer.tsx; components/EncryptedHistoryRecovery.tsx | [桌面](screens/desktop/45-provider-switch.png) · [手机](screens/mobile/45-provider-switch.png) | 现有能力布局提案 |

## 扩展与文件约定

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 42 Artifact 交付指南 | `/s/$sid?dock=artifact-guide`<br>components/ArtifactGuide.tsx; server/src/skills/webdcc-artifacts/SKILL.md | [桌面](screens/desktop/42-guide.png) · [手机](screens/mobile/42-guide.png) · [完整区域·手机](screens/details/mobile/42-guide.png) | 现有能力布局提案 |
| 43 扩展选择、安装计划与状态 | `proposed settings view`<br>Discussion #501 | [桌面](screens/desktop/43-extensions.png) · [手机](screens/mobile/43-extensions.png) · [完整区域·桌面](screens/details/desktop/43-extensions.png) · [完整区域·手机](screens/details/mobile/43-extensions.png) | 新增能力，待确认 |

## 状态与异常

| 图号与界面 | 入口 / 覆盖源码 | 图稿 | 范围 |
|---|---|---|---|
| 46 中断与历史恢复 | `/s/$sid`<br>components/OlderHistoryRecovery.tsx; components/RecoveredCompletion.tsx; components/AgentError.tsx | [桌面](screens/desktop/46-recovery.png) · [手机](screens/mobile/46-recovery.png) | 现有能力布局提案 |
| 47 成果 · 空、加载、失败 | `/s/$sid proposed catalog`<br>components/Dock.tsx; components/FileEditor.tsx | [桌面](screens/desktop/47-artifact-states.png) · [手机](screens/mobile/47-artifact-states.png) · [完整区域·手机](screens/details/mobile/47-artifact-states.png) | 新增能力，待确认 |
| 48 离线、队列与重新连接 | `global; /s/$sid`<br>App.tsx:ConnectionBar; components/Composer.tsx; components/AppUpdate.tsx | [桌面](screens/desktop/48-offline.png) · [手机](screens/mobile/48-offline.png) | 现有能力布局提案 |
| 49 长代码与工具输出 | `/s/$sid`<br>components/Markdown.tsx; components/Timeline.tsx | [桌面](screens/desktop/49-code.png) · [手机](screens/mobile/49-code.png) | 现有能力布局提案 |

## 路由完整性

| 当前源码入口 | 覆盖图号 |
|---|---|
| `/`、`/new` | 01 |
| `/s/$sid` 及并排/停靠/信息区 | 02–20、26–50、52–53 |
| `/settings/providers` | 21、39–41 |
| `/settings/watchdog` | 22 |
| `/settings/diagnostics` | 23 |
| `/settings/capabilities` | 24 |
| `/settings/native-events` | 25 |
| 未认证响应 `UNAUTHORIZED_HTML` | 51 |

原生控制页、CLI、终端和 DSH 页面在图稿中只评审容器与入口，其内部继续由原生提供。当前路由和操作覆盖不代表所有原生状态排列组合都已经做过真实验证。

## 平板与深色补充

| 界面 | 平板 | 桌面深色 | 手机深色 |
|---|---|---|---|
| 会话 · 阅读 | [查看](screens/tablet/02-chat.png) | [查看](screens/dark/02-chat.png) | — |
| 对话目录 | [查看](screens/tablet/04-outline.png) | [查看](screens/dark/04-outline.png) | — |
| Artifact · HTML 页面 | [查看](screens/tablet/07-preview.png) | [查看](screens/dark/07-preview.png) | [查看](screens/dark-mobile/07-preview.png) |
| Agent 与 Provider | [查看](screens/tablet/21-providers.png) | [查看](screens/dark/21-providers.png) | [查看](screens/dark-mobile/21-providers.png) |
| Artifact · 表单 | — | — | [查看](screens/dark-mobile/08-form.png) |
| 模型与 Provider 选择 | — | — | [查看](screens/dark-mobile/29-model.png) |
