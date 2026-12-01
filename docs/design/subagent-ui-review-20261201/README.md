# 子 Agent 展示提案

本稿回应 #534：Codex 和 Claude Code 的子 Agent 应当在主对话里有明确的活动入口，打开后能直接阅读任务与结果。**这是设计评审，不包含产品组件改动；请审阅后再实施。**

用户已在 2026-12-01 确认这版子 Agent 方向并要求实现。本目录保留原始设计快照，产品实现与后续目录简化、会话信息默认展开的说明见 [子 Agent 阅读](../../subagent-reading.md)。下文的验证范围仍只描述当时的设计稿。

[交互设计稿](index.html) · [Codex 现状/提案对照](comparison-codex.html) · [Claude Code 现状/提案对照](comparison-claude-code.html)

本地直接打开 `index.html`，可切换 Harness、状态和深浅主题。点主对话中的任务名称或右上“子 Agent”，查看列表、结果、过程与原生记录；草稿框可编辑。任务数据、服务器指标与原生记录均为设计示例，按钮不连接运行服务。

## 设计依据

已阅读并截图 [OpenAI 官方 Subagents 文档的 App 页面](https://learn.chatgpt.com/docs/agent-configuration/subagents?surface=app#managing-subagents)。页面将两张图明确标注为 **Codex desktop**：

- 主对话里的简短任务名称，表示子 Agent 已开始工作；从活动入口打开子线程。
- 子任务面板分为 **Active** 和 **Done**，每项显示任务名和简短结果，完成后仍可回看。

![官方 Desktop 活动入口](images/official-desktop-activity.png)

![官方 Desktop 已完成列表](images/official-desktop-results.png)

来源为 2026-12-01 拉取并在 Chromium 中截图的官方文档示意，**不是本机运行 Codex Desktop 二进制的截图**。文档未提供 Desktop 构建号，不能据此声称全部版本的像素、动画和每一步操作相同。文档明确可查看子线程和返回主对话的摘要；提案中的标签分组、具体位置和内容整理是 WebDCC 的设计选择。

Mobbin 的两次 Codex 名称检索未找到 Codex 页面，因此没有用其他产品冒充 Desktop。已观察到 [Lindy 的对话活动/独立工作区](https://mobbin.com/screens/9f4affd5-f387-4149-860e-95c83f9bbba5) 和 [Manus 的可收起过程条目](https://mobbin.com/screens/728a9190-886a-4843-8b2e-a9ea8c180d18)，仅作为辅助观察；具体方案以用户指定的官方 Desktop 示意和当前 WebDCC 源码为主。

## 当前问题与改动

当前基线是 main `0270f87cabc60a87e5dc71c2041f794f503dbb8d`。现状图片通过该源码的实际 HTTP、SQLite、WebSocket 与 Chromium 生成；Codex 使用受控保存记录，Claude 使用官方适配器对 SDK 形状轨迹的回放。没有调用模型，也不是用户当前部署现场的截图。

| 当前阅读路径 | 提案 |
| --- | --- |
| 主对话里的子任务混在工具过程，另需到“会话信息”查找 | 对应的父轮次显示任务名称入口，点击直接打开该任务 |
| 输入/输出文件、Memory、Skills、模型设置排在子任务前面 | 增加专用“子 Agent”面板；文件、Memory、Skills 和模型设置仍在“会话信息” |
| Codex 是任务列表/单项详情，Claude 默认展开多项输出 | 两者都采用概览 → 单项详情 → 返回概览的阅读方式 |
| Claude 输出以 `pre` 展示，标题和列表容易读成源码 | 正常回答用现有 Markdown 展示；思考、工具输出保留在过程页，原文可随时回看 |
| 原生身份、调用观测和任务结果在一处竞争 | 详情按“结果 / 过程 / 原生记录”整理，原生证据保留 |

概览对运行中、已完成、失败和状态待确认分别显示；状态未知不能被归为已完成。默认不自动展开面板。完成后主线程的活动入口仍然保留，顶部活动数量只计算实际运行项，打开面板可回看全部。

## 必须保留的原生边界

- Codex 以真实 child thread 为身份，来源父轮次和调用记录分别保留；`wait` 返回不等于整个子线程完成，状态缺失不能由结果文案补造。
- Claude 以 query、task、run 与 parent tool use 的实际关联显示；旧运行、嵌套任务、后台维护任务、未确认归属的输出都要保留。详情标题之外可显示父任务路径，不能把旧 run 的输出混进当前结果。
- UI 的阅读形式一致，不代表两个 Harness 有同样的控制能力。现有停止、继续、子消息、审批与回执入口在实现时按原生能力/状态显示，不增加原生未提供的操作，不取消已有操作。当前示例未连接这些动作。
- 不改官方提示词、工具、权限、原生运行行为，不把模型或角色用猜测填入列表；没有模型信息时显示为未提供或省略。
- 服务器状态、Agent 与 Provider、Watchdog 顶部导航、主对话草稿、文件与 Skills 入口保留。父对话的阅读位置和子任务的滚动位置应分别记住。

## 评审图

| 界面 | 桌面 | 手机 |
| --- | --- | --- |
| Codex 概览 | [打开](images/after-codex-1440-overview.png) | [打开](images/after-codex-390-overview.png) |
| Codex 详情 | [打开](images/after-codex-1440-detail.png) | [打开](images/after-codex-390-detail.png) |
| Claude 概览 | [打开](images/after-claude-code-1440-overview.png) | [打开](images/after-claude-code-390-overview.png) |
| Claude 详情 | [打开](images/after-claude-code-1440-detail.png) | [打开](images/after-claude-code-390-detail.png) |
| 失败状态 | [打开](images/after-codex-1440-failed.png) | [打开](images/after-claude-code-390-failed.png) |
| 深色 / 已完成 | [打开](images/after-codex-1440-dark.png) | [打开](images/after-claude-code-390-dark.png) |

## 验证范围

静态交互稿在桌面 1440×900、手机 390×900，分别走完 Codex/Claude 的列表、进入详情、三页切换、返回、关闭、草稿保留、失败、空态、已完成、主题和信息面板入口。检查文档与面板边界、页面错误，并人工查看截图。配色、字体栈和状态色来自仓库的 WebDCC tokens，未引入新库。

对照图左侧为当前源码界面，右侧为带“设计稿 · 未实现”标记的静态提案；提案外壳为示意，服务器数字和演示导航不代表运行数据。只对照子任务区域，不把静态外壳当成完整产品重建。

尚未实现的数据整合、自动刷新、原生控制、长列表虚拟化、真实流式子对话、嵌套/先前运行/未归属输出全流程及目标平台验收，都属于后续实现工作，不能用这份设计稿的交互通过替代。原生/Provider 验证与生产部署另行记录。


2026-12-01 会话入口调整：会话顶部只保留“会话信息”，面板内“文件与资源 / 子 Agent”页签分别承载资料和任务阅读器，子模型设置放在子 Agent 页签内。此说明替代上文双顶部入口的设计，原图保留为历史评审材料。
