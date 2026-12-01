# 跨 Provider 子 Agent：原生能力与 WebDCC 接入方案

状态：调研与设计提案，**没有实现统一委派、启用 Host 选项或安装扩展**。2026-12-01 核对 WebDCC `07d3f995c7e18bf62f8e2887602ebdabd1746bbf`、Codex `0.172.0`、Claude Agent SDK `0.3.322` / CLI `2.1.322`、DSH `0.2.2-rc.1`。本轮没有模型调用或目标平台运行验收；下文分别标注固定源码合同、当前官方文档和建议。

## 结论

**可以做跨 Provider 委派，但不能对三个 Harness 承诺同一种原生子 Agent 能力。DSH 已有直接的原生支持；Codex 与 Claude 当前核对的接口没有每个原生子 Agent 独立设置 Provider 的入口。**

WebDCC 还没有实现“主模型从统一目录选另一家 Provider，并由平台为它运行子 Agent”的通用功能。已有 Codex 子模型设置和目录 Skill 针对当前 Provider；[Sonnet 映射 PR #508](https://github.com/codezzzsleep/WebDCC/pull/508) 只解决原生 `sonnet` 别名对应的模型 ID。它们都不是跨 Provider 委派。

| Harness | 原生子 Agent 能换模型吗 | 能为这个子 Agent 单独选 Provider 吗 | WebDCC 合适的接入方向 |
|---|---|---|---|
| Codex `0.172.0` | 可以，受原生目录和配置约束 | 当前源码明确继承父 Provider；自定义 agent 文件也不能覆盖 | 保留原生子 Agent；需要另一 Provider 时提供可选的独立任务工具 |
| Claude SDK `0.3.322` | `AgentDefinition.model` 可用别名、完整 ID 或 `inherit` | 核对的公开类型没有逐子 Agent 的端点、密钥或 `env` 字段；query 的环境绑定原生进程 | 保留原生默认；独立任务可走原生 MCP，另可选单入口网关 |
| DSH `0.2.2-rc.1` | 可以，需工具与 Host 授权 | **可以**，原生 `provider` + `model` 路由；默认不授权任意跨路由 | 优先暴露实际 Host 已有的原生设置及发现能力 |

这里的 Provider 指实际模型请求的连接与认证配置。GPT、Claude、DeepSeek 是模型或模型家族；Codex、Claude Code、DSH 是 Harness。同一 Harness 换 Provider，与委派给另一 Harness，是两项不同能力。

## Codex：模型覆盖不等于 Provider 覆盖

固定版本 [`child_config.rs`](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/core/src/agent/child_config.rs) 从父会话配置构建子配置，并采用当前父 turn 的 Provider。子模型覆盖通过父会话的 models manager 校验。

[`role.rs`](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/core/src/agent/role.rs) 对自定义角色只投影支持的覆盖字段。上游 [`apply_role_cannot_expand_parent_authority` 测试](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/core/src/agent/role_tests.rs#L433) 即使在角色文件写入另一 `model_provider`、base URL 或 MCP 配置，也断言父 Provider ID、Provider 对象、Provider 表及 MCP 均不变。因而不能把“给角色一个 config_file”当作跨 Provider 的实现。

当前[官方子 Agent 文档](https://learn.chatgpt.com/docs/agent-configuration/subagents.md)也明确：自定义 Agent 继承父权限、Provider 和 MCP；文件中的 `model_provider` 不能覆盖父配置。当前文档与固定版本源码在这一点相符，其他版本仍需单独核对。

WebDCC 已有的 [`prepareLaunch`](../../../packages/server/src/manager.ts) 把子模型偏好限制在**当前 Provider 的原生模型目录**，并核对已验证版本。扩大这个下拉框或向模型多写一段 Skill，不能给原生 spawn 增加不存在的 Provider 参数。

## Claude：家族别名、子模型和连接是三层配置

固定 npm 包 [`@anthropic-ai/claude-agent-sdk@0.3.322`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.322) 的 `AgentDefinition` 包含 `model`、工具、MCP、Skill 和权限等配置，但没有这个子 Agent 专用的 `baseURL`、Provider、认证或 `env`。`Options.env` 的说明明确作用于 Claude Code 子进程。WebDCC 目前在启动 query 时提供该进程的 `ANTHROPIC_BASE_URL` 与认证信息。

`ANTHROPIC_DEFAULT_SONNET_MODEL` 只把 `sonnet` 解析为某个模型 ID；它不创建另一条端点/密钥连接，也不规定每次必须选 Sonnet。子 Agent 的模型默认、显式 `inherit` 和强制选项见[独立的 Claude 分级调研](CLAUDE-MODEL-ROUTING.md)。保留用户原生默认，就不能顺手强制子 Agent 改用便宜模型。

这是“所核对的公开 SDK 没有直接逐子 Agent Provider 选择”的结论，不是对所有未来版本或外部组合方式的断言。

依据：[官方 SDK 子 Agent 文档](https://code.claude.com/docs/en/agent-sdk/subagents)、固定 SDK 类型，以及 [`ClaudeAdapter.buildLaunchSpec`](../../../packages/adapters/claude/src/adapter.ts)。

## DSH：已有原生跨 Provider 路由

固定 `0.2.2-rc.1` 的 [`dsh-tool-subagent`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/tool-subagent/README.md) 支持以下组合：

1. 委派后端支持 `agentOptions`，如原生 in-process Spawn / Fork 或 DSH SDK。
2. 工具实例启用 `modelSelection`，schema 才会暴露 `provider`、`model`、`reasoning_effort`。`provider` 与 `model` 必须一起提供。
3. Host 挂载模型选择设置服务，用户启用并授权精确的 Provider/模型组合。只有注册了真实连接、认证和可解析模型的路由才有执行基础。
4. 可选启用 `modelDiscovery`，原生 `list_subagent_models` 向主模型提供允许的路由。执行时再次校验授权和实际 LLM 配置，发现目录不替代执行校验。

Host 设置默认关闭。rc.1 在**新顶层 Session 创建时**将 `allowedModels` 记录为 `subagent/model-selection-policy`，子 Session 继承，恢复保留。之后修改 Host 设置不会自动追授现有 Session。没有已记录策略时，显式选择仅允许当前父路由；不能把“工具 schema 中有 provider 字段”解释为可调用所有已配置 Provider。

固定版本 Web/Desktop preset 的 Spawn 开启路由字段和发现，Fork 默认不暴露模型选择，以保留父上下文前缀的复用。自定义 Fork 可以通过官方配置开启，但路由切换会影响缓存复用。其他 profile、实际插件组合与目标 Host 状态都必须回读，不能套用 Web preset 的结果。

源码依据：[`model-selection.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/tool-subagent/src/model-selection.ts)、[`index.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/tool-subagent/src/index.ts)、[`model-selection-settings.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/tool-subagent/src/model-selection-settings.ts)、[`list-models.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/tool-subagent/src/list-models.ts) 及相应上游测试。本轮阅读了这些测试，没有宣称重新执行上游测试或实际模型委派。

**生效范围需要核对实际版本。** 本轮额外读取 [rc.3 标签的设置服务源码](https://github.com/deepseek-ai/deepseek-harness/blob/38a6a5c965aa99ab525161efb7cc5cf1fe62fced/packages/subagent/tool-subagent/src/model-selection-settings.ts)，仍然是创建时记录 Session 策略。不能仅凭兼容目录或升级说明中的版本标注，宣称现有 Session 已经支持热更新。其他版本和实际 Host 的生效范围仍须分别确认；取证中的说明与标签不一致已保留在证据清单。

### WebDCC 要补什么

当前 [`DshAdapter.executeNativeControl`](../../../packages/adapters/dsh/src/adapter.ts) 已支持 `settings/describe` 和带原生 revision 的 `settings/mutate`，并检查 Host 是否可写、namespace 是否存在。这提供了原生管理通道，**不代表已有统一子 Agent Provider 页面或路由映射**。

最小接入可以先读取目标 Host 的实际版本、settings namespace、插件/preset、Provider 目录和原生工具能力，再展示原生模型选择设置。WebDCC Provider ID 与 DSH Host 的 Provider 注册 ID 不等同，远端 Host 的凭据也不会因为本机有同名配置而自动存在。

配置可写但目标 profile 未挂载工具/设置服务时，单独写偏好不会补齐 composition。此时应展示真实限制和安装说明，不能修改 Harness 或偷偷换 preset。

### DSH 还有跨 Harness 后端，但行为不同

原生 [`subagent-claude-code`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/subagent-claude-code/README.md)、[`subagent-codex`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/subagent-codex/README.md) 和 [`subagent-dsh-sdk`](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/subagent/subagent-dsh-sdk/README.md) 是委派后端。这里的 **SubagentProvider 后端**与**模型 LLM Provider**不是同一个注册表。

例如 Claude Code 后端可按实例固定 model/env，但每次是一个新的任务，不提供原生续聊、恢复或完整子过程历史。它为无人值守运行禁用用户提问并采用固定权限策略；这些是该原生插件的设计，不能当作 WebDCC 完整交互会话的等价替代，也不应在此次调研中自动安装。其工具实例不支持上述动态路由字段，不能用 `modelSelection: true` 把它变成任意模型选择器。

## 两条其他可行路径

### 单一原生入口，网关按模型路由

父与子仍连接同一个兼容端点，网关根据模型 ID 选择上游 Provider。原生 Harness 仍执行自己的子 Agent 循环。这是端点后面的路由能力，不是原生子 Agent 各持一套 Provider 配置。

Claude 官方[网关说明](https://code.claude.com/docs/en/llm-gateway)认可兼容网关，并明确不支持通过网关把 Claude Code 路由到非 Claude 模型。把 GPT 或 DeepSeek 接到 Claude Messages 格式，不能据此宣称保留了 Claude Code 全部原生能力。

网关需要持续转发真实协议能力，包括流式事件、工具调用及结果 ID、取消、重试、用量和缓存信息；涉及 reasoning/加密历史时，还要保留该模型/Provider 的兼容边界。即使 JSON 看起来兼容，也不等于这些行为可互换。

父子请求使用相同模型 ID 时，仅靠模型字段无法判断它们应走哪一家；没有额外受支持身份合同，就不能承诺“只改子 Agent 的 Provider”。不建议用提示词内容猜请求身份，或把未知请求自动改写成别的模型。

网关适合已有统一网关的用户选择，不建议作为 WebDCC 默认部署的前置条件。本轮没有实现或验证网关。

### 原生 MCP 工具委派给独立官方会话

可以给三个 Harness 显式安装一个可选 MCP 服务：模型先查询允许的目标，再提交独立任务；服务通过 WebDCC 现有会话链路启动绑定目标 Harness/Provider 的官方运行，返回任务身份和结果。

这是“独立工作会话”，不能伪装成 Codex `spawn_agent` 或 Claude `Agent` 的原生历史分叉。父模型保留原生工具、默认选模和权限；新增工具是否被选择仍由模型及用户约束决定。Skill 可说明选择与文件约定，实际创建、授权和回执必须由工具服务完成。

```mermaid
flowchart TD
    Parent[官方父 Agent：原生提示词与工具] --> Choice{用户启用的能力}
    Choice --> Native[原生子 Agent]
    Native --> DSH[DSH 原生授权路由]
    Choice --> MCP[原生 MCP：目录 / 独立任务]
    MCP --> Delegate[Delegation Service：目标与任务关系]
    Delegate --> SM[既有 Session Manager / 准入 / journal]
    SM --> Worker[官方 Harness + 目标 Provider]
    Worker --> Result[结果、文件引用与真实运行身份]
    Result --> MCP
```

工具名称和界面必须让人看出它是 WebDCC 扩展。每个任务保存 parent task、Web 会话、原生会话、Harness、Provider、运行代次及源输入身份；跨 Provider 不复制不兼容的加密原生历史。初始上下文来自明确任务和授权文件，是否共享目录/选择独立 worktree 由用户策略决定。

异步回传要单独验证各 Harness 的官方扩展能力。通用 MCP 请求本身不保证父 Agent 空闲时能被唤醒；首版可以提供提交、状态和结果查询，若要主动送回结果，仍须经过各 adapter 支持的原生入口和既有准入链路，不能私自注入一条隐藏用户输入。

## 是否要重构 Session Manager

**需要在它周围增加清晰的协调服务，不需要先重写整个 Session Manager，也不能靠拆类消除原生接口限制。**

| 职责 | 建议位置 | 保留的既有约束 |
|---|---|---|
| 目标目录、用户授权、模型/协议兼容性、深度/并发/费用限额 | 独立 Delegation Service，复用统一扩展目录与策略 | Provider 密钥只在私有注册表解析，不进入模型工具目录 |
| 创建/恢复官方运行、owner 和 generation、输入准入/幂等、队列、取消与回执 | 既有 Session Manager 与 adapter | 新服务调用这条链路，不另做一个竞争的执行循环 |
| 文件身份、跨 Host 传输、输出可读取性与交付记录 | [Resource Broker 提案](EXTENSIONS-RESEARCH.md) | 本机路径不冒充远端文件；共享工作区需要冲突策略 |
| Skill/MCP 安装、启用范围、生效版本和原生回读 | 原生扩展绑定服务 | 用户已安装配置与平台增量分开管理，保留各 Harness 默认能力 |

实施前需要明确的失败与交互合同：

- 重复提交返回同一任务；网络断开不能默认重发付费任务。已提交但未确认保留 uncertain 身份。
- 父会话结束、取消、Provider 配置变化和服务重启后，子任务如何恢复、取消及结算。迟到结果不能归到新的运行代次。
- 子 Agent 的审批和提问由什么界面接收；独立任务不能默认为绕过权限或无人值守。
- 同目录写入、独立 worktree、远端文件与结果体积如何处理；交付必须保留真实来源。
- 多层委派的配额与总用量如何计算；不能只统计父会话而遗漏子任务费用。

这些属于执行管理，不适合仅靠一份 Skill 实现。

## 建议的推进顺序

1. **保持已实现能力的边界。** Codex 子模型继续限制在当前 Provider，Sonnet 映射继续只映射别名。界面不声称已支持通用跨 Provider 子 Agent。
2. **优先讨论 DSH 的小范围原生接入。** 回读实际 Host 版本及能力，展示其已有路由授权与生效范围；不重建一套原生委派循环。
3. **另行决定可选独立任务 MCP。** 先确认是否要跨 Harness、是否共享工作区、如何处理提问与审批，再定最小工具与会话关系。三个 Harness 的统一在管理入口和真实状态层完成。
4. 网关保留为用户已有基础设施的可选路径，不强制所有用户增加网关。

以上顺序仍待用户决定。本次只提交调研文档；正式实现需要单独 Issue、明确范围及原生和目标平台验收。

## 证据范围

[来源清单与 SHA-256](cross-provider-evidence.json) 固定了阅读的上游源码、测试、SDK 类型、官方文档和 WebDCC 源码。Codex 与 DSH 源码使用不可变提交；Claude 文档是本次抓取的当前内容，不能冒充固定 CLI 的运行实测。DSH rc.3 额外核对了上述设置服务，没有对 rc.3 完整原生流程或后续版本逐一复验。

本轮没有修改官方提示词、Harness、工具、权限、原生配置或 Provider 路由，也没有新的付费模型请求。后续接受范围应分别记录：源码接入、真实 Provider/原生协议行为、恢复与 UI，以及实际目标平台；不能把本篇文档或受控夹具当作全部通过。
