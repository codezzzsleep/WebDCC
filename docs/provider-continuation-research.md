# Provider 与模型切换：原生实测及未完成范围

2026-11-30 的结论是：Codex 能通过原生分叉带历史切换 Provider 和模型，但会生成新的原生线程；Claude Code 和 DSH 已分别完成同原生会话换模型、保留工具结果的真实验证。三个 Agent 的跨 Provider 兼容范围各不相同。当前网页仍未开放跨 Provider 切换，这份研究不代表该功能已经交付。

关联 #59、#386。右侧文件、Memory、Skills 与子 Agent 信息区已由独立 PR #473 交付，不属于本次改动。

## 实际结果

| Agent 与实际版本 | 已观察到的行为 | 仍然缺少的证据 |
| --- | --- | --- |
| Codex CLI 0.172.0 | 官方 `thread/resume` 明确拒绝更换原线程 Provider；省略覆盖继续使用原 Provider。`thread/fork` 接受新 Provider，并返回不同原生线程 ID。真实 GPT 6.1 续聊成功；另一组 GPT 6.2 SOL → 不同配置 Provider 的 GPT 6.2 ASTRA 也成功，未重新执行文件工具，工具调用和结果原文保留。 | 三个新建源任务均未产生加密推理项，即使请求携带 high 与 encrypted_content include。跨 Provider 的真实密文兼容性 **NOT_TRIGGERED**。 |
| Claude Agent SDK 0.3.322 / CLI 2.1.322 | 初始 A 请求未收到响应。B 用官方 SDK 恢复相同原生 session，成功回忆原输入。另一次明确绝对路径的合成文件任务完成；Sonnet 5.5 → Opus 5.5 在同一原生 session 完成续聊，原 `tool_use` / `tool_result` 成对保留，无再次文件读取。 | 带已完成工具历史冷恢复到 A 的请求仍未收到响应并超时，跨 Provider 的工具历史续聊 **INCOMPLETE**。A 的未知结果不能算拒绝或成功，也未盲目重送。 |
| DSH Host 0.2.2-rc.1 / fcc0ad4 | A 返回 HTTP 401，拒绝官方客户端。官方 `session/selectModel` 切到 B 后，原生 session ID 保持，文件任务成功；再从 GPT 6.2 ASTRA 切至 GPT 6.2 SOL，续聊正确、没有再次读取文件。 | 这是从失败接入恢复后再换模型，没有已完成 A 工具结果跨到 B 的实测，后者 **NOT_TRIGGERED**。不伪装 Codex 客户端绕过 401。 |

这些是隔离合成任务的真实原生运行。原生提示词、工具和权限模式保持各自默认行为；没有修改生产会话、加密历史或生产服务。

## 为什么 DSH 旧验证器失败

旧驱动把整个工具结果对象及 `call_id` 要求为完全相同。实际安装的原生 pi-ai 1.3.0 在自定义 Responses 路由跨模型时，将复合工具身份中的特殊字符替换并限制长度，同时让调用和结果引用同一个转换后的 ID。工具参数和结果正文没有变化。旧报告的断言失败继续保留，新增离线报告记录独立核验结果。

核验同时要求：原生成功读取记录、成对调用身份、工具名称与参数相同、结果正文完全相同、原生 session 与完成记录一致。只答对数字或 marker 不足以证明工具历史完整。

直接执行同一原生 converter 的受控样本还确认：同模型保留签名推理块，换模型或 Provider 时省略这些块；原输入对象保持不变。这是原生现有转换规则。样本使用人工签名，占位内容不是可被 Provider 解密的真实密文，因此不能把这一步算成真实密文兼容通过。

## 加密历史的处理边界

#386 的此前真实证据仍成立：一段历史密文在实测网关路由下被拒绝为 `invalid_encrypted_content`，同配置的新建和恢复对照曾成功。网关渠道标识不能证明实际加密资源相同。

本次 Codex 的成功分叉只证明无加密推理项的历史可在这些实测路由间续聊。不能通过删密文、改原生历史或修改模型输入来补成成功案例。DSH 原生转换器的行为也不能移植到 Codex 来声称保持其官方行为。

后续实现必须保留来源线程与失败轮次，显示原生身份是否改变；切换未确认时保留原绑定和草稿。原生压缩后再分叉是一条待验证的恢复路径：必须先确认原 Provider 能完成压缩、检查摘要实际保留和丢失的内容，再单独验证目标 Provider；目前没有这条路径的真实通过证据。不能自动把未知结果的用户任务重发一次。

## 可复用核验

公开的 [结果与证据指纹](acceptance/provider-continuation-20261130.json) 只含技术结论和指纹。原始模型录制、原生记录、合成源 rollout、失败驱动和私有运行账本继续保存在私有证据目录，不提交到仓库。

持有该目录的执行者可以运行：

```sh
pnpm exec tsx scripts/verify-provider-continuation.ts /path/to/private/provider-switch-evidence
pnpm exec vitest run scripts/lib/provider-continuation-evidence.spec.ts
```

脚本不访问网络、不加载凭据、不发模型请求、不重写记录。它核对录制完整性及指纹、原生分叉/完成身份、原生文件执行、请求中的调用与结果；DSH 只接受有原生复合身份佐证的确切转换。损坏或缺失证据直接失败。它专门复核这组诊断的已声明范围，不是任意原生版本的兼容性认证，也不验证证据的签名真实性。

受控原生转换器核验可单独重跑：

```sh
pnpm exec tsx scripts/research-dsh-provider-history.ts /path/to/native/@earendil-works/pi-ai
```

它要求实际安装的 pi-ai 1.3.0，输出模块指纹和三个受控案例；同版本不同构建仍需对比模块指纹。[本次模块指纹与受控结果](acceptance/dsh-provider-history-controlled-20261130.json) 不包含接入地址或凭据。

本轮累计录制 21 次外部 HTTP 尝试，含失败、取消和零响应，不代表 21 次成功或确定计费。恢复与离线复核复用了已有记录；原始未知、失败及未触发项未改写。离线核验不证明当前 Provider 可用，也不代替部署 AI 在实际目标平台对三种 Agent 的验收。#59、#386 保持开放。
