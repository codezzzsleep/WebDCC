# 子 Agent 阅读

主对话在已确认归属的父轮次显示子任务名称。点击名称打开对应任务；也可通过右上角“会话信息”内的“子 Agent”页签查看全部任务，包括已完成、失败、已停止和状态待确认的任务。运行数量只统计原生明确运行的任务。

Codex 与 Claude Code 共用“概览 → 单项详情 → 全部任务”的阅读路径。详情包含：

- **结果**：Markdown 回答、摘要、部分输出标记与错误。
- **过程**：已提供的思考、工具和命令记录。
- **原生记录**：原始正文与线程、任务、运行、工具调用身份。Claude 的先前运行、父子关系和未能唯一归属的输出继续保留。

任务列表、各任务和内容页分别保存本次阅读位置。关闭面板、切换会话信息和重新打开任务不清空输入草稿；刷新后恢复该会话所选面板和任务。Claude 的停止按钮仍由原生能力、任务/运行身份与最新状态共同决定，调用返回与停止终态分开显示。

父轮次关联只使用已观察到的原生调用/线程/任务身份。Claude 父工具尚在执行时使用原生 tool-use ID 及其明确所属轮次；无法确认、存在歧义或跨会话的输出不会按时间接近程度强行挂到某轮。Codex 的调用观测与子线程自身结果分开保留，`wait` 返回不等于整个子线程完成。没有来源关联的任务仍可从“子 Agent”查看。

桌面首次进入会话默认打开“会话信息”。面板内“文件与资源”展示输入/输出文件、Memory 和 Skills，“子 Agent”展示任务及子模型分工设置。用户显式收起的选择会保留。手机的信息区作为浮层，需点击入口打开，以免遮挡主对话和输入区。

输出文件和成果目录均按最近一次交付优先展示；同一条最终回复中，越靠后列出的成果越靠前。同一文件再次交付时移动到前面。排序依据最终回复中的交付链接，文件保存或改动本身不改变交付顺序。

对话目录保留紧凑序号和短条，点击定位输入。鼠标悬停或键盘聚焦显示有尺寸上限的原文小预览，触屏点击后可从预览定位；完整长输入可在原消息阅读。目录没有搜索框、输入计数或手动刷新，滚动时自动加载下一页，新输入保存后自动更新。定位后的“返回原位置”和“回到最新”仍在主对话中。

设计依据与评审图保留在 [2026-12-01 设计快照](design/subagent-ui-review-20261201/README.md)。快照中的 HTML 是当时的静态提案，产品行为以本说明和源码为准。

会话入口调整后的实际界面：[桌面](images/session-management-20261201/desktop.png) · [手机会话操作](images/session-management-20261201/mobile-actions.png) · [手机会话信息](images/session-management-20261201/mobile-info.png)。

下表保留调整入口前的子任务内容和目录截图，使用受控保存记录，任务正文是验证样例，不是生产模型调用结果：

| 界面 | 桌面 | 手机 |
| --- | --- | --- |
| Codex 概览 / 结果 | [概览](images/subagent-reading-20261201/codex-1440-overview.png) · [结果](images/subagent-reading-20261201/codex-1440-detail.png) | [结果](images/subagent-reading-20261201/codex-390-detail.png) |
| Claude Code 概览 / 结果 | [概览](images/subagent-reading-20261201/claude-code-1440-overview.png) · [结果](images/subagent-reading-20261201/claude-code-1440-detail.png) | [结果](images/subagent-reading-20261201/claude-code-390-detail.png) |
| 目录与原文预览 | [打开](images/subagent-reading-20261201/outline-1440.png) | [打开](images/subagent-reading-20261201/outline-390.png) |

本改动调整网页展示与只读来源元数据，不修改官方 Harness 提示词、工具、权限或执行行为。源码浏览器验证使用实际 HTTP、SQLite、WebSocket 与 Chromium，受控 SDK/RPC 事件和回放不能替代当前 Provider 可用性或目标部署平台验收；部署单独记录。
