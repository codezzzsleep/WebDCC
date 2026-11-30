# Claude 原生分级模型与子 Agent 成本调研

状态：配置方法与界面建议，尚未应用。基线：WebDCC `07d3f995c7e18bf62f8e2887602ebdabd1746bbf`，Claude Agent SDK `0.3.322` / CLI `2.1.322`。2026-11-30 读取官方当前文档、固定 SDK 类型及官方版本记录，没有修改设置、升级 CLI 或发起模型调用。

## 结论

可以让主会话使用 Opus，同时把一部分工作交给 Sonnet / Haiku。Claude Code 原生已经提供家族别名映射、子 Agent 模型选择和 `opusplan`，不需要修改官方提示词或 Harness。

但“子 Agent 一般默认 Sonnet”不是当前通用规则。当前官方文档中 Explore、Plan、general-purpose 通常继承父会话模型，具体调用还受显式 model、环境默认和原生限制影响。主会话用 Opus 时，子 Agent 也可能用 Opus。官方版本记录说明 Explore 从 `2.1.198` 起已经改变了早期默认 Haiku 的行为。

模型降档首先降低每 token 价格；子 Agent 自己仍消耗 token。隔离冗长工具结果可能减少主会话之后反复携带的上下文，但不能保证总 token 数下降。第三方网关的实际价格和底层路由以其账单与回执为准。

## 需要分开配置的内容

| 目的 | 原生配置 | 含义 |
|---|---|---|
| 主会话使用哪个模型 | `/model`、SDK `model`、`ANTHROPIC_MODEL` 等 | 控制主会话选择；当前 WebDCC 会话选择会作为显式 SDK model 传入 |
| `opus` 代表哪个实际模型 | `ANTHROPIC_DEFAULT_OPUS_MODEL` | 填该 Provider 实际接受的 Opus 模型 ID |
| `sonnet` 代表哪个实际模型 | `ANTHROPIC_DEFAULT_SONNET_MODEL` | 填该 Provider 实际接受的 Sonnet 模型 ID |
| `haiku` 代表哪个实际模型 | `ANTHROPIC_DEFAULT_HAIKU_MODEL` | 填该 Provider 实际接受的 Haiku 模型 ID，也涉及部分后台功能 |
| 没有其他指定时，子 Agent 用什么 | `CLAUDE_CODE_SUBAGENT_MODEL` | 可设 `sonnet` 或完整模型 ID；显式调用或定义的 model 可以优先 |
| 广泛强制子 Agent 使用一个模型 | 上述变量加 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` | 原生强制模式，会覆盖原有按子 Agent 选模型的自由；仍有 fork / inherit Skill 等例外 |
| 按计划/执行阶段切换 | `opusplan` | 计划模式用 Opus，执行模式用 Sonnet；不等于对子 Agent 作同样分工 |

把三个模型加入 WebDCC 的 Provider 模型列表，主要增加可选项；它本身不建立上述别名和分工。`fallbackModel` 用于模型不可用等失败时的回退，也不是日常任务自动降档路由。

## 示例：保留原生显式选择

下面是原生 `settings.json` 的**合并片段示例**。尖括号值是占位符，要替换为当前 Provider 支持的真实 ID；不要用此片段覆盖整份现有配置。

```json
{
  "env": {
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "<provider-opus-model-id>",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "<provider-sonnet-model-id>",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "<provider-haiku-model-id>",
    "CLAUDE_CODE_SUBAGENT_MODEL": "sonnet"
  }
}
```

主会话仍在 WebDCC 选择 Opus。家族变量告诉原生 `sonnet` / `haiku` 别名对应哪个真实 ID。未被其他设置覆盖的子 Agent 默认使用 Sonnet。

**这个片段不能保证 Explore / Plan 改用 Sonnet。** 当前官方优先级为：每次调用的 model → 子 Agent 定义中的 model（包括 `inherit`）→ `CLAUDE_CODE_SUBAGENT_MODEL` → 父会话模型。SDK `0.3.322` 的 `AgentDefinition.model` 注释也区分显式 `inherit` 和省略 model。

如果原生已经指定了继承或另一个模型，平台应展示这一事实。不要为实现降档而重写内置 Explore / Plan 的定义、提示词或工具。

## 另一种选择：原生强制模式

如果用户明确希望包括 Explore / Plan 在内的大部分子 Agent 都使用 Sonnet，可在上述映射基础上选择原生强制配置：

```json
{
  "env": {
    "CLAUDE_CODE_SUBAGENT_MODEL": "sonnet",
    "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1"
  }
}
```

官方文档说明该能力从 CLI `2.1.257` 提供，早于当前固定的 `2.1.322`。它会忽略子 Agent 定义中的 model，并阻止模型在 spawn 时另选模型；影响范围也包括原生 teammates / workflow agents。因此应作为明确的高级选项，默认保留原生选择。按当前文档，fork 及带显式 `model: inherit` 的某些 Skill 子运行仍继承父模型，不能在界面中承诺“所有请求都是 Sonnet”。

这一选项不修改官方提示词，属于官方配置；它确实改变原生模型分配策略，需要由用户选择。不能把它描述成零行为影响的成本优化。

## `opusplan` 与版本注意点

`opusplan` 是官方提供的自动阶段分配：进入计划模式时用 Opus，执行时用 Sonnet。它适合希望用高能力模型规划、用成本较低模型执行的任务，不是任意请求都由一个隐藏路由器自动选择最便宜模型。

第三方 Provider 必须支持两类模型，别名分别映射到正确 ID。不能把 Opus、Sonnet、Haiku 三个变量全部填成同一个 Opus ID，否则名称不同，实际仍请求同一个模型。不同 Provider 的 ID 和可用性要分别配置；当前 WebDCC 的显式主模型选择也会覆盖较低优先级的主模型默认值。

另外，官方 `2.1.325` 更新记录包含“修复 `opusplan` / `haiku` 模式把有独立模型的子 Agent 移到计划模式模型”的条目。当前固定 CLI 是 `2.1.322`，不能据最新文档宣称它已包含该修复。本轮未在真实 Provider 上复现，也未升级原生；如果选用这个组合，需要先做固定版本原生核对，或单独讨论升级。不得为规避上游问题修改 Harness。

## WebDCC 当前接到了哪里

- [`buildLaunchSpec`](../../../packages/adapters/claude/src/adapter.ts) 为所选 Provider 设置端点、认证及显式主模型，保留官方 `claude_code` preset 和 `user / project / local` 原生配置来源。
- [`importFromClaude`](../../../packages/server/src/provider-import.ts) 会读取原生配置中的主模型和 Opus / Sonnet / Haiku 映射值，将其 ID 合并为可选模型列表；导入是只读的，不会写回原生配置。模型 ID 列表不能完整表达别名角色和子 Agent 策略。
- 当前没有一组专门的 Claude 分级模型与默认/强制子模型表单。既有原生设置和继承环境可能仍会生效；不能据页面未展示就说原生没有配置能力。

因此 UI 建议以 **每个 Claude Provider 的模型映射** 为基础，另外提供会话主模型和子 Agent 策略。先回读来源与有效值，再生成原生变更计划。不能把某个 Provider 的模型 ID 全局套给其他 Provider，或为保存映射顺便重写用户的端点、密钥、工具和权限。

建议的界面字段：Opus / Sonnet / Haiku 对应 ID；子 Agent 策略“沿用原生 / 默认 Sonnet / 默认 Haiku / 自定义”；高级项“强制覆盖显式选择”，默认关闭；`opusplan` 作为单独的原生主模型策略说明。实际运行的模型、来源与计费用量应尽可能按子任务回执展示，不仅显示主会话所选模型。

这属于本轮调研建议。是否实现这些字段、作用域和原生升级仍由用户审核；没有修改模型列表、配置文件或生产服务。

## 如何核对效果

在用户选择应用配置后，用原生 `/tasks` 或 SDK 原生子任务/消息证据核对具体子 Agent 的模型；按主任务和子任务保留真实请求与用量。网关模型名可能被路由，需同时核对返回标识和 Provider 的计费。只有列表、环境变量或“任务完成”文本不能证明已用上指定低成本模型。

当前 SDK 类型及官方更新记录证明存在对应配置合同，本轮没有提供 live provider 验收。必要的后续验收包括主会话保持 Opus、默认与显式覆盖、Explore / Plan、强制模式的例外、恢复和 Provider 切换后的别名归属。无需为本次文档调研运行一轮长时间模型测试。

## 官方依据

- [模型配置与别名](https://code.claude.com/docs/en/model-config#environment-variables)、[`opusplan`](https://code.claude.com/docs/en/model-config#opusplan-model-setting)
- [子 Agent 模型优先级](https://code.claude.com/docs/en/sub-agents#choose-a-model)、[强制模式与例外](https://code.claude.com/docs/en/sub-agents#run-every-subagent-on-one-model)
- [SDK 子 Agent 配置](https://code.claude.com/docs/en/agent-sdk/subagents#agentdefinition-configuration)、[官方成本建议](https://code.claude.com/docs/en/costs#choose-the-right-model)
- [固定内容的官方更新记录](https://github.com/anthropics/claude-code/blob/372f63688832fd7c63129f63392856b076689b40/CHANGELOG.md)：`2.1.198`、`2.1.251`、`2.1.257`、`2.1.325`
- [来源及内容指纹](claude-model-evidence.json)：包括初始 `.md` 地址 403、成功获取的当前官方文档、固定 SDK 类型与 WebDCC 源码指纹。失败未计为成功，当前文档没有冒充固定 CLI 的运行验证。
